// Committee case access (spec 4.3, 4.6, 7, 8.3, 8.4). Every opening, file open and print is written to
// tip_events BEFORE any ciphertext is served, so an opening is never unlogged even if the response fails.
// Content stays sealed: the server returns ciphertext and the member's own wrapped content key only.
// Never log a body, a header or the client address in this file.
import type { EventKind } from './env';
import type { MC } from './auth';
import { b64, iv, sha256Hex, shape } from './intake';

const DAY = 86_400_000;
const MANILA = 8 * 3600_000;
const AFTER_ACTION_KINDS = ['status', 'acknowledge', 'message', 'note', 'step_aside', 'block', 'grant', 'revoke', 'print', 'dispose_request'];
const AFTER_ACTION_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type Flag = 'ack-overdue' | 'assess-overdue' | 'investigate-overdue' | 'feedback-overdue' | 'disposal-due';
export type FlagRow = {
  received_at: string; acknowledged_at: string | null; assessed_at: string | null; opened_investigation_at: string | null;
  reported_to_board_at: string | null; feedback_at: string | null; closed_at: string | null; disposed_at: string | null;
};

/** Calendar days (Asia/Manila) from `iso` to `now`. */
export const manilaDay = (ms: number) => Math.floor((ms + MANILA) / DAY);
export const daysSince = (iso: string, now: Date) => manilaDay(now.getTime()) - manilaDay(Date.parse(iso));

/** Manila day number of the anniversary `years` after `iso`'s Manila date; Feb 29 falls back to Feb 28. */
function anniversaryDay(iso: string, years: number): number {
  const d = new Date(Date.parse(iso) + MANILA);
  const y = d.getUTCFullYear() + years;
  const m = d.getUTCMonth();
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const day = m === 1 && d.getUTCDate() === 29 && !leap ? 28 : d.getUTCDate();
  return Date.UTC(y, m, day) / DAY;
}

/** Deadline flags (policy deadlines in calendar days): acknowledge 7 and assess 14 from receipt, investigate 60
 *  from opening the investigation (ends at the report to the Board), feedback 90 from acknowledgment; a closed
 *  case is only ever due for disposal, `retentionYears` after closing. Pure; reused by stats. */
export function flags(r: FlagRow, now: Date, retentionYears = 5): Flag[] {
  if (r.disposed_at) return [];
  if (r.closed_at) return manilaDay(now.getTime()) > anniversaryDay(r.closed_at, retentionYears) ? ['disposal-due'] : [];
  const out: Flag[] = [];
  if (!r.acknowledged_at && daysSince(r.received_at, now) > 7) out.push('ack-overdue');
  if (!r.assessed_at && !r.opened_investigation_at && daysSince(r.received_at, now) > 14) out.push('assess-overdue');
  if (r.opened_investigation_at && !r.reported_to_board_at && daysSince(r.opened_investigation_at, now) > 60) out.push('investigate-overdue');
  if (r.acknowledged_at && !r.feedback_at && daysSince(r.acknowledged_at, now) > 90) out.push('feedback-overdue');
  return out;
}

