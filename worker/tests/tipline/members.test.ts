import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index';
import {
  __setIterationsForTest, fingerprintOf, generateKeyPair, newContentKey, protectPrivateKey, unwrapContentKey, wrapContentKey,
} from '~/lib/tipline-crypto';
import { bootstrapInvite } from '../../scripts/tipline-bootstrap.mjs';
import { vaultKey } from '../../scripts/tipline-vault-key.mjs';

const ORIGIN = 'https://isatucmpc.coop';
const API = 'https://forms.isatucmpc.coop/api/tipline';
const RESEND = 'https://api.resend.com/emails';
const BOARD_CHAIR = 'board-chair@example.com';
const PASSWORD = 'correct horse battery staple';
const TABLES = ['tip_cases', 'tip_case_keys', 'tip_members', 'tip_invites', 'tip_grants', 'tip_blocks']; // tip_events is append-only

type Kp = Awaited<ReturnType<typeof generateKeyPair>>;
type Enrolled = { id: string; kp: Kp; username: string };

const emails: { to: string[]; subject: string; html: string }[] = [];
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const flush = () => Promise.all(pending.splice(0));
let rateOk = true;
const rlKeys: string[] = [];
let vault: Kp;

const bindings = () => ({
  ...env,
  SITE_ORIGIN: ORIGIN,
  SITE_URL: 'https://isatucmpc.coop',
  RESEND_API_KEY: 'test-resend-key',
  TIPLINE_RECIPIENT_ALERT_TO: BOARD_CHAIR,
  TIPLINE_VAULT_PUB: vault.pub,
  PUBLIC_RL: { limit: async ({ key }: { key: string }) => { rlKeys.push(key); return { success: rateOk }; } },
});

