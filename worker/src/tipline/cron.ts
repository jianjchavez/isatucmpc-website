// Daily tip line housekeeping (spec 9): deadline reminders to Ethics members and pruning of idle follow-up guards.
// Reminders go once each per case (a `reminder` event with the deadline as detail is written before sending).
// Emails carry the code and which deadline only. Never log anything here.
import type { TiplineEnv } from './env';
import { alertReminder, type Reminder } from './alerts';
import { daysSince } from './cases';

type CronEnv = TiplineEnv & { TIP_DB: D1Database };
type Row = {
  id: string; code: string; received_at: string; acknowledged_at: string | null; assessed_at: string | null;
  opened_investigation_at: string | null; reported_to_board_at: string | null; feedback_at: string | null;
};

/** Which reminders a case is due (calendar days): acknowledge day 5, assess day 12 from receipt; investigation day 55
 *  after opening it (ends at the report to the Board); feedback day 80 after acknowledgment. */
export function dueReminders(r: Row, now: Date): Reminder[] {
  const out: Reminder[] = [];
  if (!r.acknowledged_at && daysSince(r.received_at, now) >= 5) out.push('ack');
  if (!r.assessed_at && !r.opened_investigation_at && daysSince(r.received_at, now) >= 12) out.push('assess');
  if (r.opened_investigation_at && !r.reported_to_board_at && daysSince(r.opened_investigation_at, now) >= 55) out.push('investigate');
  if (r.acknowledged_at && !r.feedback_at && daysSince(r.acknowledged_at, now) >= 80) out.push('feedback');
  return out;
}

export async function tiplineCron(env: CronEnv, now: Date): Promise<void> {
  const db = env.TIP_DB;
  const at = now.toISOString();
  const { results } = await db.prepare(`SELECT id, code, received_at, acknowledged_at, assessed_at, opened_investigation_at,
      reported_to_board_at, feedback_at FROM tip_cases WHERE closed_at IS NULL AND disposed_at IS NULL AND status <> 'closed'`).all<Row>();
  for (const r of results) {
    for (const which of dueReminders(r, now)) {
      // The event is the "sent once" marker; a failed send is not retried.
      const res = await db.prepare(`INSERT INTO tip_events (case_id, member_id, kind, at, detail)
        SELECT ?, NULL, 'reminder', ?, ? WHERE NOT EXISTS (SELECT 1 FROM tip_events WHERE case_id = ? AND kind = 'reminder' AND detail = ?)`)
        .bind(r.id, at, which, r.id, which).run();
      if (res.meta.changes) await alertReminder(env, r.id, r.code, which);
    }
  }
  // Guards with no lock in force and no attempt in the last 24 hours carry no information worth keeping.
  await db.prepare(`DELETE FROM tip_followup_guards WHERE (locked_until IS NULL OR locked_until <= ?1)
    AND (updated_at IS NULL OR updated_at <= ?2)`).bind(at, new Date(now.getTime() - 86_400_000).toISOString()).run();
}
