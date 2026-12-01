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
