// Pure helpers for the committee viewer (/ethics/): labels, the print watermark, the idle lock timer and the
// activation exclusion rule. No DOM, no network, no storage; tested in tests/tipline-viewer-logic.test.ts.
import { fileTypeOk } from '~/components/tipline-report-logic';

export const IDLE_MS = 15 * 60 * 1000;
export const CASE_KEY_ERROR = "This case's key could not be opened with your key — ask another member to re-share it.";
export const TIME_ZONE = 'Asia/Manila';
const DAY = 86_400_000;
const MANILA = 8 * 3600_000;

const FLAGS: Record<string, string> = {
  'ack-overdue': 'Acknowledgment overdue',
  'assess-overdue': 'Assessment overdue',
  'investigate-overdue': 'Investigation overdue',
  'feedback-overdue': 'Feedback overdue',
  'disposal-due': 'Due for disposal',
};

const CHANNELS: Record<string, string> = { online: 'Online form', 'drop-box': 'Drop box', email: 'Email', phone: 'Phone', 'in-person': 'In person' };
export const channelLabel = (c: string): string => CHANNELS[c] ?? c;

/** Deadline flags from GET /cases as plain words ('' when none). */
export const deadlineFlagsLabel = (flags: string[]): string => flags.map(f => FLAGS[f] ?? f).join(' · ');

export const manilaDateTime = (iso: string): string =>
  new Date(iso).toLocaleString('en-US', { timeZone: TIME_ZONE, dateStyle: 'long', timeStyle: 'short' });

/** The diagonal print watermark: who printed, when (Manila), which case and the logged print token. */
export function watermarkText(p: { memberName: string; printedAt: string; code: string; printToken: string }): string {
  return `${p.memberName} · ${manilaDateTime(p.printedAt)} · ${p.code} · ${p.printToken}`;
}

/** Calls onLock after `ms` without touch(); fires once, touch() re-arms it. */
export function idleLock(onLock: () => void, ms = IDLE_MS): { touch(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
  const touch = () => { stop(); timer = setTimeout(() => { timer = undefined; onLock(); }, ms); };
  touch();
  return { touch, stop };
}

/** Whole Manila calendar days from receipt to now. */
export const daysOpen = (receivedAt: string, now: Date): number =>
  Math.floor((now.getTime() + MANILA) / DAY) - Math.floor((Date.parse(receivedAt) + MANILA) / DAY);

/** GET /stats range for quarters fromQ..toQ of one year, or null for an invalid choice. */
export function quarterRange(year: number, fromQ: number, toQ: number): { from: string; to: string } | null {
  if (!Number.isInteger(year) || ![fromQ, toQ].every(q => Number.isInteger(q) && q >= 1 && q <= 4) || fromQ > toQ) return null;
  const ends = ['03-31', '06-30', '09-30', '12-31'];
  return { from: `${year}-${String(fromQ * 3 - 2).padStart(2, '0')}-01`, to: `${year}-${ends[toQ - 1]}` };
}

/** The reporter's email, when the free-text contact field holds exactly one plain address. */
export function contactEmail(contact: string | undefined): string | null {
  const found = (contact ?? '').match(/[^\s@<>"(),;:]+@[^\s@<>"(),;:]+\.[A-Za-z]{2,}/g);
  return found && found.length === 1 && found[0].length <= 254 ? found[0] : null;
}

/** How the viewer may show a decrypted attachment, judged by its bytes. */
export function attachmentKind(bytes: Uint8Array): 'image' | 'pdf' | 'other' {
  const k = fileTypeOk(bytes);
  return k === 'pdf' ? 'pdf' : k ? 'image' : 'other';
}

export type BlockVote = { memberId: string; blockedBy1: string | null; blockedBy2: string | null };

/** Same rule as the Worker's blockedSql: two distinct blockers, neither of them the target. */
export const blockEffective = (b: BlockVote): boolean =>
  !!b.blockedBy1 && !!b.blockedBy2 && b.blockedBy1 !== b.blockedBy2 && b.blockedBy1 !== b.memberId && b.blockedBy2 !== b.memberId;

/** Cases whose content key an activation must re-seal for an Ethics target: every case except those the target,
 *  or the key it replaces, is effectively blocked from (the Worker refuses anything else with 409). */
export function rekeyCaseIds(cases: { id: string; blocks: BlockVote[] }[], targetId: string, replacedId: string | null): string[] {
  const barred = (b: BlockVote) => (b.memberId === targetId || (!!replacedId && b.memberId === replacedId)) && blockEffective(b);
  return cases.filter(c => !c.blocks.some(barred)).map(c => c.id);
}

const ERRORS: Record<string, string> = {
  'invalid-credentials': 'The username or password is not right.',
  'rate-limited': 'Too many tries. Wait a minute and try again.',
  forbidden: 'This action is not open to your key.',
  unauthorized: 'The session ended. Sign in again.',
  'incomplete-rekey': 'The case keys changed while activating, or some cases are not open to your key. Reload and try again, or ask another member to activate this key.',
  'last-key-holder': 'This is the last active Ethics Committee key; it cannot be deactivated.',
  'already-recorded': 'That is already recorded.',
  'already-granted': 'That member already has access to this case.',
  'already-acknowledged': 'The case is already acknowledged.',
  'target-blocked': 'That member is blocked from this case.',
  'awaiting-second-member': 'The disposal request is recorded; a second Ethics Committee member must confirm it.',
  'not-due': 'The case is not yet due for disposal.',
  'no-change': 'The case already has that status.',
  'recipients-stale': 'The list of keys changed. Reload the page and check the fingerprints again.',
  'range-not-quarter': 'Choose whole quarters.',
  'invite-invalid': 'This invite link is not valid or has expired. Ask the Chair for a new one.',
  'invite-mismatch': 'The username does not match the invite.',
  'username-taken': 'That username is already in use.',
  'key-in-use': 'This key is already in use. Generate a new key and try again.',
  'not-self': 'A member cannot do this for their own key.',
  'issuer-cannot-activate': 'The member who issued this invite cannot activate its key. Another Ethics Committee member must confirm it.',
  'would-orphan-case': 'Deactivating this key would leave a case that no active, unblocked Ethics Committee key can open. Activate the new members first.',
};

/** A failed action: an expired or refused session (401) locks the viewer; anything else is shown. */
export function handleActionError(e: unknown, show: (msg: string) => void, lock: () => void): void {
  if ((e as { status?: number } | null)?.status === 401) return lock();
  show(e instanceof Error && e.message ? e.message : 'The action failed.');
}

/** A committee-facing message for a failed API call. */
export const apiErrorText = (status: number, error?: string): string =>
  (error && ERRORS[error]) ?? (status === 404 ? 'Not found (the case may have been disposed).' : `The request failed (${status}${error ? `, ${error}` : ''}).`);
