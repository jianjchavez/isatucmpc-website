// Public intake (spec 4.1, 7): recipients list, sealed report submission, encrypted file uploads.
// The server only ever receives ciphertext; binary values are stored as the base64url text
// the browser sent. Wrapped values with an IV are stored as `<iv>.<ct>`.
// Never log a body, a header or the client address in this file.
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { verifyTurnstile } from '../turnstile';
import type { TiplineEnv } from './env';
import { CATEGORY_SLUGS, RELATIONSHIP_SLUGS } from './lists';
import { nextCode } from './codes';
import { alertNewReport } from './alerts';

export type Env = TiplineEnv & { TIP_DB: D1Database; TIP_FILES: R2Bucket };
type C = Context<{ Bindings: TiplineEnv }>;

export const VAULT_ROLE = 'Vault (sealed envelope)';
export const MAX_FILES = 5;
export const MAX_FILES_BYTES = 10 * 1024 * 1024;
const MAX_CASE_FILES_BYTES = 50 * 1024 * 1024; // report plus all replies
export const MAX_REPORT_CT = Math.ceil((256 * 1024 * 4) / 3); // 256 KB of ciphertext as base64url
export const MAX_BODY_BYTES = 512 * 1024;
const UPLOAD_TTL_MS = 30 * 60_000;
const IV_LEN = 16; // 12 bytes as base64url
const B64 = /^[A-Za-z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const env = (c: C) => c.env as Env;
export const b64 = (v: unknown, max = 1024): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && B64.test(v);
export const iv = (v: unknown): v is string => b64(v) && v.length === IV_LEN;
/** Salts are exactly 16 bytes, so follow-up's fake salts for unknown codes have the same shape (spec 7). */
export const SALT_BYTES = 16;
export const salt = (v: unknown): v is string => b64(v) && v.length === 22;
/** A plain object with exactly these keys: unknown fields are refused, so nothing extra is ever stored. */
export const shape = (o: unknown, keys: string[]): o is Record<string, unknown> =>
  !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));

