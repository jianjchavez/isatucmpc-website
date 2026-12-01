import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index';
import { signMemberSession } from '../../src/tipline/auth';
import { flags } from '../../src/tipline/cases';
import {
  __setIterationsForTest, generateKeyPair, newContentKey, open as openSealed, seal, unwrapContentKey, wrapContentKey,
} from '~/lib/tipline-crypto';

const ORIGIN = 'https://isatucmpc.coop';
const API = 'https://forms.isatucmpc.coop/api/tipline';
const SECRET = 'test-tipline-session-secret-32-chars-min';
const TABLES = ['tip_cases', 'tip_case_keys', 'tip_members', 'tip_files', 'tip_messages', 'tip_notes', 'tip_step_asides', 'tip_blocks', 'tip_grants'];
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

type Kp = Awaited<ReturnType<typeof generateKeyPair>>;
type M = { id: string; kp: Kp; token: string; name: string };

const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
let db: D1Database = env.TIP_DB;
const bindings = () => ({ ...env, TIP_DB: db, SITE_ORIGIN: ORIGIN, SITE_URL: ORIGIN });

const call = (method: string, path: string, token: string, body?: unknown) =>
  worker.fetch(new Request(`${API}${path}`, {
    method,
    headers: { origin: ORIGIN, 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), bindings(), ctx);

let n = 0;
async function member(role: 'ethics' | 'audit' = 'ethics', status = 'active'): Promise<M> {
  const id = crypto.randomUUID();
  const kp = await generateKeyPair();
  const name = `Member ${++n}`;
  await env.TIP_DB.prepare(`INSERT INTO tip_members (id, username, display_name, display_role, role, pub_key, fingerprint, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, `user${n}`, name, `${role} member`, role, kp.pub, kp.fingerprint, status).run();
  return { id, kp, name, token: await signMemberSession(id, Date.now(), SECRET) };
}

/** A sealed case with its CK wrapped to each given member, one report file and one message. */
async function makeCase(to: M[], extra: Record<string, string | null> = {}) {
  const id = crypto.randomUUID();
  const ck = await newContentKey();
  const report = await seal(ck, enc('{"what":"cash shortage"}'));
  const cols = { received_at: new Date().toISOString(), ...extra };
  const names = Object.keys(cols);
  await env.TIP_DB.prepare(`INSERT INTO tip_cases (id, code, channel, category, status, report_ct, report_iv, files_expected, ${names.join(', ')})
    VALUES (?, ?, 'online', 'fraud-theft', 'received', ?, ?, 1, ${names.map(() => '?').join(', ')})`)
    .bind(id, `WB-2026-${String(++n).padStart(3, '0')}`, report.ct, report.iv, ...Object.values(cols)).run();
  for (const m of to) {
    const w = await wrapContentKey(ck, id, m.kp);
    await env.TIP_DB.prepare(`INSERT INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub) VALUES (?, ?, 'member', ?, ?)`)
      .bind(id, w.fingerprint, `${w.iv}.${w.ct}`, w.ephPub).run();
  }
  const file = await seal(ck, enc('%PDF-1.4 evidence'));
  const fileId = crypto.randomUUID();
  const r2Key = `k${crypto.randomUUID()}`;
  await env.TIP_FILES.put(r2Key, enc(file.ct));
  await env.TIP_DB.prepare(`INSERT INTO tip_files (id, case_id, message_id, r2_key, size, iv, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)`)
    .bind(fileId, id, r2Key, file.ct.length, file.iv, new Date().toISOString()).run();
  const msg = await seal(ck, enc('Thank you'));
  await env.TIP_DB.prepare(`INSERT INTO tip_messages (id, case_id, author, member_id, created_at, body_ct, iv) VALUES (?, ?, 'reporter', NULL, ?, ?, ?)`)
    .bind(crypto.randomUUID(), id, new Date().toISOString(), msg.ct, msg.iv).run();
  return { id, ck, fileId };
}

const events = (caseId: string, kind?: string) =>
  env.TIP_DB.prepare(`SELECT member_id, kind, detail FROM tip_events WHERE case_id = ? ${kind ? 'AND kind = ?' : ''} ORDER BY id`)
    .bind(...(kind ? [caseId, kind] : [caseId])).all<{ member_id: string; kind: string; detail: string | null }>().then(r => r.results);
const listIds = async (m: M) => {
  const res = await call('GET', '/cases', m.token);
  expect(res.status).toBe(200);
  return (await res.json<{ cases: { id: string }[] }>()).cases.map(x => x.id);
};

beforeAll(() => { __setIterationsForTest(1000); });
beforeEach(async () => {
  db = env.TIP_DB;
  await env.TIP_DB.batch(TABLES.map(t => env.TIP_DB.prepare(`DELETE FROM ${t}`)));
});
afterEach(async () => { await Promise.all(pending.splice(0)); });

describe('case access is logged', () => {
  it('open event is written even if the response fails', async () => {
    const a = await member();
    const k = await makeCase([a]);
    // Body never read: the event already exists.
    const res = await call('GET', `/cases/${k.id}`, a.token);
    expect(res.status).toBe(200);
    expect(await events(k.id, 'open')).toEqual([{ member_id: a.id, kind: 'open', detail: null }]);
    // A failure while building the response still leaves the open event behind.
    db = new Proxy(env.TIP_DB, {
      get(t, p) {
        if (p === 'prepare') return (sql: string) => { if (/FROM tip_messages/.test(sql)) throw new Error('boom'); return t.prepare(sql); };
        const v = Reflect.get(t, p);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    expect((await call('GET', `/cases/${k.id}`, a.token)).status).toBe(500);
    expect(await events(k.id, 'open')).toHaveLength(2);
  });

  it('serves ciphertext and the member\'s own wrapped key, which the member can unwrap', async () => {
    const a = await member();
    const k = await makeCase([a]);
    const body = await (await call('GET', `/cases/${k.id}`, a.token)).json<any>();
    expect(body.myKey.fingerprint).toBe(a.kp.fingerprint);
    const ck = await unwrapContentKey(body.myKey, k.id, a.kp.privPkcs8);
    expect(dec(await openSealed(ck, body.report))).toBe('{"what":"cash shortage"}');
    expect(body.files).toEqual([{ id: k.fileId, messageId: null, size: expect.any(Number), iv: expect.any(String) }]);
    expect(dec(await openSealed(ck, body.messages[0]))).toBe('Thank you');
    expect(body.messages[0]).toMatchObject({ author: 'reporter', memberId: null });
    expect(body.notes).toEqual([]);
    expect(body.stepAsides).toEqual([]);
  });

  it('file_open and print are logged', async () => {
    const a = await member();
    const k = await makeCase([a]);
    const res = await call('GET', `/cases/${k.id}/files/${k.fileId}`, a.token);
    expect(res.status).toBe(200);
    expect(await events(k.id, 'file_open')).toEqual([{ member_id: a.id, kind: 'file_open', detail: k.fileId }]);
    const { iv } = (await (await call('GET', `/cases/${k.id}`, a.token)).json<any>()).files[0];
    const ck = await unwrapContentKey((await (await call('GET', `/cases/${k.id}`, a.token)).json<any>()).myKey, k.id, a.kp.privPkcs8);
    expect(dec(await openSealed(ck, { iv, ct: await res.text() }))).toBe('%PDF-1.4 evidence');
    expect((await call('GET', `/cases/${k.id}/files/${crypto.randomUUID()}`, a.token)).status).toBe(404);

    const p = await call('POST', `/cases/${k.id}/print`, a.token);
    expect(p.status).toBe(200);
    const printed = await p.json<{ printToken: string; printedAt: string; memberName: string }>();
    expect(printed.printToken).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(printed.memberName).toBe(a.name);
    expect(Date.parse(printed.printedAt)).not.toBeNaN();
    expect(await events(k.id, 'print')).toEqual([{ member_id: a.id, kind: 'print', detail: printed.printToken }]);
  });

  it('events list on the case shows every open with member and time', async () => {
    const [a, b] = [await member(), await member()];
    const k = await makeCase([a, b]);
    await call('GET', `/cases/${k.id}`, a.token);
    await call('GET', `/cases/${k.id}`, b.token);
    const body = await (await call('GET', `/cases/${k.id}`, a.token)).json<any>();
    const opens = body.events.filter((e: any) => e.kind === 'open');
    expect(opens.map((e: any) => e.memberName)).toEqual([a.name, b.name, a.name]); // newest first, includes this open
    for (const e of opens) expect(Date.parse(e.at)).not.toBeNaN();
    const list = (await (await call('GET', '/cases', b.token)).json<any>()).cases[0];
    expect(list).toMatchObject({ id: k.id, openCount: 3, lastOpenedBy: a.name, filesExpected: 1, filesReceived: 1, channel: 'online' });
    expect(Object.keys(list).sort()).toEqual(['category', 'channel', 'code', 'filesExpected', 'filesReceived', 'flags', 'id',
      'lastOpenedAt', 'lastOpenedBy', 'openCount', 'printCount', 'receivedAt', 'status']); // metadata only
  });

  it('disposed or unknown cases are 404 and absent from the list', async () => {
    const a = await member();
    const k = await makeCase([a], { disposed_at: new Date().toISOString() });
    expect((await call('GET', `/cases/${k.id}`, a.token)).status).toBe(404);
    expect((await call('GET', `/cases/${crypto.randomUUID()}`, a.token)).status).toBe(404);
    expect(await listIds(a)).toEqual([]);
    expect(await events(k.id)).toEqual([]);
  });

  it('pending members are refused', async () => {
    const a = await member();
    const p = await member('ethics', 'pending');
    const k = await makeCase([a]);
    expect((await call('GET', `/cases/${k.id}`, p.token)).status).toBe(403);
    expect((await call('GET', '/cases', p.token)).status).toBe(403);
  });
});

describe('blocks', () => {
  it('blocked member: hidden after two blocks, visible after one', async () => {
    const [a, b, t] = [await member(), await member(), await member()];
    const k = await makeCase([a, b, t]);
    expect((await call('POST', `/cases/${k.id}/block`, t.token, { memberId: t.id })).status).toBe(403); // not the target
    expect((await call('POST', `/cases/${k.id}/block`, a.token, { memberId: t.id })).status).toBe(200);
    // Same member twice does not count as two.
    expect((await call('POST', `/cases/${k.id}/block`, a.token, { memberId: t.id })).status).toBe(409);
    expect(await listIds(t)).toEqual([k.id]);
    expect((await call('GET', `/cases/${k.id}`, t.token)).status).toBe(200);

    const res = await call('POST', `/cases/${k.id}/block`, b.token, { memberId: t.id });
    expect(await res.json()).toEqual({ effective: true });
    expect(await listIds(t)).toEqual([]);
    const before = (await events(k.id, 'open')).length;
    expect((await call('GET', `/cases/${k.id}`, t.token)).status).toBe(403);
    expect((await call('GET', `/cases/${k.id}/files/${k.fileId}`, t.token)).status).toBe(403);
    expect((await call('POST', `/cases/${k.id}/print`, t.token)).status).toBe(403);
    expect(await events(k.id, 'open')).toHaveLength(before); // a refused open writes nothing
    expect(await listIds(a)).toEqual([k.id]);
    expect((await events(k.id, 'block')).map(e => e.member_id)).toEqual([a.id, b.id]);
  });

  it('audit members cannot block', async () => {
    const [a, x] = [await member(), await member('audit')];
    const k = await makeCase([a]);
    expect((await call('POST', `/cases/${k.id}/block`, x.token, { memberId: a.id })).status).toBe(403);
  });
});

describe('Audit Committee grants', () => {
  it('audit member sees only granted cases; revoked grant → 403', async () => {
    const [a, x] = [await member(), await member('audit')];
    const k1 = await makeCase([a]);
    const k2 = await makeCase([a]);
    expect(await listIds(x)).toEqual([]);
    expect((await call('GET', `/cases/${k1.id}`, x.token)).status).toBe(403);

    // An audit member cannot grant; the target must be an active audit member and the key must be theirs.
    const wrapped = await wrapContentKey(k1.ck, k1.id, x.kp);
    expect((await call('POST', `/cases/${k1.id}/grants`, x.token, { memberId: x.id, wrapped })).status).toBe(403);
    expect((await call('POST', `/cases/${k1.id}/grants`, a.token, { memberId: a.id, wrapped })).status).toBe(400);
    const other = await member();
    expect((await call('POST', `/cases/${k1.id}/grants`, a.token, { memberId: x.id, wrapped: await wrapContentKey(k1.ck, k1.id, other.kp) })).status).toBe(400);

    expect((await call('POST', `/cases/${k1.id}/grants`, a.token, { memberId: x.id, wrapped })).status).toBe(200);
    expect((await call('POST', `/cases/${k1.id}/grants`, a.token, { memberId: x.id, wrapped })).status).toBe(409);
    expect(await listIds(x)).toEqual([k1.id]);
    const body = await (await call('GET', `/cases/${k1.id}`, x.token)).json<any>();
    const ck = await unwrapContentKey(body.myKey, k1.id, x.kp.privPkcs8);
    expect(dec(await openSealed(ck, body.report))).toBe('{"what":"cash shortage"}');
    expect((await call('GET', `/cases/${k2.id}`, x.token)).status).toBe(403);

    expect((await call('DELETE', `/cases/${k1.id}/grants/${x.id}`, a.token)).status).toBe(200);
    expect((await call('GET', `/cases/${k1.id}`, x.token)).status).toBe(403);
    expect(await listIds(x)).toEqual([]);
    expect(await env.TIP_DB.prepare('SELECT 1 FROM tip_case_keys WHERE recipient_fingerprint = ?').bind(x.kp.fingerprint).first()).toBeNull();
    expect((await call('DELETE', `/cases/${k1.id}/grants/${x.id}`, a.token)).status).toBe(404);
    expect((await events(k1.id)).filter(e => e.kind === 'grant' || e.kind === 'revoke').map(e => [e.kind, e.member_id, e.detail]))
      .toEqual([['grant', a.id, x.id], ['revoke', a.id, x.id]]);
    // Grant again after a revoke works.
    expect((await call('POST', `/cases/${k1.id}/grants`, a.token, { memberId: x.id, wrapped })).status).toBe(200);
    expect(await listIds(x)).toEqual([k1.id]);
  });
});

describe('flags', () => {
  const DAY = 86_400_000;
  const T0 = Date.parse('2026-01-10T02:00:00.000Z');
  const at = (days: number) => new Date(T0 + days * DAY).toISOString();
  const row = (r: Record<string, string | null> = {}) => ({
    received_at: at(0), acknowledged_at: null, assessed_at: null, opened_investigation_at: null, reported_to_board_at: null,
    feedback_at: null, closed_at: null, disposed_at: null, ...r,
  });
  const now = (days: number) => new Date(T0 + days * DAY);

  it('deadline flags at day 8 / 15 / investigation day 61 / feedback day 91 / closed 5y+1d', () => {
    expect(flags(row(), now(7))).toEqual([]);
    expect(flags(row(), now(8))).toEqual(['ack-overdue']);
    expect(flags(row({ acknowledged_at: at(1) }), now(14))).toEqual([]);
    expect(flags(row({ acknowledged_at: at(1) }), now(15))).toEqual(['assess-overdue']);
    const inv = { acknowledged_at: at(1), assessed_at: at(2), opened_investigation_at: at(3) };
    expect(flags(row(inv), now(63))).toEqual([]);
    expect(flags(row(inv), now(64))).toEqual(['investigate-overdue']);
    expect(flags(row({ ...inv, reported_to_board_at: at(50) }), now(64))).toEqual([]);
    const fb = { ...inv, reported_to_board_at: at(50) };
    expect(flags(row(fb), now(91))).toEqual([]);
    expect(flags(row(fb), now(92))).toEqual(['feedback-overdue']);
    expect(flags(row({ ...fb, feedback_at: at(80) }), now(92))).toEqual([]);

    const closed = { ...fb, feedback_at: at(80), closed_at: '2021-03-01T00:00:00.000Z' };
    expect(flags(row(closed), new Date('2026-03-01T00:00:00.000Z'))).toEqual([]);
    expect(flags(row(closed), new Date('2026-03-02T00:00:00.000Z'))).toEqual(['disposal-due']);
    expect(flags(row(closed), new Date('2026-03-02T00:00:00.000Z'), 10)).toEqual([]);
    expect(flags(row({ ...closed, disposed_at: '2026-03-02T00:00:00.000Z' }), new Date('2026-03-03T00:00:00.000Z'))).toEqual([]);
    // A closed case is never overdue for anything but disposal.
    expect(flags(row({ closed_at: at(1) }), now(200))).toEqual([]);
  });

  it('counts Manila calendar days', () => {
    // Received 2026-01-10 23:30 Manila (15:30Z); Manila day 8 starts 2026-01-18 00:00 Manila (2026-01-17T16:00Z).
    const r = row({ received_at: '2026-01-10T15:30:00.000Z' });
    expect(flags(r, new Date('2026-01-17T15:59:00.000Z'))).toEqual([]);
    expect(flags(r, new Date('2026-01-17T16:00:00.000Z'))).toEqual(['ack-overdue']);
  });
});