export const retention = (c: { env: { TIPLINE_RETENTION_YEARS?: string } }) => {
  const n = Number.parseInt(c.env.TIPLINE_RETENTION_YEARS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 5;
};

/** SQL: member `member` is blocked from case `caseCol`: two distinct blockers, neither the target. Blockers are
 *  validated as active Ethics members when they cast the block (blockMember), not here, so an effective block
 *  stays in force after a blocker leaves the committee. Reused by activation (members.ts). */
export const blockedSql = (caseCol: string, member: string) => `EXISTS (SELECT 1 FROM tip_blocks b
  WHERE b.case_id = ${caseCol} AND b.member_id = ${member} AND b.blocked_by_1 IS NOT NULL AND b.blocked_by_2 IS NOT NULL
    AND b.blocked_by_1 <> b.blocked_by_2 AND b.blocked_by_1 <> b.member_id AND b.blocked_by_2 <> b.member_id)`;
const BLOCKED = blockedSql('c.id', '?1');
const FIRST_VALID = "EXISTS (SELECT 1 FROM tip_members f WHERE f.id = tip_blocks.blocked_by_1 AND f.role = 'ethics' AND f.status = 'active')";
const GRANTED = 'EXISTS (SELECT 1 FROM tip_grants g WHERE g.case_id = c.id AND g.member_id = ?1 AND g.revoked_at IS NULL)';
/** Cases this member may see; binds ?1 = member id. */
const visible = (c: MC) => `c.disposed_at IS NULL AND NOT ${BLOCKED}${c.var.member.role === 'audit' ? ` AND ${GRANTED}` : ''}`;

export const logEvent = (db: D1Database, caseId: string | null, memberId: string, kind: EventKind, detail: string | null, at: string) =>
  db.prepare('INSERT INTO tip_events (case_id, member_id, kind, at, detail) VALUES (?, ?, ?, ?, ?)').bind(caseId, memberId, kind, at, detail);

const randomB64 = (n: number) =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const split = (s: string) => { const [i, ct] = s.split('.'); return { iv: i, ct }; };

export async function readJson(c: MC): Promise<unknown> {
  try { return await c.req.json(); } catch { return null; }
}

/** The case id if this member may access it, else the refusal: 404 unknown or disposed, 403 blocked or not granted. */
export async function access(c: MC): Promise<string | Response> {
  const id = c.req.param('id') ?? '';
  const db = c.env.TIP_DB!;
  if (!UUID.test(id) || !(await db.prepare('SELECT 1 FROM tip_cases WHERE id = ? AND disposed_at IS NULL').bind(id).first())) {
    return c.json({ error: 'not-found' }, 404);
  }
  const ok = await db.prepare(`SELECT 1 FROM tip_cases c WHERE c.id = ?2 AND ${visible(c)}`).bind(c.var.member.id, id).first();
  return ok ? id : c.json({ error: 'forbidden' }, 403);
}

type ListRow = FlagRow & {
  id: string; code: string; channel: string; category: string | null; status: string; files_expected: number;
  files_received: number; open_count: number; print_count: number; last_opened_by: string | null; last_opened_at: string | null;
};

/** GET /cases: metadata only, never ciphertext. */
export async function listCases(c: MC) {
  const { results } = await c.env.TIP_DB!.prepare(`SELECT c.id, c.code, c.received_at, c.channel, c.category, c.status,
      c.acknowledged_at, c.assessed_at, c.opened_investigation_at, c.reported_to_board_at, c.feedback_at, c.closed_at, c.disposed_at,
      c.files_expected,
      (SELECT COUNT(*) FROM tip_files f WHERE f.case_id = c.id AND f.message_id IS NULL) AS files_received,
      (SELECT COUNT(*) FROM tip_events e WHERE e.case_id = c.id AND e.kind = 'open' AND e.detail IS NOT 'after-action') AS open_count,
      (SELECT COUNT(*) FROM tip_events e WHERE e.case_id = c.id AND e.kind = 'print') AS print_count,
      (SELECT m.display_name FROM tip_events e LEFT JOIN tip_members m ON m.id = e.member_id
        WHERE e.case_id = c.id AND e.kind = 'open' ORDER BY e.id DESC LIMIT 1) AS last_opened_by,
      (SELECT e.at FROM tip_events e WHERE e.case_id = c.id AND e.kind = 'open' ORDER BY e.id DESC LIMIT 1) AS last_opened_at
    FROM tip_cases c WHERE ${visible(c)} ORDER BY c.received_at DESC`).bind(c.var.member.id).all<ListRow>();
  const now = new Date();
  const years = retention(c);
  return c.json({
    cases: results.map(r => ({
      id: r.id, code: r.code, receivedAt: r.received_at, channel: r.channel, category: r.category, status: r.status,
      filesExpected: r.files_expected, filesReceived: r.files_received, openCount: r.open_count, printCount: r.print_count,
      lastOpenedBy: r.last_opened_by, lastOpenedAt: r.last_opened_at, flags: flags(r, now, years),
    })),
  });
}

/** The label for this open, decided here: the query only asks. `after-action` only when this member's latest event
 *  on the case is one of their own state-changing actions under 60 s old (so nothing, not even an open, came after
 *  it); `activation` only for an active Ethics member while some key is pending. Otherwise null, a counted open. */
async function openPurpose(c: MC, db: D1Database, caseId: string): Promise<string | null> {
  const asked = c.req.query('purpose');
  const me = c.var.member;
  if (asked === 'after-action') {
    const last = await db.prepare('SELECT kind, at FROM tip_events WHERE case_id = ? AND member_id = ? ORDER BY id DESC LIMIT 1')
      .bind(caseId, me.id).first<{ kind: string; at: string }>();
    const ok = !!last && AFTER_ACTION_KINDS.includes(last.kind) && Date.now() - Date.parse(last.at) <= AFTER_ACTION_MS;
    return ok ? 'after-action' : null;
  }
  if (asked === 'activation' && me.role === 'ethics' && me.status === 'active') {
    return (await db.prepare("SELECT 1 FROM tip_members WHERE status = 'pending' LIMIT 1").first()) ? 'activation' : null;
  }
  return null;
}

/** GET /cases/:id: the `open` event is committed first; only then is anything read or served. */
export async function getCase(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const db = c.env.TIP_DB!;
  const me = c.var.member.id;
  await logEvent(db, id, me, 'open', await openPurpose(c, db, id), new Date().toISOString()).run();

  const [kase, key, files, messages, notes, asides, events, blocks, grants] = await Promise.all([
    db.prepare('SELECT report_ct, report_iv FROM tip_cases WHERE id = ? AND disposed_at IS NULL').bind(id).first<{ report_ct: string | null; report_iv: string | null }>(),
    db.prepare(`SELECT k.recipient_fingerprint, k.wrapped_ck, k.eph_pub FROM tip_case_keys k JOIN tip_members m ON m.fingerprint = k.recipient_fingerprint
      WHERE k.case_id = ? AND m.id = ? AND k.recipient_kind = 'member'`).bind(id, me)
      .first<{ recipient_fingerprint: string; wrapped_ck: string; eph_pub: string }>(),
    db.prepare('SELECT id, message_id, size, iv FROM tip_files WHERE case_id = ? ORDER BY created_at, rowid').bind(id)
      .all<{ id: string; message_id: string | null; size: number; iv: string }>(),
    db.prepare('SELECT id, author, member_id, created_at, body_ct, iv FROM tip_messages WHERE case_id = ? ORDER BY created_at, rowid').bind(id)
      .all<{ id: string; author: string; member_id: string | null; created_at: string; body_ct: string; iv: string }>(),
    db.prepare('SELECT id, member_id, created_at, body_ct, iv FROM tip_notes WHERE case_id = ? ORDER BY created_at, rowid').bind(id)
      .all<{ id: string; member_id: string; created_at: string; body_ct: string; iv: string }>(),
    db.prepare('SELECT member_id, created_at, reason_ct, iv FROM tip_step_asides WHERE case_id = ? ORDER BY created_at, rowid').bind(id)
      .all<{ member_id: string; created_at: string; reason_ct: string | null; iv: string | null }>(),
    db.prepare(`SELECT e.kind, e.member_id, m.display_name, e.at, e.detail FROM tip_events e LEFT JOIN tip_members m ON m.id = e.member_id
      WHERE e.case_id = ? ORDER BY e.id DESC`).bind(id).all<{ kind: string; member_id: string | null; display_name: string | null; at: string; detail: string | null }>(),
    // Block votes (effective = the blockedSql rule) and live grants: the viewer shows them, and an activating
    // browser leaves out the cases a new key may not get (activation refuses an incomplete or excess re-key).
    db.prepare(`SELECT b.member_id, b.blocked_by_1, b.blocked_by_2, ${blockedSql('b.case_id', 'b.member_id')} AS effective
      FROM tip_blocks b WHERE b.case_id = ? ORDER BY b.created_at, b.member_id`).bind(id)
      .all<{ member_id: string; blocked_by_1: string | null; blocked_by_2: string | null; effective: number }>(),
    db.prepare(`SELECT g.member_id, g.granted_by, g.granted_at FROM tip_grants g JOIN tip_members m ON m.id = g.member_id
      WHERE g.case_id = ? AND g.revoked_at IS NULL AND m.status = 'active' ORDER BY g.granted_at`)
      .bind(id).all<{ member_id: string; granted_by: string; granted_at: string }>(),
  ]);
  c.header('Cache-Control', 'no-store');
  return c.json({
    report: kase?.report_ct && kase.report_iv ? { iv: kase.report_iv, ct: kase.report_ct } : null,
    myKey: key ? { fingerprint: key.recipient_fingerprint, ephPub: key.eph_pub, ...split(key.wrapped_ck), kind: 'member' } : null,
    files: files.results.map(f => ({ id: f.id, messageId: f.message_id, size: f.size, iv: f.iv })),
    messages: messages.results.map(m => ({ id: m.id, author: m.author, memberId: m.member_id, createdAt: m.created_at, iv: m.iv, ct: m.body_ct })),
    notes: notes.results.map(n => ({ id: n.id, memberId: n.member_id, createdAt: n.created_at, iv: n.iv, ct: n.body_ct })),
    stepAsides: asides.results.map(s => ({
      memberId: s.member_id, createdAt: s.created_at, reason: s.reason_ct && s.iv ? { iv: s.iv, ct: s.reason_ct } : null,
    })),
    blocks: blocks.results.map(b => ({ memberId: b.member_id, blockedBy1: b.blocked_by_1, blockedBy2: b.blocked_by_2, effective: !!b.effective })),
    grants: grants.results.map(g => ({ memberId: g.member_id, grantedBy: g.granted_by, grantedAt: g.granted_at })),
    // A print token (hashed) is shown only to the member who printed.
    events: events.results.map(e => ({
      kind: e.kind, memberName: e.display_name, at: e.at, detail: e.kind === 'print' && e.member_id !== me ? null : e.detail,
    })),
  });
}

/** GET /cases/:id/files/:fileId: `file_open` is committed before the R2 object is read. */
export async function getFile(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const db = c.env.TIP_DB!;
  const fileId = c.req.param('fileId') ?? '';
  const file = await db.prepare('SELECT r2_key FROM tip_files WHERE id = ? AND case_id = ?').bind(fileId, id).first<{ r2_key: string }>();
  if (!file) return c.json({ error: 'not-found' }, 404);
  await logEvent(db, id, c.var.member.id, 'file_open', fileId, new Date().toISOString()).run();
  const obj = await c.env.TIP_FILES!.get(file.r2_key);
  if (!obj) return c.json({ error: 'not-found' }, 404);
  return new Response(obj.body, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
}

/** POST /cases/:id/print: logs the print with a random token that the viewer puts in the watermark. */
export async function printCase(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const printToken = randomB64(16);
  const printedAt = new Date().toISOString();
  // Only the hash is stored; the raw token goes once to the printer, whose watermark carries it.
  await logEvent(c.env.TIP_DB!, id, c.var.member.id, 'print', await sha256Hex(printToken), printedAt).run();
  return c.json({ printToken, printedAt, memberName: c.var.member.displayName });
}

type Target = { id: string; username: string; role: 'ethics' | 'audit'; status: string; fingerprint: string | null };
const getTarget = (c: MC, id: unknown) =>
  typeof id === 'string' && UUID.test(id)
    ? c.env.TIP_DB!.prepare('SELECT id, username, role, status, fingerprint FROM tip_members WHERE id = ?').bind(id).first<Target>()
    : Promise.resolve(null);

function parseGrant(b: unknown): { memberId: string; wrapped: { fingerprint: string; ephPub: string; iv: string; ct: string } } | null {
  if (!shape(b, ['memberId', 'wrapped']) || typeof b.memberId !== 'string') return null;
  const w = b.wrapped as Record<string, unknown>;
  const hasKind = !!w && typeof w === 'object' && Object.hasOwn(w, 'kind');
  if (!shape(w, hasKind ? ['fingerprint', 'ephPub', 'iv', 'ct', 'kind'] : ['fingerprint', 'ephPub', 'iv', 'ct'])) return null;
  if ((hasKind && w.kind !== 'member') || typeof w.fingerprint !== 'string' || !b64(w.ephPub, 128) || !iv(w.iv) || !b64(w.ct, 128)) return null;
  return b as ReturnType<typeof parseGrant>;
}

/** POST /cases/:id/grants (active Ethics): the caller's browser re-sealed the CK to an active Audit member's key. */
export async function grantCase(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const body = parseGrant(await readJson(c));
  if (!body) return c.json({ error: 'invalid-body' }, 400);
  const target = await getTarget(c, body.memberId);
  if (!target || target.role !== 'audit' || target.status !== 'active' || target.fingerprint !== body.wrapped.fingerprint) {
    return c.json({ error: 'invalid-target' }, 400);
  }
  const db = c.env.TIP_DB!;
  const live = await db.prepare('SELECT 1 FROM tip_grants WHERE case_id = ? AND member_id = ? AND revoked_at IS NULL').bind(id, target.id).first();
  if (live) return c.json({ error: 'already-granted' }, 409);
  if (await db.prepare(`SELECT 1 FROM tip_cases c WHERE c.id = ?2 AND ${BLOCKED}`).bind(target.id, id).first()) {
    return c.json({ error: 'target-blocked' }, 409);
  }
  const now = new Date().toISOString();
  const w = body.wrapped;
  let inserted: D1Result;
  try {
    // One transaction: the key row's primary key refuses a racing second grant, and the key row is written only if the
    // target is still not blocked (a block that became effective after the check above). Grant and event follow it.
    const keyed = "EXISTS (SELECT 1 FROM tip_case_keys WHERE case_id = ? AND recipient_fingerprint = ? AND recipient_kind = 'member')";
    [inserted] = await db.batch([
      db.prepare(`INSERT INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub)
        SELECT ?, ?, 'member', ?, ? WHERE NOT ${blockedSql('?', '?')}`).bind(id, w.fingerprint, `${w.iv}.${w.ct}`, w.ephPub, id, target.id),
      db.prepare(`INSERT INTO tip_grants (case_id, member_id, granted_by, granted_at) SELECT ?, ?, ?, ? WHERE ${keyed}`)
        .bind(id, target.id, c.var.member.id, now, id, w.fingerprint),
      db.prepare(`INSERT INTO tip_events (case_id, member_id, kind, at, detail) SELECT ?, ?, 'grant', ?, ? WHERE ${keyed}`)
        .bind(id, c.var.member.id, now, target.id, id, w.fingerprint),
    ]);
  } catch (err) {
    if (/UNIQUE constraint failed/.test(String(err))) return c.json({ error: 'already-granted' }, 409);
    throw err;
  }
  if (!inserted.meta.changes) return c.json({ error: 'target-blocked' }, 409);
  return c.json({ ok: true });
}

/** DELETE /cases/:id/grants/:memberId (active Ethics): the server stops serving the case and drops the key. */
export async function revokeGrant(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const target = await getTarget(c, c.req.param('memberId'));
  const db = c.env.TIP_DB!;
  const live = target && await db.prepare('SELECT 1 FROM tip_grants WHERE case_id = ? AND member_id = ? AND revoked_at IS NULL')
    .bind(id, target.id).first();
  if (!target || !live) return c.json({ error: 'not-found' }, 404);
  const now = new Date().toISOString();
  await db.batch([
    db.prepare('UPDATE tip_grants SET revoked_by = ?, revoked_at = ? WHERE case_id = ? AND member_id = ? AND revoked_at IS NULL')
      .bind(c.var.member.id, now, id, target.id),
    db.prepare("DELETE FROM tip_case_keys WHERE case_id = ? AND recipient_fingerprint = ? AND recipient_kind = 'member'").bind(id, target.fingerprint),
    logEvent(db, id, c.var.member.id, 'revoke', target.id, now),
  ]);
  return c.json({ ok: true });
}

/** POST /cases/:id/block (active Ethics, not the target or the target's own key under the same username):
 *  records the caller as the first or second blocker. The target may be active or pending, so the committee can
 *  pre-block a new key before activation (activation then gives it no content key for the case).
 *  The caller is an active Ethics member (route guard). A first vote whose caster is no longer an active Ethics
 *  member is replaced by the caller's vote instead of being completed, so both blockers were valid when cast. */
export async function blockMember(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const b = await readJson(c);
  if (!shape(b, ['memberId'])) return c.json({ error: 'invalid-body' }, 400);
  const me = c.var.member.id;
  if (b.memberId === me) return c.json({ error: 'not-self' }, 403);
  const target = await getTarget(c, b.memberId);
  if (!target) return c.json({ error: 'not-found' }, 404);
  if (target.status === 'inactive') return c.json({ error: 'target-not-active' }, 409);
  const db = c.env.TIP_DB!;
  // Same person, other key (re-enrollment): a self-vote that the vote re-attribution at activation would turn
  // into blocker = target.
  const self = await db.prepare('SELECT 1 FROM tip_members WHERE id = ? AND lower(username) = lower(?)').bind(me, target.username).first();
  if (self) return c.json({ error: 'not-self' }, 403);
  const now = new Date().toISOString();
  // One transaction; the event is written only if the upsert changed a row (changes() of the previous statement).
  const [res] = await db.batch([
    db.prepare(`INSERT INTO tip_blocks (case_id, member_id, blocked_by_1, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (case_id, member_id) DO UPDATE SET
        blocked_by_2 = CASE WHEN ${FIRST_VALID} THEN excluded.blocked_by_1 END,
        blocked_by_1 = CASE WHEN ${FIRST_VALID} THEN tip_blocks.blocked_by_1 ELSE excluded.blocked_by_1 END,
        created_at = CASE WHEN ${FIRST_VALID} THEN tip_blocks.created_at ELSE excluded.created_at END
      WHERE tip_blocks.blocked_by_2 IS NULL AND tip_blocks.blocked_by_1 <> excluded.blocked_by_1`).bind(id, target.id, me, now),
    db.prepare("INSERT INTO tip_events (case_id, member_id, kind, at, detail) SELECT ?, ?, 'block', ?, ? WHERE changes() > 0")
      .bind(id, me, now, target.id),
    // Once the block is effective the server also drops the member's content key for the case.
    db.prepare(`DELETE FROM tip_case_keys WHERE case_id = ? AND recipient_kind = 'member' AND recipient_fingerprint = ?
      AND ${blockedSql('?', '?')}`).bind(id, target.fingerprint, id, target.id),
  ]);
  if (!res.meta.changes) return c.json({ error: 'already-recorded' }, 409);
  const effective = !!(await db.prepare(`SELECT 1 FROM tip_cases c WHERE c.id = ?2 AND ${BLOCKED}`).bind(target.id, id).first());
  return c.json({ effective });
}
