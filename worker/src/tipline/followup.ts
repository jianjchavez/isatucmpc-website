// Reporter follow-up (spec 4.2, 7): the reporter returns with the reference code and the secret
// phrase. The phrase never reaches the server: the browser derives an auth token from it with the
// case's auth salt. Unknown codes get stable fake salts and the same 401 as a wrong token.
// Never log a body, a header or the client address in this file.
import type { Context } from 'hono';
import type { TiplineEnv } from './env';
import { alertNewReply } from './alerts';
import { secretOk } from './auth';
import { b64, inBackground, issueUploads, iv, MAX_FILES, MAX_REPORT_CT, SALT_BYTES, sha256Hex, shape } from './intake';

type Env = TiplineEnv & { TIP_DB: D1Database };
type C = Context<{ Bindings: TiplineEnv }>;

const MAX_FAILURES = 10;
const MAX_REPLIES = 30;
const LOCK_MS = 3600_000;
const CODE = /^WB-\d{4}-\d{3,6}$/;

const env = (c: C) => c.env as Env;
const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const code = (v: unknown): v is string => typeof v === 'string' && CODE.test(v);

async function limited(c: C): Promise<boolean> {
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
  return !(await env(c).PUBLIC_RL.limit({ key: `tipfu:${ip}` })).success;
}

async function readJson(c: C): Promise<unknown> {
  try { return await c.req.json(); } catch { return null; }
}

