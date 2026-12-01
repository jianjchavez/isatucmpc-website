// Vault key words and offline recovery (spec 4.5; worker/scripts/tipline-vault-key.mjs, tipline-vault-recover.mjs).
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index';
import { signMemberSession } from '../../src/tipline/auth';
import { WORDS } from '~/data/tipline-words';
import {
  __setIterationsForTest, fingerprintOf, generateKeyPair, newContentKey, open as openSealed, seal, unwrapContentKey, wrapContentKey,
} from '~/lib/tipline-crypto';
import { dToWords, fromB64url, vaultKey, wordsToD } from '../../scripts/tipline-vault-key.mjs';
import { parseRows, recoverySql, unwrap, vaultPrivateKey, wrap } from '../../scripts/tipline-vault-recover.mjs';

const ORIGIN = 'https://isatucmpc.coop';
const API = 'https://forms.isatucmpc.coop/api/tipline';
const SECRET = 'test-tipline-session-secret-32-chars-min';
const TABLES = ['tip_cases', 'tip_case_keys', 'tip_members', 'tip_blocks'];
const enc = (s: string) => new TextEncoder().encode(s);
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const words = WORDS as string[];

beforeAll(() => { __setIterationsForTest(1000); });
afterEach(async () => { await env.TIP_DB.batch(TABLES.map(t => env.TIP_DB.prepare(`DELETE FROM ${t}`))); });

