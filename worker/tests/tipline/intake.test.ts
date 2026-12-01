import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index';
import { nextCode } from '../../src/tipline/codes';
import {
  __setIterationsForTest, generateKeyPair, newContentKey, newPhrase, phraseAuthToken, protectWithPhrase, seal,
  wrapContentKey, type Wrapped,
} from '../../../src/lib/tipline-crypto';

const ORIGIN = 'https://isatucmpc.coop';
const API = 'https://forms.isatucmpc.coop/api/tipline';
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const RESEND = 'https://api.resend.com/emails';
const MARKER = 'PLAINTEXT-MARKER-7f3a the treasurer kept the receipts';
const MB = 1024 * 1024;
const TABLES = ['tip_cases', 'tip_case_keys', 'tip_reporter_keys', 'tip_files', 'tip_upload_tokens', 'tip_counters', 'tip_members'];

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256Hex = async (s: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), b => b.toString(16).padStart(2, '0')).join('');
const manilaYear = (d = new Date()) => new Date(d.getTime() + 8 * 3600_000).getUTCFullYear();

let vault: Awaited<ReturnType<typeof generateKeyPair>>;
let memberA: Awaited<ReturnType<typeof generateKeyPair>>;
let memberB: Awaited<ReturnType<typeof generateKeyPair>>;
let auditor: Awaited<ReturnType<typeof generateKeyPair>>;
let former: Awaited<ReturnType<typeof generateKeyPair>>;
let turnstileOk: boolean;
let rateOk: boolean;
const rlKeys: string[] = [];
const outbound = vi.fn<typeof fetch>();
const emails: { to: string[]; subject: string; html: string; from: string }[] = [];
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
let overrides: Record<string, unknown> = {};
const flush = () => Promise.all(pending.splice(0));

const bindings = () => ({
  ...env,
  SITE_ORIGIN: ORIGIN,
  TURNSTILE_SECRET: 'test-turnstile-secret',
  RESEND_API_KEY: 'test-resend-key',
  TO_EMAIL: 'office@example.com',
  TIPLINE_VAULT_PUB: vault.pub,
  PUBLIC_RL: { limit: async ({ key }: { key: string }) => { rlKeys.push(key); return { success: rateOk }; } },
  ...overrides,
});

const call = (path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(`${API}${path}`, {
    ...init,
    headers: { origin: ORIGIN, 'cf-connecting-ip': '203.0.113.9', ...(init.headers as Record<string, string> | undefined) },
  }), bindings(), ctx);

