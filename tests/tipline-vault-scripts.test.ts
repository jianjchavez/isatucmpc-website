// @vitest-environment node
// The offline vault scripts as the ceremony runs them (Node CLI): key words out, recovery SQL out, nothing written.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { generateKeyPair, newContentKey, unwrapContentKey, wrapContentKey } from '~/lib/tipline-crypto';

const SCRIPTS = new URL('../worker/scripts/', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'tipline-vault-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (script: string, args: string[], opts: { input?: string; env?: Record<string, string> } = {}) =>
  execFileSync(process.execPath, [join(SCRIPTS, script), ...args], {
    cwd: dir, input: opts.input ?? '', env: { ...process.env, ...opts.env }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  });

describe('vault ceremony scripts (Node CLI)', () => {
  it('prints 24 words; recovery from those words re-seals a case key that the member opens; nothing is written', async () => {
    const out = run('tipline-vault-key.mjs', []);
    const pub = out.split('\n')[2].trim();
    const fingerprint = out.match(/Vault fingerprint[^:]*: ([0-9A-F ]{19})/)![1];
    const words = [...out.matchAll(/^\s*\d+\. ([a-z]+)$/gm)].map(m => m[1]);
    expect(words).toHaveLength(24);
    expect(out).not.toMatch(/PKCS8/);

    const caseId = crypto.randomUUID();
    const ck = await newContentKey();
    const w = await wrapContentKey(ck, caseId, { pub, fingerprint });
    const rows = [{ results: [{ case_id: caseId, wrapped_ck: `${w.iv}.${w.ct}`, eph_pub: w.ephPub, recipient_fingerprint: fingerprint }], success: true }];
    writeFileSync(join(dir, 'rows.json'), JSON.stringify(rows));
    const before = readdirSync(dir).sort();
    const member = await generateKeyPair();
    const sql = run('tipline-vault-recover.mjs', ['rows.json', member.pub, member.fingerprint],
      { input: `${words.join(' ')}\n`, env: { TIPLINE_VAULT_PUB: pub } });
    expect(readdirSync(dir).sort()).toEqual(before);
    const [, wrapped, ephPub] = sql.match(/'member', '([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)', '([A-Za-z0-9_-]+)'/)!;
    const [iv, ct] = wrapped.split('.');
    expect(await unwrapContentKey({ fingerprint: member.fingerprint, ephPub, iv, ct }, caseId, member.privPkcs8)).toBe(ck);
    expect(sql).not.toContain('UPDATE tip_members');
  });

  it('wrong words stop the recovery with a checksum error and print no SQL', async () => {
    const out = run('tipline-vault-key.mjs', []);
    const pub = out.split('\n')[2].trim();
    const words = [...out.matchAll(/^\s*\d+\. ([a-z]+)$/gm)].map(m => m[1]);
    writeFileSync(join(dir, 'empty.json'), '[]');
    const member = await generateKeyPair();
    const j = words.findIndex(x => x !== words[0]);
    const swapped = words.map((x, i) => (i === 0 ? words[j] : i === j ? words[0] : x)).join(' ');
    let err: { status?: number; stdout?: string; stderr?: string } = {};
    try {
      run('tipline-vault-recover.mjs', ['empty.json', member.pub, member.fingerprint], { input: `${swapped}\n`, env: { TIPLINE_VAULT_PUB: pub } });
    } catch (e) { err = e as typeof err; }
    // Swapping two words changes the key bits; the checksum catches it (or, at 1 in 256, the key check does).
    expect(err.status).toBe(1);
    expect(err.stdout).toBe('');
    expect(err.stderr).toMatch(/Recovery stopped: (checksum failed|the words do not belong)/);
  });
});
