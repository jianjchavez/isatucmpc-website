// No-content alerts (spec section 9): members learn only the code, the date and the channel.
import { resend, escapeHtml } from '../resend';
import { manilaDate } from './codes';
import { blockedSql } from './cases';

const FROM = 'ISATUCMPC <noreply@isatucmpc.coop>';

/** Active Ethics alert addresses; with a case id, members effectively blocked from that case are left out. */
const alertAddresses = (db: D1Database, caseId?: string) => db.prepare(
  `SELECT m.alert_email FROM tip_members m WHERE m.role = 'ethics' AND m.status = 'active' AND m.alert_email IS NOT NULL AND m.alert_email <> ''
    ${caseId ? `AND NOT ${blockedSql('?1', 'm.id')}` : ''}`,
).bind(...(caseId ? [caseId] : [])).all<{ alert_email: string }>().then(r => r.results);

/** One message per active Ethics member with an alert address (separate sends keep addresses private). */
export async function alertNewReport(
  env: { TIP_DB: D1Database; RESEND_API_KEY: string }, code: string, receivedAt: string, channel: string,
): Promise<void> {
  const results = await alertAddresses(env.TIP_DB);
  const text = `New report ${code} received on ${manilaDate(receivedAt)} via ${channel}. Open the Ethics viewer.`;
  await Promise.all(results.map(r => resend(env, {
    from: FROM, to: [r.alert_email], subject: `New report ${code}`, html: `<p>${escapeHtml(text)}</p>`,
  })));
}

/** A reporter replied: members learn only that the code has a new message. */
export async function alertNewReply(env: { TIP_DB: D1Database; RESEND_API_KEY: string }, caseId: string, code: string): Promise<void> {
  const results = await alertAddresses(env.TIP_DB, caseId);
  const text = `There is a new message on ${code}. Open the Ethics viewer.`;
  await Promise.all(results.map(r => resend(env, {
    from: FROM, to: [r.alert_email], subject: `New message on ${code}`, html: `<p>${escapeHtml(text)}</p>`,
  })));
}

/** A key was activated or deactivated: every active key holder and the Board Chair (spec 4.4, 9).
 *  Names roles and fingerprints only; no case data. `by` is e.g. "Ethics Committee Chair, key XXXX ...". */
export async function alertKeyChange(
  env: { TIP_DB: D1Database; RESEND_API_KEY: string; TIPLINE_RECIPIENT_ALERT_TO?: string },
  change: 'activated' | 'deactivated',
  target: { role: string; fingerprint: string },
  by: string,
): Promise<void> {
  const { results } = await env.TIP_DB.prepare(
    "SELECT alert_email FROM tip_members WHERE status = 'active' AND alert_email IS NOT NULL AND alert_email <> ''",
  ).all<{ alert_email: string }>();
  const to = new Set(results.map(r => r.alert_email));
  if (env.TIPLINE_RECIPIENT_ALERT_TO) to.add(env.TIPLINE_RECIPIENT_ALERT_TO);
  const text = `Ethics tip line key ${target.fingerprint} (${target.role}) was ${change} by ${by}. `
    + 'If this was not expected, tell the Ethics Committee and the Board Chair.';
  await Promise.all([...to].map(addr => resend(env, {
    from: FROM, to: [addr], subject: `Ethics tip line key ${change}`, html: `<p>${escapeHtml(text)}</p>`,
  })));
}

/** To a reporter who gave an address (spec 9): no content and no reference code. The address is used once and never stored. */
export async function alertReporter(env: { RESEND_API_KEY: string; SITE_URL: string }, to: string): Promise<void> {
  const link = `${env.SITE_URL.replace(/\/+$/, '')}/ethics-tipline/follow-up/`;
  await resend(env, {
    from: FROM, to: [to], subject: 'There is an update on your report',
    html: `<p>There is an update on your report. Use your code and phrase at <a href="${escapeHtml(link)}">${escapeHtml(link)}</a>.</p>`,
  });
}

export type Reminder = 'ack' | 'assess' | 'investigate' | 'feedback';
const DEADLINE: Record<Reminder, string> = {
  ack: 'the 7-day acknowledgment deadline',
  assess: 'the 14-day assessment deadline',
  investigate: 'the 60-day investigation deadline',
  feedback: 'the 3-month feedback deadline',
};

/** Deadline reminder to active Ethics members: the code and which deadline, nothing else. */
export async function alertReminder(
  env: { TIP_DB: D1Database; RESEND_API_KEY: string }, caseId: string, code: string, which: Reminder,
): Promise<void> {
  const results = await alertAddresses(env.TIP_DB, caseId);
  const text = `Reminder: ${code} is approaching ${DEADLINE[which]}. Open the Ethics viewer.`;
  await Promise.all(results.map(r => resend(env, {
    from: FROM, to: [r.alert_email], subject: `Deadline reminder for ${code}`, html: `<p>${escapeHtml(text)}</p>`,
  })));
}
