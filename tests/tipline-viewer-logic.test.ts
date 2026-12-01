// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import {
  CASE_KEY_ERROR, IDLE_MS, attachmentKind, blockEffective, contactEmail, daysOpen, deadlineFlagsLabel, idleLock,
  quarterRange, rekeyCaseIds, watermarkText,
} from '~/components/tipline-viewer-logic';
import { openCaseKey, rekeyForTarget, unlockPrivateKey } from '~/components/tipline-viewer-keys';
import { handleActionError } from '~/components/tipline-viewer-logic';
import {
  PBKDF2_ITERATIONS, __setIterationsForTest, generateKeyPair, newContentKey, open, openBytes, protectPrivateKey, seal,
  sealBytes, unwrapContentKey, wrapContentKey,
} from '~/lib/tipline-crypto';

beforeAll(() => __setIterationsForTest(1000));
afterAll(() => __setIterationsForTest(PBKDF2_ITERATIONS));

describe('watermark', () => {
  it('watermark contains member name, time, code and token', () => {
    const w = watermarkText({ memberName: 'Member One', printedAt: '2026-12-01T02:30:00.000Z', code: 'WB-2026-007', printToken: 'tok_123-abc' });
    expect(w).toContain('Member One');
    expect(w).toContain('WB-2026-007');
    expect(w).toContain('tok_123-abc');
    // Manila time (UTC+8): 10:30 AM on December 1, 2026.
    expect(w).toMatch(/December 1, 2026/);
    expect(w).toMatch(/10:30/);
  });
});

describe('idle lock', () => {
  afterEach(() => { vi.useRealTimers(); });
  it('idle lock fires after 15 minutes of no activity and resets on activity', () => {
    vi.useFakeTimers();
    expect(IDLE_MS).toBe(15 * 60 * 1000);
    const onLock = vi.fn();
    const lock = idleLock(onLock);
    vi.advanceTimersByTime(14 * 60 * 1000);
    lock.touch();
    vi.advanceTimersByTime(14 * 60 * 1000);
    expect(onLock).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60 * 1000);
    expect(onLock).toHaveBeenCalledTimes(1);
    // After firing it stays stopped until restarted by touch.
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(onLock).toHaveBeenCalledTimes(1);
  });
  it('stop cancels the timer', () => {
    vi.useFakeTimers();
    const onLock = vi.fn();
    const lock = idleLock(onLock, 1000);
    lock.stop();
    vi.advanceTimersByTime(5000);
    expect(onLock).not.toHaveBeenCalled();
  });
});

describe('labels and helpers', () => {
  it('deadline flags read as plain words', () => {
    expect(deadlineFlagsLabel([])).toBe('');
    expect(deadlineFlagsLabel(['ack-overdue', 'feedback-overdue'])).toBe('Acknowledgment overdue · Feedback overdue');
    expect(deadlineFlagsLabel(['disposal-due'])).toBe('Due for disposal');
    expect(deadlineFlagsLabel(['assess-overdue', 'investigate-overdue'])).toBe('Assessment overdue · Investigation overdue');
  });
  it('days open counts Manila calendar days', () => {
    expect(daysOpen('2026-11-30T16:30:00.000Z', new Date('2026-12-01T15:00:00.000Z'))).toBe(0); // both Dec 1 Manila
    expect(daysOpen('2026-11-01T00:00:00.000Z', new Date('2026-12-01T00:00:00.000Z'))).toBe(30);
  });
  it('quarterRange gives whole Manila quarters', () => {
    expect(quarterRange(2026, 1, 1)).toEqual({ from: '2026-01-01', to: '2026-03-31' });
    expect(quarterRange(2026, 2, 4)).toEqual({ from: '2026-04-01', to: '2026-12-31' });
    expect(quarterRange(2026, 3, 2)).toBeNull();
    expect(quarterRange(2026, 0, 2)).toBeNull();
  });
  it('contactEmail takes only a single plain address from the contact field', () => {
    expect(contactEmail('reach me at someone@example.com please')).toBe('someone@example.com');
    expect(contactEmail('0917 000 0000')).toBeNull();
    expect(contactEmail('')).toBeNull();
    expect(contactEmail(undefined)).toBeNull();
  });
  it('attachmentKind trusts bytes, not the name', () => {
    expect(attachmentKind(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]))).toBe('image');
    expect(attachmentKind(new TextEncoder().encode('%PDF-1.7\n%'))).toBe('pdf');
    expect(attachmentKind(new TextEncoder().encode('<html><body>'))).toBe('other');
  });
});

describe('action errors', () => {
  it('handleActionError locks on 401 and shows the message otherwise', () => {
    const show = vi.fn(), lock = vi.fn();
    handleActionError(Object.assign(new Error('The session ended. Sign in again.'), { status: 401 }), show, lock);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(show).not.toHaveBeenCalled();
    handleActionError(Object.assign(new Error('That is already recorded.'), { status: 409 }), show, lock);
    handleActionError(new Error(''), show, lock);
    handleActionError('odd', show, lock);
    expect(show.mock.calls.map(c => c[0])).toEqual(['That is already recorded.', 'The action failed.', 'The action failed.']);
    expect(lock).toHaveBeenCalledTimes(1);
  });
});

