// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PBKDF2_ITERATIONS,
  __setIterationsForTest,
  fingerprintOf,
  generateKeyPair,
  newContentKey,
  newPhrase,
  normalizePhrase,
  open,
  phraseAuthToken,
  protectPrivateKey,
  protectWithPhrase,
  seal,
  sealBytes,
  unprotectPrivateKey,
  unprotectWithPhrase,
  unwrapContentKey,
  wrapContentKey,
} from '~/lib/tipline-crypto';
import { WORDS } from '~/data/tipline-words';

const enc = new TextEncoder();
const dec = new TextDecoder();
const salt = 'AAECAwQFBgcICQoLDA0ODw'; // 16 bytes, base64url
const flip = (b64: string): string => (b64[0] === 'A' ? 'B' : 'A') + b64.slice(1);

beforeAll(() => __setIterationsForTest(1000));
afterAll(() => __setIterationsForTest(PBKDF2_ITERATIONS));

describe('tipline crypto', () => {
  it('default PBKDF2 iterations is 600000', () => {
    expect(PBKDF2_ITERATIONS).toBe(600000);
  });

  it('seal/open round trip', async () => {
    const ck = await newContentKey();
    const s = await seal(ck, enc.encode('a report'));
    expect(dec.decode(await open(ck, s))).toBe('a report');
  });

  it('wrap → unwrap returns the same CK for member, vault and reporter keys', async () => {
    const ck = await newContentKey();
    for (const kp of [await generateKeyPair(), await generateKeyPair(), await generateKeyPair()]) {
      const w = await wrapContentKey(ck, 'case-1', { fingerprint: kp.fingerprint, pub: kp.pub });
      expect(w.fingerprint).toBe(kp.fingerprint);
      expect(await unwrapContentKey(w, 'case-1', kp.privPkcs8)).toBe(ck);
    }
  });

  it('unwrap with another key throws', async () => {
    const ck = await newContentKey();
    const a = await generateKeyPair();
    const b = await generateKeyPair();
    const w = await wrapContentKey(ck, 'case-1', a);
    await expect(unwrapContentKey(w, 'case-1', b.privPkcs8)).rejects.toThrow();
  });

  it('tampered ct throws (GCM)', async () => {
    const ck = await newContentKey();
    const s = await seal(ck, enc.encode('a report'));
    await expect(open(ck, { iv: s.iv, ct: flip(s.ct) })).rejects.toThrow();
  });

  it('wrong passphrase throws', async () => {
    const kp = await generateKeyPair();
    const p = await protectPrivateKey(kp.privPkcs8, 'correct horse');
    expect(await unprotectPrivateKey(p, 'correct horse')).toBe(kp.privPkcs8);
    await expect(unprotectPrivateKey(p, 'wrong horse')).rejects.toThrow();
  });

  it('fingerprint is 4 groups of 4 uppercase hex and stable for a key', async () => {
    const kp = await generateKeyPair();
    expect(kp.fingerprint).toMatch(/^[0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4}$/);
    expect(await fingerprintOf(kp.pub)).toBe(kp.fingerprint);
    expect(await fingerprintOf(kp.pub)).toBe(kp.fingerprint);
  });

  it('HKDF binds caseId: unwrap with a different caseId throws', async () => {
    const ck = await newContentKey();
    const kp = await generateKeyPair();
    const w = await wrapContentKey(ck, 'case-1', kp);
    await expect(unwrapContentKey(w, 'case-2', kp.privPkcs8)).rejects.toThrow();
  });

  it('newPhrase yields 6 words from WORDS', () => {
    const words = newPhrase().split(' ');
    expect(words).toHaveLength(6);
    for (const w of words) expect(WORDS).toContain(w);
  });

  it('phraseAuthToken is deterministic for same phrase+salt and normalizes spacing/case', async () => {
    const t1 = await phraseAuthToken('abandon ability able about above absent', salt);
    const t2 = await phraseAuthToken('  Abandon  ABILITY able\tabout above   absent ', salt);
    expect(t1).toBe(t2);
    expect(t1).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 bytes, base64url no padding
    expect(await phraseAuthToken('abandon ability able about above zoo', salt)).not.toBe(t1);
  });

  it('WORDS has 2048 unique entries', () => {
    expect(WORDS).toHaveLength(2048);
    expect(new Set(WORDS).size).toBe(2048);
  });

  it('seal/open round-trips empty data, all 256 byte values and lengths 1, 2, 3', async () => {
    const ck = await newContentKey();
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    for (const data of [new Uint8Array(0), all, all.slice(0, 1), all.slice(0, 2), all.slice(0, 3)]) {
      expect(await open(ck, await seal(ck, data))).toEqual(data);
    }
  });

  it('tampering a Wrapped envelope iv, ct or ephPub makes unwrap reject', async () => {
    const ck = await newContentKey();
    const kp = await generateKeyPair();
    const w = await wrapContentKey(ck, 'case-1', kp);
    for (const field of ['iv', 'ct', 'ephPub'] as const) {
      await expect(unwrapContentKey({ ...w, [field]: flip(w[field]) }, 'case-1', kp.privPkcs8)).rejects.toThrow();
    }
  });

  it('normalizePhrase trims, lowercases and collapses whitespace', () => {
    expect(normalizePhrase('  Abandon\t ABILITY  ')).toBe('abandon ability');
  });

  it('protectWithPhrase/unprotectWithPhrase normalize the phrase', async () => {
    const kp = await generateKeyPair();
    const p = await protectWithPhrase(kp.privPkcs8, 'Abandon  ability');
    expect(await unprotectWithPhrase(p, 'abandon ability')).toBe(kp.privPkcs8);
    await expect(unprotectWithPhrase(p, 'abandon able')).rejects.toThrow();
  });
  it('sealBytes gives raw ciphertext that open reads back as base64url, and seals 10 MB quickly', async () => {
    const ck = await newContentKey();
    const data = new Uint8Array(10 * 1024 * 1024).map((_, i) => i & 0xff);
    const t = Date.now();
    const s = await sealBytes(ck, data);
    expect(Date.now() - t).toBeLessThan(5000);
    expect(s.ct.length).toBe(data.length + 16);
    const back = await open(ck, { iv: s.iv, ct: Buffer.from(s.ct).toString('base64url') });
    expect(Buffer.from(back).equals(Buffer.from(data))).toBe(true);
  });
});
