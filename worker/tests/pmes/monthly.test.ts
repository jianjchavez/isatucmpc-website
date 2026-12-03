// The nightly run opens the month's standing online session by itself and emails its code to the coop once.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index';
import { createSession } from '../../src/pmes/sessions';
import { ensureOnlineMonth } from '../../src/pmes/monthly';

const db = () => env.PMES_DB;
// 2026-12-01 02:00 Manila = 2026-11-30T18:00Z, when the '0 18 * * *' cron fires.
const RUN = '2026-11-30T18:00:00.000Z';
const NEXT = new Date(Date.parse(RUN) + 86400e3);
const testEnv = (over: Record<string, unknown> = {}) =>
  ({ ...env, PMES_SELF_PACED: 'on', PMES_ONLINE_PRESENTER: 'Online Presenter', TO_EMAIL: 'coop@example.com', RESEND_API_KEY: 'k', ...over }) as any;
const online = (sessionDate: string) =>
  createSession(db(), { sessionDate, venue: 'isatucmpc.coop (online)', presenterName: 'Online Presenter', chairName: 'Chair Name', presenterId: 1 });

type Sent = { to: string[]; subject: string; html: string };
let sent: Sent[];
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  sent = [];
  fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    return new Response('{"id":"x"}', { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  await db().batch(
    ['pmes_online_notices', 'pmes_overrides', 'pmes_certificates', 'pmes_counters', 'pmes_attempts', 'pmes_sessions', 'pmes_presenters'].map(t => db().prepare(`DELETE FROM ${t}`)),
  );
  await db()
    .prepare("INSERT INTO pmes_presenters (id, username, display_name, password_hash, password_salt, created_at) VALUES (1, 'p', 'Presenter', 'h', 's', '2026-10-21T00:00:00Z')")
    .run();
  await online('2026-11');
});
afterEach(() => vi.unstubAllGlobals());

const month = (m: string) => db().prepare('SELECT * FROM pmes_sessions WHERE session_date = ?').bind(m).all<any>().then(r => r.results);

describe('ensureOnlineMonth', () => {
  it('opens the Manila month from the last online month and emails the code to the coop', async () => {
    const r = await ensureOnlineMonth(testEnv(), new Date(RUN));
    const rows = await month('2026-12');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ venue: 'isatucmpc.coop (online)', presenter_name: 'Online Presenter', chair_name: 'Chair Name', presenter_id: 1, status: 'open', mode: 'quiz' });
    expect(r).toEqual({ status: 'sent', code: rows[0].code });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(['coop@example.com']);
    expect(sent[0].subject).toContain('December 2026');
    expect(sent[0].subject).toContain(rows[0].code);
    expect(sent[0].html).toContain(rows[0].code);
  });

  it('emails once per month', async () => {
    await ensureOnlineMonth(testEnv(), new Date(RUN));
    expect((await ensureOnlineMonth(testEnv(), NEXT)).status).toBe('already-sent');
    expect(await month('2026-12')).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('emails the code of a month an admin already opened, without opening another', async () => {
    const opened = await online('2026-12');
    expect(await ensureOnlineMonth(testEnv(), new Date(RUN))).toEqual({ status: 'sent', code: opened.code });
    expect(await month('2026-12')).toHaveLength(1);
  });

  it('leaves a month an admin closed alone', async () => {
    const opened = await online('2026-12');
    await db().prepare("UPDATE pmes_sessions SET status = 'closed' WHERE id = ?").bind(opened.id).run();
    expect((await ensureOnlineMonth(testEnv(), new Date(RUN))).status).toBe('closed');
    expect(sent).toHaveLength(0);
  });

  it('does nothing while the self-paced PMES is off', async () => {
    expect((await ensureOnlineMonth(testEnv({ PMES_SELF_PACED: 'off' }), new Date(RUN))).status).toBe('off');
    expect(await month('2026-12')).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('fails loudly when there is no earlier online month to copy the chair from', async () => {
    await db().prepare("DELETE FROM pmes_sessions WHERE session_date = '2026-11'").run();
    await expect(ensureOnlineMonth(testEnv(), new Date(RUN))).rejects.toThrow(/^online-month-no-template$/);
    expect(await month('2026-12')).toHaveLength(0);
  });

  it('retries a failed email on the next run', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('err', { status: 500 }));
    await expect(ensureOnlineMonth(testEnv(), new Date(RUN))).rejects.toThrow(/^online-month-email-failed$/);
    const rows = await month('2026-12');
    expect(rows).toHaveLength(1);
    expect(await ensureOnlineMonth(testEnv(), NEXT)).toEqual({ status: 'sent', code: rows[0].code });
    expect(await month('2026-12')).toHaveLength(1);
  });
});

describe('scheduled', () => {
  it('the nightly retention cron also opens the month', async () => {
    const controller = { scheduledTime: Date.parse(RUN), cron: '0 18 * * *', noRetry() {} } as ScheduledController;
    await worker.scheduled(controller, testEnv(), {} as ExecutionContext);
    expect(await month('2026-12')).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('reports a month failure after retention ran', async () => {
    fetchMock.mockImplementation(async () => new Response('err', { status: 500 }));
    const controller = { scheduledTime: Date.parse(RUN), cron: '0 18 * * *', noRetry() {} } as ScheduledController;
    await expect(worker.scheduled(controller, testEnv(), {} as ExecutionContext)).rejects.toThrow(/^online-month-failed$/);
  });

  it('the tip line cron does not open the month', async () => {
    const controller = { scheduledTime: Date.parse(RUN), cron: '0 0 * * *', noRetry() {} } as ScheduledController;
    await worker.scheduled(controller, testEnv(), {} as ExecutionContext);
    expect(await month('2026-12')).toHaveLength(0);
  });
});
