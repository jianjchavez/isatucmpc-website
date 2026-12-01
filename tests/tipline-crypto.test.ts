// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PBKDF2_ITERATIONS,
  __setIterationsForTest,
  fingerprintOf,
  generateKeyPair,
  newContentKey,
  newPhrase,
  open,
  phraseAuthToken,
  protectPrivateKey,
  seal,
  unprotectPrivateKey,
  unwrapContentKey,
  wrapContentKey,
} from '~/lib/tipline-crypto';
import { WORDS } from '~/data/tipline-words';

const enc = new TextEncoder();
const dec = new TextDecoder();
const salt = 'AAECAwQFBgcICQoLDA0ODw'; // 16 bytes, base64url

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
    const flipped = s.ct[0] === 'A' ? 'B' + s.ct.slice(1) : 'A' + s.ct.slice(1);
    await expect(open(ck, { iv: s.iv, ct: flipped })).rejects.toThrow();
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
});
