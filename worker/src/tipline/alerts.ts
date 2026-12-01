// No-content alerts (spec section 9): members learn only the code, the date and the channel.
import { resend, escapeHtml } from '../resend';
import { manilaDate } from './codes';

const FROM = 'ISATUCMPC <noreply@isatucmpc.coop>';

/** One message per active Ethics member with an alert address (separate sends keep addresses private). */
export async function alertNewReport(
  env: { TIP_DB: D1Database; RESEND_API_KEY: string }, code: string, receivedAt: string, channel: string,
): Promise<void> {
  const { results } = await env.TIP_DB.prepare(
    "SELECT alert_email FROM tip_members WHERE role = 'ethics' AND status = 'active' AND alert_email IS NOT NULL AND alert_email <> ''",
  ).all<{ alert_email: string }>();
  const text = `New report ${code} received on ${manilaDate(receivedAt)} via ${channel}. Open the Ethics viewer.`;
  await Promise.all(results.map(r => resend(env, {
    from: FROM, to: [r.alert_email], subject: `New report ${code}`, html: `<p>${escapeHtml(text)}</p>`,
  })));
}
