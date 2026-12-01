// Committee key holders (spec 4.3-4.6): invites, enrollment, sign-in, activation, deactivation.
// The server never sees a key passphrase or a content key: it stores the passphrase-wrapped private
// key and the content keys the activating member's browser re-sealed to the new key.
// Never log a body, a header or the client address in this file.
import type { Context } from 'hono';
import type { TiplineEnv } from './env';
import { alertKeyChange } from './alerts';
import { hashPassword, secretOk, signMemberSession, verifyPassword, type MC } from './auth';
import { blockedSql } from './cases';
import { b64, fingerprintOf, inBackground, iv, limited, salt, sha256Hex, shape, validKey } from './intake';

type Env = TiplineEnv & { TIP_DB: D1Database; TIP_FILES: R2Bucket };
type C = Context<{ Bindings: TiplineEnv }>;
type MemberRow = {
  id: string; username: string; display_name: string; display_role: string; role: 'ethics' | 'audit'; status: string;
  fingerprint: string | null; pub_key: string | null; wrapped_priv: string | null; priv_salt: string | null;
  password_hash: string | null; password_salt: string | null; activated_by: string | null; activated_at: string | null;
  deactivated_at: string | null; replaces_member_id: string | null; invited_by: string | null;
};
type InviteRow = {
  id: string; role: 'ethics' | 'audit'; display_role: string | null; username: string; replaces_member_id: string | null;
  activate_on_enroll: number; issued_by: string | null;
};

const INVITE_TTL_MS = 7 * 24 * 3600_000;
const USERNAME = /^[A-Za-z0-9._-]{3,40}$/;
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const FINGERPRINT = /^[0-9A-F]{4}( [0-9A-F]{4}){3}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Unknown usernames still pay for one PBKDF2 run, so timing does not reveal who is enrollled.
const DUMMY = { hash: '0'.repeat(64), salt: '0'.repeat(32) };

const env = (c: C) => c.env as Env;
const text = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/\p{Cc}/u.test(v);
const randomB64 = (n: number) =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const label = (m: { display_role: string; fingerprint: string | null }) => `${m.display_role}, key ${m.fingerprint}`;
const event = (db: D1Database, kind: 'invite' | 'enroll' | 'activate', memberId: string | null, detail: string, at: string) =>
  db.prepare('INSERT INTO tip_events (case_id, member_id, kind, at, detail) VALUES (NULL, ?, ?, ?, ?)').bind(memberId, kind, at, detail);
const liveByUsername = (db: D1Database, username: string) =>
  db.prepare("SELECT * FROM tip_members WHERE lower(username) = lower(?) AND status <> 'inactive'").bind(username).all<MemberRow>().then(r => r.results);
const getMember = (db: D1Database, id: string) => db.prepare('SELECT * FROM tip_members WHERE id = ?').bind(id).first<MemberRow>();

async function readJson(c: { req: { json(): Promise<unknown> } }): Promise<unknown> {
  try { return await c.req.json(); } catch { return null; }
}

