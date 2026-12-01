#!/usr/bin/env node
// Vault key ceremony (spec 4.5): generates the ECDH P-256 vault key pair offline.
// Usage: node scripts/tipline-vault-key.mjs   (run on an offline laptop from a copy of the repository; writes nothing to disk)
// Prints the public key + fingerprint for the TIPLINE_VAULT_PUB var, and the private key as 24 BIP-39 words to write on
// paper and seal in the vault envelope. The words encode the 32-byte private scalar d with the standard BIP-39 8-bit
// SHA-256 checksum; tipline-vault-recover.mjs rebuilds the key from them and TIPLINE_VAULT_PUB. Clear the terminal afterwards.
// Node >= 20 WebCrypto; no dependencies.

/** SHA-256 of the official BIP-39 English list (one word per line), as in src/data/tipline-words.ts. */
const WORDS_SHA256 = '2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda';
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };

export const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const fromB64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), ch => ch.charCodeAt(0));
const sha256 = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

/** Same fingerprint as src/lib/tipline-crypto.ts: first 8 bytes of SHA-256(raw key), 4 groups of 4 hex. */
export async function fingerprint(raw) {
  const h = await sha256(raw);
  return Array.from(h.slice(0, 8), b => b.toString(16).padStart(2, '0')).join('').toUpperCase().match(/.{4}/g).join(' ');
}

/** The 2,048-word list from src/data/tipline-words.ts (Node only), checked against the official list's hash. */
export async function loadWords() {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('../../src/data/tipline-words.ts', import.meta.url), 'utf8');
  const words = [...text.matchAll(/^ {2}'([a-z]+)',$/gm)].map(m => m[1]);
  const hash = Array.from(await sha256(new TextEncoder().encode(`${words.join('\n')}\n`)), b => b.toString(16).padStart(2, '0')).join('');
  if (words.length !== 2048 || hash !== WORDS_SHA256) throw new Error('src/data/tipline-words.ts is not the official BIP-39 English list');
  return words;
}

/** 32 bytes → 24 words: 256 bits + the first 8 bits of SHA-256(bytes), 11 bits per word (BIP-39). */
export async function dToWords(d, words) {
  if (d.length !== 32) throw new Error('expected 32 bytes');
  const bits = [...d, (await sha256(d))[0]].map(b => b.toString(2).padStart(8, '0')).join('');
  return Array.from({ length: 24 }, (_, i) => words[parseInt(bits.slice(i * 11, i * 11 + 11), 2)]).join(' ');
}

/** 24 words → the 32 bytes; throws on an unknown word or a failed checksum. */
export async function wordsToD(phrase, words) {
  const list = phrase.trim().toLowerCase().split(/\s+/);
  if (list.length !== 24) throw new Error(`expected 24 words, got ${list.length}`);
  const bits = list.map((w, i) => {
    const n = words.indexOf(w);
    if (n < 0) throw new Error(`word ${i + 1} is not in the word list`);
    return n.toString(2).padStart(11, '0');
  }).join('');
  const d = Uint8Array.from({ length: 32 }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8), 2));
  if ((await sha256(d))[0] !== parseInt(bits.slice(256), 2)) throw new Error('checksum failed: a word is wrong or out of order');
  return d;
}

/** A new vault key pair: public key, fingerprint and the private scalar as 24 words. */
export async function vaultKey(words) {
  const kp = await crypto.subtle.generateKey(ECDH, true, ['deriveBits']);
  const raw = await crypto.subtle.exportKey('raw', kp.publicKey);
  const d = fromB64url((await crypto.subtle.exportKey('jwk', kp.privateKey)).d);
  return {
    pub: b64url(raw),
    fingerprint: await fingerprint(raw),
    privPkcs8: b64url(await crypto.subtle.exportKey('pkcs8', kp.privateKey)),
    words: await dToWords(d, words),
  };
}

if (globalThis.process?.argv?.[1]?.endsWith('tipline-vault-key.mjs')) {
  const v = await vaultKey(await loadWords());
  console.log('TIPLINE_VAULT_PUB (public; goes in worker/wrangler.toml vars):\n');
  console.log(v.pub);
  console.log(`\nVault fingerprint (post it with the members' fingerprints): ${v.fingerprint}`);
  console.log('\nVAULT PRIVATE KEY: 24 words. Write them on paper in this order, check them twice, and seal the paper in the');
  console.log('envelope signed across the flap by the Ethics Committee Chair and the Board Secretary. Never type or store them');
  console.log('on any other computer:\n');
  v.words.split(' ').forEach((w, i) => console.log(`${String(i + 1).padStart(2)}. ${w}`));
}
