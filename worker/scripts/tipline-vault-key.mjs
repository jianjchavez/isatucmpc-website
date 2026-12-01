#!/usr/bin/env node
// Vault key ceremony (spec 4.5): generates the ECDH P-256 vault key pair offline.
// Usage: node scripts/tipline-vault-key.mjs   (run on an offline laptop; writes nothing to disk)
// Prints the public key + fingerprint for the TIPLINE_VAULT_PUB var, and the PKCS8 private key
// to print and seal in the vault envelope. Clear the terminal afterwards.
// Node >= 20 WebCrypto; no dependencies.
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Same fingerprint as src/lib/tipline-crypto.ts: first 8 bytes of SHA-256(raw key), 4 groups of 4 hex. */
async function fingerprint(raw) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', raw));
  return Array.from(h.slice(0, 8), b => b.toString(16).padStart(2, '0')).join('').toUpperCase().match(/.{4}/g).join(' ');
}

export async function vaultKey() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = await crypto.subtle.exportKey('raw', kp.publicKey);
  return {
    pub: b64url(raw),
    fingerprint: await fingerprint(raw),
    privPkcs8: b64url(await crypto.subtle.exportKey('pkcs8', kp.privateKey)),
  };
}

if (globalThis.process?.argv?.[1]?.endsWith('tipline-vault-key.mjs')) {
  const v = await vaultKey();
  console.log('TIPLINE_VAULT_PUB (public; goes in worker/wrangler.toml vars):\n');
  console.log(v.pub);
  console.log(`\nVault fingerprint (post it with the members' fingerprints): ${v.fingerprint}`);
  console.log('\nVAULT PRIVATE KEY (PKCS8, base64url). Print it, seal it in the envelope signed across the flap');
  console.log('by the Ethics Committee Chair and the Board Secretary. Never store it on any computer:\n');
  console.log(v.privPkcs8);
}
