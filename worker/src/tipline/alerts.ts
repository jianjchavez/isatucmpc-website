// No-content alerts (spec section 9): members learn only the code, the date and the channel.
import { resend, escapeHtml } from '../resend';
import { manilaDate } from './codes';

const FROM = 'ISATUCMPC <noreply@isatucmpc.coop>';

const alertAddresses = (db: D1Database) => db.prepare(
  "SELECT alert_email FROM tip_members WHERE role = 'ethics' AND status = 'active' AND alert_email IS NOT NULL AND alert_email <> ''",
).all<{ alert_email: string }>().then(r => r.results);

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
export async function alertNewReply(env: { TIP_DB: D1Database; RESEND_API_KEY: string }, code: string): Promise<void> {
  const results = await alertAddresses(env.TIP_DB);
  const text = `There is a new message on ${code}. Open the Ethics viewer.`;
  await Promise.all(results.map(r => resend(env, {
    from: FROM, to: [r.alert_email], subject: `New message on ${code}`, html: `<p>${escapeHtml(text)}</p>`,
  })));
}
