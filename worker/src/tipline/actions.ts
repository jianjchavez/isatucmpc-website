// Committee actions on a case (spec 4.3, 8.5): status, acknowledge, sealed messages/notes/step-asides, offline
// entry and two-member disposal. Every case action goes through access() (disposed 404, blocked or ungranted 403).
// Permissions (Task 7 ruling): an Audit member with a live grant may add notes and record their own step-aside;
// everything else is Ethics only (route guard requireActiveEthics). Content stays sealed: the server stores the
// ciphertext the browser sent. Never log a body, a header or the client address in this file.
import type { MC } from './auth';
import { access, flags, logEvent, readJson, retention } from './cases';
import { alertNewReport, alertReporter } from './alerts';
import {
  b64, inBackground, iv, keysCoverRecipients, MAX_BODY_BYTES, MAX_REPORT_CT, reporterKeyOk, sealedFields, shape, storeReport,
  type Env, type SealedIn,
} from './intake';

const DAY = 86_400_000;
const DISPOSE_WINDOW_MS = 7 * DAY;
const OFFLINE_CHANNELS = ['drop-box', 'email', 'phone', 'in-person'];
const EMAIL = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,185}\.[^\s@<>"]{2,}$/;

/** Status → the timestamp it sets the first time ('received' sets none). */
const STATUS_AT = {
  received: null, assessment: 'assessed_at', investigation: 'opened_investigation_at', reported: 'reported_to_board_at', closed: 'closed_at',
} as const;
type Status = keyof typeof STATUS_AT;

const sealedBody = (v: unknown): v is { iv: string; ct: string } => shape(v, ['iv', 'ct']) && iv(v.iv) && b64(v.ct, MAX_REPORT_CT);
const db = (c: MC) => c.env.TIP_DB!;

/** POST /cases/:id/status (Ethics). Each timestamp is set once; reopening a closed case clears closed_at so the
 *  retention period runs from the last closing (a reopened case is never due for disposal). */
export async function setStatus(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const b = await readJson(c);
  if (!shape(b, ['status']) || typeof b.status !== 'string' || !Object.hasOwn(STATUS_AT, b.status)) return c.json({ error: 'invalid-body' }, 400);
  const status = b.status as Status;
  const col = STATUS_AT[status];
  const now = new Date().toISOString();
  const sets = ['status = ?1', col ? `${col} = COALESCE(${col}, ?2)` : null, status !== 'closed' ? 'closed_at = NULL' : null].filter(Boolean);
  const [res] = await db(c).batch([
    db(c).prepare(`UPDATE tip_cases SET ${sets.join(', ')} WHERE id = ?3 AND status <> ?1 AND disposed_at IS NULL`).bind(status, now, id),
    db(c).prepare("INSERT INTO tip_events (case_id, member_id, kind, at, detail) SELECT ?, ?, 'status', ?, ? WHERE changes() > 0")
      .bind(id, c.var.member.id, now, status),
  ]);
  if (!res.meta.changes) return c.json({ error: 'no-change' }, 409);
  return c.json({ ok: true });
}

/** POST /cases/:id/acknowledge (Ethics) { message?, notifyEmail? }. The reporter's address lives only inside the
 *  sealed report; the viewer decrypts it and passes it here for one no-content email. It is never stored. */
export async function acknowledge(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const b = await readJson(c);
  if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json({ error: 'invalid-body' }, 400);
  const keys = Object.keys(b);
  const o = b as Record<string, unknown>;
  if (keys.some(k => k !== 'message' && k !== 'notifyEmail')) return c.json({ error: 'invalid-body' }, 400);
  if (o.message !== undefined && !sealedBody(o.message)) return c.json({ error: 'invalid-body' }, 400);
  if (o.notifyEmail !== undefined && (typeof o.notifyEmail !== 'string' || o.notifyEmail.length > 254 || !EMAIL.test(o.notifyEmail))) {
    return c.json({ error: 'invalid-body' }, 400);
  }
  const me = c.var.member.id;
  const now = new Date().toISOString();
  const msg = o.message as { iv: string; ct: string } | undefined;
  const [res] = await db(c).batch([
    db(c).prepare('UPDATE tip_cases SET acknowledged_at = ? WHERE id = ? AND acknowledged_at IS NULL AND disposed_at IS NULL').bind(now, id),
    db(c).prepare("INSERT INTO tip_events (case_id, member_id, kind, at, detail) SELECT ?, ?, 'acknowledge', ?, NULL WHERE changes() > 0")
      .bind(id, me, now),
    ...(msg ? [db(c).prepare(`INSERT INTO tip_messages (id, case_id, author, member_id, created_at, body_ct, iv)
      SELECT ?, ?, 'member', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM tip_cases WHERE id = ? AND acknowledged_at = ?)`)
      .bind(crypto.randomUUID(), id, me, now, msg.ct, msg.iv, id, now)] : []),
  ]);
  if (!res.meta.changes) return c.json({ error: 'already-acknowledged' }, 409);
  if (typeof o.notifyEmail === 'string') await inBackground(c, alertReporter(c.env, o.notifyEmail));
  return c.json({ ok: true });
}

/** POST /cases/:id/messages (Ethics) { body, final? }: the CK is already wrapped to the reporter, so only the sealed
 *  body is sent. `final: true` marks the feedback to the reporter (sets feedback_at once). */
export async function postMessage(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const b = await readJson(c);
  const final = shape(b, ['body', 'final']);
  if (!(final || shape(b, ['body'])) || !sealedBody(b.body) || (final && b.final !== true)) return c.json({ error: 'invalid-body' }, 400);
  const now = new Date().toISOString();
  const messageId = crypto.randomUUID();
  await db(c).batch([
    db(c).prepare(`INSERT INTO tip_messages (id, case_id, author, member_id, created_at, body_ct, iv) VALUES (?, ?, 'member', ?, ?, ?, ?)`)
      .bind(messageId, id, c.var.member.id, now, b.body.ct, b.body.iv),
    logEvent(db(c), id, c.var.member.id, 'message', null, now),
    ...(final ? [db(c).prepare('UPDATE tip_cases SET feedback_at = COALESCE(feedback_at, ?) WHERE id = ? AND disposed_at IS NULL').bind(now, id)] : []),
  ]);
  return c.json({ messageId }, 201);
}

/** POST /cases/:id/notes (Ethics, or Audit with a grant) { body }. */
export async function postNote(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const b = await readJson(c);
  if (!shape(b, ['body']) || !sealedBody(b.body)) return c.json({ error: 'invalid-body' }, 400);
  const now = new Date().toISOString();
  const noteId = crypto.randomUUID();
  await db(c).batch([
    db(c).prepare('INSERT INTO tip_notes (id, case_id, member_id, created_at, body_ct, iv) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(noteId, id, c.var.member.id, now, b.body.ct, b.body.iv),
    logEvent(db(c), id, c.var.member.id, 'note', null, now),
  ]);
  return c.json({ noteId }, 201);
}

/** POST /cases/:id/step-aside (any member with access, for themselves) { reason? }: procedural record, once per
 *  member per case; it does not remove access (the two-member block does). */
export async function stepAside(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const b = await readJson(c);
  if (!(shape(b, []) || (shape(b, ['reason']) && sealedBody(b.reason)))) return c.json({ error: 'invalid-body' }, 400);
  const reason = (b as { reason?: { iv: string; ct: string } }).reason;
  const me = c.var.member.id;
  const now = new Date().toISOString();
  const [res] = await db(c).batch([
    db(c).prepare(`INSERT INTO tip_step_asides (case_id, member_id, reason_ct, iv, created_at)
      SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM tip_step_asides WHERE case_id = ? AND member_id = ?)`)
      .bind(id, me, reason?.ct ?? null, reason?.iv ?? null, now, id, me),
    db(c).prepare("INSERT INTO tip_events (case_id, member_id, kind, at, detail) SELECT ?, ?, 'step_aside', ?, NULL WHERE changes() > 0")
      .bind(id, me, now),
  ]);
  if (!res.meta.changes) return c.json({ error: 'already-recorded' }, 409);
  return c.json({ ok: true }, 201);
}

/** POST /cases/offline (Ethics): a drop-box letter, email, call or visit entered by a member. Same sealed body as
 *  POST /reports minus Turnstile; the reporter key is optional; the logging member is recorded. */
export async function logOffline(c: MC) {
  const e = c.env as Env;
  const raw = await c.req.text();
  if (raw.length > MAX_BODY_BYTES) return c.json({ error: 'too-large' }, 413);
  let b: unknown;
  try { b = JSON.parse(raw); } catch { return c.json({ error: 'invalid-body' }, 400); }
  const base = ['caseId', 'category', 'relationship', 'channel', 'report', 'keys', 'filesExpected'];
  const withKey = shape(b, [...base, 'reporterKey']);
  if (!(withKey || shape(b, base))) return c.json({ error: 'invalid-body' }, 400);
  const o = b as Record<string, unknown>;
  if (!sealedFields(o) || typeof o.channel !== 'string' || !OFFLINE_CHANNELS.includes(o.channel)) return c.json({ error: 'invalid-body' }, 400);
  if (withKey && !reporterKeyOk(o.reporterKey)) return c.json({ error: 'invalid-body' }, 400);
  const body = b as unknown as SealedIn & { channel: string };
  const covered = await keysCoverRecipients(e, body);
  if (covered === null) return c.json({ error: 'not-configured' }, 503);
  if (covered === 'no-recipients') return c.json({ error: 'no-recipients' }, 503);
  if (!covered) return c.json({ error: 'recipients-stale' }, 400);
  // The `logged` event (detail = channel) is written in the same batch as the case.
  const stored = await storeReport(e, body, body.channel, c.var.member.id,
    [logEvent(e.TIP_DB, body.caseId, c.var.member.id, 'logged', body.channel, new Date().toISOString())]);
  if (!stored) return c.json({ error: 'case-exists' }, 409);
  await inBackground(c, alertNewReport(e, stored.code, stored.receivedAt, body.channel));
  return c.json({ code: stored.code, caseId: body.caseId, uploads: stored.uploads }, 201);
}

/** POST /cases/:id/dispose (Ethics): only a closed case past the retention period (Manila calendar date). The first
 *  call records a request; a call by a different member while a request from a still-active Ethics member is under
 *  7 days old disposes, in two steps:
 *  1. One D1 batch: the first statement claims the case only if it is still closed with the closed_at that was checked
 *     (a racing reopen either wins, and nothing is deleted, or loses, because a disposed case cannot be reopened); every
 *     later statement runs only if that claim took. Ciphertext, wrapped keys, the reporter key and upload tokens go.
 *  2. The R2 objects and then their tip_files rows. A failure here still answers 200 (the case is disposed and every
 *     content key is gone); the daily cron finishes the job (sweepDisposedFiles).
 *  The metadata row (with disposed_at), blocks, grants and every event stay. */
export async function dispose(c: MC) {
  const id = await access(c);
  if (id instanceof Response) return id;
  const d = db(c);
  const kase = await d.prepare(`SELECT status, received_at, acknowledged_at, assessed_at, opened_investigation_at, reported_to_board_at,
      feedback_at, closed_at, disposed_at FROM tip_cases WHERE id = ?`).bind(id).first<Parameters<typeof flags>[0] & { status: string }>();
  const now = new Date();
  if (!kase || kase.status !== 'closed' || !flags(kase, now, retention(c)).includes('disposal-due')) return c.json({ error: 'not-due' }, 409);
  const me = c.var.member.id;
  const since = new Date(now.getTime() - DISPOSE_WINDOW_MS).toISOString();
  const requests = await d.prepare(`SELECT e.member_id FROM tip_events e JOIN tip_members m ON m.id = e.member_id
    WHERE e.case_id = ? AND e.kind = 'dispose_request' AND e.at > ? AND m.role = 'ethics' AND m.status = 'active'`)
    .bind(id, since).all<{ member_id: string }>().then(r => r.results.map(x => x.member_id));
  const at = now.toISOString();
  if (!requests.some(m => m !== me)) {
    if (requests.includes(me)) return c.json({ error: 'awaiting-second-member' }, 409);
    await logEvent(d, id, me, 'dispose_request', null, at).run();
    return c.json({ disposed: false }, 202);
  }
  const claimed = 'EXISTS (SELECT 1 FROM tip_cases WHERE id = ? AND disposed_at = ?)';
  const [claim] = await d.batch([
    d.prepare(`UPDATE tip_cases SET report_ct = NULL, report_iv = NULL, disposed_at = ?
      WHERE id = ? AND status = 'closed' AND closed_at = ? AND disposed_at IS NULL`).bind(at, id, kase.closed_at),
    ...['tip_messages', 'tip_notes', 'tip_case_keys', 'tip_reporter_keys', 'tip_upload_tokens']
      .map(t => d.prepare(`DELETE FROM ${t} WHERE case_id = ? AND ${claimed}`).bind(id, id, at)),
    d.prepare(`UPDATE tip_step_asides SET reason_ct = NULL, iv = NULL WHERE case_id = ? AND ${claimed}`).bind(id, id, at),
    d.prepare(`INSERT INTO tip_events (case_id, member_id, kind, at, detail) SELECT ?, ?, 'dispose', ?, NULL WHERE ${claimed}`)
      .bind(id, me, at, id, at),
  ]);
  if (!claim.meta.changes) return c.json({ error: 'not-disposable' }, 409);
  try {
    await removeCaseFiles(d, c.env.TIP_FILES!, id);
  } catch {
    // Left for the daily sweep; nothing is logged.
  }
  return c.json({ disposed: true });
}

/** Deletes a case's R2 objects, then the tip_files rows for exactly those objects (idempotent; safe to repeat). */
export async function removeCaseFiles(d: D1Database, bucket: R2Bucket, caseId: string): Promise<void> {
  const { results } = await d.prepare('SELECT r2_key FROM tip_files WHERE case_id = ?').bind(caseId).all<{ r2_key: string }>();
  if (!results.length) return;
  const keys = results.map(r => r.r2_key);
  await bucket.delete(keys);
  await d.prepare('DELETE FROM tip_files WHERE case_id = ? AND r2_key IN (SELECT value FROM json_each(?))').bind(caseId, JSON.stringify(keys)).run();
}