const postReport = (body: unknown) =>
  call('/reports', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const putFile = (caseId: string, slot: number, token: string, bytes: Uint8Array<ArrayBuffer>, iv = b64(crypto.getRandomValues(new Uint8Array(12)))) =>
  call(`/reports/${caseId}/files/${slot}`, {
    method: 'PUT', headers: { 'x-upload-token': token, 'x-iv': iv, 'content-type': 'application/octet-stream' }, body: bytes,
  });

/** What the reporter page will do: fetch recipients, seal the report, wrap CK to everyone plus the reporter key. */
async function buildSubmission(opts: { filesExpected?: number; dropFingerprint?: string; extraKey?: { pub: string; fingerprint: string } } = {}) {
  const res = await call('/recipients');
  const { recipients } = await res.json<{ recipients: { fingerprint: string; pub: string; role: string; kind: 'member' | 'vault' }[] }>();
  const caseId = crypto.randomUUID();
  const ck = await newContentKey();
  const report = await seal(ck, new TextEncoder().encode(JSON.stringify({ text: MARKER })));
  const keys: Wrapped[] = [];
  for (const r of recipients) {
    if (r.fingerprint === opts.dropFingerprint) continue;
    keys.push({ ...(await wrapContentKey(ck, caseId, r)), kind: r.kind });
  }
  if (opts.extraKey) keys.push({ ...(await wrapContentKey(ck, caseId, opts.extraKey)), kind: 'member' });
  const reporter = await generateKeyPair();
  keys.push({ ...(await wrapContentKey(ck, caseId, reporter)), kind: 'reporter' });
  const phrase = newPhrase();
  const authSalt = b64(crypto.getRandomValues(new Uint8Array(16)));
  const authToken = await phraseAuthToken(phrase, authSalt);
  const body = {
    turnstile: 'test-turnstile-token',
    caseId,
    category: 'fraud-theft',
    relationship: 'prefer-not-to-say',
    channel: 'online',
    report,
    keys,
    reporterKey: { pub: reporter.pub, wrappedPriv: await protectWithPhrase(reporter.privPkcs8, phrase), authSalt, authToken },
    filesExpected: opts.filesExpected ?? 0,
  };
  return { body, phrase, authToken, ck };
}

type Submitted = { code: string; caseId: string; uploads: { slot: number; token: string }[] };

const addMember = (id: string, k: { pub: string; fingerprint: string }, role: 'ethics' | 'audit', status: string, email: string | null) =>
  env.TIP_DB.prepare(`INSERT INTO tip_members (id, username, display_name, display_role, alert_email, role, pub_key, fingerprint, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, `user-${id}`, `Test Member ${id}`, 'Member', email, role, k.pub, k.fingerprint, status).run();

const allRowsText = async () => {
  const out: string[] = [];
  const tables = (await env.TIP_DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'tip_%'").all<{ name: string }>()).results;
  for (const { name } of tables) {
    for (const row of (await env.TIP_DB.prepare(`SELECT * FROM ${name}`).all()).results) {
      for (const v of Object.values(row)) out.push(v instanceof ArrayBuffer ? new TextDecoder().decode(v) : String(v));
    }
  }
  return out.join('\n');
};

beforeAll(async () => {
  __setIterationsForTest(1000);
  [vault, memberA, memberB, auditor, former] = await Promise.all([1, 2, 3, 4, 5].map(() => generateKeyPair()));
});

beforeEach(async () => {
  turnstileOk = true;
  rateOk = true;
  rlKeys.length = 0;
  pending.length = 0;
  overrides = {};
  emails.length = 0;
  outbound.mockReset().mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === SITEVERIFY) return Response.json({ success: turnstileOk });
    if (url === RESEND) { emails.push(JSON.parse(String(init?.body))); return Response.json({ id: 'test' }); }
    throw new Error(`Unexpected outbound call ${url}`);
  });
  vi.stubGlobal('fetch', outbound);
  await env.TIP_DB.batch(TABLES.map(t => env.TIP_DB.prepare(`DELETE FROM ${t}`)));
  await addMember('a', memberA, 'ethics', 'active', 'member-a@example.com');
  await addMember('b', memberB, 'ethics', 'active', null);
  await addMember('c', auditor, 'audit', 'active', 'auditor@example.com');
  await addMember('d', former, 'ethics', 'inactive', 'former@example.com');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('tipline public intake', () => {
  it('lists active ethics members and the vault as recipients, never audit or inactive members', async () => {
    const res = await call('/recipients');
    expect(res.status).toBe(200);
    const { recipients } = await res.json<{ recipients: { fingerprint: string; pub: string; role: string }[] }>();
    expect(recipients.map(r => r.fingerprint).sort()).toEqual([memberA.fingerprint, memberB.fingerprint, vault.fingerprint].sort());
    expect(recipients.find(r => r.fingerprint === vault.fingerprint)).toEqual({ fingerprint: vault.fingerprint, pub: vault.pub, role: 'Vault (sealed envelope)', kind: 'vault' });
    expect(recipients.find(r => r.fingerprint === memberA.fingerprint)).toEqual({ fingerprint: memberA.fingerprint, pub: memberA.pub, role: 'Member', kind: 'member' });
  });

  it('refuses a report with 503 no-recipients while no Ethics key is active (the vault alone is not enough)', async () => {
    await env.TIP_DB.prepare("UPDATE tip_members SET status = 'inactive' WHERE role = 'ethics'").run();
    const { body } = await buildSubmission();
    const res = await postReport(body);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'no-recipients' });
    expect((await env.TIP_DB.prepare('SELECT COUNT(*) AS n FROM tip_cases').first<{ n: number }>())!.n).toBe(0);
  });

  it('rejects without a valid Turnstile token', async () => {
    const { body } = await buildSubmission();
    const missing = await postReport({ ...body, turnstile: '' });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: 'turnstile-failed' });
    turnstileOk = false;
    const rejected = await postReport(body);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: 'turnstile-failed' });
    const siteverify = outbound.mock.calls.filter(([u]) => String(u) === SITEVERIFY);
    expect(siteverify).toHaveLength(1);
    expect(new URLSearchParams(String(siteverify[0][1]?.body)).has('remoteip')).toBe(false);
    expect((await env.TIP_DB.prepare('SELECT COUNT(*) AS n FROM tip_cases').first<{ n: number }>())!.n).toBe(0);
  });

  it('rejects when keys omit an active member or the vault (recipients-stale)', async () => {
    for (const opts of [
      { dropFingerprint: memberA.fingerprint },
      { dropFingerprint: vault.fingerprint },
      { extraKey: auditor },
      { extraKey: former },
    ]) {
      const { body } = await buildSubmission(opts);
      const res = await postReport(body);
      expect(res.status, JSON.stringify(opts)).toBe(400);
      expect(await res.json()).toEqual({ error: 'recipients-stale' });
    }
    // A reporter key that does not match reporterKey.pub, or a mislabeled kind, is stale too.
    const { body } = await buildSubmission();
    const other = await generateKeyPair();
    const swapped = await postReport({ ...body, reporterKey: { ...body.reporterKey, pub: other.pub } });
    expect(await swapped.json()).toEqual({ error: 'recipients-stale' });
    const relabeled = await postReport({ ...body, keys: body.keys.map(k => (k.kind === 'vault' ? { ...k, kind: 'member' } : k)) });
    expect(await relabeled.json()).toEqual({ error: 'recipients-stale' });
    expect((await env.TIP_DB.prepare('SELECT COUNT(*) AS n FROM tip_cases').first<{ n: number }>())!.n).toBe(0);
  });

  it('stores only ciphertext: no row contains the plaintext marker', async () => {
    const { body, phrase, authToken } = await buildSubmission();
    // Only the listed fields are accepted, at every level.
    for (const bad of [
      { ...body, plaintext: MARKER },
      { ...body, report: { ...body.report, text: MARKER } },
      { ...body, reporterKey: { ...body.reporterKey, phrase } },
      { ...body, keys: body.keys.map((k, i) => (i === 0 ? { ...k, ck: 'x' } : k)) },
      { ...body, category: 'embezzlement' },
      { ...body, relationship: 'neighbor' },
      { ...body, channel: 'email' },
    ]) {
      const res = await postReport(bad);
      expect(res.status).toBe(400);
    }
    const res = await postReport(body);
    expect(res.status).toBe(201);
    const { caseId } = await res.json<Submitted>();
    expect(caseId).toBe(body.caseId);
    const row = await env.TIP_DB.prepare('SELECT * FROM tip_cases WHERE id = ?').bind(caseId).first<Record<string, unknown>>();
    expect(row).toMatchObject({ report_ct: body.report.ct, report_iv: body.report.iv, category: 'fraud-theft', relationship: 'prefer-not-to-say', channel: 'online', status: 'received', files_expected: 0 });
    const keyRows = (await env.TIP_DB.prepare('SELECT * FROM tip_case_keys WHERE case_id = ? ORDER BY recipient_fingerprint').bind(caseId).all()).results;
    expect(keyRows).toHaveLength(4);
    for (const k of body.keys) {
      expect(keyRows).toContainEqual({ case_id: caseId, recipient_fingerprint: k.fingerprint, recipient_kind: k.kind, wrapped_ck: `${k.iv}.${k.ct}`, eph_pub: k.ephPub });
    }
    const rk = await env.TIP_DB.prepare('SELECT * FROM tip_reporter_keys WHERE case_id = ?').bind(caseId).first<Record<string, unknown>>();
    expect(rk).toMatchObject({
      wrapped_priv: `${body.reporterKey.wrappedPriv.iv}.${body.reporterKey.wrappedPriv.ct}`,
      wrap_salt: body.reporterKey.wrappedPriv.salt,
      auth_salt: body.reporterKey.authSalt,
      auth_hash: await sha256Hex(authToken),
    });
    const everything = await allRowsText();
    for (const secret of [MARKER, 'PLAINTEXT-MARKER', phrase, authToken]) expect(everything).not.toContain(secret);
  });

  it('code year follows Asia/Manila', async () => {
    expect(await nextCode(env.TIP_DB, new Date('2026-12-31T15:59:59Z'))).toBe('WB-2026-001');
    expect(await nextCode(env.TIP_DB, new Date('2026-12-31T16:00:00Z'))).toBe('WB-2027-001');
    expect(await nextCode(env.TIP_DB, new Date('2026-06-01T00:00:00Z'))).toBe('WB-2026-002');
    await env.TIP_DB.prepare('UPDATE tip_counters SET last_no = 999 WHERE year = 2027').run();
    expect(await nextCode(env.TIP_DB, new Date('2027-03-01T00:00:00Z'))).toBe('WB-2027-1000');
  });

  it('concurrent submissions get distinct consecutive codes', async () => {
    const bodies = await Promise.all([1, 2, 3, 4, 5].map(() => buildSubmission()));
    const responses = await Promise.all(bodies.map(b => postReport(b.body)));
    const codes = await Promise.all(responses.map(async r => { expect(r.status).toBe(201); return (await r.json<Submitted>()).code; }));
    const year = manilaYear();
    expect(codes.sort()).toEqual([1, 2, 3, 4, 5].map(n => `WB-${year}-00${n}`));
  });

  it('report without its files is kept and flagged', async () => {
    const { body } = await buildSubmission({ filesExpected: 2 });
    const res = await postReport(body);
    expect(res.status).toBe(201);
    const { caseId, code, uploads } = await res.json<Submitted>();
    expect(uploads.map(u => u.slot)).toEqual([1, 2]);
    const bytes = crypto.getRandomValues(new Uint8Array(4096));
    const iv = b64(crypto.getRandomValues(new Uint8Array(12)));
    const up = await putFile(caseId, 1, uploads[0].token, bytes, iv);
    expect(up.status).toBe(200);
    expect(await up.json()).toEqual({ ok: true });
    const row = await env.TIP_DB.prepare(`SELECT c.files_expected,
      (SELECT COUNT(*) FROM tip_files f WHERE f.case_id = c.id AND f.message_id IS NULL) AS files_received
      FROM tip_cases c WHERE c.id = ?`).bind(caseId).first();
    expect(row).toEqual({ files_expected: 2, files_received: 1 });
    const file = await env.TIP_DB.prepare('SELECT * FROM tip_files WHERE case_id = ?').bind(caseId).first<{ r2_key: string; size: number; iv: string }>();
    expect(file).toMatchObject({ size: 4096, iv });
    expect(file!.r2_key).not.toContain(code);
    expect(file!.r2_key).not.toContain(caseId);
    const obj = await env.TIP_FILES.get(file!.r2_key);
    expect(new Uint8Array(await obj!.arrayBuffer())).toEqual(bytes);
  });

  it('upload token is single-use and expires after 30 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2026-12-01T02:00:00Z');
    vi.setSystemTime(start);
    const { body } = await buildSubmission({ filesExpected: 3 });
    const { caseId, uploads } = await (await postReport(body)).json<Submitted>();
    const rows = (await env.TIP_DB.prepare('SELECT token_hash, slot, expires_at FROM tip_upload_tokens WHERE case_id = ? ORDER BY slot').bind(caseId).all<{ token_hash: string; slot: number; expires_at: string }>()).results;
    expect(rows).toEqual(await Promise.all(uploads.map(async u => ({ token_hash: await sha256Hex(u.token), slot: u.slot, expires_at: '2026-12-01T02:30:00.000Z' }))));
    const bytes = new Uint8Array([1, 2, 3]);
    expect((await putFile(caseId, 1, uploads[0].token, bytes)).status).toBe(200);
    const again = await putFile(caseId, 1, uploads[0].token, bytes);
    expect(again.status).toBe(403);
    expect(await again.json()).toEqual({ error: 'upload-token-invalid' });
    // Bound to its slot and its case.
    expect((await putFile(caseId, 3, uploads[1].token, bytes)).status).toBe(403);
    const other = await (await postReport((await buildSubmission({ filesExpected: 1 })).body)).json<Submitted>();
    expect((await putFile(other.caseId, 1, uploads[1].token, bytes)).status).toBe(403);
    vi.setSystemTime(new Date(start.getTime() + 30 * 60_000 - 1000));
    expect((await putFile(caseId, 2, uploads[1].token, bytes)).status).toBe(200);
    vi.setSystemTime(new Date(start.getTime() + 30 * 60_000 + 1000));
    expect((await putFile(caseId, 3, uploads[2].token, bytes)).status).toBe(403);
    expect((await env.TIP_DB.prepare('SELECT COUNT(*) AS n FROM tip_files WHERE case_id = ?').bind(caseId).first<{ n: number }>())!.n).toBe(2);
  });

  it('rejects a 6th file and a total over 10 MB', async () => {
    const six = await buildSubmission({ filesExpected: 6 });
    expect((await postReport(six.body)).status).toBe(400);
    const five = await (await postReport((await buildSubmission({ filesExpected: 5 })).body)).json<Submitted>();
    expect(five.uploads).toHaveLength(5);
    expect((await putFile(five.caseId, 6, five.uploads[0].token, new Uint8Array(8))).status).toBe(403);

    const { caseId, uploads } = await (await postReport((await buildSubmission({ filesExpected: 3 })).body)).json<Submitted>();
    const objectsBefore = (await env.TIP_FILES.list()).objects.length;
    const oversize = await putFile(caseId, 1, uploads[0].token, new Uint8Array(10 * MB + 1));
    expect(oversize.status).toBe(413);
    expect((await putFile(caseId, 1, uploads[0].token, new Uint8Array(6 * MB))).status).toBe(200);
    const over = await putFile(caseId, 2, uploads[1].token, new Uint8Array(4 * MB + 1));
    expect(over.status).toBe(413);
    expect(await over.json()).toEqual({ error: 'too-large' });
    expect((await putFile(caseId, 2, uploads[1].token, new Uint8Array(4 * MB))).status).toBe(200);
    const sizes = (await env.TIP_DB.prepare('SELECT SUM(size) AS total, COUNT(*) AS n FROM tip_files WHERE case_id = ?').bind(caseId).first());
    expect(sizes).toEqual({ total: 10 * MB, n: 2 });
    expect((await env.TIP_FILES.list()).objects.length).toBe(objectsBefore + 2); // rejected uploads leave no object
  });

  it('new-report email names only code, date and channel', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T17:30:00Z')); // 2026-12-02 01:30 in Manila
    const { body } = await buildSubmission();
    const res = await postReport(body);
    const { code } = await res.json<Submitted>();
    await flush();
    // One message per active ethics member with an alert address; none to the office, auditors or former members.
    expect(emails.map(e => e.to)).toEqual([['member-a@example.com']]);
    const [mail] = emails;
    expect(mail.from).toBe('ISATUCMPC <noreply@isatucmpc.coop>');
    expect(mail.subject).toBe(`New report ${code}`);
    expect(mail.html).toBe(`<p>New report ${code} received on 2026-12-02 via online. Open the Ethics viewer.</p>`);
    const sent = JSON.stringify(emails);
    for (const leak of [body.report.ct, body.report.iv, body.category, body.relationship, body.reporterKey.authToken, ...body.keys.map(k => k.ct)]) {
      expect(sent).not.toContain(leak);
    }
  });

  it('tipline handlers never log request bodies', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}));
    await call('/recipients');
    const { body } = await buildSubmission({ filesExpected: 1 });
    await postReport({ ...body, plaintext: MARKER });
    const { caseId, uploads } = await (await postReport(body)).json<Submitted>();
    await putFile(caseId, 1, uploads[0].token, new Uint8Array([9, 9, 9]));
    await putFile(caseId, 1, uploads[0].token, new Uint8Array([9, 9, 9]));
    await call('/reports', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('rate limits by client address without storing it', async () => {
    const { body } = await buildSubmission();
    rateOk = false;
    const res = await postReport(body);
    expect(res.status).toBe(429);
    expect(rlKeys).toEqual(['tip:203.0.113.9']);
    rateOk = true;
    expect((await postReport(body)).status).toBe(201);
    expect(await allRowsText()).not.toContain('203.0.113.9');
  });

  it('I6: a key change between the recipients check and the batch → 400 recipients-stale, nothing stored', async () => {
    const racing = (sql: string) => new Proxy(env.TIP_DB, {
      get(t, p) {
        if (p === 'batch') return async (stmts: D1PreparedStatement[]) => { await t.prepare(sql).run(); return t.batch(stmts); };
        const v = Reflect.get(t, p);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const count = async (table: string, caseId: string) =>
      env.TIP_DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === 'tip_cases' ? 'id' : 'case_id'} = ?`).bind(caseId).first('n');
    // A member activated after the check, and (second run) a member deactivated after the check.
    for (const sql of ["UPDATE tip_members SET status = 'active' WHERE id = 'd'", "UPDATE tip_members SET status = 'inactive' WHERE id = 'b'"]) {
      const { body } = await buildSubmission({ filesExpected: 1 });
      overrides = { TIP_DB: racing(sql) };
      const res = await postReport(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'recipients-stale' });
      for (const t of ['tip_cases', 'tip_case_keys', 'tip_reporter_keys', 'tip_upload_tokens']) expect(await count(t, body.caseId), t).toBe(0);
      overrides = {};
    }
  });

  describe('fix round 1', () => {
    /** A body stream with no Content-Length header, `size` bytes long. */
    let sent = 0;
    const stream = (size: number, chunk = 64 * 1024) => {
      sent = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= size) return controller.close();
          const n = Math.min(chunk, size - sent);
          sent += n;
          controller.enqueue(new Uint8Array(n).fill(65));
        },
      });
    };
    /** TIP_DB whose prepare() fails for SQL matching `match`, or whose batch() fails. */
    const faultyDb = (opts: { prepare?: string; batch?: Error }) => new Proxy(env.TIP_DB, {
      get(target, prop) {
        if (prop === 'prepare') return (sql: string) => {
          if (opts.prepare && sql.includes(opts.prepare)) throw new Error('test prepare failure');
          return target.prepare(sql);
        };
        if (prop === 'batch' && opts.batch) return async () => { throw opts.batch; };
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

    it('caps a streamed report body with no Content-Length at 512 KB', async () => {
      const res = await call('/reports', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: stream(8 * MB), duplex: 'half',
      } as RequestInit);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'too-large' });
      // Reading stopped at the cap instead of buffering the whole body.
      expect(sent).toBeLessThanOrEqual(512 * 1024 + 64 * 1024 * 2);
    });

    it('caps a streamed upload at 10 MB and leaves its token unused', async () => {
      const { caseId, uploads } = await (await postReport((await buildSubmission({ filesExpected: 1 })).body)).json<Submitted>();
      const res = await call(`/reports/${caseId}/files/1`, {
        method: 'PUT',
        headers: { 'x-upload-token': uploads[0].token, 'x-iv': b64(crypto.getRandomValues(new Uint8Array(12))) },
        body: stream(40 * MB, MB), duplex: 'half',
      } as RequestInit);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'too-large' });
      expect(sent).toBeLessThanOrEqual(12 * MB);
      const row = await env.TIP_DB.prepare('SELECT used_at FROM tip_upload_tokens WHERE case_id = ?').bind(caseId).first();
      expect(row).toEqual({ used_at: null });
      expect((await putFile(caseId, 1, uploads[0].token, new Uint8Array([1]))).status).toBe(200);
    });

    it('a failing alert never breaks intake', async () => {
      overrides = { TIP_DB: faultyDb({ prepare: 'alert_email' }) };
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}));
      const res = await postReport((await buildSubmission({ filesExpected: 1 })).body);
      expect(res.status).toBe(201);
      const out = await res.json<Submitted>();
      expect(out.code).toMatch(/^WB-\d{4}-\d{3,}$/);
      expect(out.uploads).toHaveLength(1);
      await flush();
      expect(emails).toHaveLength(0);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    });

    it('concurrent posts with the same caseId: one 201, one 409, no 500', async () => {
      const { body } = await buildSubmission();
      const statuses = (await Promise.all([postReport(body), postReport(body)])).map(r => r.status).sort();
      expect(statuses).toEqual([201, 409]);
      // The batch path itself: a primary-key violation from D1 maps to 409 too.
      overrides = { TIP_DB: faultyDb({ batch: new Error('D1_ERROR: UNIQUE constraint failed: tip_cases.id: SQLITE_CONSTRAINT') }) };
      const raced = await postReport((await buildSubmission()).body);
      expect(raced.status).toBe(409);
      expect(await raced.json()).toEqual({ error: 'case-exists' });
    });

    it('unexpected errors answer 500 server-error without logging', async () => {
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}));
      overrides = { TIP_DB: faultyDb({ batch: new Error('test outage') }) };
      const res = await postReport((await buildSubmission()).body);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'server-error' });
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    });

    it('a failed file insert removes the R2 object', async () => {
      const { caseId, uploads } = await (await postReport((await buildSubmission({ filesExpected: 1 })).body)).json<Submitted>();
      const before = (await env.TIP_FILES.list()).objects.length;
      overrides = { TIP_DB: faultyDb({ prepare: 'INSERT INTO tip_files' }) };
      const res = await putFile(caseId, 1, uploads[0].token, new Uint8Array([1, 2]));
      expect(res.status).toBe(500);
      expect((await env.TIP_FILES.list()).objects.length).toBe(before);
    });

    it('a malformed TIPLINE_VAULT_PUB answers 503 not-configured', async () => {
      const { body } = await buildSubmission();
      for (const bad of ['!!not base64!!', 'test-vault-pub', '']) {
        overrides = { TIPLINE_VAULT_PUB: bad };
        const r = await call('/recipients');
        expect(r.status, bad).toBe(503);
        expect(await r.json()).toEqual({ error: 'not-configured' });
        const p = await postReport(body);
        expect(p.status, bad).toBe(503);
        expect(await p.json()).toEqual({ error: 'not-configured' });
      }
    });

    it('two concurrent uploads with one token: exactly one succeeds', async () => {
      const { caseId, uploads } = await (await postReport((await buildSubmission({ filesExpected: 1 })).body)).json<Submitted>();
      const before = (await env.TIP_FILES.list()).objects.length;
      const statuses = (await Promise.all([
        putFile(caseId, 1, uploads[0].token, new Uint8Array([1])),
        putFile(caseId, 1, uploads[0].token, new Uint8Array([2])),
      ])).map(r => r.status).sort();
      expect(statuses).toEqual([200, 403]);
      expect((await env.TIP_FILES.list()).objects.length).toBe(before + 1);
    });

    it('rejects a duplicated fingerprint in keys', async () => {
      const { body } = await buildSubmission();
      const res = await postReport({ ...body, keys: [...body.keys, body.keys[0]] });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'recipients-stale' });
    });
  });
});
