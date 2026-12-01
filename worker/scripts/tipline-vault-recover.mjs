#!/usr/bin/env node
// Vault recovery (spec 4.5, worker/README-tipline.md "Vault recovery"): only on a Board resolution, on an offline laptop.
// Usage: TIPLINE_VAULT_PUB=<pub> node scripts/tipline-vault-recover.mjs <vault-rows.json> <member-pub> "<member fingerprint>" [--activate]
//   vault-rows.json  the output of: npx wrangler d1 execute isatucmpc-tipline --remote --json --command
//                    "SELECT case_id, wrapped_ck, eph_pub, recipient_fingerprint FROM tip_case_keys WHERE recipient_kind = 'vault'"
//   member-pub / fingerprint  the target Ethics key (tip_members.pub_key and fingerprint, confirmed aloud by its holder)
//   --activate       also print the SQL that activates that key if it is pending (no working key left to activate it)
// Reads the 24 vault words from a hidden prompt, unwraps each case key with the vault key, re-seals it to the member key
// and prints INSERT SQL for tip_case_keys (recipient_kind 'member'). Prints wrapped keys only; writes nothing to disk.
// The sealing below replicates src/lib/tipline-crypto.ts exactly (tests check one against the other).
// Node >= 20 WebCrypto; no dependencies.
import { b64url, fingerprint, fromB64url, loadWords, wordsToD } from './tipline-vault-key.mjs';

const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FP = /^[0-9A-F]{4}( [0-9A-F]{4}){3}$/;
const B64 = /^[A-Za-z0-9_-]+$/;
const subtle = globalThis.crypto.subtle;

/** ECDH → HKDF-SHA-256 (empty salt, info `isatucmpc-tipline v1|<caseId>|<recipient fingerprint>`) → AES-256-GCM. */
async function wrappingKey(priv, pub, caseId, fp) {
  const shared = await subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256);
  const ikm = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const info = new TextEncoder().encode(`isatucmpc-tipline v1|${caseId}|${fp}`);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function unwrap(w, caseId, priv) {
  const eph = await subtle.importKey('raw', fromB64url(w.ephPub), ECDH, false, []);
  const key = await wrappingKey(priv, eph, caseId, w.fingerprint);
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(w.iv) }, key, fromB64url(w.ct)));
}

export async function wrap(ck, caseId, to) {
  const recipient = await subtle.importKey('raw', fromB64url(to.pub), ECDH, false, []);
  const eph = await subtle.generateKey(ECDH, true, ['deriveBits']);
  const key = await wrappingKey(eph.privateKey, recipient, caseId, to.fingerprint);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, ck);
  return { fingerprint: to.fingerprint, ephPub: b64url(await subtle.exportKey('raw', eph.publicKey)), iv: b64url(iv), ct: b64url(ct) };
}

/** The vault private key from its 32-byte scalar and TIPLINE_VAULT_PUB; throws unless they belong together. */
export async function vaultPrivateKey(d, vaultPub) {
  const raw = fromB64url(vaultPub);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('TIPLINE_VAULT_PUB is not a raw P-256 public key');
  const jwk = { kty: 'EC', crv: 'P-256', d: b64url(d), x: b64url(raw.slice(1, 33)), y: b64url(raw.slice(33)), ext: false };
  // Proof the words match the public key (some runtimes already refuse the import): a test wrap to the vault opens.
  const vault = { pub: vaultPub, fingerprint: await fingerprint(raw) };
  const probe = crypto.getRandomValues(new Uint8Array(32));
  try {
    const priv = await subtle.importKey('jwk', jwk, ECDH, false, ['deriveBits']);
    const back = await unwrap(await wrap(probe, 'probe', vault), 'probe', priv);
    if (back.every((b, i) => b === probe[i])) return { priv, fingerprint: vault.fingerprint };
  } catch { /* falls through */ }
  throw new Error('the words do not belong to TIPLINE_VAULT_PUB');
}

/** Rows from `wrangler d1 execute --json` ([{ results: [...] }]) or a plain array of rows. */
export function parseRows(json) {
  const rows = Array.isArray(json) && json.length && Array.isArray(json[0]?.results) ? json.flatMap(r => r.results) : json;
  if (!Array.isArray(rows)) throw new Error('vault rows: expected the JSON that wrangler d1 execute --json prints');
  return rows;
}

const sqlText = s => `'${s}'`; // every value is validated against a strict pattern first, so no quoting is needed

