import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index';
import {
  __setIterationsForTest, generateKeyPair, newContentKey, newPhrase, open as openSealed, phraseAuthToken, protectWithPhrase, seal,
  unprotectWithPhrase, unwrapContentKey, wrapContentKey,
} from '~/lib/tipline-crypto';

const ORIGIN = 'https://isatucmpc.coop';
const API = 'https://forms.isatucmpc.coop/api/tipline';
const RESEND = 'https://api.resend.com/emails';
const MARKER = 'PLAINTEXT-MARKER-91c2 the reply about the canteen';
const CODE = 'WB-2026-007';
const TABLES = ['tip_cases', 'tip_case_keys', 'tip_reporter_keys', 'tip_messages', 'tip_files', 'tip_upload_tokens', 'tip_members']; // tip_events is append-only

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (u: Uint8Array) => new TextDecoder().decode(u);

let vault: Awaited<ReturnType<typeof generateKeyPair>>;
let rateOk: boolean;
const rlKeys: string[] = [];
const emails: { to: string[]; subject: string; html: string }[] = [];
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const flush = () => Promise.all(pending.splice(0));

const bindings = () => ({
  ...env,
  SITE_ORIGIN: ORIGIN,
  TURNSTILE_SECRET: 'test-turnstile-secret',
  RESEND_API_KEY: 'test-resend-key',
  TO_EMAIL: 'office@example.com',
  TIPLINE_VAULT_PUB: vault.pub,
  PUBLIC_RL: { limit: async ({ key }: { key: string }) => { rlKeys.push(key); return { success: rateOk }; } },
});

const post = (path: string, body: unknown) =>
  worker.fetch(new Request(`${API}${path}`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'cf-connecting-ip': '203.0.113.9', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), bindings(), ctx);

/** A case as intake leaves it: CK wrapped to the reporter key, reporter key protected by the phrase. */
async function makeCase() {
  const caseId = crypto.randomUUID();
  const ck = await newContentKey();
  const reporter = await generateKeyPair();
  const wrapped = await wrapContentKey(ck, caseId, reporter);
  const phrase = newPhrase();
  const authSalt = b64(crypto.getRandomValues(new Uint8Array(16)));
  const wp = await protectWithPhrase(reporter.privPkcs8, phrase);
  const authHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc(await phraseAuthToken(phrase, authSalt)))),
    b => b.toString(16).padStart(2, '0')).join('');
  await env.TIP_DB.batch([
    env.TIP_DB.prepare(`INSERT INTO tip_cases (id, code, received_at, channel, category, relationship, status, acknowledged_at, report_ct, report_iv)
      VALUES (?, ?, '2026-11-29T01:00:00.000Z', 'online', 'fraud-theft', 'member', 'acknowledged', '2026-11-30T01:00:00.000Z', 'x', 'y')`).bind(caseId, CODE),
    env.TIP_DB.prepare(`INSERT INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub) VALUES (?, ?, 'reporter', ?, ?)`)
      .bind(caseId, wrapped.fingerprint, `${wrapped.iv}.${wrapped.ct}`, wrapped.ephPub),
    env.TIP_DB.prepare('INSERT INTO tip_reporter_keys (case_id, wrapped_priv, wrap_salt, auth_salt, auth_hash) VALUES (?, ?, ?, ?, ?)')
      .bind(caseId, `${wp.iv}.${wp.ct}`, wp.salt, authSalt, authHash),
  ]);
  const msg = await seal(ck, enc('The committee received your report.'));
  await env.TIP_DB.prepare(`INSERT INTO tip_messages (id, case_id, author, member_id, created_at, body_ct, iv)
    VALUES ('m1', ?, 'member', 'a', '2026-11-30T02:00:00.000Z', ?, ?)`).bind(caseId, msg.ct, msg.iv).run();
  return { caseId, ck, phrase };
}

/** What the follow-up page does: fetch salts, derive the token from the phrase. */
async function tokenFor(code: string, phrase: string) {
  const res = await post('/follow-up/salts', { code });
  const salts = await res.json<{ authSalt: string; wrapSalt: string }>();
  return { salts, authToken: await phraseAuthToken(phrase, salts.authSalt) };
}

const addMember = (id: string, status: string, email: string | null) =>
  env.TIP_DB.prepare(`INSERT INTO tip_members (id, username, display_name, display_role, alert_email, role, status)
    VALUES (?, ?, ?, 'Member', ?, 'ethics', ?)`).bind(id, `user-${id}`, `Test Member ${id}`, email, status).run();