/** A key that is the vault key, or already a member key or any case recipient, is refused. */
async function keyInUse(e: Env, fingerprint: string): Promise<boolean> {
  if (await validKey(e.TIPLINE_VAULT_PUB) && (await fingerprintOf(e.TIPLINE_VAULT_PUB!)) === fingerprint) return true;
  return !!(await e.TIP_DB.prepare(
    'SELECT 1 FROM tip_members WHERE fingerprint = ?1 UNION ALL SELECT 1 FROM tip_case_keys WHERE recipient_fingerprint = ?1 LIMIT 1',
  ).bind(fingerprint).first());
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

/** POST /auth/enroll: invite token + new key, always for the invite's username. Pending until another
 *  member activates it, except the one-time bootstrap invite while no Ethics key is active at all.
 *  Re-enrollment never touches the old key here; activation retires it (activate below). */
export async function enroll(c: C) {
  const e = env(c);
  if (await limited(c, 'tipenroll')) return c.json({ error: 'rate-limited' }, 429);
  const body = parseEnrol(await readJson(c));
  if (!body || !(await validKey(body.pub))) return c.json({ error: 'invalid-body' }, 400);
  const fingerprint = await fingerprintOf(body.pub);
  if (fingerprint !== body.fingerprint) return c.json({ error: 'fingerprint-mismatch' }, 400);

  const now = new Date().toISOString();
  const invite = await e.TIP_DB.prepare('SELECT * FROM tip_invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
    .bind(await sha256Hex(body.inviteToken), now).first<InviteRow>();
  if (!invite) return c.json({ error: 'invite-invalid' }, 400);
  if (body.username.toLowerCase() !== invite.username) return c.json({ error: 'invite-mismatch' }, 409);
  if (await keyInUse(e, fingerprint)) return c.json({ error: 'key-in-use' }, 409);
  // Only the member a re-enrollment invite names may hold the username alongside the new key.
  const live = await liveByUsername(e.TIP_DB, invite.username);
  if (live.some(m => m.id !== invite.replaces_member_id)) return c.json({ error: 'username-taken' }, 409);
  const activeEthics = await e.TIP_DB.prepare("SELECT COUNT(*) AS n FROM tip_members WHERE role = 'ethics' AND status = 'active'").first<number>('n');
  const activate = invite.activate_on_enroll === 1 && invite.role === 'ethics' && activeEthics === 0;
  const pw = await hashPassword(body.password);

  // Claim the invite atomically; checks above refuse bad bodies without burning it.
  const claimed = await e.TIP_DB.prepare('UPDATE tip_invites SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?')
    .bind(now, invite.id, now).run();
  if (!claimed.meta.changes) return c.json({ error: 'invite-invalid' }, 400);

  const id = crypto.randomUUID();
  const status = activate ? 'active' : 'pending';
  const displayRole = invite.display_role ?? (invite.role === 'ethics' ? 'Ethics Committee Member' : 'Audit Committee Member');
  const db = e.TIP_DB;
  const statements = [
    db.prepare(`INSERT INTO tip_members (id, username, display_name, display_role, alert_email, role, password_hash, password_salt,
      pub_key, fingerprint, wrapped_priv, priv_salt, status, activated_at, replaces_member_id, invited_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, invite.username, body.displayName.trim(), displayRole, body.alertEmail ?? null, invite.role, pw.hash, pw.salt,
        body.pub, fingerprint, `${body.wrappedPriv.iv}.${body.wrappedPriv.ct}`, body.wrappedPriv.salt, status, activate ? now : null,
        invite.replaces_member_id, invite.issued_by),
    event(db, 'enroll', id, `${id} ${fingerprint}`, now),
  ];
  if (activate) statements.push(event(db, 'activate', null, `${id} ${fingerprint} bootstrap`, now));
  try {
    await db.batch(statements);
  } catch (err) {
    // Racing enrollments: the fingerprint column or a username index refuses the second.
    if (/UNIQUE constraint failed/.test(String(err))) {
      return c.json({ error: /fingerprint/.test(String(err)) ? 'key-in-use' : 'username-taken' }, 409);
    }
    throw err;
  }
  if (activate) await inBackground(c, alertKeyChange(e, 'activated', { role: displayRole, fingerprint }, 'the bootstrap invite'));
  return c.json({ status });
}

/** POST /auth/login: one generic 401 for any failure. Pending members sign in but see no cases.
 *  While a re-enrollment waits, the username has two rows; the new (pending) one is tried first. */
export async function login(c: C) {
  const e = env(c);
  if (await limited(c, 'tiplogin')) return c.json({ error: 'rate-limited' }, 429);
  if (!secretOk(e.TIPLINE_SESSION_SECRET)) return c.json({ error: 'not-configured' }, 503);
  const b = await readJson(c);
  if (!shape(b, ['username', 'password']) || !text(b.username, 64) || typeof b.password !== 'string' || b.password.length > 256) {
    return c.json({ error: 'invalid-credentials' }, 401);
  }
  const { results } = await e.TIP_DB.prepare(`SELECT * FROM tip_members WHERE lower(username) = lower(?)
    AND status IN ('pending', 'active') AND password_hash IS NOT NULL ORDER BY status = 'pending' DESC`).bind(b.username.trim()).all<MemberRow>();
  let row: MemberRow | undefined;
  for (const r of results) {
    if (await verifyPassword(b.password, r.password_hash!, r.password_salt!)) { row = r; break; }
  }
  if (!results.length) await verifyPassword(b.password, DUMMY.hash, DUMMY.salt);
  if (!row) return c.json({ error: 'invalid-credentials' }, 401);
  const [wIv, wCt] = (row.wrapped_priv ?? '.').split('.');
  return c.json({
    token: await signMemberSession(row.id, Date.now(), e.TIPLINE_SESSION_SECRET!),
    member: { id: row.id, role: row.role, displayRole: row.display_role, status: row.status, fingerprint: row.fingerprint },
    wrappedPriv: { salt: row.priv_salt, iv: wIv, ct: wCt },
  });
}

/** POST /invites (active Ethics only): bound to one username; the token is shown once, only its hash is
 *  stored. `replacesMemberId` (re-enrollment) must name that username's live member of the same role. */
export async function createInvite(c: MC) {
  const db = c.env.TIP_DB!;
  const b = await readJson(c);
  const keys = ['role', 'displayRole', 'username'];
  if (!shape(b, b && typeof b === 'object' && Object.hasOwn(b, 'replacesMemberId') ? [...keys, 'replacesMemberId'] : keys)) {
    return c.json({ error: 'invalid-body' }, 400);
  }
  if ((b.role !== 'ethics' && b.role !== 'audit') || !text(b.displayRole, 60) || typeof b.username !== 'string' || !USERNAME.test(b.username)) {
    return c.json({ error: 'invalid-body' }, 400);
  }
  const replaces = b.replacesMemberId;
  if (replaces !== undefined && typeof replaces !== 'string') return c.json({ error: 'invalid-body' }, 400);
  const username = b.username.toLowerCase();
  const live = await liveByUsername(db, username);
  if (replaces === undefined) {
    if (live.length) return c.json({ error: 'username-taken' }, 409);
  } else if (live.length !== 1 || live[0].id !== replaces || live[0].role !== b.role) {
    return c.json({ error: 'invite-mismatch' }, 409);
  }
  const token = randomB64(32);
  const now = new Date();
  await db.batch([
    db.prepare(`INSERT INTO tip_invites (id, token_hash, role, display_role, username, replaces_member_id, activate_on_enroll, issued_by,
      expires_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`).bind(crypto.randomUUID(), await sha256Hex(token), b.role, b.displayRole.trim(), username,
      replaces ?? null, c.var.member.id, new Date(now.getTime() + INVITE_TTL_MS).toISOString()),
    event(db, 'invite', c.var.member.id, `${b.role} ${username}`, now.toISOString()),
  ]);
  return c.json({ inviteUrl: `${c.env.SITE_URL.replace(/\/+$/, '')}/ethics/enroll/#${token}` });
}

/** GET /members (active members): public data only, for fingerprint checks and re-sealing. */
export async function listMembers(c: MC) {
  const { results } = await c.env.TIP_DB!.prepare('SELECT * FROM tip_members ORDER BY status, display_name').all<MemberRow>();
  return c.json({
    members: results.map(m => ({
      id: m.id, displayName: m.display_name, displayRole: m.display_role, role: m.role, status: m.status,
      fingerprint: m.fingerprint, pub: m.pub_key, activatedBy: m.activated_by,
      // The activating browser leaves out cases the replaced key is blocked from (activate below).
      replacesMemberId: m.replaces_member_id,
    })),
  });
}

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

/** POST /members/:id/activate (active Ethics, not self, not one's own replacement, not a key from an invite the
 *  same person issued: two-person rule, so one member can never add a key alone). An Ethics target must
 *  arrive with its content key re-sealed for every case that is not disposed; an Audit target takes none.
 *  A re-enrollment target retires the key it replaces in the same batch. */
export async function activate(c: MC) {
  const db = c.env.TIP_DB!;
  const actor = (await getMember(db, c.var.member.id))!;
  const targetId = c.req.param('id') ?? '';
  const target = await getMember(db, targetId);
  if (targetId === actor.id || (target && target.username.toLowerCase() === actor.username.toLowerCase())) {
    return c.json({ error: 'not-self' }, 403);
  }
  // The issuer is compared as a person (username), so a re-enrollled issuer is still refused.
  const issuer = target?.invited_by ? await getMember(db, target.invited_by) : null;
  if (issuer && issuer.username.toLowerCase() === actor.username.toLowerCase()) return c.json({ error: 'issuer-cannot-activate' }, 403);
  const keys = parseKeys(await readJson(c));
  if (!keys) return c.json({ error: 'invalid-body' }, 400);
  if (!target) return c.json({ error: 'not-found' }, 404);
  if (target.status !== 'pending' || !target.fingerprint) return c.json({ error: 'not-pending' }, 409);
  const fp = target.fingerprint;
  // Blocks follow the person: no content key for a case the new key, or the key it replaces, is blocked from
  // (the old key's effective blocks are copied to the new key below).
  const replaced = target.replaces_member_id;
  const notBlocked = ` AND NOT ${blockedSql('tc.id', '?')}${replaced ? ` AND NOT ${blockedSql('tc.id', '?')}` : ''}`;
  const notBlockedArgs = replaced ? [targetId, replaced] : [targetId];

  if (target.role === 'audit') {
    if (keys.length) return c.json({ error: 'audit-takes-no-keys' }, 400);
  } else {
    const { results } = await db.prepare(`SELECT id FROM tip_cases tc WHERE disposed_at IS NULL${notBlocked}`)
      .bind(...notBlockedArgs).all<{ id: string }>();
    const open = new Set(results.map(r => r.id));
    const seen = new Set<string>();
    for (const k of keys) {
      if (k.wrapped.fingerprint !== fp || !open.has(k.caseId) || seen.has(k.caseId)) return c.json({ error: 'incomplete-rekey' }, 409);
      seen.add(k.caseId);
    }
    if (seen.size !== open.size) return c.json({ error: 'incomplete-rekey' }, 409);
  }

  const now = new Date().toISOString();
  // Re-checked inside the batch (one transaction): the target is still pending, the actor is still an
  // active Ethics member and, for an Ethics target, every open case it is not blocked from now holds a key for it.
  const ok = `EXISTS (SELECT 1 FROM tip_members t WHERE t.id = ? AND t.status = 'pending')
    AND EXISTS (SELECT 1 FROM tip_members a WHERE a.id = ? AND a.status = 'active' AND a.role = 'ethics')`
    + (target.role === 'ethics'
      ? ` AND NOT EXISTS (SELECT 1 FROM tip_cases tc WHERE tc.disposed_at IS NULL${notBlocked} AND NOT EXISTS (
          SELECT 1 FROM tip_case_keys k WHERE k.case_id = tc.id AND k.recipient_fingerprint = ?))`
      : '');
  const okArgs = target.role === 'ethics' ? [targetId, actor.id, ...notBlockedArgs, fp] : [targetId, actor.id];
  const retired = target.replaces_member_id ? await getMember(db, target.replaces_member_id) : null;
  const retire = retired && retired.status !== 'inactive' ? retired : null;

  const statements = keys.map(k => db.prepare(`INSERT INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub)
    SELECT ?, ?, 'member', ?, ? WHERE EXISTS (SELECT 1 FROM tip_cases tc WHERE tc.id = ? AND tc.disposed_at IS NULL${notBlocked})`)
    .bind(k.caseId, fp, `${k.wrapped.iv}.${k.wrapped.ct}`, k.wrapped.ephPub, k.caseId, ...notBlockedArgs));
  if (retire) {
    statements.push(
      db.prepare(`UPDATE tip_members SET status = 'inactive', deactivated_at = ? WHERE id = ? AND status <> 'inactive' AND ${ok}`)
        .bind(now, retire.id, ...okArgs),
      ...retireStatements(db, retire, actor.id, now),
    );
  }
  const activateAt = statements.length;
  statements.push(
    db.prepare(`UPDATE tip_members SET status = 'active', activated_by = ?, activated_at = ? WHERE id = ? AND ${ok}`)
      .bind(actor.id, now, targetId, ...okArgs),
    db.prepare(`INSERT INTO tip_events (case_id, member_id, kind, at, detail) SELECT NULL, ?, 'activate', ?, ?
      WHERE EXISTS (SELECT 1 FROM tip_members WHERE id = ? AND status = 'active' AND activated_by = ? AND activated_at = ?)`)
      .bind(actor.id, now, `${targetId} ${fp}`, targetId, actor.id, now),
  );
  if (replaced) {
    // Only if the activation happened: blocks on the old key now also hold the new one (an effective old block
    // overwrites the new key's row; a partial one only fills a missing row), and votes the old key cast stay
    // attributed to the person under the new id.
    const happened = "EXISTS (SELECT 1 FROM tip_members WHERE id = ? AND status = 'active' AND activated_by = ? AND activated_at = ?)";
    statements.push(
      db.prepare(`INSERT INTO tip_blocks (case_id, member_id, blocked_by_1, blocked_by_2, created_at)
        SELECT case_id, ?, blocked_by_1, blocked_by_2, created_at FROM tip_blocks WHERE member_id = ? AND ${happened}
        ON CONFLICT (case_id, member_id) DO UPDATE SET
          blocked_by_1 = excluded.blocked_by_1, blocked_by_2 = excluded.blocked_by_2, created_at = excluded.created_at
        WHERE excluded.blocked_by_1 IS NOT NULL AND excluded.blocked_by_2 IS NOT NULL AND excluded.blocked_by_1 <> excluded.blocked_by_2
          AND excluded.blocked_by_1 <> excluded.member_id AND excluded.blocked_by_2 <> excluded.member_id`)
        .bind(targetId, replaced, targetId, actor.id, now),
      db.prepare(`UPDATE tip_blocks SET blocked_by_1 = ? WHERE blocked_by_1 = ? AND ${happened}`).bind(targetId, replaced, targetId, actor.id, now),
      db.prepare(`UPDATE tip_blocks SET blocked_by_2 = ? WHERE blocked_by_2 = ? AND ${happened}`).bind(targetId, replaced, targetId, actor.id, now),
    );
  }
  let results: D1Result[];
  try {
    results = await db.batch(statements);
  } catch (err) {
    // A key row for this case and fingerprint already exists: nothing was written (one transaction).
    if (/UNIQUE constraint failed/.test(String(err))) return c.json({ error: 'key-in-use' }, 409);
    throw err;
  }
  if (!results[activateAt].meta.changes) {
    await db.prepare(`DELETE FROM tip_case_keys WHERE recipient_fingerprint = ? AND recipient_kind = 'member'
      AND EXISTS (SELECT 1 FROM tip_members WHERE fingerprint = ? AND status = 'pending')`).bind(fp, fp).run();
    return c.json({ error: 'incomplete-rekey' }, 409);
  }
  const by = label(actor);
  if (retire) await inBackground(c, alertKeyChange(c.env as Env, 'deactivated', { role: retire.display_role, fingerprint: retire.fingerprint ?? 'none' }, by));
  await inBackground(c, alertKeyChange(c.env as Env, 'activated', { role: target.display_role, fingerprint: fp }, by));
  return c.json({ status: 'active' });
}

/** After a conditional UPDATE to inactive at `now`: drop the member's content keys, revoke its live grants and log it,
 *  only if it happened. */
function retireStatements(db: D1Database, m: MemberRow, actorId: string, now: string) {
  const happened = "EXISTS (SELECT 1 FROM tip_members WHERE id = ? AND status = 'inactive' AND deactivated_at = ?)";
  return [
    db.prepare(`DELETE FROM tip_case_keys WHERE recipient_kind = 'member' AND recipient_fingerprint = ? AND ${happened}`)
      .bind(m.fingerprint, m.id, now),
    db.prepare(`UPDATE tip_grants SET revoked_by = ?, revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL AND ${happened}`)
      .bind(actorId, now, m.id, m.id, now),
    db.prepare(`INSERT INTO tip_events (case_id, member_id, kind, at, detail) SELECT NULL, ?, 'deactivate', ?, ? WHERE ${happened}`)
      .bind(actorId, now, `${m.id} ${m.fingerprint}`, m.id, now),
  ];
}

/** SQL: some case that is not disposed has no active Ethics member other than `leaving` who holds its key and is
 *  not blocked from it. */
const orphaned = (leaving: string) => `EXISTS (SELECT 1 FROM tip_cases tc WHERE tc.disposed_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM tip_members o JOIN tip_case_keys k ON k.case_id = tc.id AND k.recipient_kind = 'member' AND k.recipient_fingerprint = o.fingerprint
  WHERE o.role = 'ethics' AND o.status = 'active' AND o.id <> ${leaving} AND NOT ${blockedSql('tc.id', 'o.id')}))`;

/** POST /members/:id/deactivate (active Ethics): the key loses every content key it held. Guards run inside
 *  the UPDATE, so concurrent deactivations can never leave no active Ethics key, nor a case that is not disposed
 *  without an active Ethics member who holds its key and is not blocked from it (409 would-orphan-case). */
export async function deactivate(c: MC) {
  const db = c.env.TIP_DB!;
  const actorId = c.var.member.id;
  const target = await getMember(db, c.req.param('id') ?? '');
  if (!target) return c.json({ error: 'not-found' }, 404);
  if (target.status === 'inactive') return c.json({ error: 'already-inactive' }, 409);
  const now = new Date().toISOString();
  const [updated] = await db.batch([
    db.prepare(`UPDATE tip_members SET status = 'inactive', deactivated_at = ? WHERE id = ? AND status <> 'inactive'
      AND (role <> 'ethics' OR status <> 'active'
        OR (EXISTS (SELECT 1 FROM tip_members o WHERE o.role = 'ethics' AND o.status = 'active' AND o.id <> tip_members.id)
          AND NOT ${orphaned('tip_members.id')}))
      AND EXISTS (SELECT 1 FROM tip_members a WHERE a.id = ? AND a.status = 'active' AND a.role = 'ethics')`)
      .bind(now, target.id, actorId),
    ...retireStatements(db, target, actorId, now),
  ]);
  if (!updated.meta.changes) {
    const actor = await getMember(db, actorId);
    if (actor?.status !== 'active' || actor.role !== 'ethics') return c.json({ error: 'forbidden' }, 403);
    const now2 = await getMember(db, target.id);
    if (now2?.status === 'inactive') return c.json({ error: 'already-inactive' }, 409);
    // Without an active Ethics key only the vault ceremony could recover the cases.
    const others = await db.prepare("SELECT 1 FROM tip_members WHERE role = 'ethics' AND status = 'active' AND id <> ?").bind(target.id).first();
    return c.json({ error: others ? 'would-orphan-case' : 'last-key-holder' }, 409);
  }
  const actor = await getMember(db, actorId);
  await inBackground(c, alertKeyChange(c.env as Env, 'deactivated', { role: target.display_role, fingerprint: target.fingerprint ?? 'none' }, label(actor!)));
  return c.json({ status: 'inactive' });
}
