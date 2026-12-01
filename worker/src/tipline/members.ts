// Committee key holders (spec 4.3-4.6): invites, enrolment, sign-in, activation, deactivation.
// The server never sees a key passphrase or a content key: it stores the passphrase-wrapped private
// key and the content keys the activating member's browser re-sealed to the new key.
// Never log a body, a header or the client address in this file.
import type { Context } from 'hono';
import type { TiplineEnv } from './env';
import { alertKeyChange } from './alerts';
import { hashPassword, signMemberSession, verifyPassword, type MC } from './auth';
import { b64, fingerprintOf, inBackground, iv, limited, salt, sha256Hex, shape, validKey } from './intake';

type Env = TiplineEnv & { TIP_DB: D1Database; TIP_FILES: R2Bucket };
type C = Context<{ Bindings: TiplineEnv }>;
type MemberRow = {
  id: string; username: string; display_name: string; display_role: string; role: 'ethics' | 'audit'; status: string;
  fingerprint: string | null; pub_key: string | null; wrapped_priv: string | null; priv_salt: string | null;
  password_hash: string | null; password_salt: string | null; activated_by: string | null; activated_at: string | null;
  deactivated_at: string | null;
};

const INVITE_TTL_MS = 7 * 24 * 3600_000;
const USERNAME = /^[A-Za-z0-9._-]{3,40}$/;
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const FINGERPRINT = /^[0-9A-F]{4}( [0-9A-F]{4}){3}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Unknown usernames still pay for one PBKDF2 run, so timing does not reveal who is enrolled.
const DUMMY = { hash: '0'.repeat(64), salt: '0'.repeat(32) };

const env = (c: C) => c.env as Env;
const text = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/\p{Cc}/u.test(v);
const randomB64 = (n: number) =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const label = (m: { display_role: string; fingerprint: string | null }) => `${m.display_role}, key ${m.fingerprint}`;
const event = (db: D1Database, kind: 'enroll' | 'activate' | 'deactivate', memberId: string | null, detail: string, at: string) =>
  db.prepare('INSERT INTO tip_events (case_id, member_id, kind, at, detail) VALUES (NULL, ?, ?, ?, ?)').bind(memberId, kind, at, detail);

async function readJson(c: { req: { json(): Promise<unknown> } }): Promise<unknown> {
  try { return await c.req.json(); } catch { return null; }
}

type EnrolIn = {
  inviteToken: string; username: string; password: string; pub: string; fingerprint: string;
  wrappedPriv: { salt: string; iv: string; ct: string }; displayName: string; alertEmail?: string;
};

function parseEnrol(b: unknown): EnrolIn | null {
  const keys = ['inviteToken', 'username', 'password', 'pub', 'fingerprint', 'wrappedPriv', 'displayName'];
  if (!shape(b, b && typeof b === 'object' && Object.hasOwn(b, 'alertEmail') ? [...keys, 'alertEmail'] : keys)) return null;
  if (!b64(b.inviteToken, 128) || typeof b.username !== 'string' || !USERNAME.test(b.username)) return null;
  if (typeof b.password !== 'string' || b.password.length < 12 || b.password.length > 256) return null;
  if (!b64(b.pub, 128) || typeof b.fingerprint !== 'string' || !FINGERPRINT.test(b.fingerprint)) return null;
  const w = b.wrappedPriv;
  if (!shape(w, ['salt', 'iv', 'ct']) || !salt(w.salt) || !iv(w.iv) || !b64(w.ct, 512)) return null;
  if (!text(b.displayName, 80)) return null;
  if (b.alertEmail !== undefined && !(typeof b.alertEmail === 'string' && b.alertEmail.length <= 254 && EMAIL.test(b.alertEmail))) return null;
  return b as unknown as EnrolIn;
}

/** POST /auth/enroll: invite token + new key. Pending until another member activates it,
 *  except the one-time bootstrap invite for the first Chair (only while no Ethics key is active). */