beforeAll(async () => {
  __setIterationsForTest(1000);
  vault = await generateKeyPair();
});

beforeEach(async () => {
  rateOk = true;
  rlKeys.length = 0;
  pending.length = 0;
  emails.length = 0;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === RESEND) { emails.push(JSON.parse(String(init?.body))); return Response.json({ id: 'test' }); }
    throw new Error(`Unexpected outbound call ${url}`);
  }));
  await env.TIP_DB.batch(TABLES.map(t => env.TIP_DB.prepare(`DELETE FROM ${t}`)));
  await addMember('a', 'active', 'member-a@example.com');
  await addMember('d', 'inactive', 'former@example.com');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('reporter follow-up', () => {
  it('correct token returns status and sealed thread', async () => {
    const { caseId, phrase } = await makeCase();
    const { salts, authToken } = await tokenFor(CODE, phrase);
    const res = await post('/follow-up', { code: CODE, authToken });
    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body).toMatchObject({
      status: 'acknowledged', receivedAt: '2026-11-29T01:00:00.000Z', acknowledgedAt: '2026-11-30T01:00:00.000Z', closedAt: null, caseId,
    });
    expect(body.wrappedPriv.salt).toBe(salts.wrapSalt);
    // The browser can open the whole thread with the phrase alone.
    const priv = await unprotectWithPhrase(body.wrappedPriv, phrase);
    const ck = await unwrapContentKey(body.reporterKey, caseId, priv);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]).toMatchObject({ author: 'member', createdAt: '2026-11-30T02:00:00.000Z' });
    expect(dec(await openSealed(ck, body.messages[0]))).toBe('The committee received your report.');
    expect(JSON.stringify(body)).not.toContain('member_id');
    expect(rlKeys).toEqual(['tipfu:203.0.113.9', 'tipfu:203.0.113.9']);
  });

  it('wrong token 401 and counts', async () => {
    await makeCase();
    const res = await post('/follow-up', { code: CODE, authToken: b64(crypto.getRandomValues(new Uint8Array(32))) });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
    const row = await env.TIP_DB.prepare('SELECT failed_attempts, locked_until FROM tip_reporter_keys').first();
    expect(row).toEqual({ failed_attempts: 1, locked_until: null });
  });

  it('success resets the failure count', async () => {
    const { phrase } = await makeCase();
    await post('/follow-up', { code: CODE, authToken: 'wrong-token' });
    const { authToken } = await tokenFor(CODE, phrase);
    expect((await post('/follow-up', { code: CODE, authToken })).status).toBe(200);
    expect(await env.TIP_DB.prepare('SELECT failed_attempts FROM tip_reporter_keys').first('failed_attempts')).toBe(0);
  });

  it('10 failures lock for one hour, then unlock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2026-12-03T00:00:00Z');
    vi.setSystemTime(start);
    const { phrase } = await makeCase();
    const { authToken } = await tokenFor(CODE, phrase);
    for (let i = 1; i <= 9; i++) expect((await post('/follow-up', { code: CODE, authToken: `wrong${i}` })).status).toBe(401);
    const tenth = await post('/follow-up', { code: CODE, authToken: 'wrong10' });
    expect(tenth.status).toBe(423);
    expect(await tenth.json()).toEqual({ error: 'locked' });
    expect(await env.TIP_DB.prepare('SELECT locked_until FROM tip_reporter_keys').first('locked_until'))
      .toBe(new Date(start.getTime() + 3600_000).toISOString());
    // Locked even with the right token, and replies are refused too.
    vi.setSystemTime(new Date(start.getTime() + 59 * 60_000));
    expect((await post('/follow-up', { code: CODE, authToken })).status).toBe(423);
    expect((await post('/follow-up/messages', { code: CODE, authToken, body: { iv: 'AAAAAAAAAAAAAAAA', ct: 'abc' }, filesExpected: 0 })).status).toBe(423);
    // After the hour the right token works and the count starts over.
    vi.setSystemTime(new Date(start.getTime() + 61 * 60_000));
    expect((await post('/follow-up', { code: CODE, authToken })).status).toBe(200);
    expect(await env.TIP_DB.prepare('SELECT failed_attempts, locked_until FROM tip_reporter_keys').first())
      .toEqual({ failed_attempts: 0, locked_until: null });
    // A fresh failure after an expired lock counts from one, not eleven.
    expect((await post('/follow-up', { code: CODE, authToken: 'wrong' })).status).toBe(401);
  });

  it('unknown code gets stable fake salts of the same shape', async () => {
    const { phrase } = await makeCase();
    const real = await (await post('/follow-up/salts', { code: CODE })).json<Record<string, string>>();
    const fake1 = await (await post('/follow-up/salts', { code: 'WB-2026-900' })).json<Record<string, string>>();
    const fake2 = await (await post('/follow-up/salts', { code: 'WB-2026-900' })).json<Record<string, string>>();
    const other = await (await post('/follow-up/salts', { code: 'WB-2026-901' })).json<Record<string, string>>();
    expect(fake1).toEqual(fake2);
    expect(other).not.toEqual(fake1);
    expect(Object.keys(fake1).sort()).toEqual(Object.keys(real).sort());
    for (const k of ['authSalt', 'wrapSalt']) {
      expect(fake1[k]).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(fake1[k].length).toBe(real[k].length);
    }
    expect(fake1.authSalt).not.toBe(fake1.wrapSalt);
    // Unknown code + any token: same 401 as a wrong token on a real code.
    const unknown = await post('/follow-up', { code: 'WB-2026-900', authToken: await phraseAuthToken(phrase, fake1.authSalt) });
    const wrong = await post('/follow-up', { code: CODE, authToken: 'wrong' });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual(await wrong.json());
  });

  it('refuses malformed bodies and rate-limited callers', async () => {
    await makeCase();
    expect((await post('/follow-up/salts', { code: 'not-a-code' })).status).toBe(400);
    expect((await post('/follow-up', { code: CODE, authToken: 'x', extra: 1 })).status).toBe(400);
    rateOk = false;
    expect((await post('/follow-up/salts', { code: CODE })).status).toBe(429);
  });

  it('reply is stored sealed and alerts members without content', async () => {
    const { caseId, ck, phrase } = await makeCase();
    const { authToken } = await tokenFor(CODE, phrase);
    const body = await seal(ck, enc(MARKER));
    const res = await post('/follow-up/messages', { code: CODE, authToken, body, filesExpected: 2 });
    expect(res.status).toBe(201);
    const { messageId, uploads } = await res.json<{ messageId: string; uploads: { slot: number; token: string }[] }>();
    expect(uploads.map(u => u.slot)).toEqual([1, 2]);
    await flush();

    const row = await env.TIP_DB.prepare('SELECT case_id, author, member_id, body_ct, iv FROM tip_messages WHERE id = ?').bind(messageId).first();
    expect(row).toEqual({ case_id: caseId, author: 'reporter', member_id: null, body_ct: body.ct, iv: body.iv });
    const tokens = await env.TIP_DB.prepare('SELECT message_id FROM tip_upload_tokens').all();
    expect(tokens.results).toEqual([{ message_id: messageId }, { message_id: messageId }]);
    expect(await env.TIP_DB.prepare('SELECT case_id, member_id, kind FROM tip_events WHERE case_id = ?').bind(caseId).all().then(r => r.results))
      .toEqual([{ case_id: caseId, member_id: null, kind: 'message' }]);

    // The thread now shows the reply, sealed.
    const thread = await (await post('/follow-up', { code: CODE, authToken })).json<any>();
    expect(thread.messages.map((m: any) => m.author)).toEqual(['member', 'reporter']);

    // Members learn only that there is a new message on the code.
    expect(emails.map(e => e.to)).toEqual([['member-a@example.com']]);
    expect(emails[0].html).toContain(`There is a new message on ${CODE}`);
    expect(JSON.stringify(emails)).not.toContain('canteen');

    // Upload tokens attach files to the reply, not the original report.
    const bytes = crypto.getRandomValues(new Uint8Array(1000));
    const put = await worker.fetch(new Request(`${API}/reports/${caseId}/files/1`, {
      method: 'PUT',
      headers: { origin: ORIGIN, 'x-upload-token': uploads[0].token, 'x-iv': 'AAAAAAAAAAAAAAAA', 'content-type': 'application/octet-stream' },
      body: bytes,
    }), bindings(), ctx);
    expect(put.status).toBe(200);
    expect(await env.TIP_DB.prepare('SELECT message_id FROM tip_files').first('message_id')).toBe(messageId);
  });

  it('reply with a wrong token is refused and stores nothing', async () => {
    const { ck } = await makeCase();
    const res = await post('/follow-up/messages', { code: CODE, authToken: 'wrong', body: await seal(ck, enc(MARKER)), filesExpected: 0 });
    expect(res.status).toBe(401);
    expect(await env.TIP_DB.prepare("SELECT COUNT(*) AS n FROM tip_messages WHERE author = 'reporter'").first('n')).toBe(0);
    expect(emails).toHaveLength(0);
  });
});