describe('vault words (BIP-39, 24 words for the 32-byte private scalar)', () => {
  it('matches the BIP-39 test vectors', async () => {
    expect(await dToWords(new Uint8Array(32), words)).toBe(`${'abandon '.repeat(23)}art`);
    expect(await dToWords(new Uint8Array(32).fill(0x7f), words))
      .toBe('legal winner thank year wave sausage worth useful '.repeat(2) + 'legal winner thank year wave sausage worth title');
    expect(await dToWords(new Uint8Array(32).fill(0xff), words)).toBe(`${'zoo '.repeat(23)}vote`);
  });

  it('round-trips words and d; the new vault key prints a matching public key', async () => {
    const v = await vaultKey(words);
    expect(v.fingerprint).toBe(await fingerprintOf(v.pub));
    expect(v.words.split(' ')).toHaveLength(24);
    const d = await wordsToD(`  ${v.words.toUpperCase().replace(/ /g, '   ')} `, words);
    expect(await dToWords(d, words)).toBe(v.words);
    // The words alone (plus the public key) rebuild a private key that opens a vault wrap.
    const vault = await vaultPrivateKey(d, v.pub);
    expect(vault.fingerprint).toBe(v.fingerprint);
    const ck = await newContentKey();
    const caseId = crypto.randomUUID();
    expect(b64(await unwrap(await wrapContentKey(ck, caseId, v), caseId, vault.priv))).toBe(ck);
  });

  it('wrong words fail: checksum, unknown word, wrong count, words of another key', async () => {
    const v = await vaultKey(words);
    const list = v.words.split(' ');
    // Flip the lowest bit of the last word: same 256 key bits, wrong checksum.
    const bad = [...list.slice(0, 23), words[words.indexOf(list[23]) ^ 1]].join(' ');
    await expect(wordsToD(bad, words)).rejects.toThrow(/checksum/);
    await expect(wordsToD([...list.slice(0, 23), 'notaword'].join(' '), words)).rejects.toThrow(/word 24/);
    await expect(wordsToD(list.slice(0, 23).join(' '), words)).rejects.toThrow(/24 words/);
    const other = await vaultKey(words);
    await expect(vaultPrivateKey(await wordsToD(other.words, words), v.pub)).rejects.toThrow(/do not belong/);
  });

  it('the script sealing matches src/lib/tipline-crypto.ts both ways', async () => {
    const m = await generateKeyPair();
    const caseId = crypto.randomUUID();
    const ck = await newContentKey();
    // Script wrap → library unwrap.
    expect(await unwrapContentKey(await wrap(fromB64url(ck), caseId, m), caseId, m.privPkcs8)).toBe(ck);
    // Library wrap → script unwrap.
    const priv = await crypto.subtle.importKey('pkcs8', fromB64url(m.privPkcs8), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    expect(b64(await unwrap(await wrapContentKey(ck, caseId, m), caseId, priv))).toBe(ck);
  });
});

describe('vault recovery', () => {
  it('re-seals vault-wrapped case keys to a member; the SQL activates the key, which then opens the case', async () => {
    const v = await vaultKey(words);
    const m = await generateKeyPair();
    const memberId = crypto.randomUUID();
    await env.TIP_DB.prepare(`INSERT INTO tip_members (id, username, display_name, display_role, role, pub_key, fingerprint, status)
      VALUES (?, 'newchair', 'Test New Chair', 'Ethics Committee Chair', 'ethics', ?, ?, 'pending')`).bind(memberId, m.pub, m.fingerprint).run();
    const cases: { id: string; ck: string }[] = [];
    for (const disposed of [false, false, true]) {
      const id = crypto.randomUUID();
      const ck = await newContentKey();
      const report = await seal(ck, enc(`report ${id}`));
      await env.TIP_DB.prepare(`INSERT INTO tip_cases (id, code, received_at, channel, status, report_ct, report_iv, disposed_at)
        VALUES (?, ?, ?, 'online', 'received', ?, ?, ?)`).bind(id, `WB-2026-${id.slice(0, 6)}`, new Date().toISOString(), report.ct, report.iv,
        disposed ? new Date().toISOString() : null).run();
      const w = await wrapContentKey(ck, id, v);
      await env.TIP_DB.prepare(`INSERT INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub) VALUES (?, ?, 'vault', ?, ?)`)
        .bind(id, v.fingerprint, `${w.iv}.${w.ct}`, w.ephPub).run();
      cases.push({ id, ck });
    }
    // The member is blocked from the second case: recovery gives it no key there.
    await env.TIP_DB.prepare("INSERT INTO tip_blocks (case_id, member_id, blocked_by_1, blocked_by_2, created_at) VALUES (?, ?, 'x1', 'x2', ?)")
      .bind(cases[1].id, memberId, new Date().toISOString()).run();

    // What `wrangler d1 execute --json` prints for the documented query.
    const exported = await env.TIP_DB.prepare("SELECT case_id, wrapped_ck, eph_pub, recipient_fingerprint FROM tip_case_keys WHERE recipient_kind = 'vault'").all();
    const rows = parseRows([{ results: exported.results, success: true, meta: {} }]);
    const vault = await vaultPrivateKey(await wordsToD(v.words, words), v.pub);
    const sql = await recoverySql(rows, vault, { pub: m.pub, fingerprint: m.fingerprint }, { activate: true });
    expect(sql).not.toContain(cases[0].ck);
    for (const stmt of sql.split(/;\s*(?:\n|$)/).filter(s => s.trim())) await env.TIP_DB.prepare(stmt).run();

    const keyed = await env.TIP_DB.prepare("SELECT case_id FROM tip_case_keys WHERE recipient_fingerprint = ? AND recipient_kind = 'member'")
      .bind(m.fingerprint).all<{ case_id: string }>();
    expect(keyed.results.map(r => r.case_id)).toEqual([cases[0].id]);
    expect(await env.TIP_DB.prepare('SELECT status FROM tip_members WHERE id = ?').bind(memberId).first('status')).toBe('active');
    const ev = await env.TIP_DB.prepare("SELECT detail FROM tip_events WHERE kind = 'activate' ORDER BY id DESC LIMIT 1").first('detail');
    expect(ev).toBe(`${memberId} ${m.fingerprint} vault-recovery`);

    const token = await signMemberSession(memberId, Date.now(), SECRET);
    const res = await worker.fetch(new Request(`${API}/cases/${cases[0].id}`, { headers: { origin: ORIGIN, authorization: `Bearer ${token}` } }),
      { ...env, SITE_ORIGIN: ORIGIN, SITE_URL: ORIGIN }, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    const view = await res.json<any>();
    const ck = await unwrapContentKey(view.myKey, cases[0].id, m.privPkcs8);
    expect(ck).toBe(cases[0].ck);
    expect(new TextDecoder().decode(await openSealed(ck, view.report))).toBe(`report ${cases[0].id}`);
  });

  it('refuses a member key that does not match its fingerprint, and rows of another key', async () => {
    const v = await vaultKey(words);
    const vault = await vaultPrivateKey(await wordsToD(v.words, words), v.pub);
    const [m, other] = [await generateKeyPair(), await generateKeyPair()];
    await expect(recoverySql([], vault, { pub: m.pub, fingerprint: other.fingerprint })).rejects.toThrow(/does not match/);
    const row = { case_id: crypto.randomUUID(), wrapped_ck: 'AAAA.BBBB', eph_pub: 'CCCC', recipient_fingerprint: other.fingerprint };
    await expect(recoverySql([row], vault, m)).rejects.toThrow(/not a vault key row/);
  });
});