/** Re-seals every vault row to the member key and returns the SQL (and, with `activate`, the activation of a pending key). */
export async function recoverySql(rows, vault, member, { activate = false, now = new Date() } = {}) {
  if (!B64.test(member.pub) || !FP.test(member.fingerprint) || (await fingerprint(fromB64url(member.pub))) !== member.fingerprint) {
    throw new Error('the member public key does not match the fingerprint');
  }
  const fp = sqlText(member.fingerprint);
  const out = [];
  for (const r of rows) {
    const [iv, ct] = String(r.wrapped_ck).split('.');
    if (!UUID.test(r.case_id) || r.recipient_fingerprint !== vault.fingerprint || !B64.test(iv ?? '') || !B64.test(ct ?? '') || !B64.test(r.eph_pub)) {
      throw new Error(`row for case ${String(r.case_id)} is not a vault key row for ${vault.fingerprint}`);
    }
    const ck = await unwrap({ fingerprint: vault.fingerprint, ephPub: r.eph_pub, iv, ct }, r.case_id, vault.priv);
    const w = await wrap(ck, r.case_id, member);
    const id = sqlText(r.case_id);
    // Not for a disposed case, nor one the member is effectively blocked from (same rule as worker/src/tipline/cases.ts).
    out.push(`INSERT OR IGNORE INTO tip_case_keys (case_id, recipient_fingerprint, recipient_kind, wrapped_ck, eph_pub)
  SELECT ${id}, ${fp}, 'member', '${w.iv}.${w.ct}', '${w.ephPub}'
  WHERE EXISTS (SELECT 1 FROM tip_cases WHERE id = ${id} AND disposed_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM tip_blocks b JOIN tip_members m ON m.id = b.member_id AND m.fingerprint = ${fp}
      WHERE b.case_id = ${id} AND b.blocked_by_1 IS NOT NULL AND b.blocked_by_2 IS NOT NULL AND b.blocked_by_1 <> b.blocked_by_2
        AND b.blocked_by_1 <> b.member_id AND b.blocked_by_2 <> b.member_id);`);
  }
  if (activate) {
    const at = sqlText(now.toISOString());
    out.push(`INSERT INTO tip_events (case_id, member_id, kind, at, detail)
  SELECT NULL, NULL, 'activate', ${at}, id || ' ' || fingerprint || ' vault-recovery' FROM tip_members
  WHERE fingerprint = ${fp} AND status = 'pending' AND role = 'ethics';`);
    out.push(`UPDATE tip_members SET status = 'active', activated_at = ${at} WHERE fingerprint = ${fp} AND status = 'pending' AND role = 'ethics';`);
  }
  return out.join('\n');
}

/** Reads one line without echoing it (falls back to a plain line when stdin is not a terminal). */
function hiddenLine(question) {
  const { stdin, stderr } = process;
  stderr.write(question);
  if (!stdin.isTTY) {
    return new Promise(resolve => {
      let s = '';
      stdin.setEncoding('utf8');
      stdin.on('data', ch => { s += ch; });
      stdin.on('end', () => resolve(s.split('\n')[0]));
    });
  }
  return new Promise((resolve, reject) => {
    let s = '';
    const done = () => { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); stderr.write('\n'); };
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { done(); return resolve(s); }
        if (ch === '\u0003') { done(); return reject(new Error('cancelled')); }
        s = ch === '\u007f' || ch === '\b' ? s.slice(0, -1) : s + ch;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
  });
}

if (globalThis.process?.argv?.[1]?.endsWith('tipline-vault-recover.mjs')) {
  const activate = process.argv.includes('--activate');
  const [rowsPath, pub, fp] = process.argv.slice(2).filter(a => a !== '--activate');
  if (!rowsPath || !pub || !fp || !process.env.TIPLINE_VAULT_PUB) {
    console.error('usage: TIPLINE_VAULT_PUB=<pub> node scripts/tipline-vault-recover.mjs <vault-rows.json> <member-pub> "<member fingerprint>" [--activate]');
    process.exit(1);
  }
  try {
    const { readFile } = await import('node:fs/promises');
    const rows = parseRows(JSON.parse(await readFile(rowsPath, 'utf8')));
    const words = await loadWords();
    const d = await wordsToD(await hiddenLine('Vault words (24, separated by spaces; not shown): '), words);
    const vault = await vaultPrivateKey(d, process.env.TIPLINE_VAULT_PUB);
    console.error(`Vault key OK (${vault.fingerprint}). Re-sealing ${rows.length} case key(s) to ${fp}.`);
    console.log(await recoverySql(rows, vault, { pub, fingerprint: fp }, { activate }));
  } catch (err) {
    console.error(`Recovery stopped: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
