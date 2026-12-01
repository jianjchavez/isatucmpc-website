import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index';
import {
  __setIterationsForTest, generateKeyPair, newContentKey, newPhrase, open as openSealed, openBytes,
  phraseAuthToken, protectPrivateKey, protectWithPhrase, seal, sealBytes, unprotectPrivateKey, unprotectWithPhrase,
  unwrapContentKey, wrapContentKey, type Wrapped,
} from '~/lib/tipline-crypto';

const ORIGIN = 'https://isatucmpc.coop';
const API = 'https://forms.isatucmpc.coop/api/tipline';
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const RESEND = 'https://api.resend.com/emails';
const PASSWORD = 'correct horse battery staple';
const PASSPHRASE = 'apple river stone cloud lamp';
const TABLES = ['tip_cases', 'tip_case_keys', 'tip_reporter_keys', 'tip_messages', 'tip_notes', 'tip_files', 'tip_upload_tokens',
  'tip_counters', 'tip_members', 'tip_invites', 'tip_grants', 'tip_blocks']; // tip_events is append-only
const REPORT = 'E2E-REPORT the treasurer kept the receipts';
const MESSAGE = 'E2E-MESSAGE the committee is looking into it';
const FILE = new TextEncoder().encode('E2E-FILE bytes of the attached ledger scan');

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (u: Uint8Array) => new TextDecoder().decode(u);

let vault: Awaited<ReturnType<typeof generateKeyPair>>;
const emails: unknown[] = [];
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const flush = () => Promise.all(pending.splice(0));

const bindings = () => ({
  ...env,
  SITE_ORIGIN: ORIGIN,
  SITE_URL: ORIGIN,
  TURNSTILE_SECRET: 'test-turnstile-secret',
  RESEND_API_KEY: 'test-resend-key',
  TO_EMAIL: 'office@example.com',
  TIPLINE_RECIPIENT_ALERT_TO: 'board-chair@example.com',
  TIPLINE_VAULT_PUB: vault.pub,
  PUBLIC_RL: { limit: async () => ({ success: true }) },
});

const call = (method: string, path: string, body?: unknown, token?: string, extra: Record<string, string> = {}) =>
  worker.fetch(new Request(`${API}${path}`, {
    method,
    headers: {
      origin: ORIGIN, 'cf-connecting-ip': '203.0.113.9',
      ...(body instanceof Uint8Array ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extra,
    },
    body: (body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body)) as BodyInit | undefined,
  }), bindings(), ctx);

const json = async <T = any>(res: Response, want = 200): Promise<T> => {
  expect(res.status, await res.clone().text()).toBe(want);
  return res.json<T>();
};

/** What the enrollment page does: generate a key, protect it with a passphrase, post it with the invite. */
async function enroll(inviteToken: string, username: string) {
  const kp = await generateKeyPair();
  await json(await call('POST', '/auth/enroll', {
    inviteToken, username, password: PASSWORD, pub: kp.pub, fingerprint: kp.fingerprint,
    wrappedPriv: await protectPrivateKey(kp.privPkcs8, PASSPHRASE), displayName: `Test ${username}`, alertEmail: `${username}@example.com`,
  }));
  return kp;
}

/** What the sign-in page does: log in, unlock the private key with the passphrase. */
async function signIn(username: string) {
  const body = await json<{ token: string; member: { id: string }; wrappedPriv: { salt: string; iv: string; ct: string } }>(
    await call('POST', '/auth/login', { username, password: PASSWORD }));
  return { token: body.token, id: body.member.id, priv: await unprotectPrivateKey(body.wrappedPriv, PASSPHRASE) };
}

const hex = async (s: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc(s))), b => b.toString(16).padStart(2, '0')).join('');

const manilaQuarter = (d: Date) => {
  const m = new Date(d.getTime() + 8 * 3600_000);
  const y = m.getUTCFullYear();
  const q = Math.floor(m.getUTCMonth() / 3);
  const ends = ['03-31', '06-30', '09-30', '12-31'];
  return { from: `${y}-${String(q * 3 + 1).padStart(2, '0')}-01`, to: `${y}-${ends[q]}` };
};

