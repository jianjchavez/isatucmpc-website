// Tip-line sealing library: WebCrypto only (browser pages and worker tests).
// ECDH P-256 + HKDF-SHA-256 wraps a per-case AES-256-GCM content key (CK)
// to each recipient; PBKDF2-SHA-256 protects private keys and derives
// reporter phrase tokens. All binary values travel as base64url, no padding.
import { WORDS } from '~/data/tipline-words';

export type B64 = string; // base64url, no padding
export interface PublicKeyInfo { fingerprint: string; pub: B64 /* raw P-256 */ }
export interface Wrapped {
  fingerprint: string;
  ephPub: B64;
  iv: B64;
  ct: B64;
  kind?: 'member' | 'vault' | 'reporter';
}
export interface Sealed { iv: B64; ct: B64 }

export const PBKDF2_ITERATIONS = 600_000;
let iterations = PBKDF2_ITERATIONS;
/** Test hook: lower PBKDF2 cost so suites run fast. */
export function __setIterationsForTest(n: number): void { iterations = n; }

const subtle = globalThis.crypto.subtle;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;
type Bytes = Uint8Array<ArrayBuffer>;

function toB64(bytes: ArrayBuffer | Uint8Array): B64 {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64(b64: B64): Bytes {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}

const random = (n: number): Bytes => crypto.getRandomValues(new Uint8Array(n));

async function aesEncrypt(key: CryptoKey, data: Bytes): Promise<Sealed> {
  const iv = random(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
  return { iv: toB64(iv), ct: toB64(ct) };
}

async function aesDecrypt(key: CryptoKey, s: Sealed): Promise<Bytes> {
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(s.iv) }, key, fromB64(s.ct));
  return new Uint8Array(pt);
}

const importAes = (raw: Bytes): Promise<CryptoKey> =>
  subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

export async function fingerprintOf(pub: B64): Promise<string> {
  const hash = new Uint8Array(await subtle.digest('SHA-256', fromB64(pub))).slice(0, 8);
  const hex = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return hex.match(/.{4}/g)!.join(' ');
}

export async function generateKeyPair(): Promise<{ pub: B64; privPkcs8: B64; fingerprint: string }> {
  const kp = await subtle.generateKey(ECDH, true, ['deriveBits']);
  const pub = toB64(await subtle.exportKey('raw', kp.publicKey));
  const privPkcs8 = toB64(await subtle.exportKey('pkcs8', kp.privateKey));
  return { pub, privPkcs8, fingerprint: await fingerprintOf(pub) };
}

export async function newContentKey(): Promise<B64> {
  return toB64(random(32));
}

export async function seal(ck: B64, data: Uint8Array): Promise<Sealed> {
  return aesEncrypt(await importAes(fromB64(ck)), new Uint8Array(data));
}

/** Like seal, but the ciphertext stays raw bytes (file uploads: the body is the ciphertext, the IV goes in a header).
 *  Skips base64 for large files. `open(ck, { iv, ct: base64url(ct) })` reverses it. */
export async function sealBytes(ck: B64, data: Uint8Array): Promise<{ iv: B64; ct: Uint8Array<ArrayBuffer> }> {
  const iv = random(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, await importAes(fromB64(ck)), new Uint8Array(data));
  return { iv: toB64(iv), ct: new Uint8Array(ct) };
}

export async function open(ck: B64, s: Sealed): Promise<Uint8Array> {
  return aesDecrypt(await importAes(fromB64(ck)), s);
}

/** Opens raw file ciphertext (the R2 object bytes from sealBytes) with its separate IV. */
export async function openBytes(ck: B64, iv: B64, ct: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) }, await importAes(fromB64(ck)), new Uint8Array(ct));
  return new Uint8Array(pt);
}

// ECDH shared secret -> HKDF-SHA-256 (empty salt) -> AES-256-GCM wrapping key,
// bound to the case and the recipient through the info string.
async function wrappingKey(
  priv: CryptoKey, pub: CryptoKey, caseId: string, fingerprint: string,
): Promise<CryptoKey> {
  const shared = await subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256);
  const ikm = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const info = new TextEncoder().encode(`isatucmpc-tipline v1|${caseId}|${fingerprint}`);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info },
    ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

export async function wrapContentKey(ck: B64, caseId: string, to: PublicKeyInfo): Promise<Wrapped> {
  const recipient = await subtle.importKey('raw', fromB64(to.pub), ECDH, false, []);
  const eph = await subtle.generateKey(ECDH, false, ['deriveBits']); // public key stays exportable
  const key = await wrappingKey(eph.privateKey, recipient, caseId, to.fingerprint);
  const { iv, ct } = await aesEncrypt(key, fromB64(ck));
  const ephPub = toB64(await subtle.exportKey('raw', eph.publicKey));
  return { fingerprint: to.fingerprint, ephPub, iv, ct };
}

/** Imports a PKCS8 private key as a non-extractable CryptoKey (the viewer keeps only this in memory). */
export function importPrivateKey(privPkcs8: B64): Promise<CryptoKey> {
  return subtle.importKey('pkcs8', fromB64(privPkcs8), ECDH, false, ['deriveBits']);
}

export async function unwrapContentKey(w: Wrapped, caseId: string, privPkcs8: B64 | CryptoKey): Promise<B64> {
  const priv = typeof privPkcs8 === 'string' ? await importPrivateKey(privPkcs8) : privPkcs8;
  const ephPub = await subtle.importKey('raw', fromB64(w.ephPub), ECDH, false, []);
  const key = await wrappingKey(priv, ephPub, caseId, w.fingerprint);
  return toB64(await aesDecrypt(key, w));
}

async function pbkdf2Bits(secret: string, salt: Bytes): Promise<ArrayBuffer> {
  const base = await subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveBits']);
  return subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 256);
}

export async function protectPrivateKey(
  privPkcs8: B64, passphrase: string,
): Promise<{ salt: B64; iv: B64; ct: B64 }> {
  const salt = random(16);
  const key = await importAes(new Uint8Array(await pbkdf2Bits(passphrase, salt)));
  return { salt: toB64(salt), ...(await aesEncrypt(key, fromB64(privPkcs8))) };
}

/** Throws (GCM authentication failure) on a wrong passphrase. */
export async function unprotectPrivateKey(
  p: { salt: B64; iv: B64; ct: B64 }, passphrase: string,
): Promise<B64> {
  const key = await importAes(new Uint8Array(await pbkdf2Bits(passphrase, fromB64(p.salt))));
  return toB64(await aesDecrypt(key, p));
}

/** Six BIP-39 words; 2048 = 2^11, so masking 11 bits gives an unbiased pick. */
export function newPhrase(): string {
  return Array.from(crypto.getRandomValues(new Uint16Array(6)), (n) => WORDS[n & 0x7ff]).join(' ');
}

export const normalizePhrase = (phrase: string): string => phrase.trim().toLowerCase().replace(/\s+/g, ' ');

/** Protect the reporter key with the normalized phrase (same normalization as the auth token). */
export function protectWithPhrase(privPkcs8: B64, phrase: string): Promise<{ salt: B64; iv: B64; ct: B64 }> {
  return protectPrivateKey(privPkcs8, normalizePhrase(phrase));
}

export function unprotectWithPhrase(p: { salt: B64; iv: B64; ct: B64 }, phrase: string): Promise<B64> {
  return unprotectPrivateKey(p, normalizePhrase(phrase));
}

export async function phraseAuthToken(phrase: string, authSalt: B64): Promise<B64> {
  return toB64(await pbkdf2Bits(normalizePhrase(phrase), fromB64(authSalt)));
}