export async function enroll(c: C) {
  const e = env(c);
  const body = parseEnrol(await readJson(c));
  if (!body || !(await validKey(body.pub))) return c.json({ error: 'invalid-body' }, 400);
  const fingerprint = await fingerprintOf(body.pub);
  if (fingerprint !== body.fingerprint) return c.json({ error: 'fingerprint-mismatch' }, 400);

  const now = new Date().toISOString();
  const invite = await e.TIP_DB.prepare('SELECT * FROM tip_invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
    .bind(await sha256Hex(body.inviteToken), now)
    .first<{ id: string; role: 'ethics' | 'audit'; display_role: string | null; activate_on_enroll: number }>();
  if (!invite) return c.json({ error: 'invite-invalid' }, 400);
  if (await e.TIP_DB.prepare('SELECT 1 FROM tip_members WHERE fingerprint = ?').bind(fingerprint).first()) {
    return c.json({ error: 'key-in-use' }, 409);
  }
  const old = await e.TIP_DB.prepare("SELECT * FROM tip_members WHERE lower(username) = lower(?) AND status <> 'inactive'")
    .bind(body.username).first<MemberRow>();
  const otherEthics = await e.TIP_DB.prepare(
    "SELECT COUNT(*) AS n FROM tip_members WHERE role = 'ethics' AND status = 'active' AND lower(username) <> lower(?)",
  ).bind(body.username).first<number>('n');
  const activate = invite.activate_on_enroll === 1 && invite.role === 'ethics' && otherEthics === 0;
  const pw = await hashPassword(body.password);

  // Claim the invite atomically; checks above refuse bad bodies without burning it.
  const claimed = await e.TIP_DB.prepare('UPDATE tip_invites SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?')
    .bind(now, invite.id, now).run();
  if (!claimed.meta.changes) return c.json({ error: 'invite-invalid' }, 400);

  const id = crypto.randomUUID();
  const status = activate ? 'active' : 'pending';
  const displayRole = invite.display_role ?? (invite.role === 'ethics' ? 'Ethics Committee Member' : 'Audit Committee Member');
  const db = e.TIP_DB;
  const statements: D1PreparedStatement[] = [];
  if (old) {
    // Re-enrolment: the old key row stays for the history, inactive and with no content keys.
    statements.push(
      db.prepare("UPDATE tip_members SET status = 'inactive', deactivated_at = ? WHERE id = ?").bind(now, old.id),
      db.prepare("DELETE FROM tip_case_keys WHERE recipient_kind = 'member' AND recipient_fingerprint = ?").bind(old.fingerprint),
      event(db, 'deactivate', id, `${old.id} ${old.fingerprint}`, now),
    );
  }
  statements.push(
    db.prepare(`INSERT INTO tip_members (id, username, display_name, display_role, alert_email, role, password_hash, password_salt,
      pub_key, fingerprint, wrapped_priv, priv_salt, status, activated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, body.username, body.displayName.trim(), displayRole, body.alertEmail ?? null, invite.role, pw.hash, pw.salt,
        body.pub, fingerprint, `${body.wrappedPriv.iv}.${body.wrappedPriv.ct}`, body.wrappedPriv.salt, status, activate ? now : null),
    event(db, 'enroll', id, `${id} ${fingerprint}`, now),
  );
  if (activate) statements.push(event(db, 'activate', null, `${id} ${fingerprint} bootstrap`, now));
  try {
    await db.batch(statements);
  } catch (err) {
    // Two enrolments racing for one username: the partial unique index refuses the second.
    if (/UNIQUE constraint failed/.test(String(err))) return c.json({ error: 'username-taken' }, 409);
    throw err;
  }
  if (old?.status === 'active') {
    await inBackground(c, alertKeyChange(e, 'deactivated', { role: old.display_role, fingerprint: old.fingerprint! }, 're-enrolment of the same username'));
  }
  if (activate) await inBackground(c, alertKeyChange(e, 'activated', { role: displayRole, fingerprint }, 'the bootstrap invite'));
  return c.json({ status });
}

/** POST /auth/login: one generic 401 for any failure. Pending members sign in but see no cases. */
export async function login(c: C) {
  const e = env(c);
  if (await limited(c, 'tiplogin')) return c.json({ error: 'rate-limited' }, 429);
  if (!e.TIPLINE_SESSION_SECRET) return c.json({ error: 'not-configured' }, 503);
  const b = await readJson(c);
  if (!shape(b, ['username', 'password']) || !text(b.username, 64) || typeof b.password !== 'string' || b.password.length > 256) {
    return c.json({ error: 'invalid-credentials' }, 401);
  }
  const row = await e.TIP_DB.prepare(
    "SELECT * FROM tip_members WHERE lower(username) = lower(?) AND status IN ('pending', 'active') AND password_hash IS NOT NULL",
  ).bind(b.username.trim()).first<MemberRow>();
  const ok = await verifyPassword(b.password, row?.password_hash ?? DUMMY.hash, row?.password_salt ?? DUMMY.salt);
  if (!row || !ok) return c.json({ error: 'invalid-credentials' }, 401);
  const [wIv, wCt] = (row.wrapped_priv ?? '.').split('.');
  return c.json({
    token: await signMemberSession(row.id, Date.now(), e.TIPLINE_SESSION_SECRET),
    member: { id: row.id, role: row.role, displayRole: row.display_role, status: row.status, fingerprint: row.fingerprint },
    wrappedPriv: { salt: row.priv_salt, iv: wIv, ct: wCt },
  });
}

/** POST /invites (active Ethics only): the token is shown once; only its hash is stored. */
export async function createInvite(c: MC) {
  const b = await readJson(c);
  if (!shape(b, ['role', 'displayRole']) || (b.role !== 'ethics' && b.role !== 'audit') || !text(b.displayRole, 60)) {
    return c.json({ error: 'invalid-body' }, 400);
  }
  const token = randomB64(32);
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
  await c.env.TIP_DB!.prepare(`INSERT INTO tip_invites (id, token_hash, role, display_role, activate_on_enroll, expires_at)
    VALUES (?, ?, ?, ?, 0, ?)`).bind(crypto.randomUUID(), await sha256Hex(token), b.role, b.displayRole.trim(), expiresAt).run();
  return c.json({ inviteUrl: `${c.env.SITE_URL.replace(/\/+$/, '')}/ethics/enroll/#${token}` });
}

/** GET /members (active members): public data only, for fingerprint checks and re-sealing. */
export async function listMembers(c: MC) {
  const { results } = await c.env.TIP_DB!.prepare('SELECT * FROM tip_members ORDER BY status, display_name').all<MemberRow>();
  return c.json({
    members: results.map(m => ({
      id: m.id, username: m.username, displayName: m.display_name, displayRole: m.display_role, role: m.role, status: m.status,
      fingerprint: m.fingerprint, pub: m.pub_key, activatedBy: m.activated_by, activatedAt: m.activated_at, deactivatedAt: m.deactivated_at,
    })),
  });
}

const getMember = (db: D1Database, id: string) => db.prepare('SELECT * FROM tip_members WHERE id = ?').bind(id).first<MemberRow>();

type KeyIn = { caseId: string; wrapped: { fingerprint: string; ephPub: string; iv: string; ct: string } };

function parseKeys(b: unknown): KeyIn[] | null {
  if (!shape(b, ['keys']) || !Array.isArray(b.keys) || b.keys.length > 5000) return null;
  for (const k of b.keys) {
    if (!shape(k, ['caseId', 'wrapped']) || typeof k.caseId !== 'string' || !UUID.test(k.caseId)) return null;
    const w = k.wrapped as Record<string, unknown>;
    const hasKind = !!w && typeof w === 'object' && Object.hasOwn(w, 'kind');
    if (!shape(w, hasKind ? ['fingerprint', 'ephPub', 'iv', 'ct', 'kind'] : ['fingerprint', 'ephPub', 'iv', 'ct'])) return null;
    if (hasKind && w.kind !== 'member') return null;
    if (typeof w.fingerprint !== 'string' || !b64(w.ephPub, 128) || !iv(w.iv) || !b64(w.ct, 128)) return null;
  }
  return b.keys as KeyIn[];
}

/** POST /members/:id/activate (active Ethics, not self). An Ethics target must arrive with its content
 *  key re-sealed for every case that is not disposed; an Audit target takes none (per-case grants). */
export async function activate(c: MC) {
  const db = c.env.TIP_DB!;
  const actor = c.var.member;
  const targetId = c.req.param('id') ?? '';
  if (targetId === actor.id) return c.json({ error: 'not-self' }, 403);
  const keys = parseKeys(await readJson(c));
  if (!keys) return c.json({ error: 'invalid-body' }, 400);
  const target = await getMember(db, targetId);
  if (!target) return c.json({ error: 'not-found' }, 404);
  if (target.status !== 'pending' || !target.fingerprint) return c.json({ error: 'not-pending' }, 409);
  const fp = target.fingerprint;

  if (target.role === 'audit') {
    if (keys.length) return c.json({ error: 'audit-takes-no-keys' }, 400);
  } else {
    const { results } = await db.prepare('SELECT id FROM tip_cases WHERE disposed_at IS NULL').all<{ id: string }>();
    const open = new Set(results.map(r => r.id));
    const seen = new Set<string>();
    for (const k of keys) {
      if (k.wrapped.fingerprint !== fp || !open.has(k.caseId) || seen.has(k.caseId)) return c.json({ error: 'incomplete-rekey' }, 409);
      seen.add(k.caseId);
    }
    if (seen.size !== open.size) return c.json({ error: 'incomplete-rekey' }, 409);
  }

  const now = new Date().toISOString();
  // One transaction. The status change re-checks, inside the batch, that every open case now holds a key
  // for the target and that the actor is still an active Ethics member (a case may arrive meanwhile).
  const coverage = target.role === 'ethics'
    ? `AND NOT EXISTS (SELECT 1 FROM tip_cases tc WHERE tc.disposed_at IS NULL AND NOT EXISTS (
         SELECT 1 FROM tip_case_keys k WHERE k.case_id = tc.id AND k.recipient_fingerprint = ?1))`
    : 'AND ?1 IS NOT NULL';
  const statements = [
    ...keys.map(k => db.prepare(`INSERT OR REPLACE INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub)
      SELECT ?, ?, 'member', ?, ? WHERE EXISTS (SELECT 1 FROM tip_cases WHERE id = ? AND disposed_at IS NULL)`)
      .bind(k.caseId, fp, `${k.wrapped.iv}.${k.wrapped.ct}`, k.wrapped.ephPub, k.caseId)),
    db.prepare(`UPDATE tip_members SET status = 'active', activated_by = ?2, activated_at = ?3
      WHERE id = ?4 AND status = 'pending'
        AND EXISTS (SELECT 1 FROM tip_members a WHERE a.id = ?2 AND a.status = 'active' AND a.role = 'ethics') ${coverage}`)
      .bind(fp, actor.id, now, targetId),
    db.prepare(`INSERT INTO tip_events (case_id, member_id, kind, at, detail) SELECT NULL, ?, 'activate', ?, ?
      WHERE EXISTS (SELECT 1 FROM tip_members WHERE id = ? AND status = 'active' AND activated_by = ? AND activated_at = ?)`)
      .bind(actor.id, now, `${targetId} ${fp}`, targetId, actor.id, now),
  ];
  const results = await db.batch(statements);
  if (!results[keys.length].meta.changes) {
    await db.prepare(`DELETE FROM tip_case_keys WHERE recipient_fingerprint = ? AND recipient_kind = 'member'
      AND EXISTS (SELECT 1 FROM tip_members WHERE fingerprint = ? AND status = 'pending')`).bind(fp, fp).run();
    return c.json({ error: 'incomplete-rekey' }, 409);
  }
  const me = await getMember(db, actor.id);
  await inBackground(c, alertKeyChange(c.env as Env, 'activated', { role: target.display_role, fingerprint: fp }, label(me!)));
  return c.json({ status: 'active' });
}

/** POST /members/:id/deactivate (active Ethics): the key loses every content key it held. */
export async function deactivate(c: MC) {
  const db = c.env.TIP_DB!;
  const actor = c.var.member;
  const target = await getMember(db, c.req.param('id') ?? '');
  if (!target) return c.json({ error: 'not-found' }, 404);
  if (target.status === 'inactive') return c.json({ error: 'already-inactive' }, 409);
  if (target.role === 'ethics' && target.status === 'active') {
    const n = await db.prepare("SELECT COUNT(*) AS n FROM tip_members WHERE role = 'ethics' AND status = 'active'").first<number>('n');
    // Without an active Ethics key only the vault ceremony could recover the cases.
    if (n === 1) return c.json({ error: 'last-key-holder' }, 409);
  }
  const now = new Date().toISOString();
  await db.batch([
    db.prepare("UPDATE tip_members SET status = 'inactive', deactivated_at = ? WHERE id = ?").bind(now, target.id),
    db.prepare("DELETE FROM tip_case_keys WHERE recipient_kind = 'member' AND recipient_fingerprint = ?").bind(target.fingerprint),
    event(db, 'deactivate', actor.id, `${target.id} ${target.fingerprint}`, now),
  ]);
  const me = await getMember(db, actor.id);
  await inBackground(c, alertKeyChange(c.env as Env, 'deactivated', { role: target.display_role, fingerprint: target.fingerprint ?? 'none' }, label(me!)));
  return c.json({ status: 'inactive' });
}
