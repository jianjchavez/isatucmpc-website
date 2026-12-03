// Opens the standing online session for the current Manila month without an admin, and emails its code to the
// coop (owner request 2026-12-03, after December started with no online session). Chair and presenter carry over
// from the latest online month; PMES_ONLINE_PRESENTER still wins for the presenter, as in admin.ts.
import type { PmesEnv } from './env';
import { selfPaced } from './env';
import { createSession, SESSION_COLUMNS, type SessionRow } from './sessions';
import { resend, escapeHtml } from '../resend';

const ONLINE_VENUE = 'isatucmpc.coop (online)';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export type MonthResult = { status: 'off' | 'exists' | 'no-template' } | { status: 'created'; code: string };

export async function ensureOnlineMonth(env: PmesEnv, now: Date): Promise<MonthResult> {
  if (!selfPaced(env)) return { status: 'off' };
  const month = new Date(now.getTime() + 8 * 3600e3).toISOString().slice(0, 7);
  const taken = () => env.PMES_DB.prepare('SELECT 1 FROM pmes_sessions WHERE session_date = ?').bind(month).first();
  if (await taken()) return { status: 'exists' };
  const last = await env.PMES_DB
    .prepare(`SELECT ${SESSION_COLUMNS} FROM pmes_sessions WHERE length(session_date) = 7 AND session_date < ? ORDER BY session_date DESC LIMIT 1`)
    .bind(month)
    .first<SessionRow>();
  if (!last) return { status: 'no-template' };
  let row: SessionRow;
  try {
    row = await createSession(env.PMES_DB, {
      sessionDate: month,
      venue: ONLINE_VENUE,
      presenterName: env.PMES_ONLINE_PRESENTER?.trim() || last.presenter_name,
      chairName: last.chair_name,
      presenterId: last.presenter_id,
    });
  } catch (err) {
    if (await taken()) return { status: 'exists' }; // an admin opened it at the same moment
    throw err;
  }
  const label = `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
  const e = escapeHtml;
  const ok = await resend(env, {
    from: 'ISATUCMPC <noreply@isatucmpc.coop>',
    to: [env.TO_EMAIL],
    subject: `PMES online quiz code for ${label}: ${row.code}`,
    html:
      `<p>The online PMES session for <strong>${e(label)}</strong> is open.</p>` +
      `<p>Quiz code: <strong>${e(row.code)}</strong></p>` +
      `<p>Presenter: ${e(row.presenter_name)}<br>Chair: ${e(row.chair_name)}</p>` +
      '<p>Applicants see this code on the website after the last video module. It works for the whole month. ' +
      `To close it early, use the PMES admin page: <a href="${e(`${env.SITE_URL}/pmes/admin/`)}">${e(`${env.SITE_URL}/pmes/admin/`)}</a>.</p>`,
  });
  if (!ok) throw new Error('online-month-email-failed');
  return { status: 'created', code: row.code };
}
