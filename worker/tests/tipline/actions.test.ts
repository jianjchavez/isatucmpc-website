import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index';
import { signMemberSession } from '../../src/tipline/auth';
import { tiplineCron } from '../../src/tipline/cron';
import { sha256Hex } from '../../src/tipline/intake';
import { alertNewReply } from '../../src/tipline/alerts';
import { __setIterationsForTest, generateKeyPair, newContentKey, seal, wrapContentKey, type Wrapped } from '~/lib/tipline-crypto';

const ORIGIN = 'https://isatucmpc.coop';
const API = 'https://forms.isatucmpc.coop/api/tipline';
const RESEND = 'https://api.resend.com/emails';
const SECRET = 'test-tipline-session-secret-32-chars-min';
const DAY = 86_400_000;
const TABLES = [
  'tip_cases', 'tip_case_keys', 'tip_reporter_keys', 'tip_members', 'tip_files', 'tip_messages', 'tip_notes', 'tip_step_asides',
  'tip_blocks', 'tip_grants', 'tip_upload_tokens', 'tip_followup_guards',
];
const enc = (s: string) => new TextEncoder().encode(s);

type Kp = Awaited<ReturnType<typeof generateKeyPair>>;
type M = { id: string; kp: Kp; token: string; name: string };

let vault: Kp;
const emails: { to: string[]; subject: string; html: string }[] = [];
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const flush = () => Promise.all(pending.splice(0));
let overrides: Record<string, unknown> = {};
const bindings = () => ({
  ...env, SITE_ORIGIN: ORIGIN, SITE_URL: ORIGIN, RESEND_API_KEY: 'test-resend-key', TIPLINE_VAULT_PUB: vault.pub, ...overrides,
});

