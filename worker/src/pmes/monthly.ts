// Nightly: make sure the current Manila month has its standing online session, and email its code to the coop once
// (owner request 2026-12-03, after December started with no online session). A month nobody opened is opened here,
// copying chair and presenter from the latest online month (PMES_ONLINE_PRESENTER still wins, as in admin.ts).
// pmes_online_notices records the email, so a failed send is retried the next night and a month an admin opened by
// hand is emailed too. A closed month is left alone.
import type { PmesEnv } from './env';
import { selfPaced } from './env';
import { createSession, SESSION_COLUMNS, type SessionRow } from './sessions';
import { resend, escapeHtml } from '../resend';

const ONLINE_VENUE = 'isatucmpc.coop (online)';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export type MonthResult = { status: 'off' | 'closed' | 'already-sent' } | { status: 'sent'; code: string };

export async function ensureOnlineMonth(env: PmesEnv, now: Date): Promise<MonthResult> {
  if (!selfPaced(env)) return { status: 'off' };
  const db = env.PMES_DB;
  const month = new Date(now.getTime() + 8 * 3600e3).toISOString().slice(0, 7);
  const find = () => db.prepare(`SELECT ${SESSION_COLUMNS} FROM pmes_sessions WHERE session_date = ?`).bind(month).first<SessionRow>();
  let row = await find();
  if (!row) {
    const last = await db
      .prepare(`SELECT ${SESSION_COLUMNS} FROM pmes_sessions WHERE length(session_date) = 7 AND session_date < ? ORDER BY session_date DESC LIMIT 1`)
      .bind(month)
      .first<SessionRow>();
    if (!last) throw new Error('online-month-no-template'); // nothing to copy the chair from: an admin must open the month
    try {
      row = await createSession(db, {
        sessionDate: month,
        venue: ONLINE_VENUE,
        presenterName: env.PMES_ONLINE_PRESENTER?.trim() || last.presenter_name,
        chairName: last.chair_name,
        presenterId: last.presenter_id,
      });
    } catch (err) {
      row = await find(); // an admin opened it at the same moment
      if (!row) throw err;
    }
  }
  if (row.status !== 'open') return { status: 'closed' };
  if (await db.prepare('SELECT 1 FROM pmes_online_notices WHERE month = ?').bind(month).first()) return { status: 'already-sent' };

  const label = `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
  const e = escapeHtml;
  const admin = `${env.SITE_URL}/pmes/admin/`;
  const ok = await resend(env, {
    from: 'ISATUCMPC <noreply@isatucmpc.coop>',
    to: [env.TO_EMAIL],
    subject: `PMES online quiz code for ${label}: ${row.code}`,
    html:
      `<p>The online PMES session for <strong>${e(label)}</strong> is open.</p>` +
      `<p>Quiz code: <strong>${e(row.code)}</strong></p>` +
      `<p>Presenter: ${e(row.presenter_name)}<br>Chair: ${e(row.chair_name)}</p>` +
      '<p>Applicants see this code on the website after the last video module. It works for the whole month. ' +
      `To close it early, use the PMES admin page: <a href="${e(admin)}">${e(admin)}</a>.</p>`,
  });
  if (!ok) throw new Error('online-month-email-failed'); // no notice row, so the next run sends again
  await db.prepare('INSERT OR IGNORE INTO pmes_online_notices (month, session_id, sent_at) VALUES (?, ?, ?)')
    .bind(month, row.id, now.toISOString()).run();
  return { status: 'sent', code: row.code };
}
