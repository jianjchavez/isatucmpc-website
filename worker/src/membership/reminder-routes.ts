import { Hono } from 'hono';
import type { Env } from '../index';
import { authenticated } from './pull-routes';

type ReminderApp = { Bindings: Env };
export const reminderRoutes = new Hono<ReminderApp>();

/** Applicants are reminded on day 3 and day 7, so older applications are never listed. */
export const REMINDER_WINDOW_DAYS = 10;

// Never hand D1 exceptions (which may contain applicant data) to Hono's logger.
reminderRoutes.onError((_error, c) => c.json({ error: 'storage-failed' }, 503));

/**
 * The coop Gmail script's daily list of online-PMES applicants to remind: newest application per
 * email, not pulled into MemberFolio, no passed quiz or check-in under that email or number, no
 * face-to-face check-in, applied in the last REMINDER_WINDOW_DAYS days. Only the first name is sent.
 */
reminderRoutes.get('/pmes', async c => {
  c.header('Cache-Control', 'no-store');
  const secret = c.env.PMES_REMINDER_SECRET;
  if (!secret?.trim()) return c.json({ error: 'not-configured' }, 503);
  if (!await authenticated(c.req.header('authorization'), secret)) return c.json({ error: 'unauthorized' }, 401);
  if (!(await c.env.MF_PULL_RL.limit({ key: 'pmes-reminders' })).success) return c.json({ error: 'rate-limited' }, 429);

  const since = new Date(Date.now() - REMINDER_WINDOW_DAYS * 86400000).toISOString();
  const { results } = await c.env.PMES_DB.prepare(`
    SELECT m.no, m.full_name, m.email, m.created_at,
      (SELECT MIN(a.started_at) FROM pmes_attempts a JOIN pmes_sessions s ON s.id = a.session_id
        WHERE s.mode = 'quiz' AND a.id_type = 'application' AND a.id_number = m.no) AS quiz_started_at
    FROM membership_applications m JOIN application_payloads p ON p.no = m.no
    WHERE m.pulled_at IS NULL AND m.payload_expired_at IS NULL AND m.created_at >= ?
      AND json_extract(p.payload, '$.pmesMode') = 'online'
      AND lower(m.email) NOT LIKE '%@isatucmpc.coop'
      AND NOT EXISTS (SELECT 1 FROM membership_applications n
        WHERE lower(n.email) = lower(m.email) AND n.created_at > m.created_at)
      AND NOT EXISTS (SELECT 1 FROM pmes_attempts a JOIN pmes_sessions s ON s.id = a.session_id
        WHERE (a.passed = 1 AND (lower(a.email) = lower(m.email) OR (a.id_type = 'application' AND a.id_number IN
                (SELECT n.no FROM membership_applications n WHERE lower(n.email) = lower(m.email)))))
           OR (s.mode = 'attendance' AND a.id_type = 'application' AND a.id_number = m.no))
    ORDER BY m.created_at`).bind(since)
    .all<{ no: string; full_name: string; email: string; created_at: string; quiz_started_at: string | null }>();

  return c.json({
    applicants: results.map(r => ({
      no: r.no,
      firstName: r.full_name.trim().split(/\s+/)[0] ?? '',
      email: r.email,
      appliedAt: r.created_at,
      quizStartedAt: r.quiz_started_at,
    })),
  });
});