const call = (method: string, path: string, token: string, body?: unknown) =>
  worker.fetch(new Request(`${API}${path}`, {
    method,
    headers: { origin: ORIGIN, 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), bindings(), ctx);

let n = 0;
async function member(role: 'ethics' | 'audit' = 'ethics', alert: string | null = null): Promise<M> {
  const id = crypto.randomUUID();
  const kp = await generateKeyPair();
  const name = `Member ${++n}`;
  await env.TIP_DB.prepare(`INSERT INTO tip_members (id, username, display_name, display_role, alert_email, role, pub_key, fingerprint, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`).bind(id, `user${n}`, name, `${role} member`, alert, role, kp.pub, kp.fingerprint).run();
  return { id, kp, name, token: await signMemberSession(id, Date.now(), SECRET) };
}

const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

/** A sealed case wrapped to `to`, with one report file, one reporter message, a note, a step-aside and a reporter key. */
async function makeCase(to: M[], extra: Record<string, string | null> = {}) {
  const id = crypto.randomUUID();
  const ck = await newContentKey();
  const report = await seal(ck, enc('{"what":"cash shortage"}'));
  const cols = { received_at: new Date().toISOString(), status: 'received', ...extra };
  const names = Object.keys(cols);
  const code = `WB-2026-${String(++n).padStart(3, '0')}`;
  await env.TIP_DB.prepare(`INSERT INTO tip_cases (id, code, channel, category, report_ct, report_iv, files_expected, ${names.join(', ')})
    VALUES (?, ?, 'online', 'fraud-theft', ?, ?, 1, ${names.map(() => '?').join(', ')})`)
    .bind(id, code, report.ct, report.iv, ...Object.values(cols)).run();
  for (const m of to) {
    const w = await wrapContentKey(ck, id, m.kp);
    await env.TIP_DB.prepare(`INSERT INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub) VALUES (?, ?, 'member', ?, ?)`)
      .bind(id, w.fingerprint, `${w.iv}.${w.ct}`, w.ephPub).run();
  }
  const r2Key = `k${crypto.randomUUID()}`;
  await env.TIP_FILES.put(r2Key, enc('sealed-file'));
  await env.TIP_DB.batch([
    env.TIP_DB.prepare(`INSERT INTO tip_files (id, case_id, message_id, r2_key, size, iv, created_at) VALUES (?, ?, NULL, ?, 11, 'AAAAAAAAAAAAAAAA', ?)`)
      .bind(crypto.randomUUID(), id, r2Key, new Date().toISOString()),
    env.TIP_DB.prepare(`INSERT INTO tip_messages (id, case_id, author, member_id, created_at, body_ct, iv) VALUES (?, ?, 'reporter', NULL, ?, 'msgct', 'AAAAAAAAAAAAAAAA')`)
      .bind(crypto.randomUUID(), id, new Date().toISOString()),
    env.TIP_DB.prepare(`INSERT INTO tip_notes (id, case_id, member_id, created_at, body_ct, iv) VALUES (?, ?, ?, ?, 'notect', 'AAAAAAAAAAAAAAAA')`)
      .bind(crypto.randomUUID(), id, to[0]?.id ?? 'x', new Date().toISOString()),
    env.TIP_DB.prepare(`INSERT INTO tip_step_asides (case_id, member_id, reason_ct, iv, created_at) VALUES (?, ?, 'reasonct', 'AAAAAAAAAAAAAAAA', ?)`)
      .bind(id, to[0]?.id ?? 'x', new Date().toISOString()),
    env.TIP_DB.prepare(`INSERT INTO tip_reporter_keys (case_id, wrapped_priv, wrap_salt, auth_salt, auth_hash) VALUES (?, 'a.b', 's', 's', 'h')`).bind(id),
    env.TIP_DB.prepare(`INSERT INTO tip_upload_tokens (token_hash, case_id, message_id, slot, expires_at) VALUES (?, ?, NULL, 1, ?)`)
      .bind(crypto.randomUUID(), id, new Date(Date.now() + 60_000).toISOString()),
  ]);
  return { id, ck, code, r2Key };
}

const row = (id: string) => env.TIP_DB.prepare('SELECT * FROM tip_cases WHERE id = ?').bind(id).first<Record<string, string | null>>();
const events = (caseId: string, kind?: string) =>
  env.TIP_DB.prepare(`SELECT member_id, kind, detail FROM tip_events WHERE case_id = ? ${kind ? 'AND kind = ?' : ''} ORDER BY id`)
    .bind(...(kind ? [caseId, kind] : [caseId])).all<{ member_id: string | null; kind: string; detail: string | null }>().then(r => r.results);
const count = (table: string, caseId: string) =>
  env.TIP_DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE case_id = ?`).bind(caseId).first<number>('n');
const sealed = async (k: { ck: string }, text = 'committee text') => seal(k.ck, enc(text));
const grant = (caseId: string, m: M, by: M) =>
  env.TIP_DB.prepare('INSERT INTO tip_grants (case_id, member_id, granted_by, granted_at) VALUES (?, ?, ?, ?)')
    .bind(caseId, m.id, by.id, new Date().toISOString()).run();
const allRowsText = async () => {
  const out: string[] = [];
  const tables = (await env.TIP_DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'tip_%'").all<{ name: string }>()).results;
  for (const { name } of tables) {
    for (const r of (await env.TIP_DB.prepare(`SELECT * FROM ${name}`).all()).results) out.push(...Object.values(r).map(String));
  }
  return out.join('\n');
};

beforeAll(async () => {
  __setIterationsForTest(1000);
  vault = await generateKeyPair();
});
beforeEach(async () => {
  overrides = {};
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('case status', () => {
  it('status timestamps set once and logged', async () => {
    const a = await member();
    const k = await makeCase([a]);
    expect((await call('POST', `/cases/${k.id}/status`, a.token, { status: 'assessment' })).status).toBe(200);
    const first = (await row(k.id))!;
    expect(first.status).toBe('assessment');
    expect(first.assessed_at).toEqual(expect.any(String));
    // Same status again is refused and writes nothing.
    expect((await call('POST', `/cases/${k.id}/status`, a.token, { status: 'assessment' })).status).toBe(409);
    expect((await call('POST', `/cases/${k.id}/status`, a.token, { status: 'investigation' })).status).toBe(200);
    expect((await call('POST', `/cases/${k.id}/status`, a.token, { status: 'assessment' })).status).toBe(200);
    const again = (await row(k.id))!;
    expect(again.assessed_at).toBe(first.assessed_at);
    expect(again.opened_investigation_at).toEqual(expect.any(String));
    expect((await call('POST', `/cases/${k.id}/status`, a.token, { status: 'reported' })).status).toBe(200);
    expect((await row(k.id))!.reported_to_board_at).toEqual(expect.any(String));
    expect((await call('POST', `/cases/${k.id}/status`, a.token, { status: 'closed' })).status).toBe(200);
    expect((await row(k.id))!.closed_at).toEqual(expect.any(String));
    expect(await events(k.id, 'status')).toEqual(['assessment', 'investigation', 'assessment', 'reported', 'closed']
      .map(detail => ({ member_id: a.id, kind: 'status', detail })));
    expect((await call('POST', `/cases/${k.id}/status`, a.token, { status: 'archived' })).status).toBe(400);
    expect((await call('POST', `/cases/${k.id}/status`, a.token, { status: 'closed', extra: 1 })).status).toBe(400);
  });

  it('reopening a closed case clears closed_at so retention runs from the last closing', async () => {
    const a = await member();
    const k = await makeCase([a], { status: 'closed', closed_at: ago(9 * 365) });
    expect((await call('POST', `/cases/${k.id}/status`, a.token, { status: 'investigation' })).status).toBe(200);
    expect((await row(k.id))!.closed_at).toBeNull();
  });

  it('final message to the reporter sets feedback_at once', async () => {
    const a = await member();
    const k = await makeCase([a]);
    const res = await call('POST', `/cases/${k.id}/messages`, a.token, { body: await sealed(k) });
    expect(res.status).toBe(201);
    expect((await row(k.id))!.feedback_at).toBeNull();
    expect((await call('POST', `/cases/${k.id}/messages`, a.token, { body: await sealed(k), final: true })).status).toBe(201);
    const fb = (await row(k.id))!.feedback_at;
    expect(fb).toEqual(expect.any(String));
    expect((await call('POST', `/cases/${k.id}/messages`, a.token, { body: await sealed(k), final: true })).status).toBe(201);
    expect((await row(k.id))!.feedback_at).toBe(fb);
    const msgs = await env.TIP_DB.prepare("SELECT author, member_id FROM tip_messages WHERE case_id = ? AND author = 'member'").bind(k.id).all();
    expect(msgs.results).toEqual(Array(3).fill({ author: 'member', member_id: a.id }));
    expect(await events(k.id, 'message')).toHaveLength(3);
    expect((await call('POST', `/cases/${k.id}/messages`, a.token, { body: await sealed(k), final: false })).status).toBe(400);
    expect((await call('POST', `/cases/${k.id}/messages`, a.token, { body: { text: 'plain' } })).status).toBe(400);
  });
});

describe('audit permissions', () => {
  it('audit with a grant may add notes and step aside, nothing else; without a grant, nothing', async () => {
    const a = await member();
    const au = await member('audit');
    const k = await makeCase([a]);
    expect((await call('POST', `/cases/${k.id}/notes`, au.token, { body: await sealed(k) })).status).toBe(403);
    await grant(k.id, au, a);
    expect((await call('POST', `/cases/${k.id}/notes`, au.token, { body: await sealed(k) })).status).toBe(201);
    expect(await events(k.id, 'note')).toEqual([{ member_id: au.id, kind: 'note', detail: null }]);
    expect((await call('POST', `/cases/${k.id}/step-aside`, au.token, { reason: await sealed(k) })).status).toBe(201);
    expect((await call('POST', `/cases/${k.id}/step-aside`, au.token, {})).status).toBe(409);
    expect(await events(k.id, 'step_aside')).toEqual([{ member_id: au.id, kind: 'step_aside', detail: null }]);
    for (const [path, body] of [
      ['status', { status: 'assessment' }], ['acknowledge', {}], ['messages', { body: await sealed(k) }], ['dispose', {}],
    ] as const) {
      expect((await call('POST', `/cases/${k.id}/${path}`, au.token, body)).status).toBe(403);
    }
    expect((await call('POST', '/cases/offline', au.token, {})).status).toBe(403);
    // Ethics may record a step-aside without a reason (the fixture already holds one for `a`).
    expect((await call('POST', `/cases/${k.id}/step-aside`, a.token, {})).status).toBe(409);
    const b = await member();
    expect((await call('POST', `/cases/${k.id}/step-aside`, b.token, {})).status).toBe(201);
    expect(await env.TIP_DB.prepare('SELECT reason_ct FROM tip_step_asides WHERE case_id = ? AND member_id = ?').bind(k.id, b.id).first('reason_ct')).toBeNull();
  });

  it('a blocked member can take no action on the case', async () => {
    const [a, b, c] = [await member(), await member(), await member()];
    const k = await makeCase([a, b, c]);
    await env.TIP_DB.prepare('INSERT INTO tip_blocks (case_id, member_id, blocked_by_1, blocked_by_2, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(k.id, c.id, a.id, b.id, new Date().toISOString()).run();
    expect((await call('POST', `/cases/${k.id}/notes`, c.token, { body: await sealed(k) })).status).toBe(403);
    expect((await call('POST', `/cases/${k.id}/status`, c.token, { status: 'assessment' })).status).toBe(403);
  });
});

describe('acknowledge', () => {
  it('acknowledge email to reporter has no content and the address is not stored', async () => {
    const a = await member();
    const k = await makeCase([a]);
    const message = await sealed(k, 'Thank you for your report');
    const addr = 'reporter-7f3a@example.com';
    const res = await call('POST', `/cases/${k.id}/acknowledge`, a.token, { message, notifyEmail: addr });
    expect(res.status).toBe(200);
    await flush();
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toEqual([addr]);
    const sent = JSON.stringify(emails[0]);
    expect(sent).not.toContain(k.code);
    expect(sent).not.toContain(message.ct);
    expect(sent).toContain(`${ORIGIN}/ethics-tipline/follow-up/`);
    expect((await row(k.id))!.acknowledged_at).toEqual(expect.any(String));
    expect(await count('tip_messages', k.id)).toBe(2);
    expect(await events(k.id, 'acknowledge')).toEqual([{ member_id: a.id, kind: 'acknowledge', detail: null }]);
    expect(await allRowsText()).not.toContain(addr);
    expect((await call('POST', `/cases/${k.id}/acknowledge`, a.token, {})).status).toBe(409);
  });

  it('acknowledge without a message or address sends nothing; a bad address is refused', async () => {
    const a = await member();
    const k = await makeCase([a]);
    expect((await call('POST', `/cases/${k.id}/acknowledge`, a.token, { notifyEmail: 'not an address' })).status).toBe(400);
    expect((await call('POST', `/cases/${k.id}/acknowledge`, a.token, {})).status).toBe(200);
    await flush();
    expect(emails).toEqual([]);
    expect(await count('tip_messages', k.id)).toBe(1);
  });
});

describe('offline entry', () => {
  async function offlineBody(channel: string, opts: { drop?: string; reporter?: boolean } = {}) {
    const res = await call('GET', '/recipients', '');
    const { recipients } = await res.json<{ recipients: { fingerprint: string; pub: string }[] }>();
    const caseId = crypto.randomUUID();
    const ck = await newContentKey();
    const keys: Wrapped[] = [];
    for (const r of recipients) {
      if (r.fingerprint === opts.drop) continue;
      keys.push({ ...(await wrapContentKey(ck, caseId, r)), kind: r.fingerprint === vault.fingerprint ? 'vault' : 'member' });
    }
    return {
      caseId, category: 'fraud-theft', relationship: 'member', channel, report: await seal(ck, enc('letter text')), keys, filesExpected: 1,
    };
  }

  it('offline report answers 503 no-recipients when no Ethics key is active as a recipient', async () => {
    // The caller passes the Ethics guard, but holds no key on the recipient list (no fingerprint), and no other
    // Ethics key is active: only the vault would receive it, which the Worker refuses.
    await env.TIP_DB.prepare("UPDATE tip_members SET status = 'inactive' WHERE role = 'ethics'").run();
    const a = await member();
    await env.TIP_DB.prepare('UPDATE tip_members SET fingerprint = NULL WHERE id = ?').bind(a.id).run();
    const body = await offlineBody('drop-box');
    const res = await call('POST', '/cases/offline', a.token, body);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'no-recipients' });
    expect((await env.TIP_DB.prepare('SELECT COUNT(*) AS n FROM tip_cases').first<{ n: number }>())!.n).toBe(0);
  });

  it('offline report needs an active ethics member and records channel and logger', async () => {
    const a = await member('ethics', 'member-a@example.com');
    const b = await member();
    const au = await member('audit');
    const body = await offlineBody('drop-box');
    expect((await call('POST', '/cases/offline', au.token, body)).status).toBe(403);
    expect((await call('POST', '/cases/offline', 'bogus', body)).status).toBe(401);
    expect((await call('POST', '/cases/offline', a.token, { ...body, channel: 'online' })).status).toBe(400);
    expect((await call('POST', '/cases/offline', a.token, { ...body, turnstile: 'x' })).status).toBe(400);
    expect((await call('POST', '/cases/offline', a.token, await offlineBody('phone', { drop: b.kp.fingerprint }))).status).toBe(400);
    const res = await call('POST', '/cases/offline', a.token, body);
    expect(res.status).toBe(201);
    const out = await res.json<{ code: string; caseId: string; uploads: { slot: number; token: string }[] }>();
    expect(out.code).toMatch(/^WB-\d{4}-\d{3}$/);
    expect(out.uploads).toHaveLength(1);
    const r = (await row(body.caseId))!;
    expect(r).toMatchObject({ channel: 'drop-box', logged_by_member_id: a.id, status: 'received', code: out.code });
    expect(await count('tip_case_keys', body.caseId)).toBe(3);
    expect(await count('tip_reporter_keys', body.caseId)).toBe(0);
    expect(await events(body.caseId)).toEqual([{ member_id: a.id, kind: 'logged', detail: 'drop-box' }]);
    await flush();
    expect(emails.map(e => e.to)).toEqual([['member-a@example.com']]);
    expect(emails[0].html).toContain(out.code);
    expect(emails[0].html).toContain('drop-box');
    expect((await call('POST', '/cases/offline', a.token, body)).status).toBe(409);
  });
});

describe('figures', () => {
  const year = new Date(Date.now() + 8 * 3600_000).getUTCFullYear();
  const from = `${year - 1}-01-01`;
  const to = `${year}-12-31`;

  it('stats contain no codes or names', async () => {
    const a = await member();
    const au = await member('audit');
    const k1 = await makeCase([a], { received_at: ago(20), acknowledged_at: ago(18), status: 'closed', closed_at: ago(10) });
    const k2 = await makeCase([a], { received_at: ago(10) });
    await makeCase([a], { received_at: ago(800) });
    await env.TIP_DB.prepare("UPDATE tip_cases SET channel = 'phone', category = 'harassment' WHERE id = ?").bind(k2.id).run();
    const res = await call('GET', `/stats?from=${from}&to=${to}`, a.token);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    for (const banned of [k1.code, k2.code, k1.id, k2.id, a.name, au.name, a.id, 'WB-']) expect(text).not.toContain(banned);
    const st = JSON.parse(text);
    expect(st.total).toBe(2);
    expect(st.byChannel).toEqual({ online: 1, phone: 1 });
    expect(st.byCategory).toEqual({ 'fraud-theft': 1, harassment: 1 });
    expect(st.byStatus).toEqual({ closed: 1, received: 1 });
    expect(st.meanDaysToAcknowledge).toBe(2);
    expect(st.meanDaysToClose).toBe(10);
    expect(st.overdue).toEqual({ acknowledge: 1, assess: 0, investigate: 0, feedback: 0 });
    expect((await call('GET', `/stats?from=${from}&to=${to}`, au.token)).status).toBe(403);
    expect((await call('GET', `/stats?from=${from}&to=${to}`, 'bogus')).status).toBe(401);
  });

  it('stats take whole quarters only and leave out cases the caller is blocked from', async () => {
    const [a, b, c] = [await member(), await member(), await member()];
    const k = await makeCase([a, b, c], { received_at: ago(10) });
    await makeCase([a, b, c], { received_at: ago(11) });
    await env.TIP_DB.prepare('INSERT INTO tip_blocks (case_id, member_id, blocked_by_1, blocked_by_2, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(k.id, c.id, a.id, b.id, new Date().toISOString()).run();
    const total = async (m: M) => (await (await call('GET', `/stats?from=${from}&to=${to}`, m.token)).json<{ total: number }>()).total;
    expect(await total(a)).toBe(2);
    expect(await total(c)).toBe(1);
    for (const [f, t] of [[`${year}-01-02`, `${year}-03-31`], [`${year}-01-01`, `${year}-03-30`], [`${year}-02-01`, `${year}-04-30`]]) {
      const res = await call('GET', `/stats?from=${f}&to=${t}`, a.token);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'range-not-quarter' });
    }
    expect((await call('GET', `/stats?from=${year}-10-01&to=${year}-12-31`, a.token)).status).toBe(200);
    expect((await call('GET', `/stats?from=${year}-13-01&to=${year}-12-31`, a.token)).status).toBe(400);
    expect((await call('GET', `/stats?from=${year}-10-01&to=${year}-06-30`, a.token)).status).toBe(400);
  });
});

describe('disposal', () => {
  it('disposal needs two members and the retention age; deletes ciphertext and R2 objects; keeps metadata', async () => {
    const [a, b] = [await member(), await member()];
    const au = await member('audit');
    const young = await makeCase([a, b], { status: 'closed', closed_at: ago(365) });
    expect((await call('POST', `/cases/${young.id}/dispose`, a.token, {})).status).toBe(409);
    const open = await makeCase([a, b], { received_at: ago(9 * 365) });
    expect((await call('POST', `/cases/${open.id}/dispose`, a.token, {})).status).toBe(409);

    const k = await makeCase([a, b], { status: 'closed', closed_at: ago(6 * 365) });
    await grant(k.id, au, a);
    expect((await call('POST', `/cases/${k.id}/dispose`, au.token, {})).status).toBe(403);
    const first = await call('POST', `/cases/${k.id}/dispose`, a.token, {});
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ disposed: false });
    // The same member cannot complete it.
    expect((await call('POST', `/cases/${k.id}/dispose`, a.token, {})).status).toBe(409);
    expect((await row(k.id))!.disposed_at).toBeNull();
    expect(await env.TIP_FILES.get(k.r2Key)).not.toBeNull();

    const second = await call('POST', `/cases/${k.id}/dispose`, b.token, {});
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ disposed: true });
    const r = (await row(k.id))!;
    expect(r.disposed_at).toEqual(expect.any(String));
    expect(r.report_ct).toBeNull();
    expect(r.report_iv).toBeNull();
    expect(r.code).toBe(k.code);
    expect(r.closed_at).toEqual(expect.any(String));
    for (const t of ['tip_messages', 'tip_notes', 'tip_case_keys', 'tip_reporter_keys', 'tip_upload_tokens', 'tip_files']) {
      expect(await count(t, k.id)).toBe(0);
    }
    expect(await env.TIP_DB.prepare('SELECT COUNT(*) AS n FROM tip_step_asides WHERE case_id = ? AND (reason_ct IS NOT NULL OR iv IS NOT NULL)')
      .bind(k.id).first('n')).toBe(0);
    expect(await env.TIP_FILES.get(k.r2Key)).toBeNull();
    expect((await events(k.id)).map(e => e.kind)).toEqual(['dispose_request', 'dispose']);
    expect((await events(k.id, 'dispose'))[0].member_id).toBe(b.id);
    expect(await count('tip_grants', k.id)).toBe(1);
    // Other cases are untouched; the disposed case is gone from the viewer.
    expect(await count('tip_case_keys', young.id)).toBe(2);
    expect(await env.TIP_FILES.get(young.r2Key)).not.toBeNull();
    expect((await call('GET', `/cases/${k.id}`, a.token)).status).toBe(404);
    expect((await call('POST', `/cases/${k.id}/dispose`, a.token, {})).status).toBe(404);
  });

  it('a reload right after a disposal request is an after-action open, not counted', async () => {
    const a = await member();
    const k = await makeCase([a], { status: 'closed', closed_at: ago(6 * 365) });
    expect((await call('POST', `/cases/${k.id}/dispose`, a.token, {})).status).toBe(202);
    expect((await call('GET', `/cases/${k.id}?purpose=after-action`, a.token)).status).toBe(200);
    expect((await events(k.id, 'open')).map(e => e.detail)).toEqual(['after-action']);
  });

  it('a request older than 7 days, or from a member who left, does not count', async () => {
    const [a, b] = [await member(), await member()];
    const k = await makeCase([a, b], { status: 'closed', closed_at: ago(6 * 365) });
    await env.TIP_DB.prepare("INSERT INTO tip_events (case_id, member_id, kind, at) VALUES (?, ?, 'dispose_request', ?)").bind(k.id, a.id, ago(8)).run();
    expect((await call('POST', `/cases/${k.id}/dispose`, b.token, {})).status).toBe(202);
    const c = await member();
    await env.TIP_DB.prepare("UPDATE tip_members SET status = 'inactive' WHERE id = ?").bind(b.id).run();
    expect((await call('POST', `/cases/${k.id}/dispose`, c.token, {})).status).toBe(202);
    expect((await row(k.id))!.disposed_at).toBeNull();
    expect((await call('POST', `/cases/${k.id}/dispose`, a.token, {})).status).toBe(200);
    expect((await row(k.id))!.disposed_at).toEqual(expect.any(String));
  });
});

describe('disposal failures', () => {
  async function requested() {
    const [a, b] = [await member(), await member()];
    const k = await makeCase([a, b], { status: 'closed', closed_at: ago(6 * 365) });
    expect((await call('POST', `/cases/${k.id}/dispose`, a.token, {})).status).toBe(202);
    return { a, b, k };
  }
  const intact = async (caseId: string) => {
    expect((await row(caseId))!.disposed_at).toBeNull();
    expect((await row(caseId))!.report_ct).not.toBeNull();
    for (const t of ['tip_messages', 'tip_notes', 'tip_reporter_keys', 'tip_upload_tokens', 'tip_files']) expect(await count(t, caseId)).toBe(1);
    expect(await count('tip_case_keys', caseId)).toBe(2);
    expect(await events(caseId, 'dispose')).toEqual([]);
  };

  it('an R2 failure after the claim still disposes; the next cron run removes the objects and rows', async () => {
    const { a, b, k } = await requested();
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}));
    overrides = { TIP_FILES: { get: () => null, delete: async () => { throw new Error('r2 down'); } } };
    const res = await call('POST', `/cases/${k.id}/dispose`, b.token, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ disposed: true });
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    const r = (await row(k.id))!;
    expect(r.disposed_at).toEqual(expect.any(String));
    expect(r.report_ct).toBeNull();
    for (const t of ['tip_messages', 'tip_notes', 'tip_case_keys', 'tip_reporter_keys', 'tip_upload_tokens']) expect(await count(t, k.id)).toBe(0);
    expect(await events(k.id, 'dispose')).toEqual([{ member_id: b.id, kind: 'dispose', detail: null }]);
    expect(await count('tip_files', k.id)).toBe(1);
    expect(await env.TIP_FILES.get(k.r2Key)).not.toBeNull();
    // A live case's files are never swept.
    const live = await makeCase([a, b]);
    overrides = {};
    await tiplineCron({ ...bindings(), TIP_DB: env.TIP_DB, TIP_FILES: env.TIP_FILES } as never, new Date());
    expect(await count('tip_files', k.id)).toBe(0);
    expect(await env.TIP_FILES.get(k.r2Key)).toBeNull();
    expect(await count('tip_files', live.id)).toBe(1);
    expect(await env.TIP_FILES.get(live.r2Key)).not.toBeNull();
    // Idempotent.
    await tiplineCron({ ...bindings(), TIP_DB: env.TIP_DB, TIP_FILES: env.TIP_FILES } as never, new Date());
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });

  it('when disposal wins the race, a reopen fails and the case stays disposed', async () => {
    const { a, b, k } = await requested();
    expect((await call('POST', `/cases/${k.id}/dispose`, b.token, {})).status).toBe(200);
    expect((await call('POST', `/cases/${k.id}/status`, a.token, { status: 'investigation' })).status).toBe(404);
    expect((await row(k.id))!.status).toBe('closed');
    expect((await row(k.id))!.disposed_at).toEqual(expect.any(String));
  });

  it('when a reopen wins the race (between the check and the claim), nothing is deleted', async () => {
    const { b, k } = await requested();
    overrides = {
      TIP_DB: new Proxy(env.TIP_DB, {
        get(t, p) {
          if (p === 'batch') {
            return async (stmts: D1PreparedStatement[]) => {
              await t.prepare("UPDATE tip_cases SET status = 'investigation', closed_at = NULL WHERE id = ?").bind(k.id).run();
              return t.batch(stmts);
            };
          }
          const v = Reflect.get(t, p);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      }),
    };
    const res = await call('POST', `/cases/${k.id}/dispose`, b.token, {});
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not-disposable' });
    await intact(k.id);
    expect(await env.TIP_FILES.get(k.r2Key)).not.toBeNull();
  });

  it('a file upload that lands after disposal is refused and its object removed', async () => {
    const a = await member();
    const k = await makeCase([a], { status: 'closed', closed_at: ago(6 * 365) });
    const token = 'tok-' + crypto.randomUUID().replace(/-/g, '');
    await env.TIP_DB.prepare('INSERT INTO tip_upload_tokens (token_hash, case_id, message_id, slot, expires_at) VALUES (?, ?, NULL, 2, ?)')
      .bind(await sha256Hex(token), k.id, new Date(Date.now() + 60_000).toISOString()).run();
    const before = (await env.TIP_FILES.list()).objects.length;
    overrides = {
      PUBLIC_RL: { limit: async () => ({ success: true }) },
      // Disposal completes after the token check and the R2 put, just before the file row is written.
      TIP_DB: new Proxy(env.TIP_DB, {
        get(t, p) {
          if (p === 'prepare') {
            return (sql: string) => {
              if (!/INSERT INTO tip_files/.test(sql)) return t.prepare(sql);
              return { bind: (...args: unknown[]) => ({ run: async () => {
                await t.prepare('UPDATE tip_cases SET disposed_at = ? WHERE id = ?').bind(new Date().toISOString(), k.id).run();
                return t.prepare(sql).bind(...args).run();
              } }) };
            };
          }
          const v = Reflect.get(t, p);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      }),
    };
    const res = await worker.fetch(new Request(`${API}/reports/${k.id}/files/2`, {
      method: 'PUT',
      headers: { origin: ORIGIN, 'x-upload-token': token, 'x-iv': 'AAAAAAAAAAAAAAAA', 'content-type': 'application/octet-stream' },
      body: enc('late sealed bytes'),
    }), bindings(), ctx);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not-found' });
    expect(await count('tip_files', k.id)).toBe(1);
    expect((await env.TIP_FILES.list()).objects.length).toBe(before);
  });
});

describe('reminders', () => {
  const cronEnv = () => ({ ...bindings(), TIP_DB: env.TIP_DB, TIP_FILES: env.TIP_FILES }) as Parameters<typeof tiplineCron>[0];
  const reminders = () => env.TIP_DB.prepare("SELECT case_id, member_id, detail FROM tip_events WHERE kind = 'reminder' ORDER BY id")
    .all<{ case_id: string; member_id: string | null; detail: string }>().then(r => r.results);

  it('cron sends each reminder once and nothing when switched off', async () => {
    await member('ethics', 'member-a@example.com');
    await member('ethics', null);
    await member('audit', 'auditor@example.com');
    const ack = await makeCase([], { received_at: ago(5) });
    const fresh = await makeCase([], { received_at: ago(4) });
    const assess = await makeCase([], { received_at: ago(12), acknowledged_at: ago(11) });
    const inv = await makeCase([], { received_at: ago(70), acknowledged_at: ago(69), assessed_at: ago(60), opened_investigation_at: ago(55), status: 'investigation' });
    const fb = await makeCase([], { received_at: ago(90), acknowledged_at: ago(80), assessed_at: ago(85), opened_investigation_at: ago(84), reported_to_board_at: ago(30), status: 'reported' });
    await makeCase([], { received_at: ago(90), status: 'closed', closed_at: ago(1) });
    await makeCase([], { received_at: ago(90), disposed_at: ago(1) });

    // Switched off: the scheduled handler does nothing.
    overrides = { TIPLINE_ENABLED: 'off' };
    await worker.scheduled({ scheduledTime: Date.now(), cron: '0 0 * * *', noRetry() {} } as ScheduledController, bindings() as never, ctx);
    expect(emails).toEqual([]);
    expect(await reminders()).toEqual([]);
    // On but unbound: also nothing.
    overrides = { TIP_DB: undefined };
    await worker.scheduled({ scheduledTime: Date.now(), cron: '0 0 * * *', noRetry() {} } as ScheduledController, bindings() as never, ctx);
    expect(emails).toEqual([]);
    expect(await reminders()).toEqual([]);

    overrides = {};
    await worker.scheduled({ scheduledTime: Date.now(), cron: '0 0 * * *', noRetry() {} } as ScheduledController, bindings() as never, ctx);
    const got = await reminders();
    expect(got.map(r => [r.case_id, r.detail]).sort()).toEqual([
      [ack.id, 'ack'], [assess.id, 'assess'], [inv.id, 'investigate'], [fb.id, 'feedback'],
    ].sort());
    expect(got.every(r => r.member_id === null)).toBe(true);
    expect(emails).toHaveLength(4);
    expect(emails.every(e => e.to[0] === 'member-a@example.com')).toBe(true);
    expect(emails.some(e => e.html.includes(fresh.code))).toBe(false);
    expect(emails.find(e => e.html.includes(ack.code))!.html).toMatch(/acknowledgment/);
    for (const e of emails) expect(e.html).not.toMatch(/cash shortage|fraud/);

    // Once each.
    await tiplineCron(cronEnv(), new Date());
    expect(emails).toHaveLength(4);
    expect(await reminders()).toHaveLength(4);
  });

  it('reminders and reply alerts skip members blocked from the case', async () => {
    const a = await member('ethics', 'a@example.com');
    const b = await member('ethics', 'b@example.com');
    const c = await member('ethics', 'c@example.com');
    const k = await makeCase([a, b, c], { received_at: ago(5) });
    const other = await makeCase([a, b, c], { received_at: ago(5) });
    await env.TIP_DB.prepare('INSERT INTO tip_blocks (case_id, member_id, blocked_by_1, blocked_by_2, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(k.id, c.id, a.id, b.id, new Date().toISOString()).run();
    await tiplineCron(cronEnv(), new Date());
    const to = (code: string) => emails.filter(e => e.html.includes(code)).map(e => e.to[0]).sort();
    expect(to(k.code)).toEqual(['a@example.com', 'b@example.com']);
    expect(to(other.code)).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
    emails.length = 0;
    await alertNewReply(cronEnv(), k.id, k.code);
    expect(emails.map(e => e.to[0]).sort()).toEqual(['a@example.com', 'b@example.com']);
  });

  it('one case failing in the cron does not stop the others (no console output)', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}));
    await member('ethics', 'a@example.com');
    const [r1, r2] = [await makeCase([], { received_at: ago(5) }), await makeCase([], { received_at: ago(5) })];
    const [d1, d2] = [await makeCase([], { disposed_at: ago(1) }), await makeCase([], { disposed_at: ago(1) })];
    const badIds: string[] = [r1.id, d1.id];
    const failing = new Proxy(env.TIP_DB, {
      get(t, p) {
        if (p === 'prepare') {
          return (sql: string) => {
            const stmt = t.prepare(sql);
            if (!/'reminder'|SELECT r2_key FROM tip_files/.test(sql)) return stmt;
            return { bind: (...args: unknown[]) => (badIds.includes(args[0] as string) ? { run: async () => { throw new Error('d1 down'); }, all: async () => { throw new Error('d1 down'); } } : stmt.bind(...args)) };
          };
        }
        const v = Reflect.get(t, p);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    await expect(tiplineCron({ ...cronEnv(), TIP_DB: failing }, new Date())).resolves.toBeUndefined();
    expect((await reminders()).map(r => r.case_id).filter(id => id === r1.id || id === r2.id)).toEqual([r2.id]);
    expect(await count('tip_files', d2.id)).toBe(0);
    expect(await count('tip_files', d1.id)).toBe(1);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });

  it('cron prunes idle unlocked follow-up guards only', async () => {
    const now = new Date();
    await env.TIP_DB.batch([
      env.TIP_DB.prepare("INSERT INTO tip_followup_guards (key_hash, failed_attempts, locked_until, updated_at) VALUES ('old', 3, NULL, ?)").bind(ago(2)),
      env.TIP_DB.prepare("INSERT INTO tip_followup_guards (key_hash, failed_attempts, locked_until, updated_at) VALUES ('recent', 3, NULL, ?)").bind(ago(0.5)),
      env.TIP_DB.prepare("INSERT INTO tip_followup_guards (key_hash, failed_attempts, locked_until, updated_at) VALUES ('locked', 10, ?, ?)")
        .bind(new Date(now.getTime() + 3600_000).toISOString(), ago(2)),
      env.TIP_DB.prepare("INSERT INTO tip_followup_guards (key_hash, failed_attempts, locked_until, updated_at) VALUES ('expired', 10, ?, ?)")
        .bind(ago(1.9), ago(2)),
    ]);
    await tiplineCron(cronEnv(), now);
    const left = await env.TIP_DB.prepare('SELECT key_hash FROM tip_followup_guards ORDER BY key_hash').all<{ key_hash: string }>();
    expect(left.results.map(r => r.key_hash)).toEqual(['locked', 'recent']);
  });

  it('no console output from tipline actions', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}));
    const [a, b] = [await member(), await member()];
    const k = await makeCase([a, b], { status: 'closed', closed_at: ago(6 * 365) });
    await call('POST', `/cases/${k.id}/notes`, a.token, { body: await sealed(k) });
    await call('POST', `/cases/${k.id}/dispose`, a.token, {});
    await call('POST', `/cases/${k.id}/dispose`, b.token, {});
    await tiplineCron({ ...bindings(), TIP_DB: env.TIP_DB, TIP_FILES: env.TIP_FILES } as never, new Date());
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});