const call = (method: string, path: string, body?: unknown, token?: string) =>
  worker.fetch(new Request(`${API}${path}`, {
    method,
    headers: {
      origin: ORIGIN, 'cf-connecting-ip': '203.0.113.9', 'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), bindings(), ctx);

const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
const sha = async (s: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

/** An invite row as POST /invites or the bootstrap script leaves it. */
async function invite(username: string, opts: { role?: 'ethics' | 'audit'; activate?: boolean; replaces?: string } = {}) {
  const token = `tok-${crypto.randomUUID()}`;
  await env.TIP_DB.prepare(`INSERT INTO tip_invites (id, token_hash, role, display_role, username, replaces_member_id, activate_on_enroll, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), await sha(token), opts.role ?? 'ethics',
    opts.role === 'audit' ? 'Audit Committee Member' : 'Ethics Committee Member', username.toLowerCase(), opts.replaces ?? null,
    opts.activate ? 1 : 0, new Date(Date.now() + 86_400_000).toISOString()).run();
  return token;
}

async function enrolBody(inviteToken: string, username: string, kp?: Kp) {
  const k = kp ?? await generateKeyPair();
  return { kp: k, body: {
    inviteToken, username, password: PASSWORD, pub: k.pub, fingerprint: k.fingerprint,
    wrappedPriv: await protectPrivateKey(k.privPkcs8, 'apple river stone cloud lamp'),
    displayName: `Test ${username}`, alertEmail: `${username}@example.com`,
  } };
}

async function enrol(inviteToken: string, username: string): Promise<Enrolled & { status: string }> {
  const { kp, body } = await enrolBody(inviteToken, username);
  const res = await call('POST', '/auth/enroll', body);
  expect(res.status, await res.clone().text()).toBe(200);
  const { status } = await res.json<{ status: string }>();
  const row = await env.TIP_DB.prepare("SELECT id FROM tip_members WHERE fingerprint = ?").bind(kp.fingerprint).first<{ id: string }>();
  return { id: row!.id, kp, username, status };
}

async function login(username: string, password = PASSWORD) {
  const res = await call('POST', '/auth/login', { username, password });
  return { res, body: res.status === 200 ? await res.json<any>() : null };
}
const tokenOf = async (username: string) => (await login(username)).body.token as string;

/** The first Chair (bootstrap invite) and their session token. */
async function chair() {
  const m = await enrol(await invite('chair', { activate: true }), 'chair');
  return { ...m, token: await tokenOf('chair') };
}

async function addCase(disposed = false) {
  const id = crypto.randomUUID();
  await env.TIP_DB.prepare(`INSERT INTO tip_cases (id, code, received_at, channel, status, disposed_at)
    VALUES (?, ?, '2026-11-29T01:00:00.000Z', 'online', 'received', ?)`)
    .bind(id, `WB-2026-${Math.floor(Math.random() * 1e6)}`, disposed ? '2026-11-30T00:00:00.000Z' : null).run();
  return id;
}

const statusOf = (id: string) => env.TIP_DB.prepare('SELECT status FROM tip_members WHERE id = ?').bind(id).first<{ status: string }>().then(r => r?.status);
const events = (kind: string) => env.TIP_DB.prepare('SELECT member_id, detail FROM tip_events WHERE kind = ? ORDER BY id').bind(kind).all<{ member_id: string; detail: string }>().then(r => r.results);

beforeAll(async () => { __setIterationsForTest(1000); vault = await generateKeyPair(); });

beforeEach(async () => {
  rateOk = true;
  rlKeys.length = 0;
  emails.length = 0;
  pending.length = 0;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === RESEND) { emails.push(JSON.parse(String(init?.body))); return Response.json({ id: 'test' }); }
    throw new Error(`Unexpected outbound call ${url}`);
  }));
  await env.TIP_DB.batch(TABLES.map(t => env.TIP_DB.prepare(`DELETE FROM ${t}`)));
});

afterEach(async () => {
  await flush();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('invites and enrolment', () => {
  it('invite is single-use and expires after 7 days', async () => {
    const c = await chair();
    const res = await call('POST', '/invites', { role: 'ethics', displayRole: 'Ethics Committee Member', username: 'Member1' }, c.token);
    expect(res.status).toBe(200);
    const { inviteUrl } = await res.json<{ inviteUrl: string }>();
    expect(inviteUrl).toMatch(/^https:\/\/isatucmpc\.coop\/ethics\/enroll\/#[A-Za-z0-9_-]{40,}$/);
    const token = inviteUrl.split('#')[1];
    // Stored hashed, never the token itself; expires 7 days out.
    const row = await env.TIP_DB.prepare('SELECT * FROM tip_invites WHERE token_hash = ?').bind(await sha(token)).first<any>();
    expect(row).toMatchObject({ role: 'ethics', display_role: 'Ethics Committee Member', username: 'member1', replaces_member_id: null, activate_on_enroll: 0, used_at: null });
    // The invite is logged with role and username, never the token.
    const inv = (await events('invite')).at(-1)!;
    expect(inv).toEqual({ member_id: c.id, detail: 'ethics member1' });
    expect(JSON.stringify(await env.TIP_DB.prepare('SELECT * FROM tip_invites').all())).not.toContain(token);
    const days = (Date.parse(row.expires_at) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThanOrEqual(7);

    const first = await enrol(token, 'member1');
    expect(first.status).toBe('pending');
    const again = await call('POST', '/auth/enroll', (await enrolBody(token, 'member1')).body);
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: 'invite-invalid' });

    // A fresh invite past 7 days is refused.
    const res2 = await call('POST', '/invites', { role: 'audit', displayRole: 'Audit Committee Member', username: 'member3' }, c.token);
    const late = (await res2.json<{ inviteUrl: string }>()).inviteUrl.split('#')[1];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 7 * 86_400_000 + 1000);
    const expired = await call('POST', '/auth/enroll', (await enrolBody(late, 'member3')).body);
    expect(expired.status).toBe(400);
    expect(await expired.json()).toEqual({ error: 'invite-invalid' });
  });

  it('only an active ethics member issues invites', async () => {
    await chair();
    const p = await enrol(await invite('pending1'), 'pending1');
    const res = await call('POST', '/invites', { role: 'ethics', displayRole: 'X', username: 'someone' }, await tokenOf(p.username));
    expect(res.status).toBe(403);
    expect((await call('POST', '/invites', { role: 'ethics', displayRole: 'X', username: 'someone' })).status).toBe(401);
  });

  it('enrol rejects a fingerprint that does not match pub', async () => {
    const token = await invite('member1');
    const { body } = await enrolBody(token, 'member1');
    const other = await generateKeyPair();
    const res = await call('POST', '/auth/enroll', { ...body, fingerprint: other.fingerprint });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'fingerprint-mismatch' });
    // The invite was not burnt by the refused attempt.
    expect((await enrol(token, 'member1')).status).toBe('pending');
  });

  it('enrol rejects unknown fields and a bad alert email', async () => {
    const token = await invite('member1');
    const { body } = await enrolBody(token, 'member1');
    expect((await call('POST', '/auth/enroll', { ...body, extra: 1 })).status).toBe(400);
    expect((await call('POST', '/auth/enroll', { ...body, alertEmail: 'not-an-email' })).status).toBe(400);
    expect((await call('POST', '/auth/enroll', { ...body, pub: 'AAAA' })).status).toBe(400);
  });

  it('bootstrap invite activates on enrol, others stay pending', async () => {
    const c = await chair();
    expect(await statusOf(c.id)).toBe('active');
    const m = await enrol(await invite('member1'), 'member1');
    expect(m.status).toBe('pending');
    expect(await statusOf(m.id)).toBe('pending');
    // A second bootstrap invite while an active Ethics member exists does not self-activate ...
    const late = await enrol(await invite('member2', { activate: true }), 'member2');
    expect(late.status).toBe('pending');
    // ... and cannot take over the Chair's username either.
    const { body } = await enrolBody(await invite('chair', { activate: true }), 'chair');
    const res = await call('POST', '/auth/enroll', body);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'username-taken' });
    expect((await login('chair')).body.member).toMatchObject({ id: c.id, status: 'active' });
    const mine = new Set([c.id, m.id, late.id]);
    expect((await events('enroll')).filter(e => mine.has(e.member_id))).toHaveLength(3);
    await flush();
    // The bootstrap activation is alerted like any other activation.
    expect(emails.some(e => e.to.includes(BOARD_CHAIR) && e.html.includes(c.kp.fingerprint))).toBe(true);
  });

  it('login returns the token, member and wrapped key; wrong password is a generic 401', async () => {
    const c = await chair();
    const { res, body } = await login('CHAIR');
    expect(res.status).toBe(200);
    expect(body.member).toEqual({ id: c.id, role: 'ethics', displayRole: 'Ethics Committee Member', status: 'active', fingerprint: c.kp.fingerprint });
    expect(Object.keys(body.wrappedPriv).sort()).toEqual(['ct', 'iv', 'salt']);
    expect(body.token).toMatch(/^[^.]+\.\d+\.[0-9a-f]{64}$/);
    const exp = Number(body.token.split('.')[1]);
    expect(exp - Date.now()).toBeGreaterThan(8 * 3600_000 - 60_000);
    expect(exp - Date.now()).toBeLessThanOrEqual(8 * 3600_000);
    const wrong = await login('chair', 'wrong password');
    const unknown = await login('nobody', PASSWORD);
    expect(wrong.res.status).toBe(401);
    expect(unknown.res.status).toBe(401);
    expect(await wrong.res.json()).toEqual(await unknown.res.json());
    expect(rlKeys.filter(k => k.startsWith('tiplogin:'))).toEqual(Array(4).fill('tiplogin:203.0.113.9'));
    rateOk = false;
    expect((await login('chair')).res.status).toBe(429);
  });

  it('a session expires after 8 hours', async () => {
    const c = await chair();
    expect((await call('GET', '/members', undefined, c.token)).status).toBe(200);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 8 * 3600_000 + 1000);
    expect((await call('GET', '/members', undefined, c.token)).status).toBe(401);
  });

  it('re-enrolment deactivates the old key and needs activation', async () => {
    const c = await chair();
    const m = await enrol(await invite('member1'), 'member1');
    const second = await enrol(await invite('member2'), 'member2');
    expect((await call('POST', `/members/${second.id}/activate`, { keys: [] }, c.token)).status).toBe(200);
    const caseId = await addCase();
    const ck = await newContentKey();
    let res = await call('POST', `/members/${m.id}/activate`, { keys: [{ caseId, wrapped: await wrapContentKey(ck, caseId, m.kp) }] }, c.token);
    expect(res.status).toBe(200);
    const oldToken = await tokenOf('member1');

    // The member forgot the passphrase: the Chair issues a re-enrolment invite for the same username.
    res = await call('POST', '/invites', { role: 'ethics', displayRole: 'Ethics Committee Member', username: 'member1', replacesMemberId: m.id }, c.token);
    expect(res.status).toBe(200);
    const again = await enrol((await res.json<{ inviteUrl: string }>()).inviteUrl.split('#')[1], 'member1');
    expect(again.status).toBe('pending');
    // Until the new key is activated, the old one stays active with its keys.
    expect(await statusOf(m.id)).toBe('active');
    const keyCount = (fp: string) => env.TIP_DB.prepare('SELECT COUNT(*) AS n FROM tip_case_keys WHERE recipient_fingerprint = ?').bind(fp).first('n');
    expect(await keyCount(m.kp.fingerprint)).toBe(1);
    const listed = await (await call('GET', '/members', undefined, oldToken)).json<{ members: any[] }>();
    expect(listed.members.find(x => x.id === again.id)).toMatchObject({ status: 'pending', replacesMemberId: m.id });
    // Sign-in reaches the new, pending key.
    const { body } = await login('member1');
    expect(body.member).toMatchObject({ id: again.id, status: 'pending', fingerprint: again.kp.fingerprint });
    expect((await call('GET', '/members', undefined, body.token)).status).toBe(403);
    // The old row cannot approve its own replacement.
    expect((await call('POST', `/members/${again.id}/activate`, { keys: [] }, oldToken)).status).toBe(403);

    // The Chair issued the re-enrolment invite, so the Chair may not activate its key (two-person rule) ...
    const rekey = { keys: [{ caseId, wrapped: await wrapContentKey(ck, caseId, again.kp) }] };
    res = await call('POST', `/members/${again.id}/activate`, rekey, c.token);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'issuer-cannot-activate' });
    // ... another member re-seals the case to the new key: the swap happens in one step.
    res = await call('POST', `/members/${again.id}/activate`, rekey, await tokenOf('member2'));
    expect(res.status).toBe(200);
    expect(await statusOf(again.id)).toBe('active');
    expect(await statusOf(m.id)).toBe('inactive');
    expect(await keyCount(m.kp.fingerprint)).toBe(0);
    expect(await events('deactivate')).toContainEqual({ member_id: second.id, detail: `${m.id} ${m.kp.fingerprint}` });
    expect((await call('GET', '/members', undefined, oldToken)).status).toBe(401);
    const row = await env.TIP_DB.prepare('SELECT wrapped_ck, eph_pub FROM tip_case_keys WHERE case_id = ? AND recipient_fingerprint = ?')
      .bind(caseId, again.kp.fingerprint).first<{ wrapped_ck: string; eph_pub: string }>();
    const [wiv, wct] = row!.wrapped_ck.split('.');
    const stored = { fingerprint: again.kp.fingerprint, ephPub: row!.eph_pub, iv: wiv, ct: wct };
    expect(await unwrapContentKey(stored, caseId, again.kp.privPkcs8)).toBe(ck);
    await expect(unwrapContentKey(stored, caseId, m.kp.privPkcs8)).rejects.toThrow();
  });

  it('an invite for one username cannot enrol another', async () => {
    const token = await invite('member1');
    const res = await call('POST', '/auth/enroll', (await enrolBody(token, 'member2')).body);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'invite-mismatch' });
    expect((await enrol(token, 'MEMBER1')).status).toBe('pending');
  });

  it('enrolling over an existing username without a replaces invite is refused; the member keeps status and keys', async () => {
    const c = await chair();
    const m = await enrol(await invite('member1'), 'member1');
    const caseId = await addCase();
    await call('POST', `/members/${m.id}/activate`, { keys: [{ caseId, wrapped: await wrapContentKey(await newContentKey(), caseId, m.kp) }] }, c.token);
    // POST /invites refuses it ...
    let res = await call('POST', '/invites', { role: 'ethics', displayRole: 'X', username: 'MEMBER1' }, c.token);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'username-taken' });
    // ... and a replaces id must name that username's member, same role.
    res = await call('POST', '/invites', { role: 'audit', displayRole: 'X', username: 'member1', replacesMemberId: m.id }, c.token);
    expect(res.status).toBe(409);
    res = await call('POST', '/invites', { role: 'ethics', displayRole: 'X', username: 'member2', replacesMemberId: m.id }, c.token);
    expect(res.status).toBe(409);
    // A stray invite row without replaces is refused at enrolment too.
    const { body } = await enrolBody(await invite('member1'), 'member1');
    res = await call('POST', '/auth/enroll', body);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'username-taken' });
    expect(await statusOf(m.id)).toBe('active');
    expect(await env.TIP_DB.prepare('SELECT COUNT(*) AS n FROM tip_case_keys WHERE recipient_fingerprint = ?').bind(m.kp.fingerprint).first('n')).toBe(1);
  });

  it('enrolling with the vault key or a key already holding case keys is refused', async () => {
    const vaultBody = { ...(await enrolBody(await invite('member1'), 'member1', vault)).body };
    let res = await call('POST', '/auth/enroll', vaultBody);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'key-in-use' });
    const reporter = await generateKeyPair();
    const caseId = await addCase();
    await env.TIP_DB.prepare("INSERT INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub) VALUES (?, ?, 'reporter', 'a.b', 'c')")
      .bind(caseId, reporter.fingerprint).run();
    res = await call('POST', '/auth/enroll', (await enrolBody(await invite('member2'), 'member2', reporter)).body);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'key-in-use' });
  });

  it('enrolment is rate limited and a short session secret is refused', async () => {
    const token = await invite('member1');
    rateOk = false;
    expect((await call('POST', '/auth/enroll', (await enrolBody(token, 'member1')).body)).status).toBe(429);
    expect(rlKeys).toContain('tipenroll:203.0.113.9');
    rateOk = true;
    await enrol(token, 'member1');
    const short = await worker.fetch(new Request(`${API}/auth/login`, {
      method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'member1', password: PASSWORD }),
    }), { ...bindings(), TIPLINE_SESSION_SECRET: 'x'.repeat(31) }, ctx);
    expect(short.status).toBe(503);
    expect(await short.json()).toEqual({ error: 'not-configured' });
  });

  it('pending member token cannot list cases', async () => {
    await chair();
    const p = await enrol(await invite('member1'), 'member1');
    const token = await tokenOf(p.username);
    expect((await call('GET', '/cases', undefined, token)).status).toBe(403);
    expect((await call('GET', '/members', undefined, token)).status).toBe(403);
    expect((await call('GET', '/cases')).status).toBe(401);
    expect((await call('GET', '/cases', undefined, `${p.id}.9999999999999.${'0'.repeat(64)}`)).status).toBe(401);
  });

  it('GET /members lists status, fingerprint, public key and activatedBy, never secrets', async () => {
    const c = await chair();
    const m = await enrol(await invite('auditor', { role: 'audit' }), 'auditor');
    await call('POST', `/members/${m.id}/activate`, { keys: [] }, c.token);
    const res = await call('GET', '/members', undefined, c.token);
    const { members } = await res.json<{ members: any[] }>();
    const row = members.find(x => x.id === m.id);
    expect(row).toMatchObject({ role: 'audit', status: 'active', fingerprint: m.kp.fingerprint, pub: m.kp.pub, activatedBy: c.id, replacesMemberId: null });
    const text = JSON.stringify(members);
    for (const secret of ['password', 'wrapped', 'salt', 'alert', 'username']) expect(text.toLowerCase()).not.toContain(secret);
  });
});

describe('activation and deactivation', () => {
  it('member cannot activate self', async () => {
    const c = await chair();
    const res = await call('POST', `/members/${c.id}/activate`, { keys: [] }, c.token);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'not-self' });
  });

  it('audit member cannot activate anyone', async () => {
    const c = await chair();
    const a = await enrol(await invite('auditor', { role: 'audit' }), 'auditor');
    expect((await call('POST', `/members/${a.id}/activate`, { keys: [] }, c.token)).status).toBe(200);
    const m = await enrol(await invite('member1'), 'member1');
    const res = await call('POST', `/members/${m.id}/activate`, { keys: [] }, await tokenOf('auditor'));
    expect(res.status).toBe(403);
    expect(await statusOf(m.id)).toBe('pending');
    // ... nor deactivate anyone.
    expect((await call('POST', `/members/${c.id}/deactivate`, {}, await tokenOf('auditor'))).status).toBe(403);
  });

  it('audit target takes no keys', async () => {
    const c = await chair();
    const caseId = await addCase();
    const a = await enrol(await invite('auditor', { role: 'audit' }), 'auditor');
    const w = await wrapContentKey(await newContentKey(), caseId, a.kp);
    const res = await call('POST', `/members/${a.id}/activate`, { keys: [{ caseId, wrapped: w }] }, c.token);
    expect(res.status).toBe(400);
    expect(await statusOf(a.id)).toBe('pending');
  });

  it('ethics activation without keys for every case → 409', async () => {
    const c = await chair();
    const m = await enrol(await invite('member1'), 'member1');
    const open = [await addCase(), await addCase()];
    await addCase(true); // disposed: needs no key
    const ck = await newContentKey();
    const wrap = (caseId: string) => wrapContentKey(ck, caseId, m.kp).then(wrapped => ({ caseId, wrapped }));

    let res = await call('POST', `/members/${m.id}/activate`, { keys: [await wrap(open[0])] }, c.token);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'incomplete-rekey' });
    // A key for an unknown case, a duplicate, or one sealed to another fingerprint is refused too.
    res = await call('POST', `/members/${m.id}/activate`, { keys: [await wrap(open[0]), await wrap(open[0])] }, c.token);
    expect(res.status).toBe(409);
    res = await call('POST', `/members/${m.id}/activate`, { keys: [await wrap(open[0]), await wrap(open[1]), await wrap(crypto.randomUUID())] }, c.token);
    expect(res.status).toBe(409);
    const stranger = await generateKeyPair();
    res = await call('POST', `/members/${m.id}/activate`, {
      keys: [await wrap(open[0]), { caseId: open[1], wrapped: await wrapContentKey(ck, open[1], stranger) }],
    }, c.token);
    expect(res.status).toBe(409);
    expect(await statusOf(m.id)).toBe('pending');
    expect(await env.TIP_DB.prepare('SELECT COUNT(*) AS n FROM tip_case_keys').first('n')).toBe(0);

    res = await call('POST', `/members/${m.id}/activate`, { keys: [await wrap(open[0]), await wrap(open[1])] }, c.token);
    expect(res.status).toBe(200);
    expect(await statusOf(m.id)).toBe('active');
    const rows = await env.TIP_DB.prepare('SELECT * FROM tip_case_keys WHERE recipient_fingerprint = ? ORDER BY case_id')
      .bind(m.kp.fingerprint).all<any>();
    expect(rows.results.map(r => r.recipient_kind)).toEqual(['member', 'member']);
    // The stored wrap opens with the new member's private key.
    const row = rows.results.find(r => r.case_id === open[0]);
    const [iv, ct] = row.wrapped_ck.split('.');
    expect(await unwrapContentKey({ fingerprint: m.kp.fingerprint, ephPub: row.eph_pub, iv, ct }, open[0], m.kp.privPkcs8)).toBe(ck);
    expect(await events('activate')).toContainEqual({ member_id: c.id, detail: `${m.id} ${m.kp.fingerprint}` });
    // Activating twice is refused.
    expect((await call('POST', `/members/${m.id}/activate`, { keys: [await wrap(open[0]), await wrap(open[1])] }, c.token)).status).toBe(409);
  });

  it('activation and deactivation alert all key holders and the Board Chair address', async () => {
    const c = await chair();
    const m = await enrol(await invite('member1'), 'member1');
    const caseId = await addCase();
    // The Chair keeps a key for the case, so member1 can leave without orphaning it.
    await env.TIP_DB.prepare("INSERT INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub) VALUES (?, ?, 'member', 'a.b', 'c')")
      .bind(caseId, c.kp.fingerprint).run();
    await flush();
    emails.length = 0;
    const res = await call('POST', `/members/${m.id}/activate`,
      { keys: [{ caseId, wrapped: await wrapContentKey(await newContentKey(), caseId, m.kp) }] }, c.token);
    expect(res.status).toBe(200);
    await flush();
    expect(emails.map(e => e.to[0]).sort()).toEqual([BOARD_CHAIR, 'chair@example.com', 'member1@example.com']);
    for (const e of emails) {
      expect(e.to).toHaveLength(1);
      expect(e.html).toContain(m.kp.fingerprint);
      expect(e.html).toContain(c.kp.fingerprint);
      expect(e.html).not.toContain(caseId);
      expect(e.html).not.toContain('WB-');
    }

    emails.length = 0;
    const d = await call('POST', `/members/${m.id}/deactivate`, {}, c.token);
    expect(d.status).toBe(200);
    expect(await statusOf(m.id)).toBe('inactive');
    expect(await env.TIP_DB.prepare('SELECT COUNT(*) AS n FROM tip_case_keys WHERE recipient_fingerprint = ?').bind(m.kp.fingerprint).first('n')).toBe(0);
    expect(await events('deactivate')).toContainEqual({ member_id: c.id, detail: `${m.id} ${m.kp.fingerprint}` });
    await flush();
    expect(emails.map(e => e.to[0]).sort()).toEqual([BOARD_CHAIR, 'chair@example.com']);
    for (const e of emails) expect(e.html).toContain(m.kp.fingerprint);
    // The deactivated member's session is dead.
    expect((await login('member1')).res.status).toBe(401);
  });

  it('the last active ethics member cannot be deactivated', async () => {
    const c = await chair();
    const res = await call('POST', `/members/${c.id}/deactivate`, {}, c.token);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'last-key-holder' });
    expect(await statusOf(c.id)).toBe('active');
  });

  it('two concurrent deactivations of the last two ethics members leave exactly one active', async () => {
    const c = await chair();
    const m = await enrol(await invite('member1'), 'member1');
    await call('POST', `/members/${m.id}/activate`, { keys: [] }, c.token);
    const mt = await tokenOf('member1');
    const [a, b] = await Promise.all([
      call('POST', `/members/${m.id}/deactivate`, {}, c.token),
      call('POST', `/members/${c.id}/deactivate`, {}, mt),
    ]);
    // The loser is refused inside the UPDATE (403) or, if it starts after the winner, at sign-in (401).
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(200);
    expect([401, 403]).toContain(statuses[1]);
    const n = await env.TIP_DB.prepare("SELECT COUNT(*) AS n FROM tip_members WHERE role = 'ethics' AND status = 'active'").first('n');
    expect(n).toBe(1);
  });
});

describe('final review fixes', () => {
  const activateBy = (id: string, token: string, keys: unknown[] = []) => call('POST', `/members/${id}/activate`, { keys }, token);
  const keyRow = (caseId: string, fp: string) => env.TIP_DB.prepare(
    "INSERT INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub) VALUES (?, ?, 'member', 'a.b', 'c')",
  ).bind(caseId, fp).run();

  it('I1: the member who issued an invite cannot activate the key it produced; another member can', async () => {
    const c = await chair();
    const b = await enrol(await invite('memberb'), 'memberb'); // operator (bootstrap) invite: issued_by NULL
    expect((await activateBy(b.id, c.token)).status).toBe(200);
    const res = await call('POST', '/invites', { role: 'ethics', displayRole: 'Ethics Committee Member', username: 'ghost' }, c.token);
    expect(res.status).toBe(200);
    const ghost = await enrol((await res.json<{ inviteUrl: string }>()).inviteUrl.split('#')[1], 'ghost');
    expect(await env.TIP_DB.prepare('SELECT issued_by FROM tip_invites WHERE username = ?').bind('ghost').first('issued_by')).toBe(c.id);
    expect(await env.TIP_DB.prepare('SELECT invited_by FROM tip_members WHERE id = ?').bind(ghost.id).first('invited_by')).toBe(c.id);
    const refused = await activateBy(ghost.id, c.token);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'issuer-cannot-activate' });
    expect(await statusOf(ghost.id)).toBe('pending');
    expect((await activateBy(ghost.id, await tokenOf('memberb'))).status).toBe(200);
    expect(await statusOf(ghost.id)).toBe('active');
  });

  it('I2: deactivation that would leave a case with no unblocked active key holder is refused', async () => {
    const c = await chair();
    const b = await enrol(await invite('memberb'), 'memberb');
    const d = await enrol(await invite('memberd'), 'memberd');
    expect((await activateBy(b.id, c.token)).status).toBe(200);
    expect((await activateBy(d.id, c.token)).status).toBe(200);
    const caseId = await addCase();
    for (const m of [c, b, d]) await keyRow(caseId, m.kp.fingerprint);
    const bt = await tokenOf('memberb');
    const dt = await tokenOf('memberd');
    // The Chair and B block D from the case: D's key row for it goes.
    expect((await call('POST', `/cases/${caseId}/block`, { memberId: d.id }, c.token)).status).toBe(200);
    expect(await (await call('POST', `/cases/${caseId}/block`, { memberId: d.id }, bt)).json()).toEqual({ effective: true });
    // B can go: the Chair still holds an unblocked key for the case.
    expect((await call('POST', `/members/${b.id}/deactivate`, {}, c.token)).status).toBe(200);
    // The Chair cannot: D is active but blocked, so nobody could open the case.
    const res = await call('POST', `/members/${c.id}/deactivate`, {}, dt);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'would-orphan-case' });
    expect(await statusOf(c.id)).toBe('active');
    // A disposed case needs no key holder.
    await env.TIP_DB.prepare('UPDATE tip_cases SET disposed_at = ? WHERE id = ?').bind(new Date().toISOString(), caseId).run();
    expect((await call('POST', `/members/${c.id}/deactivate`, {}, dt)).status).toBe(200);
  });

  it('I5: retiring a key revokes its live grants; GET /cases/:id lists grants of active members only', async () => {
    const c = await chair();
    const a = await enrol(await invite('auditor', { role: 'audit' }), 'auditor');
    expect((await activateBy(a.id, c.token)).status).toBe(200);
    const caseId = await addCase();
    await keyRow(caseId, c.kp.fingerprint);
    const grant = await call('POST', `/cases/${caseId}/grants`,
      { memberId: a.id, wrapped: await wrapContentKey(await newContentKey(), caseId, a.kp) }, c.token);
    expect(grant.status).toBe(200);
    expect((await call('POST', `/members/${a.id}/deactivate`, {}, c.token)).status).toBe(200);
    const g = await env.TIP_DB.prepare('SELECT revoked_by, revoked_at FROM tip_grants WHERE case_id = ? AND member_id = ?')
      .bind(caseId, a.id).first<{ revoked_by: string | null; revoked_at: string | null }>();
    expect(g!.revoked_by).toBe(c.id);
    expect(g!.revoked_at).toEqual(expect.any(String));
    // A live grant row left on an inactive member (older data) is not listed either.
    await env.TIP_DB.prepare('INSERT INTO tip_grants (case_id, member_id, granted_by, granted_at) VALUES (?, ?, ?, ?)')
      .bind(caseId, a.id, c.id, new Date().toISOString()).run();
    const view = await (await call('GET', `/cases/${caseId}`, undefined, c.token)).json<{ grants: unknown[] }>();
    expect(view.grants).toEqual([]);
  });
});

describe('ceremony scripts', () => {
  it('bootstrap prints a one-time Chair invite and the matching SQL', async () => {
    const now = new Date('2026-12-01T00:00:00.000Z');
    const out = await bootstrapInvite('Chair', 'https://isatucmpc.coop', now);
    expect(out.url).toBe(`https://isatucmpc.coop/ethics/enroll/#${out.token}`);
    expect(out.command).toContain('wrangler d1 execute isatucmpc-tipline --remote --command "INSERT INTO tip_invites');
    expect(out.command).toContain(await sha(out.token));
    expect(out.command).not.toContain(out.token);
    expect(out.command).toContain("'ethics', 'Ethics Committee Chair', 'chair', 1, '2026-12-08T00:00:00.000Z'");
    // The printed SQL works against the real schema and the invite activates on enrol.
    await env.TIP_DB.prepare(out.sql).run();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'));
    expect((await enrol(out.token, 'chair')).status).toBe('active');
  });

  it('bootstrap --member prints a plain invite with no issuer that the Chair may activate', async () => {
    const out = await bootstrapInvite('Second', 'https://isatucmpc.coop', new Date(), { member: true });
    expect(out.sql).toContain("'ethics', 'Ethics Committee Member', 'second', 0, '");
    await env.TIP_DB.prepare(out.sql).run();
    const c = await chair();
    const m = await enrol(out.token, 'second');
    expect(m.status).toBe('pending');
    expect(await env.TIP_DB.prepare('SELECT invited_by FROM tip_members WHERE id = ?').bind(m.id).first('invited_by')).toBeNull();
    expect((await call('POST', `/members/${m.id}/activate`, { keys: [] }, c.token)).status).toBe(200);
  });

  it('vault key prints a public key whose fingerprint matches and a private key that unwraps', async () => {
    const v = await vaultKey();
    expect(v.fingerprint).toBe(await fingerprintOf(v.pub));
    const ck = await newContentKey();
    const caseId = crypto.randomUUID();
    expect(await unwrapContentKey(await wrapContentKey(ck, caseId, v), caseId, v.privPkcs8)).toBe(ck);
  });
});
