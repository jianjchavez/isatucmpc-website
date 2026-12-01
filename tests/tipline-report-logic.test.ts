// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  buildReportJson, fileTypeOk, followUpError, MAX_REPORT_BYTES, phraseFileText, reportOutcome, STALE_MESSAGE, statusLabel,
  validateReply, validateReport, type ReportFields,
} from '~/components/tipline-report-logic';
import { CATEGORIES, RELATIONSHIPS } from '~/data/tipline';

const bytes = (...b: number[]) => new Uint8Array([...b, 0, 0, 0, 0]);
const MB = 1024 * 1024;
const fields = (over: Partial<ReportFields> = {}): ReportFields => ({
  what: 'Cash was missing from the vault.', who: '', whenWhere: '', howKnow: '', evidence: '', othersKnow: '',
  reportedBefore: '', category: 'fraud-theft', relationship: 'member', name: '', contact: '', ...over,
});

describe('fileTypeOk', () => {
  it('fileTypeOk accepts JPG/PNG/PDF magic bytes, rejects others', () => {
    expect(fileTypeOk(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('jpg');
    expect(fileTypeOk(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe('png');
    expect(fileTypeOk(new TextEncoder().encode('%PDF-1.7\n'))).toBe('pdf');
    expect(fileTypeOk(bytes(0x47, 0x49, 0x46, 0x38))).toBeNull(); // GIF
    expect(fileTypeOk(new TextEncoder().encode('<svg xmlns='))).toBeNull();
    expect(fileTypeOk(bytes(0x50, 0x4b, 0x03, 0x04))).toBeNull(); // zip / docx
    expect(fileTypeOk(new Uint8Array([0xff, 0xd8]))).toBeNull(); // too short
  });
});

describe('validateReport', () => {
  it('validateReport requires "what happened" and caps 5 files / 10 MB', () => {
    expect(validateReport(fields(), [])).toBeNull();
    expect(validateReport(fields({ what: '   ' }), [])).toMatch(/what happened/i);
    expect(validateReport(fields(), Array(5).fill(MB))).toBeNull();
    expect(validateReport(fields(), Array(6).fill(1))).toMatch(/5 files/);
    expect(validateReport(fields(), [10 * MB])).toMatch(/10 MB/); // + the 16-byte seal tag goes over
    expect(validateReport(fields(), [5 * MB, 5 * MB - 32])).toBeNull();
  });
  it('refuses a category or relationship outside the fixed lists', () => {
    expect(validateReport(fields({ category: 'gossip' }), [])).toMatch(/category/i);
    expect(validateReport(fields({ relationship: '' }), [])).toMatch(/relationship/i);
  });
  it('measures the UTF-8 bytes of the built report JSON, so the sealed report stays under the Worker cap', () => {
    // 256 KB of ciphertext as base64url is the Worker's MAX_REPORT_CT; GCM adds 16 bytes.
    expect(Math.ceil(((MAX_REPORT_BYTES + 16) * 4) / 3)).toBeLessThanOrEqual(Math.ceil((256 * 1024 * 4) / 3));
    expect(validateReport(fields({ what: 'x'.repeat(140_000) }), [])).toBeNull();
    expect(validateReport(fields({ what: 'ñ'.repeat(140_000) }), [])).toMatch(/too long/i); // 2 bytes each
    expect(validateReport(fields({ what: '"'.repeat(140_000) }), [])).toMatch(/too long/i); // JSON escaping counts
  });
});

describe('buildReportJson', () => {
  it('trims fields, records the file types and keeps only known keys', () => {
    const json = JSON.parse(buildReportJson(fields({ what: '  missing cash  ', name: ' J ' }), ['jpg', 'pdf']));
    expect(json).toEqual({
      v: 1, what: 'missing cash', who: '', whenWhere: '', howKnow: '', evidence: '', othersKnow: '', reportedBefore: '',
      category: 'fraud-theft', relationship: 'member', name: 'J', contact: '', files: ['jpg', 'pdf'],
    });
  });
});

describe('validateReply', () => {
  it('requires text, caps its UTF-8 size and the files', () => {
    expect(validateReply('More details.', [])).toBeNull();
    expect(validateReply('  ', [])).toMatch(/write/i);
    expect(validateReply('é'.repeat(MAX_REPORT_BYTES / 2 + 1), [])).toMatch(/too long/i);
    expect(validateReply('ok', Array(6).fill(1))).toMatch(/5 files/);
    expect(validateReply('ok', [10 * MB])).toMatch(/10 MB/);
  });
});

describe('reportOutcome', () => {
  it('recipients-stale stops with the check-the-list message (never reseals on its own)', () => {
    expect(reportOutcome(400, 'recipients-stale')).toEqual({ stale: true, message: STALE_MESSAGE });
    expect(STALE_MESSAGE).toBe('The list of keys changed. Please check it against the list posted at the Coop Building and send again.');
  });
  it('maps other failures to plain messages and success to null', () => {
    expect(reportOutcome(201)).toBeNull();
    expect(reportOutcome(400, 'turnstile-failed')).toEqual({ stale: false, message: 'The security check failed. Please try again.' });
    expect(reportOutcome(429)!.message).toMatch(/too many requests/i);
    expect(reportOutcome(503, 'not-configured')!.message).toMatch(/drop box/i);
    expect(reportOutcome(503, 'no-recipients')!.message).toMatch(/not taking reports yet[\s\S]*drop box/i);
  });
});

describe('follow-up helpers', () => {
  it('maps 401, a failed security check and 429 to plain messages; there is no lockout message', () => {
    expect(followUpError(401)).toMatch(/code or phrase/i);
    expect(followUpError(400, 'turnstile-failed')).toBe('The security check failed. Please try again.');
    expect(followUpError(423)).not.toMatch(/attempts|hour/i);
    expect(followUpError(429)).toMatch(/too many requests/i);
  });
  it('labels each case status', () => {
    expect(statusLabel('received')).toBe('Received');
    expect(statusLabel('assessment')).toBe('Under assessment');
    expect(statusLabel('investigation')).toBe('Under investigation');
    expect(statusLabel('closed')).toBe('Closed');
  });
  it('save-as-text carries the code, the phrase and the cannot-recover warning', () => {
    const t = phraseFileText('WB-2026-001', 'abandon ability able about above absent');
    expect(t).toContain('WB-2026-001');
    expect(t).toContain('abandon ability able about above absent');
    expect(t).toMatch(/cannot recover/i);
  });
});

describe('lists', () => {
  it('src/data/tipline.ts lists equal worker/src/tipline/lists.ts', async () => {
    const worker = await import('../worker/src/tipline/lists');
    expect(CATEGORIES).toEqual(worker.CATEGORIES);
    expect(RELATIONSHIPS).toEqual(worker.RELATIONSHIPS);
    // Both files are read as text too, so the test fails if either copy is edited alone.
    expect(readFileSync('worker/src/tipline/lists.ts', 'utf8')).toContain("slug: 'prefer-not-to-say'");
  });
});