beforeAll(async () => { __setIterationsForTest(1000); vault = await generateKeyPair(); });

beforeEach(async () => {
  emails.length = 0;
  pending.length = 0;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === SITEVERIFY) return Response.json({ success: true });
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

describe('ethics tip line end to end', () => {
  it('full flow with the real sealing library against the real routes', async () => {
    // 0. Before any Ethics key is active the vault is the only recipient, and the Worker refuses the report.
    const early = await json<{ recipients: { fingerprint: string; pub: string; kind: 'member' | 'vault' }[] }>(await call('GET', '/recipients'));
    expect(early.recipients.map(r => r.kind)).toEqual(['vault']);
    const earlyId = crypto.randomUUID();
    const earlyCk = await newContentKey();
    const earlyReporter = await generateKeyPair();
    const earlySalt = b64(crypto.getRandomValues(new Uint8Array(16)));
    const refused = await call('POST', '/reports', {
      turnstile: 'test-turnstile-token', caseId: earlyId, category: 'fraud-theft', relationship: 'member', channel: 'online',
      report: await seal(earlyCk, enc(JSON.stringify({ text: REPORT }))),
      keys: [{ ...(await wrapContentKey(earlyCk, earlyId, early.recipients[0])), kind: 'vault' },
        { ...(await wrapContentKey(earlyCk, earlyId, earlyReporter)), kind: 'reporter' }],
      reporterKey: {
        pub: earlyReporter.pub, wrappedPriv: await protectWithPhrase(earlyReporter.privPkcs8, 'one two three four five six'), authSalt: earlySalt,
        authToken: await phraseAuthToken('one two three four five six', earlySalt),
      },
      filesExpected: 0,
    });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: 'no-recipients' });
    expect(await env.TIP_DB.prepare('SELECT COUNT(*) AS n FROM tip_cases').first('n')).toBe(0);

    // 1. Bootstrap Chair: the bootstrap invite (activate_on_enroll) activates the first Ethics key on enrollment.
    const bootstrap = `tok-${crypto.randomUUID()}`;
    await env.TIP_DB.prepare(`INSERT INTO tip_invites (id, token_hash, role, display_role, username, activate_on_enroll, expires_at)
      VALUES (?, ?, 'ethics', 'Ethics Committee Chair', 'chair', 1, ?)`)
      .bind(crypto.randomUUID(), await hex(bootstrap), new Date(Date.now() + 86_400_000).toISOString()).run();
    await enroll(bootstrap, 'chair');
    const chair = await signIn('chair');

    // 2. Before any report: with only the Chair active, recipients exist. Member B enrolls with the second bootstrap
    //    invite (issued by the operator, so the Chair may activate it: two-person rule).
    const bootstrapB = `tok-${crypto.randomUUID()}`;
    await env.TIP_DB.prepare(`INSERT INTO tip_invites (id, token_hash, role, display_role, username, activate_on_enroll, expires_at)
      VALUES (?, ?, 'ethics', 'Ethics Committee Member', 'memberb', 0, ?)`)
      .bind(crypto.randomUUID(), await hex(bootstrapB), new Date(Date.now() + 86_400_000).toISOString()).run();
    const kpB = await enroll(bootstrapB, 'memberb');

    // 3. The Chair activates B. No cases exist yet, so the re-seal list is empty.
    const members = await json<{ members: { id: string; fingerprint: string; status: string }[] }>(await call('GET', '/members', undefined, chair.token));
    const bRow = members.members.find(m => m.fingerprint === kpB.fingerprint)!;
    expect(bRow.status).toBe('pending');
    await json(await call('POST', `/members/${bRow.id}/activate`, { keys: [] }, chair.token));
    const b = await signIn('memberb');

    // 4. The reporter fetches recipients, seals the report and one file, submits and uploads.
    const { recipients } = await json<{ recipients: { fingerprint: string; pub: string; kind: 'member' | 'vault' }[] }>(await call('GET', '/recipients'));
    expect(recipients.filter(r => r.kind === 'member')).toHaveLength(2);
    expect(recipients.filter(r => r.kind === 'vault')).toHaveLength(1);
    const caseId = crypto.randomUUID();
    const ck = await newContentKey();
    const keys: Wrapped[] = [];
    for (const r of recipients) keys.push({ ...(await wrapContentKey(ck, caseId, r)), kind: r.kind });
    const reporter = await generateKeyPair();
    keys.push({ ...(await wrapContentKey(ck, caseId, reporter)), kind: 'reporter' });
    const phrase = newPhrase();
    const authSalt = b64(crypto.getRandomValues(new Uint8Array(16)));
    const submitted = await json<{ code: string; caseId: string; uploads: { slot: number; token: string }[] }>(await call('POST', '/reports', {
      turnstile: 'test-turnstile-token', caseId, category: 'fraud-theft', relationship: 'member', channel: 'online',
      report: await seal(ck, enc(JSON.stringify({ text: REPORT }))),
      keys,
      reporterKey: {
        pub: reporter.pub, wrappedPriv: await protectWithPhrase(reporter.privPkcs8, phrase), authSalt,
        authToken: await phraseAuthToken(phrase, authSalt),
      },
      filesExpected: 1,
    }), 201);
    expect(submitted.caseId).toBe(caseId);
    const sealedFile = await sealBytes(ck, FILE);
    await json(await call('PUT', `/reports/${caseId}/files/1`, sealedFile.ct, undefined,
      { 'x-upload-token': submitted.uploads[0].token, 'x-iv': sealedFile.iv, 'content-type': 'application/octet-stream' }));
    await flush();

    // 5. Member A (the Chair) logs in, opens the case (open event), decrypts report and file, prints (print event).
    const a = chair;
    const list = await json<{ cases: { id: string; code: string; filesReceived: number }[] }>(await call('GET', '/cases', undefined, a.token));
    expect(list.cases).toHaveLength(1);
    expect(list.cases[0]).toMatchObject({ id: caseId, code: submitted.code, filesReceived: 1 });
    const view = await json<any>(await call('GET', `/cases/${caseId}`, undefined, a.token));
    const aCk = await unwrapContentKey(view.myKey, caseId, a.priv);
    expect(JSON.parse(dec(await openSealed(aCk, view.report)))).toEqual({ text: REPORT });
    expect(view.files).toHaveLength(1);
    const fileRes = await call('GET', `/cases/${caseId}/files/${view.files[0].id}`, undefined, a.token);
    expect(fileRes.status).toBe(200);
    const fileBytes = new Uint8Array(await fileRes.arrayBuffer());
    expect(dec(await openBytes(aCk, view.files[0].iv, fileBytes))).toBe(dec(FILE));
    await json(await call('POST', `/cases/${caseId}/print`, {}, a.token));
    // Member B also decrypts the same report with their own key.
    const bView = await json<any>(await call('GET', `/cases/${caseId}`, undefined, b.token));
    expect(JSON.parse(dec(await openSealed(await unwrapContentKey(bView.myKey, caseId, b.priv), bView.report)))).toEqual({ text: REPORT });

    // 5b. A late member C enrolls after the case exists. The Chair issued the invite, so B activates it: B's browser
    //     unwraps the case key with B's own key and re-seals it to C (the server never sees it). C then decrypts.
    const invC = await json<{ inviteUrl: string }>(await call('POST', '/invites',
      { role: 'ethics', displayRole: 'Ethics Committee Member', username: 'memberc' }, a.token));
    const kpC = await enroll(invC.inviteUrl.split('#')[1], 'memberc');
    const cRow = (await json<{ members: { id: string; fingerprint: string; pub: string }[] }>(await call('GET', '/members', undefined, b.token)))
      .members.find(m => m.fingerprint === kpC.fingerprint)!;
    expect((await call('POST', `/members/${cRow.id}/activate`, { keys: [] }, a.token)).status).toBe(403);
    const forC = await json<any>(await call('GET', `/cases/${caseId}?purpose=activation`, undefined, b.token));
    const bCk = await unwrapContentKey(forC.myKey, caseId, b.priv);
    await json(await call('POST', `/members/${cRow.id}/activate`,
      { keys: [{ caseId, wrapped: await wrapContentKey(bCk, caseId, { fingerprint: cRow.fingerprint, pub: cRow.pub }) }] }, b.token));
    const late = await signIn('memberc');
    const cView = await json<any>(await call('GET', `/cases/${caseId}`, undefined, late.token));
    const cCk = await unwrapContentKey(cView.myKey, caseId, late.priv);
    expect(JSON.parse(dec(await openSealed(cCk, cView.report)))).toEqual({ text: REPORT });
    const cFile = new Uint8Array(await (await call('GET', `/cases/${caseId}/files/${cView.files[0].id}`, undefined, late.token)).arrayBuffer());
    expect(dec(await openBytes(cCk, cView.files[0].iv, cFile))).toBe(dec(FILE));

    // 6. A messages the reporter (final: false); the reporter follow-up decrypts it.
    await json(await call('POST', `/cases/${caseId}/messages`, { body: await seal(aCk, enc(MESSAGE)) }, a.token), 201);
    const salts = await json<{ authSalt: string; wrapSalt: string }>(await call('POST', '/follow-up/salts', { code: submitted.code }));
    const thread = await json<any>(await call('POST', '/follow-up',
      { turnstile: 'test-turnstile-token', code: submitted.code, authToken: await phraseAuthToken(phrase, salts.authSalt) }));
    const rPriv = await unprotectWithPhrase(thread.wrappedPriv, phrase);
    const rCk = await unwrapContentKey(thread.reporterKey, caseId, rPriv);
    const fromMember = thread.messages.filter((m: any) => m.author === 'member');
    expect(fromMember).toHaveLength(1);
    expect(dec(await openSealed(rCk, { iv: fromMember[0].iv, ct: fromMember[0].ct }))).toBe(MESSAGE);

    // 7. The Chair invites an audit member, who enrolls and is activated (no keys).
    const invAudit = await json<{ inviteUrl: string }>(await call('POST', '/invites',
      { role: 'audit', displayRole: 'Audit Committee Member', username: 'auditor' }, a.token));
    const kpAudit = await enroll(invAudit.inviteUrl.split('#')[1], 'auditor');
    const roster = await json<{ members: { id: string; fingerprint: string; pub: string }[] }>(await call('GET', '/members', undefined, a.token));
    const auditRow = roster.members.find(m => m.fingerprint === kpAudit.fingerprint)!;
    // The Chair issued the invite, so member B activates it (two-person rule).
    await json(await call('POST', `/members/${auditRow.id}/activate`, { keys: [] }, b.token));
    const audit = await signIn('auditor');
    // No grant yet: the audit member sees nothing and cannot open the case.
    expect((await json<{ cases: unknown[] }>(await call('GET', '/cases', undefined, audit.token))).cases).toHaveLength(0);
    expect((await call('GET', `/cases/${caseId}`, undefined, audit.token)).status).toBe(403);

    // 8. A grants the case (CK wrapped to the audit pub); audit opens it (logged) and decrypts; A revokes; audit gets 403.
    await json(await call('POST', `/cases/${caseId}/grants`,
      { memberId: auditRow.id, wrapped: await wrapContentKey(aCk, caseId, { fingerprint: auditRow.fingerprint, pub: auditRow.pub }) }, a.token));
    const auditView = await json<any>(await call('GET', `/cases/${caseId}`, undefined, audit.token));
    const auditCk = await unwrapContentKey(auditView.myKey, caseId, audit.priv);
    expect(JSON.parse(dec(await openSealed(auditCk, auditView.report)))).toEqual({ text: REPORT });
    const auditOpens = await env.TIP_DB.prepare("SELECT COUNT(*) AS n FROM tip_events WHERE case_id = ? AND member_id = ? AND kind = 'open'")
      .bind(caseId, audit.id).first<{ n: number }>();
    expect(auditOpens!.n).toBe(1);
    await json(await call('DELETE', `/cases/${caseId}/grants/${auditRow.id}`, undefined, a.token));
    expect((await call('GET', `/cases/${caseId}`, undefined, audit.token)).status).toBe(403);

    // 9. Stats for the current Manila quarter show 1 case and nothing identifying.
    const q = manilaQuarter(new Date());
    const statsRes = await call('GET', `/stats?from=${q.from}&to=${q.to}`, undefined, a.token);
    const stats = await json<any>(statsRes);
    expect(stats.total).toBe(1);
    const statsText = JSON.stringify(stats);
    expect(statsText).not.toContain(submitted.code);
    expect(statsText).not.toContain(caseId);

    // 9b. Nothing the server stored is readable: no tip_* row and no R2 object holds the report, message or file text.
    const tables = (await env.TIP_DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'tip_%'").all<{ name: string }>()).results;
    expect(tables.length).toBeGreaterThanOrEqual(14);
    let stored = '';
    for (const { name } of tables) {
      const rows = (await env.TIP_DB.prepare(`SELECT * FROM ${name}`).all()).results;
      stored += JSON.stringify(rows, (_k, v) => (v instanceof ArrayBuffer ? dec(new Uint8Array(v)) : v));
    }
    for (const plain of [REPORT, MESSAGE, dec(FILE), phrase]) expect(stored).not.toContain(plain);
    for (const o of (await env.TIP_FILES.list()).objects) {
      expect(dec(new Uint8Array(await (await env.TIP_FILES.get(o.key))!.arrayBuffer()))).not.toContain(dec(FILE));
    }

    // 10. Close the case, jump past the 5-year retention period.
    await json(await call('POST', `/cases/${caseId}/status`, { status: 'closed' }, a.token));
    const r2 = await env.TIP_DB.prepare('SELECT r2_key FROM tip_files WHERE case_id = ?').bind(caseId).first<{ r2_key: string }>();
    expect(await env.TIP_FILES.get(r2!.r2_key)).not.toBeNull();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 6 * 365 * 86_400_000);
    const a2 = await signIn('chair');
    const b2 = await signIn('memberb');

    // 11. A requests disposal, B executes it.
    const first = await call('POST', `/cases/${caseId}/dispose`, {}, a2.token);
    expect(first.status).toBe(202);
    const second = await call('POST', `/cases/${caseId}/dispose`, {}, b2.token);
    expect(await json(second)).toEqual({ disposed: true });

    // 12. Ciphertext, keys and files are gone (D1 and R2); the metadata row and every event stay.
    const row = await env.TIP_DB.prepare('SELECT report_ct, report_iv, disposed_at, code, status FROM tip_cases WHERE id = ?')
      .bind(caseId).first<{ report_ct: string | null; report_iv: string | null; disposed_at: string | null; code: string; status: string }>();
    expect(row).toMatchObject({ report_ct: null, report_iv: null, code: submitted.code, status: 'closed' });
    expect(row!.disposed_at).toEqual(expect.any(String));
    for (const t of ['tip_case_keys', 'tip_reporter_keys', 'tip_messages', 'tip_files', 'tip_upload_tokens']) {
      const n = await env.TIP_DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE case_id = ?`).bind(caseId).first<{ n: number }>();
      expect(n!.n, t).toBe(0);
    }
    expect(await env.TIP_FILES.get(r2!.r2_key)).toBeNull();
    const kinds = (await env.TIP_DB.prepare('SELECT kind FROM tip_events WHERE case_id = ?').bind(caseId).all<{ kind: string }>()).results.map(e => e.kind);
    for (const k of ['open', 'file_open', 'print', 'message', 'grant', 'revoke', 'status', 'dispose_request', 'dispose']) expect(kinds, k).toContain(k);
    // The reporter can no longer follow up and a disposed case is gone from the viewer.
    // A disposed code answers exactly like an unknown one.
    const gone = await call('POST', '/follow-up', { turnstile: 'test-turnstile-token', code: submitted.code, authToken: await phraseAuthToken(phrase, salts.authSalt) });
    expect(gone.status).toBe(401);
    expect(await gone.json()).toEqual({ error: 'unauthorized' });
    const goneCase = await call('GET', `/cases/${caseId}`, undefined, a2.token);
    expect(goneCase.status).toBe(404);
    expect(await goneCase.json()).toEqual({ error: 'not-found' });
    expect((await call('GET', `/cases/${caseId}/files/${view.files[0].id}`, undefined, a2.token)).status).toBe(404);
    expect((await json<{ cases: unknown[] }>(await call('GET', '/cases', undefined, a2.token))).cases).toHaveLength(0);
  });
});