describe('activation exclusion', () => {
  const b = (memberId: string, blockedBy1: string | null, blockedBy2: string | null) => ({ memberId, blockedBy1, blockedBy2 });
  it('blockEffective mirrors the Worker rule: two distinct blockers, neither the target', () => {
    expect(blockEffective(b('t', 'a', 'c'))).toBe(true);
    expect(blockEffective(b('t', 'a', null))).toBe(false);
    expect(blockEffective(b('t', 'a', 'a'))).toBe(false);
    expect(blockEffective(b('t', 't', 'a'))).toBe(false);
  });
  it('rekeyCaseIds leaves out cases the target or the key it replaces is effectively blocked from', () => {
    const cases = [
      { id: 'c1', blocks: [] },
      { id: 'c2', blocks: [b('t', 'a', 'c')] },
      { id: 'c3', blocks: [b('old', 'a', 'c')] },
      { id: 'c4', blocks: [b('t', 'a', null)] },
      { id: 'c5', blocks: [b('someone', 'a', 'c')] },
    ];
    expect(rekeyCaseIds(cases, 't', 'old')).toEqual(['c1', 'c4', 'c5']);
    expect(rekeyCaseIds(cases, 't', null)).toEqual(['c1', 'c3', 'c4', 'c5']);
  });
});

describe('viewer keys', () => {
  it('unlockPrivateKey gives a non-extractable key; a wrong passphrase throws', async () => {
    const kp = await generateKeyPair();
    const wrapped = await protectPrivateKey(kp.privPkcs8, 'alpha bravo charlie delta echo');
    const priv = await unlockPrivateKey(wrapped, 'alpha bravo charlie delta echo');
    expect(priv.extractable).toBe(false);
    await expect(unlockPrivateKey(wrapped, 'wrong words here')).rejects.toThrow();
  });
  it('openCaseKey (wrap check) opens a good key and reports a key it cannot open', async () => {
    const me = await generateKeyPair();
    const other = await generateKeyPair();
    const priv = await unlockPrivateKey(await protectPrivateKey(me.privPkcs8, 'p'), 'p');
    const caseId = crypto.randomUUID();
    const ck = await newContentKey();
    const good = await openCaseKey({ ...(await wrapContentKey(ck, caseId, me)) }, caseId, priv);
    expect(good).toEqual({ ck });
    // Labeled with my fingerprint but sealed to another key: the server only checks the label.
    const forged = { ...(await wrapContentKey(ck, caseId, other)), fingerprint: me.fingerprint };
    expect(await openCaseKey(forged, caseId, priv)).toEqual({ error: CASE_KEY_ERROR });
    expect(await openCaseKey(null, caseId, priv)).toEqual({ error: CASE_KEY_ERROR });
  });
  it('rekeyForTarget wraps each case key to the new key, which can open it', async () => {
    const target = await generateKeyPair();
    const cases = await Promise.all([1, 2].map(async () => ({ caseId: crypto.randomUUID(), ck: await newContentKey() })));
    const keys = await rekeyForTarget(cases, { pub: target.pub, fingerprint: target.fingerprint });
    expect(keys.map(k => k.caseId)).toEqual(cases.map(c => c.caseId));
    for (const [i, k] of keys.entries()) {
      expect(k.wrapped.fingerprint).toBe(target.fingerprint);
      expect(await unwrapContentKey(k.wrapped, k.caseId, target.privPkcs8)).toBe(cases[i].ck);
    }
  });
  it('openBytes opens raw file ciphertext as stored in R2', async () => {
    const ck = await newContentKey();
    const s = await sealBytes(ck, new Uint8Array([1, 2, 3]));
    expect(Array.from(await openBytes(ck, s.iv, s.ct))).toEqual([1, 2, 3]);
    expect(Array.from(await open(ck, await seal(ck, new Uint8Array([4]))))).toEqual([4]);
  });
});

describe('no storage of secrets', () => {
  const files = readdirSync('src/components').filter(f => /^tipline-viewer-.*\.ts$|^Ethics.*\.astro$/.test(f)).map(f => `src/components/${f}`);
  it('the viewer client files exist', () => {
    expect(files.length).toBeGreaterThanOrEqual(6);
  });
  it('viewer client files never use browser storage, cookies or URL writes (except removing the invite token)', () => {
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|\.innerHTML|insertAdjacentHTML|console\./);
      expect(src, f).not.toMatch(/history\.pushState|location\.(hash|search)\s*=/);
      for (const m of src.matchAll(/history\.replaceState\(([^)]*)\)/g)) expect(m[1], f).toBe("null, '', location.pathname");
    }
  });
  const assets = existsSync('dist/_astro') ? readdirSync('dist/_astro').filter(f => f.endsWith('.js')) : [];
  const viewerBundle = assets.some(f => f.startsWith('EthicsViewer.astro'));
  if (!viewerBundle) console.warn('Skipping the built-JS storage guard: no EthicsViewer bundle in dist/_astro. Run ./node_modules/.bin/astro build first.');
  it.skipIf(!viewerBundle)('built JS (every dist/_astro bundle, viewer included) never puts privPkcs8 or passphrase within 300 characters of localStorage/sessionStorage', () => {
    for (const f of assets) {
      const js = readFileSync(`dist/_astro/${f}`, 'utf8');
      expect(js, f).not.toMatch(/(privPkcs8|passphrase)[\s\S]{0,300}(localStorage|sessionStorage)|(localStorage|sessionStorage)[\s\S]{0,300}(privPkcs8|passphrase)/);
    }
  });
});