/** HMAC-SHA-256(TIPLINE_FAKE_SALT_SECRET, "<purpose>|<code>"). */
async function mac(secret: string, purpose: 'auth' | 'wrap' | 'guard', code: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${purpose}|${code}`)));
}

/** Fake salt for an unknown code: the HMAC cut to the real salt length. */
const fakeSalt = async (secret: string, purpose: 'auth' | 'wrap', code: string) => toB64((await mac(secret, purpose, code)).slice(0, SALT_BYTES));
const guardKey = async (secret: string, code: string) =>
  Array.from(await mac(secret, 'guard', code), b => b.toString(16).padStart(2, '0')).join('');

function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

type CaseRow = {
  case_id: string; status: string; received_at: string; acknowledged_at: string | null; closed_at: string | null;
  wrapped_priv: string; wrap_salt: string; auth_salt: string; auth_hash: string;
};

const findCase = (e: Env, code: string) => e.TIP_DB.prepare(`SELECT k.case_id, c.status, c.received_at, c.acknowledged_at, c.closed_at,
    k.wrapped_priv, k.wrap_salt, k.auth_salt, k.auth_hash
  FROM tip_cases c JOIN tip_reporter_keys k ON k.case_id = c.id WHERE c.code = ? AND c.disposed_at IS NULL`).bind(code).first<CaseRow>();

/** Checks the token. Failures are counted per code in tip_followup_guards, for known and unknown
 *  codes alike, with one atomic upsert each, so a lock reveals nothing. Returns the case or the error. */
async function authenticate(c: C, body: Record<string, unknown>): Promise<CaseRow | Response> {
  const e = env(c);
  if (!secretOk(e.TIPLINE_FAKE_SALT_SECRET)) return c.json({ error: 'not-configured' }, 503);
  const key = await guardKey(e.TIPLINE_FAKE_SALT_SECRET, body.code as string);
  const row = await findCase(e, body.code as string);
  const hash = await sha256Hex(body.authToken as string);
  const now = new Date();
  const nowIso = now.toISOString();
  // A guard that is locked (lock not yet expired) is never touched.
  const unlocked = 'WHERE locked_until IS NULL OR locked_until <= ?';
  if (row && sameHex(hash, row.auth_hash)) {
    const ok = await e.TIP_DB.prepare(`INSERT INTO tip_followup_guards (key_hash, failed_attempts, locked_until, updated_at) VALUES (?, 0, NULL, ?)
      ON CONFLICT (key_hash) DO UPDATE SET failed_attempts = 0, locked_until = NULL, updated_at = excluded.updated_at ${unlocked} RETURNING key_hash`)
      .bind(key, nowIso, nowIso).first();
    return ok ? row : c.json({ error: 'locked' }, 423);
  }
  // An expired lock starts the count over.
  const next = 'CASE WHEN locked_until IS NULL THEN failed_attempts + 1 ELSE 1 END';
  const failed = await e.TIP_DB.prepare(`INSERT INTO tip_followup_guards (key_hash, failed_attempts, locked_until, updated_at) VALUES (?, 1, NULL, ?)
    ON CONFLICT (key_hash) DO UPDATE SET failed_attempts = ${next}, locked_until = CASE WHEN ${next} >= ? THEN ? ELSE NULL END,
      updated_at = excluded.updated_at
    ${unlocked} RETURNING locked_until`)
    .bind(key, nowIso, MAX_FAILURES, new Date(now.getTime() + LOCK_MS).toISOString(), nowIso).first<{ locked_until: string | null }>();
  if (!failed || failed.locked_until) return c.json({ error: 'locked' }, 423);
  return c.json({ error: 'unauthorized' }, 401);
}

const authShape = (b: unknown, extra: string[] = []): b is Record<string, unknown> =>
  shape(b, ['code', 'authToken', ...extra]) && code(b.code) && b64(b.authToken, 128);

export async function getSalts(c: C) {
  const e = env(c);
  if (await limited(c)) return c.json({ error: 'rate-limited' }, 429);
  const body = await readJson(c);
  if (!shape(body, ['code']) || !code(body.code)) return c.json({ error: 'invalid-body' }, 400);
  if (!secretOk(e.TIPLINE_FAKE_SALT_SECRET)) return c.json({ error: 'not-configured' }, 503);
  const row = await findCase(e, body.code);
  if (row) return c.json({ authSalt: row.auth_salt, wrapSalt: row.wrap_salt });
  return c.json({
    authSalt: await fakeSalt(e.TIPLINE_FAKE_SALT_SECRET, 'auth', body.code),
    wrapSalt: await fakeSalt(e.TIPLINE_FAKE_SALT_SECRET, 'wrap', body.code),
  });
}

const split = (v: string) => { const [iv, ct] = v.split('.'); return { iv, ct }; };

export async function getThread(c: C) {
  const e = env(c);
  if (await limited(c)) return c.json({ error: 'rate-limited' }, 429);
  const body = await readJson(c);
  if (!authShape(body)) return c.json({ error: 'invalid-body' }, 400);
  const row = await authenticate(c, body);
  if (row instanceof Response) return row;
  const [key, messages] = await Promise.all([
    e.TIP_DB.prepare("SELECT recipient_fingerprint, wrapped_ck, eph_pub FROM tip_case_keys WHERE case_id = ? AND recipient_kind = 'reporter'")
      .bind(row.case_id).first<{ recipient_fingerprint: string; wrapped_ck: string; eph_pub: string }>(),
    e.TIP_DB.prepare('SELECT author, created_at, iv, body_ct FROM tip_messages WHERE case_id = ? ORDER BY created_at, rowid')
      .bind(row.case_id).all<{ author: string; created_at: string; iv: string; body_ct: string }>().then(r => r.results),
  ]);
  if (!key) return c.json({ error: 'server-error' }, 500);
  return c.json({
    caseId: row.case_id,
    status: row.status,
    receivedAt: row.received_at,
    acknowledgedAt: row.acknowledged_at,
    closedAt: row.closed_at,
    wrappedPriv: { salt: row.wrap_salt, ...split(row.wrapped_priv) },
    reporterKey: { fingerprint: key.recipient_fingerprint, ephPub: key.eph_pub, ...split(key.wrapped_ck), kind: 'reporter' },
    messages: messages.map(m => ({ author: m.author, createdAt: m.created_at, iv: m.iv, ct: m.body_ct })),
  });
}

export async function postReply(c: C) {
  const e = env(c);
  if (await limited(c)) return c.json({ error: 'rate-limited' }, 429);
  const body = await readJson(c);
  if (!authShape(body, ['body', 'filesExpected'])) return c.json({ error: 'invalid-body' }, 400);
  const msg = body.body;
  if (!shape(msg, ['iv', 'ct']) || !iv(msg.iv) || !b64(msg.ct, MAX_REPORT_CT)) return c.json({ error: 'invalid-body' }, 400);
  const files = body.filesExpected;
  if (!Number.isInteger(files) || (files as number) < 0 || (files as number) > MAX_FILES) return c.json({ error: 'invalid-body' }, 400);
  const row = await authenticate(c, body);
  if (row instanceof Response) return row;

  const now = new Date();
  const at = now.toISOString();
  const messageId = crypto.randomUUID();
  const { uploads, statements } = await issueUploads(e.TIP_DB, row.case_id, messageId, files as number, now);
  // The reply cap is checked inside the insert; the event and the tokens follow only if the message was written.
  const [inserted] = await e.TIP_DB.batch([
    e.TIP_DB.prepare(`INSERT INTO tip_messages (id, case_id, author, member_id, created_at, body_ct, iv)
      SELECT ?, ?, 'reporter', NULL, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM tip_messages WHERE case_id = ? AND author = 'reporter') < ?`)
      .bind(messageId, row.case_id, at, msg.ct, msg.iv, row.case_id, MAX_REPLIES),
    e.TIP_DB.prepare(`INSERT INTO tip_events (case_id, member_id, kind, at, detail)
      SELECT ?, NULL, 'message', ?, NULL WHERE EXISTS (SELECT 1 FROM tip_messages WHERE id = ?)`).bind(row.case_id, at, messageId),
    ...statements,
  ]);
  if (!inserted.meta.changes) return c.json({ error: 'reply-limit' }, 409);
  await inBackground(c, alertNewReply(e, row.case_id, body.code as string));
  return c.json({ messageId, uploads }, 201);
}
