import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import worker, { type Env } from '../src/index';
import { issueApplicationNo } from '../src/membership/applications';
import { applicantFixture } from './fixtures/application-record';

const NOW = '2026-12-20T02:00:00.000Z';
const SECRET = 'fixture-reminder-secret-32-bytes-long';
const db = env.PMES_DB;
const ago = (days: number) => new Date(Date.parse(NOW) - days * 86400000).toISOString();
let limit: ReturnType<typeof vi.fn<Env['MF_PULL_RL']['limit']>>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  limit = vi.fn().mockResolvedValue({ success: true });
  await db.batch(['pmes_attempts', 'pmes_sessions', 'pmes_presenters', 'application_payloads', 'membership_applications', 'application_counters']
    .map(t => db.prepare(`DELETE FROM ${t}`)));
  await db.batch([
    db.prepare("INSERT INTO pmes_presenters (id, username, display_name, password_hash, password_salt, created_at) VALUES (1, 'p', 'P', 'h', 's', '2026-10-21T00:00:00Z')"),
    db.prepare("INSERT INTO pmes_sessions (id, code, session_date, venue, presenter_name, chair_name, presenter_id, created_at, mode) VALUES (1, 'Q', '2026-12', 'Online', 'P', 'C', 1, ?, 'quiz')").bind(NOW),
    db.prepare("INSERT INTO pmes_sessions (id, code, session_date, venue, presenter_name, chair_name, presenter_id, created_at, mode) VALUES (2, 'A', '2026-12-16', 'Office', 'P', 'C', 1, ?, 'attendance')").bind(NOW),
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function apply(days: number, opts: { email?: string; name?: string; pmesMode?: string; pulled?: boolean } = {}) {
  const record = { ...applicantFixture(), pmesMode: opts.pmesMode ?? 'online' } as ReturnType<typeof applicantFixture>;
  const no = await issueApplicationNo(db, { fullName: opts.name ?? 'Fixture Applicant', mobile: '09171234567', email: opts.email ?? 'fixture@example.com' },
    ago(days), record);
  if (opts.pulled) await db.prepare('UPDATE membership_applications SET pulled_at = ? WHERE no = ?').bind(NOW, no).run();
  return no;
}

let attemptSeq = 0;
async function attempt(no: string, session: 1 | 2, passed: 0 | 1 | null, email = 'fixture@example.com') {
  attemptSeq++;
  await db.prepare(`INSERT INTO pmes_attempts (id, session_id, attempt_no, id_type, id_number, full_name, mobile, email, consent_at, draw_json, started_at, status, passed)
    VALUES (?, ?, ?, 'application', ?, 'Fixture Applicant', '09171234567', ?, ?, '[]', ?, ?, ?)`)
    .bind(`a${attemptSeq}`, session, attemptSeq, no, email, ago(1), ago(1), passed === null ? 'started' : 'submitted', passed).run();
}

async function list(overrides: Partial<Env> = {}, authorization: string | null = `Bearer ${SECRET}`) {
  const headers = new Headers();
  if (authorization !== null) headers.set('Authorization', authorization);
  return worker.fetch(new Request('https://forms.example/api/reminders/pmes', { headers }),
    { ...env, PMES_REMINDER_SECRET: SECRET, MF_PULL_RL: { limit }, ...overrides } as Env, {} as ExecutionContext);
}

async function nos() {
  const res = await list();
  expect(res.status).toBe(200);
  return ((await res.json()) as { applicants: { no: string }[] }).applicants.map(a => a.no);
}

describe('GET /api/reminders/pmes', () => {
  it.each([null, 'Bearer wrong', SECRET, `Basic ${SECRET}`])('rejects bad authentication (%s)', async authorization => {
    await apply(4);
    const res = await list({}, authorization);
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain('fixture@example.com');
  });

  it.each([undefined, '', '  '])('fails closed when the secret is not set (%s)', async secret => {
    expect((await list({ PMES_REMINDER_SECRET: secret })).status).toBe(503);
  });

  it('honors the rate limit', async () => {
    limit.mockResolvedValue({ success: false });
    expect((await list()).status).toBe(429);
  });

  it('lists an online applicant with no quiz: first name, email, dates only', async () => {
    const no = await apply(4, { name: 'Maria Clara Santos' });
    const res = await list();
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ applicants: [{
      no, firstName: 'Maria', email: 'fixture@example.com', appliedAt: ago(4), quizStartedAt: null,
    }] });
  });

  it('reports when an unfinished or failed quiz started', async () => {
    const no = await apply(4);
    await attempt(no, 1, null);
    await attempt(no, 1, 0);
    const [a] = ((await (await list()).json()) as { applicants: { quizStartedAt: string }[] }).applicants;
    expect(a.quizStartedAt).toBe(ago(1));
  });

  it('leaves out passed, checked-in, in-person, pulled, staff-email and out-of-window applications', async () => {
    const keep = await apply(5, { email: 'keep@example.com' });
    await attempt(await apply(4, { email: 'passed@example.com' }), 1, 1, 'passed@example.com');
    await attempt(await apply(4, { email: 'walkin@example.com' }), 2, null, 'walkin@example.com');
    await apply(4, { email: 'f2f@example.com', pmesMode: 'in-person' });
    await apply(4, { email: 'pulled@example.com', pulled: true });
    await apply(4, { email: 'test@isatucmpc.coop' });
    await apply(11, { email: 'old@example.com' });
    expect(await nos()).toEqual([keep]);
  });

  it('lists only the newest application per email, and none once any of them passed', async () => {
    const older = await apply(6, { email: 'Dup@Example.com' });
    const newer = await apply(5, { email: 'dup@example.com' });
    expect(await nos()).toEqual([newer]);
    await attempt(older, 1, 1, 'other@example.com');
    expect(await nos()).toEqual([]);
  });

  it('leaves out an applicant who passed under a different application number with the same email', async () => {
    await apply(5, { email: 'same@example.com' });
    await db.prepare(`INSERT INTO pmes_attempts (id, session_id, attempt_no, id_type, id_number, full_name, mobile, email, consent_at, draw_json, started_at, status, passed)
      VALUES ('m1', 1, 1, 'member', '1234', 'X', '0917', 'SAME@example.com', ?, '[]', ?, 'submitted', 1)`).bind(ago(1), ago(1)).run();
    expect(await nos()).toEqual([]);
  });
});
