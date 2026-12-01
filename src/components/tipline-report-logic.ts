// Pure helpers for the tip line report and follow-up pages (no DOM, no network).
import { CATEGORIES, RELATIONSHIPS } from '~/data/tipline';

export const MAX_FILES = 5;
/** Ciphertext cap for all files of one report or reply (the Worker refuses more). */
export const MAX_FILES_BYTES = 10 * 1024 * 1024;
const GCM_TAG = 16; // each sealed file grows by the AES-GCM tag
/** Keeps the sealed report JSON well under the Worker's 256 KB ciphertext cap. */
const MAX_TEXT = 200_000;

export interface ReportFields {
  what: string; who: string; whenWhere: string; howKnow: string; evidence: string; othersKnow: string;
  reportedBefore: string; category: string; relationship: string; name: string; contact: string;
}
const TEXT_KEYS = ['what', 'who', 'whenWhere', 'howKnow', 'evidence', 'othersKnow', 'reportedBefore', 'name', 'contact'] as const;

export type FileKind = 'jpg' | 'png' | 'pdf';

const starts = (b: Uint8Array, sig: number[]) => b.length >= 8 && sig.every((v, i) => b[i] === v);

/** The file kind by magic bytes, or null for anything else. */
export function fileTypeOk(bytes: Uint8Array): FileKind | null {
  if (starts(bytes, [0xff, 0xd8, 0xff])) return 'jpg';
  if (starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (starts(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf'; // %PDF-
  return null;
}

/** An error message for the reporter, or null when the report can be sealed. `fileSizes` are plaintext bytes. */
export function validateReport(f: ReportFields, fileSizes: number[]): string | null {
  if (!f.what.trim()) return 'Please describe what happened.';
  if (!CATEGORIES.some(c => c.slug === f.category)) return 'Please choose a category.';
  if (!RELATIONSHIPS.some(r => r.slug === f.relationship)) return 'Please choose your relationship to the cooperative.';
  if (TEXT_KEYS.reduce((n, k) => n + f[k].length, 0) > MAX_TEXT) return 'The report is too long. Please shorten it or attach a file.';
  if (fileSizes.length > MAX_FILES) return `You can attach up to ${MAX_FILES} files.`;
  if (fileSizes.reduce((n, s) => n + s + GCM_TAG, 0) > MAX_FILES_BYTES) return 'Files can total up to 10 MB.';
  return null;
}

/** The report as sealed: trimmed text fields, the two list choices and the kind of each attached file in slot order. */
export function buildReportJson(f: ReportFields, files: FileKind[]): string {
  const text = Object.fromEntries(TEXT_KEYS.map(k => [k, f[k].trim()]));
  const { what, who, whenWhere, howKnow, evidence, othersKnow, reportedBefore, name, contact } = text;
  return JSON.stringify({
    v: 1, what, who, whenWhere, howKnow, evidence, othersKnow, reportedBefore,
    category: f.category, relationship: f.relationship, name, contact, files,
  });
}

export function phraseFileText(code: string, phrase: string): string {
  return [
    'Ethics tip line',
    '',
    `Reference code: ${code}`,
    `Secret phrase:  ${phrase}`,
    '',
    'Use both at /ethics-tipline/follow-up/ to see the status and messages.',
    'Keep this file private. We cannot recover the code or the phrase if you lose them.',
    '',
  ].join('\n');
}

const STATUS: Record<string, string> = {
  received: 'Received',
  assessment: 'Under assessment',
  investigation: 'Under investigation',
  reported: 'Reported to the Board',
  closed: 'Closed',
};
export const statusLabel = (s: string): string => STATUS[s] ?? s;

export function followUpError(status: number): string {
  if (status === 401) return 'The code or phrase is not right. Please check both and try again.';
  if (status === 423) return 'Too many attempts; try again in an hour.';
  if (status === 429) return 'Too many requests. Please wait a minute and try again.';
  if (status === 409) return 'This case cannot take more replies. Please send a new report.';
  if (status === 413) return 'The files are too large.';
  return 'Something went wrong. Please try again later.';
}