function fromB64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, ch => ch.charCodeAt(0));
}
const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
export const sha256Hex = async (s: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const randomB64 = (n: number) =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Same fingerprint as src/lib/tipline-crypto.ts: first 8 bytes of SHA-256(raw key), 4 groups of 4 hex. */
export async function fingerprintOf(pub: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', fromB64(pub))).slice(0, 16).toUpperCase().match(/.{4}/g)!.join(' ');
}

/** Streaming size cap (also covers chunked bodies with no Content-Length). */
export const capBody = (maxSize: number) => bodyLimit({ maxSize, onError: c => c.json({ error: 'too-large' }, 413) });

/** Runs after the response when there is an execution context; failures are swallowed. */
export async function inBackground(c: { executionCtx: ExecutionContext }, work: Promise<unknown>): Promise<void> {
  const p = work.catch(() => {});
  try {
    c.executionCtx.waitUntil(p);
  } catch {
    await p; // no execution context (direct app.fetch)
  }
}

/** Upload tokens for `count` slots, bound to the case and (for a reply) the message.
 *  A reply's tokens are written only if its message row exists, a new report's only if its case row (`code`) was
 *  written, so a refused reply or report leaves none. */
export async function issueUploads(db: D1Database, caseId: string, messageId: string | null, count: number, now: Date, code: string | null = null) {
  const expiresAt = new Date(now.getTime() + UPLOAD_TTL_MS).toISOString();
  const uploads = Array.from({ length: count }, (_, i) => ({ slot: i + 1, token: randomB64(32) }));
  const statements = await Promise.all(uploads.map(async u => db.prepare(
    `INSERT INTO tip_upload_tokens (token_hash, case_id, message_id, slot, expires_at)
     SELECT ?, ?, ?, ?, ? WHERE (? IS NULL OR EXISTS (SELECT 1 FROM tip_messages WHERE id = ?))
       AND (? IS NULL OR EXISTS (SELECT 1 FROM tip_cases WHERE id = ? AND code = ?))`,
  ).bind(await sha256Hex(u.token), caseId, messageId, u.slot, expiresAt, messageId, messageId, code, caseId, code)));
  return { uploads, statements };
}

export async function limited(c: C, prefix = 'tip'): Promise<boolean> {
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
  return !(await env(c).PUBLIC_RL.limit({ key: `${prefix}:${ip}` })).success;
}

/** The vault public key must be a raw P-256 key; anything else means the tip line is not configured. */
export async function validKey(pub: string | undefined): Promise<boolean> {
  if (!b64(pub, 128)) return false;
  try {
    await crypto.subtle.importKey('raw', fromB64(pub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    return true;
  } catch {
    return false;
  }
}

async function currentRecipients(e: Env) {
  if (!e.TIPLINE_VAULT_PUB || !(await validKey(e.TIPLINE_VAULT_PUB))) return null;
  const { results } = await e.TIP_DB.prepare(
    "SELECT fingerprint, pub_key, display_role FROM tip_members WHERE role = 'ethics' AND status = 'active' AND fingerprint IS NOT NULL ORDER BY fingerprint",
  ).all<{ fingerprint: string; pub_key: string; display_role: string }>();
  return [
    ...results.map(r => ({ fingerprint: r.fingerprint, pub: r.pub_key, role: r.display_role, kind: 'member' as const })),
    { fingerprint: await fingerprintOf(e.TIPLINE_VAULT_PUB), pub: e.TIPLINE_VAULT_PUB, role: VAULT_ROLE, kind: 'vault' as const },
  ];
}

export async function getRecipients(c: C) {
  const list = await currentRecipients(env(c));
  if (!list) return c.json({ error: 'not-configured' }, 503);
  return c.json({ recipients: list.map(({ fingerprint, pub, role, kind }) => ({ fingerprint, pub, role, kind })) });
}

type WrappedIn = { fingerprint: string; ephPub: string; iv: string; ct: string; kind: 'member' | 'vault' | 'reporter' };
export type ReporterKeyIn = { pub: string; wrappedPriv: { salt: string; iv: string; ct: string }; authSalt: string; authToken: string };
/** Sealed report fields shared by online intake and offline entry (Task 7). */
export type SealedIn = {
  caseId: string; category: string; relationship: string; report: { iv: string; ct: string }; keys: WrappedIn[]; filesExpected: number;
  reporterKey?: ReporterKeyIn;
};
type ReportIn = SealedIn & { turnstile: string; channel: 'online'; reporterKey: ReporterKeyIn };

/** Validates the sealed fields of `b` (its key set is checked by the caller). */
export function sealedFields(b: Record<string, unknown>): boolean {
  if (typeof b.caseId !== 'string' || !UUID.test(b.caseId)) return false;
  if (typeof b.category !== 'string' || !CATEGORY_SLUGS.includes(b.category)) return false;
  if (typeof b.relationship !== 'string' || !RELATIONSHIP_SLUGS.includes(b.relationship)) return false;
  if (!shape(b.report, ['iv', 'ct']) || !iv(b.report.iv) || !b64(b.report.ct, MAX_REPORT_CT)) return false;
  if (!Array.isArray(b.keys) || b.keys.length === 0 || b.keys.length > 50) return false;
  for (const k of b.keys) {
    if (!shape(k, ['fingerprint', 'ephPub', 'iv', 'ct', 'kind'])) return false;
    if (typeof k.fingerprint !== 'string' || !/^[0-9A-F]{4}( [0-9A-F]{4}){3}$/.test(k.fingerprint)) return false;
    if (!b64(k.ephPub, 128) || !iv(k.iv) || !b64(k.ct, 128) || !['member', 'vault', 'reporter'].includes(k.kind as string)) return false;
  }
  if (!Number.isInteger(b.filesExpected) || (b.filesExpected as number) < 0 || (b.filesExpected as number) > MAX_FILES) return false;
  return true;
}

export function reporterKeyOk(r: unknown): r is ReporterKeyIn {
  if (!shape(r, ['pub', 'wrappedPriv', 'authSalt', 'authToken']) || !b64(r.pub, 128) || !salt(r.authSalt) || !b64(r.authToken, 128)) return false;
  return shape(r.wrappedPriv, ['salt', 'iv', 'ct']) && salt(r.wrappedPriv.salt) && iv(r.wrappedPriv.iv) && b64(r.wrappedPriv.ct, 512);
}

function parseReport(b: unknown): ReportIn | null {
  if (!shape(b, ['turnstile', 'caseId', 'category', 'relationship', 'channel', 'report', 'keys', 'reporterKey', 'filesExpected'])) return null;
  if (typeof b.turnstile !== 'string' || b.turnstile.length > 2048) return null;
  if (b.channel !== 'online') return null;
  if (!sealedFields(b) || !reporterKeyOk(b.reporterKey)) return null;
  return b as unknown as ReportIn;
}

/** keys must name exactly: every active Ethics key, the vault key and (when given) the reporter key, each with its kind.
 *  null = the tip line is not configured; 'no-recipients' = no Ethics key is active (the vault alone never receives
 *  a report, so nobody could read it without opening the vault). */
export async function keysCoverRecipients(e: Env, body: SealedIn): Promise<boolean | null | 'no-recipients'> {
  const list = await currentRecipients(e);
  if (!list) return null;
  if (!list.some(r => r.kind === 'member')) return 'no-recipients';
  const expected = new Map<string, string>(list.map(r => [r.fingerprint, r.kind]));
  if (body.reporterKey) {
    if (!(await validKey(body.reporterKey.pub))) return false;
    const reporterFp = await fingerprintOf(body.reporterKey.pub);
    if (expected.has(reporterFp)) return false;
    expected.set(reporterFp, 'reporter');
  }
  const seen = new Set<string>();
  for (const k of body.keys) {
    if (seen.has(k.fingerprint) || expected.get(k.fingerprint) !== k.kind) return false;
    seen.add(k.fingerprint);
  }
  return seen.size === expected.size;
}

/** SQL: the JSON array bound twice (?, ?) is exactly the set of active Ethics key fingerprints. */
const SAME_RECIPIENTS = `NOT EXISTS (SELECT 1 FROM tip_members WHERE role = 'ethics' AND status = 'active'
    AND fingerprint NOT IN (SELECT value FROM json_each(?)))
  AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE j.value NOT IN (
    SELECT fingerprint FROM tip_members WHERE role = 'ethics' AND status = 'active' AND fingerprint IS NOT NULL))`;

/** Writes a validated, covered report in one batch: case row, wrapped keys, reporter key (if any), upload tokens and,
 *  for an offline entry (`loggedBy`), the `logged` event. Returns null when the case id is taken, 'stale' when the
 *  active Ethics keys changed after keysCoverRecipients (re-checked inside the batch: the case row is written only if
 *  the member keys are still exactly the active Ethics keys, and every other row only if the case row was written). */
export async function storeReport(e: Env, body: SealedIn, channel: string, loggedBy: string | null) {
  if (await e.TIP_DB.prepare('SELECT 1 FROM tip_cases WHERE id = ?').bind(body.caseId).first()) return null;
  const db = e.TIP_DB;
  const now = new Date();
  const receivedAt = now.toISOString();
  const code = await nextCode(db, now);
  const { uploads, statements: tokenStatements } = await issueUploads(db, body.caseId, null, body.filesExpected, now, code);
  const r = body.reporterKey;
  const memberFps = JSON.stringify(body.keys.filter(k => k.kind === 'member').map(k => k.fingerprint));
  const written = 'EXISTS (SELECT 1 FROM tip_cases WHERE id = ? AND code = ?)';
  const statements = [
    db.prepare(`INSERT INTO tip_cases (id, code, received_at, channel, category, relationship, status, report_ct, report_iv, files_expected,
        logged_by_member_id)
      SELECT ?, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ? WHERE ${SAME_RECIPIENTS}`)
      .bind(body.caseId, code, receivedAt, channel, body.category, body.relationship, body.report.ct, body.report.iv, body.filesExpected, loggedBy,
        memberFps, memberFps),
    ...body.keys.map(k => db.prepare(`INSERT INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub)
      SELECT ?, ?, ?, ?, ? WHERE ${written}`).bind(body.caseId, k.fingerprint, k.kind, `${k.iv}.${k.ct}`, k.ephPub, body.caseId, code)),
    ...(r ? [db.prepare(`INSERT INTO tip_reporter_keys (case_id, wrapped_priv, wrap_salt, auth_salt, auth_hash) SELECT ?, ?, ?, ?, ? WHERE ${written}`)
      .bind(body.caseId, `${r.wrappedPriv.iv}.${r.wrappedPriv.ct}`, r.wrappedPriv.salt, r.authSalt, await sha256Hex(r.authToken), body.caseId, code)] : []),
    ...tokenStatements,
    ...(loggedBy ? [db.prepare(`INSERT INTO tip_events (case_id, member_id, kind, at, detail) SELECT ?, ?, 'logged', ?, ? WHERE ${written}`)
      .bind(body.caseId, loggedBy, receivedAt, channel, body.caseId, code)] : []),
  ];
  let results: D1Result[];
  try {
    results = await db.batch(statements);
  } catch (err) {
    // Two posts racing with the same caseId: the loser hits the primary key.
    if (/UNIQUE constraint failed: tip_cases\.id\b/.test(String(err))) return null;
    throw err;
  }
  if (!results[0].meta.changes) return 'stale' as const;
  return { code, receivedAt, uploads };
}

export async function submitReport(c: C) {
  const e = env(c);
  if (await limited(c)) return c.json({ error: 'rate-limited' }, 429);
  const raw = await c.req.text();
  if (raw.length > MAX_BODY_BYTES) return c.json({ error: 'too-large' }, 413);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return c.json({ error: 'invalid-body' }, 400); }
  const body = parseReport(parsed);
  if (!body) return c.json({ error: 'invalid-body' }, 400);
  // Turnstile without remoteip (spec 7).
  if (!body.turnstile || !(await verifyTurnstile(e.TURNSTILE_SECRET, body.turnstile))) return c.json({ error: 'turnstile-failed' }, 400);
  const covered = await keysCoverRecipients(e, body);
  if (covered === null) return c.json({ error: 'not-configured' }, 503);
  if (covered === 'no-recipients') return c.json({ error: 'no-recipients' }, 503);
  if (!covered) return c.json({ error: 'recipients-stale' }, 400);
  const stored = await storeReport(e, body, body.channel, null);
  if (!stored) return c.json({ error: 'case-exists' }, 409);
  if (stored === 'stale') return c.json({ error: 'recipients-stale' }, 400);
  // Alerts never break intake: run after the response, failures swallowed.
  await inBackground(c, alertNewReport(e, stored.code, stored.receivedAt, body.channel));
  return c.json({ code: stored.code, caseId: body.caseId, uploads: stored.uploads }, 201);
}

// 10 MB per report and per reply (message_id NULL = the original report); 50 MB per case in all.
const filesTotals = (e: Env, caseId: string, messageId: string | null) =>
  e.TIP_DB.prepare(`SELECT COALESCE(SUM(CASE WHEN message_id IS ? THEN size END), 0) AS message, COALESCE(SUM(size), 0) AS kase
    FROM tip_files WHERE case_id = ?`).bind(messageId, caseId).first<{ message: number; kase: number }>().then(r => r!);

/** Which cap a file of `size` would break, if any. */
async function overCap(e: Env, caseId: string, messageId: string | null, size: number): Promise<string | null> {
  const t = await filesTotals(e, caseId, messageId);
  if (size > MAX_FILES_BYTES || t.message + size > MAX_FILES_BYTES) return 'too-large';
  if (t.kase + size > MAX_CASE_FILES_BYTES) return 'case-storage-full';
  return null;
}

export async function uploadFile(c: C) {
  const e = env(c);
  if (await limited(c)) return c.json({ error: 'rate-limited' }, 429);
  const caseId = c.req.param('caseId') ?? '';
  const slot = Number(c.req.param('slot'));
  const token = c.req.header('x-upload-token');
  const fileIv = c.req.header('x-iv');
  if (!b64(token, 64) || !iv(fileIv) || !Number.isInteger(slot)) return c.json({ error: 'invalid-body' }, 400);

  const tokenHash = await sha256Hex(token);
  const now = new Date().toISOString();
  // A disposed case takes no files, even with a live token.
  const valid = await e.TIP_DB.prepare(`SELECT t.message_id FROM tip_upload_tokens t JOIN tip_cases c ON c.id = t.case_id
    WHERE t.token_hash = ? AND t.case_id = ? AND t.slot = ? AND t.used_at IS NULL AND t.expires_at > ? AND c.disposed_at IS NULL`)
    .bind(tokenHash, caseId, slot, now).first<{ message_id: string | null }>();
  if (!valid) return c.json({ error: 'upload-token-invalid' }, 403);

  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length === 0) return c.json({ error: 'invalid-body' }, 400);
  const over = await overCap(e, caseId, valid.message_id, bytes.length);
  if (over) return c.json({ error: over }, 413);
  const claimed = await e.TIP_DB.prepare('UPDATE tip_upload_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING slot')
    .bind(now, tokenHash, now).first();
  if (!claimed) return c.json({ error: 'upload-token-invalid' }, 403);

  // Random object key: never the case code or id.
  const r2Key = randomB64(24);
  await e.TIP_FILES.put(r2Key, bytes);
  // Both size caps are re-checked inside the insert so parallel uploads cannot pass them together.
  let inserted: D1Result;
  try {
    inserted = await e.TIP_DB.prepare(`INSERT INTO tip_files (id, case_id, message_id, r2_key, size, iv, created_at)
    SELECT ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT COALESCE(SUM(size), 0) FROM tip_files WHERE case_id = ? AND message_id IS ?) + ? <= ?
      AND (SELECT COALESCE(SUM(size), 0) FROM tip_files WHERE case_id = ?) + ? <= ?
      AND EXISTS (SELECT 1 FROM tip_cases WHERE id = ? AND disposed_at IS NULL)`)
    .bind(crypto.randomUUID(), caseId, valid.message_id, r2Key, bytes.length, fileIv, now,
      caseId, valid.message_id, bytes.length, MAX_FILES_BYTES, caseId, bytes.length, MAX_CASE_FILES_BYTES, caseId).run();
  } catch (err) {
    await e.TIP_FILES.delete(r2Key);
    throw err;
  }
  if (!inserted.meta.changes) {
    await e.TIP_FILES.delete(r2Key);
    // Disposed while uploading: the case no longer takes files.
    if (!(await e.TIP_DB.prepare('SELECT 1 FROM tip_cases WHERE id = ? AND disposed_at IS NULL').bind(caseId).first())) {
      return c.json({ error: 'not-found' }, 404);
    }
    return c.json({ error: (await overCap(e, caseId, valid.message_id, bytes.length)) ?? 'too-large' }, 413);
  }
  return c.json({ ok: true });
}
