// Case list and case view (spec 4.3.3-4.3.5, 4.6, 8.3, 8.4). Every case fetch is logged by the Worker before it
// answers; content is decrypted here with the member's unlocked key and shown with textContent only.
// Permissions follow the Task 7 ruling: an Audit member with a grant may read, add notes, record their own
// step-aside and print; every other action is Ethics only (the Worker enforces it too).
import { CATEGORIES, RELATIONSHIPS } from '~/data/tipline';
import { fingerprintOf, open as openSealed, openBytes, seal, type Sealed, type Wrapped } from '~/lib/tipline-crypto';
import { statusLabel } from '~/components/tipline-report-logic';
import {
  attachmentKind, channelLabel, contactEmail, daysOpen, deadlineFlagsLabel, manilaDateTime, watermarkText, type BlockVote,
} from '~/components/tipline-viewer-logic';
import { openCaseKey, rekeyForTarget } from '~/components/tipline-viewer-keys';
import { $, button, el, facts, h3, say, select, statusBox, textarea } from '~/components/tipline-viewer-dom';
import { api, apiBytes, blobUrl, revokeBlobs, session } from '~/components/tipline-viewer-session';
import { printSheet } from '~/components/tipline-viewer-print';

export type CaseRow = {
  id: string; code: string; receivedAt: string; channel: string; category: string | null; status: string;
  filesExpected: number; filesReceived: number; openCount: number; printCount: number;
  lastOpenedBy: string | null; lastOpenedAt: string | null; flags: string[];
};
export type CaseData = {
  report: Sealed | null; myKey: Wrapped | null;
  files: { id: string; messageId: string | null; size: number; iv: string }[];
  messages: { id: string; author: string; memberId: string | null; createdAt: string; iv: string; ct: string }[];
  notes: { id: string; memberId: string; createdAt: string; iv: string; ct: string }[];
  stepAsides: { memberId: string; createdAt: string; reason: Sealed | null }[];
  events: { kind: string; memberName: string | null; at: string; detail: string | null }[];
  blocks: (BlockVote & { effective: boolean })[];
  grants: { memberId: string; grantedBy: string; grantedAt: string }[];
};
type Report = Record<string, string | string[] | number | undefined>;

const STATUSES = ['received', 'assessment', 'investigation', 'reported', 'closed'];
const FIELDS: [string, string][] = [
  ['what', 'What happened'], ['who', 'Who was involved'], ['whenWhere', 'When and where'], ['howKnow', 'How the reporter knows'],
  ['evidence', 'Evidence and where it is'], ['othersKnow', 'Who else knows'], ['reportedBefore', 'Reported before'],
  ['category', 'Category'], ['relationship', 'Relationship to the cooperative'], ['name', 'Name (optional)'], ['contact', 'Contact (optional)'],
];
const label = (list: readonly { slug: string; label: string }[], slug: unknown) => list.find(x => x.slug === slug)?.label ?? String(slug ?? '');
const text = async (ck: string, s: Sealed) => {
  try { return new TextDecoder().decode(await openSealed(ck, s)); } catch { return '(This entry could not be opened.)'; }
};
const enc = (s: string) => new TextEncoder().encode(s);

let current: { row: CaseRow; data: CaseData; ck: string | null; report: Report | null } | null = null;

export function closeCase(): void {
  revokeBlobs();
  current = null;
  $('ev-case').replaceChildren();
}

export async function showCaseList(): Promise<void> {
  closeCase();
  const { cases } = await api<{ cases: CaseRow[] }>('/cases');
  const head = ['Code', 'Received', 'Channel', 'Category', 'Status', 'Days', 'Flags', 'Files', 'Opened', 'Printed', 'Last opened by'];
  const rows = cases.map(c => {
    const tr = el('tr', { className: 'border-t border-rule align-top' },
      el('td', {}, button(c.code, () => openCase(c))),
      ...[manilaDateTime(c.receivedAt), channelLabel(c.channel), label(CATEGORIES, c.category), statusLabel(c.status),
        String(daysOpen(c.receivedAt, new Date())), deadlineFlagsLabel(c.flags), `${c.filesReceived} of ${c.filesExpected}`,
        String(c.openCount), String(c.printCount), c.lastOpenedBy ? `${c.lastOpenedBy}, ${manilaDateTime(c.lastOpenedAt!)}` : '']
        .map((t, i) => el('td', { className: `px-2 py-1 ${i === 5 && t ? 'text-error font-semibold' : ''}`, text: t })));
    return tr;
  });
  $('ev-list').replaceChildren(cases.length
    ? el('table', { className: 'w-full text-xs' }, el('thead', {}, el('tr', {}, ...head.map(t => el('th', { className: 'text-left px-2 py-1', text: t })))), el('tbody', {}, ...rows))
    : el('p', { className: 'text-sm text-slate', text: 'No cases are open to this key.' }));
  $('ev-list').hidden = false;
}

/** `afterAction`: a reload after the member's own action, logged with that purpose and not counted as an opening. */
export async function openCase(row: CaseRow, afterAction = false): Promise<void> {
  revokeBlobs();
  const data = await api<CaseData>(`/cases/${row.id}${afterAction ? '?purpose=after-action' : ''}`);
  const opened = await openCaseKey(data.myKey, row.id, session.key()!);
  const ck = 'ck' in opened ? opened.ck : null;
  let report: Report | null = null;
  if (ck && data.report) {
    try { report = JSON.parse(new TextDecoder().decode(await openSealed(ck, data.report))) as Report; } catch { report = null; }
  }
  current = { row, data, ck, report };
  $('ev-list').hidden = true;
  const box = $('ev-case');
  box.replaceChildren(
    el('div', { className: 'flex flex-wrap items-center gap-3' },
      button('Back to the case list', () => showCaseList()), el('h2', { className: 'text-2xl', text: row.code })),
    facts([
      ['Status', statusLabel(row.status)], ['Received', manilaDateTime(row.receivedAt)], ['Channel', channelLabel(row.channel)],
      ['Category', label(CATEGORIES, row.category)], ['Deadlines', deadlineFlagsLabel(row.flags) || 'None overdue'],
    ]),
  );
  if (!ck) box.append(el('p', { className: 'mt-4 p-3 rounded bg-error text-white text-sm', attrs: { role: 'alert' }, text: 'error' in opened ? opened.error : '' }));
  else {
    box.append(h3('Report'), report ? facts(FIELDS.map(([k, t]) => [t, k === 'category' ? label(CATEGORIES, report![k]) : k === 'relationship'
      ? label(RELATIONSHIPS, report![k]) : (report![k] as string | undefined)])) : el('p', { className: 'text-sm', text: 'The report could not be opened.' }));
    box.append(h3('Attachments'), await attachments(data.files.filter(f => !f.messageId)));
    box.append(h3('Thread with the reporter'), await thread());
    box.append(h3('Internal notes'), await notes());
  }
  box.append(h3('Step-asides'), await stepAsides());
  box.append(h3('Blocks'), blocks());
  if (session.isEthics()) box.append(h3('Audit Committee access'), grants());
  box.append(h3('Actions'), actions());
  box.append(h3('Opening log'), log());
}

/** Re-reads the list row (status, flags, counts) and the case, so the screen shows the record as it is now. */
async function reopen(): Promise<void> {
  if (!current) return;
  const { cases } = await api<{ cases: CaseRow[] }>('/cases');
  const row = cases.find(c => c.id === current!.row.id);
  await (row ? openCase(row, true) : showCaseList());
}

async function attachments(files: CaseData['files']): Promise<HTMLElement> {
  if (!files.length) return el('p', { className: 'text-sm text-slate', text: 'None.' });
  return el('ul', { className: 'space-y-3' }, ...files.map((f, i) => {
    const slot = el('div');
    const li = el('li', { className: 'text-sm' }, `Attachment ${i + 1} (${Math.ceil(f.size / 1024)} KB) `,
      button('Open (logged)', async () => slot.replaceChildren(await showFile(f))), slot);
    return li;
  }));
}

/** Fetching the file is a logged file_open. Images and PDFs show inline; anything else may be saved with a warning. */
async function showFile(f: CaseData['files'][number]): Promise<HTMLElement> {
  const bytes = await openBytes(current!.ck!, f.iv, await apiBytes(`/cases/${current!.row.id}/files/${f.id}`))
    .catch(() => null);
  if (!bytes) return el('p', { className: 'text-error', text: 'This file could not be opened.' });
  const kind = attachmentKind(bytes);
  if (kind === 'image') return el('img', { className: 'mt-2 max-w-full border border-rule', attrs: { src: blobUrl(bytes, 'image/jpeg'), alt: 'Attachment' } });
  if (kind === 'pdf') return el('iframe', { className: 'mt-2 w-full h-[70vh] border border-rule', attrs: { src: blobUrl(bytes, 'application/pdf'), title: 'Attachment' } });
  const save = button('Save to this device', () => {
    const a = el('a', { attrs: { href: blobUrl(bytes, 'application/octet-stream'), download: `${current!.row.code}-attachment` } });
    a.click();
  });
  return el('div', { className: 'mt-2 p-3 rounded border-2 border-orange' },
    el('p', { text: 'The viewer cannot show this file type. A saved copy is outside the opening log: delete it from the device after use.' }), save);
}

async function thread(): Promise<HTMLElement> {
  const { ck, data } = current!;
  const items = await Promise.all(data.messages.map(async m => el('li', { className: `p-3 rounded text-sm ${m.author === 'reporter' ? 'bg-brand-bg' : 'border-2 border-rule'}` },
    el('div', { className: 'text-xs text-slate', text: `${m.author === 'reporter' ? 'Reporter' : session.name(m.memberId)} · ${manilaDateTime(m.createdAt)}` }),
    el('p', { className: 'mt-1 whitespace-pre-wrap', text: await text(ck!, m) }),
    ...(data.files.some(f => f.messageId === m.id) ? [await attachments(data.files.filter(f => f.messageId === m.id))] : []))));
  const wrap = el('div', {}, el('ol', { className: 'space-y-3' }, ...items));
  if (!items.length) wrap.append(el('p', { className: 'text-sm text-slate', text: 'No messages yet.' }));
  if (session.isEthics()) {
    const { ta, wrap: field } = textarea('Reply to the reporter');
    const final = el('input', { attrs: { type: 'checkbox', id: 'ev-final' } });
    const out = statusBox();
    wrap.append(el('div', { className: 'mt-3 space-y-2' }, field,
      el('label', { className: 'text-sm flex gap-2 items-center', attrs: { for: 'ev-final' } }, final, 'This is the final feedback to the reporter'),
      button('Seal and send', async () => {
        if (!ta.value.trim()) return say(out, 'Write a reply first.', false);
        const body = await seal(ck!, enc(ta.value.trim()));
        await act(out, `/cases/${current!.row.id}/messages`, final.checked ? { body, final: true } : { body });
      }, 'primary'), out));
  }
  return wrap;
}

async function notes(): Promise<HTMLElement> {
  const { ck, data } = current!;
  const items = await Promise.all(data.notes.map(async n => el('li', { className: 'p-3 rounded border-2 border-rule text-sm' },
    el('div', { className: 'text-xs text-slate', text: `${session.name(n.memberId)} · ${manilaDateTime(n.createdAt)}` }),
    el('p', { className: 'mt-1 whitespace-pre-wrap', text: await text(ck!, n) }))));
  const { ta, wrap: field } = textarea('Add a sealed note (committee only)', 3);
  const out = statusBox();
  return el('div', {}, el('ol', { className: 'space-y-3' }, ...items), el('div', { className: 'mt-3 space-y-2' }, field,
    button('Seal and add note', async () => {
      if (!ta.value.trim()) return say(out, 'Write a note first.', false);
      await act(out, `/cases/${current!.row.id}/notes`, { body: await seal(ck!, enc(ta.value.trim())) });
    }, 'primary'), out));
}

async function stepAsides(): Promise<HTMLElement> {
  const { ck, data } = current!;
  const items = await Promise.all(data.stepAsides.map(async s => el('li', { className: 'text-sm',
    text: `${session.name(s.memberId)} · ${manilaDateTime(s.createdAt)}${s.reason && ck ? ` · ${await text(ck, s.reason)}` : ''}` })));
  const wrap = el('div', {}, items.length ? el('ul', { className: 'space-y-1' }, ...items) : el('p', { className: 'text-sm text-slate', text: 'None recorded.' }));
  if (ck && !data.stepAsides.some(s => s.memberId === session.me()!.id)) {
    const { ta, wrap: field } = textarea('Reason (optional, sealed)', 2);
    const out = statusBox();
    wrap.append(el('div', { className: 'mt-3 space-y-2' }, field, button('Record my step-aside', async () => {
      await act(out, `/cases/${current!.row.id}/step-aside`, ta.value.trim() ? { reason: await seal(ck, enc(ta.value.trim())) } : {});
    }), out));
  }
  return wrap;
}

function blocks(): HTMLElement {
  const { data } = current!;
  const wrap = el('div', {}, data.blocks.length ? el('ul', { className: 'text-sm space-y-1' }, ...data.blocks.map(b => el('li', {
    text: `${session.name(b.memberId)}: ${b.effective ? 'blocked' : 'one vote so far'} (votes: ${[b.blockedBy1, b.blockedBy2].filter(Boolean).map(id => session.name(id)).join(', ')})`,
  }))) : el('p', { className: 'text-sm text-slate', text: 'No member is blocked from this case.' }));
  if (session.isEthics()) {
    const others = session.members().filter(m => m.id !== session.me()!.id && (m.status === 'active' || m.status === 'pending'));
    const { sel, wrap: pick } = select(others.map(m => [m.id, `${m.displayName} (${m.displayRole}, ${m.status})`]), 'Member');
    const out = statusBox();
    wrap.append(el('div', { className: 'mt-3 flex flex-wrap gap-2 items-center' }, pick, button('Vote to block from this case', async () => {
      if (sel.value && confirm(`Vote to block ${session.name(sel.value)} from ${current!.row.code}? A block needs two Ethics Committee members.`)) {
        await act(out, `/cases/${current!.row.id}/block`, { memberId: sel.value });
      }
    })), out);
  }
  return wrap;
}

function grants(): HTMLElement {
  const { data, ck } = current!;
  const out = statusBox();
  const wrap = el('div', {}, el('ul', { className: 'text-sm space-y-1' }, ...data.grants.map(g => el('li', {},
    `${session.name(g.memberId)} · granted by ${session.name(g.grantedBy)}, ${manilaDateTime(g.grantedAt)} `,
    button('Revoke', async () => {
      if (confirm('Revoke this access? The Audit Committee member must return any printouts.')) {
        await act(out, `/cases/${current!.row.id}/grants/${g.memberId}`, undefined, 'DELETE');
      }
    })))));
  const audit = session.members().filter(m => m.role === 'audit' && m.status === 'active' && !data.grants.some(g => g.memberId === m.id));
  if (ck && audit.length) {
    const { sel, wrap: pick } = select(audit.map(m => [m.id, `${m.displayName} (key ${m.fingerprint})`]), 'Audit member');
    wrap.append(el('div', { className: 'mt-2 flex flex-wrap gap-2 items-center' }, pick, button('Work this case with the Audit Committee', async () => {
      const m = audit.find(x => x.id === sel.value);
      if (!m?.pub || !m.fingerprint || (await fingerprintOf(m.pub)) !== m.fingerprint) return say(out, 'That key does not match its fingerprint. Do not grant.', false);
      const [{ wrapped }] = await rekeyForTarget([{ caseId: current!.row.id, ck }], { pub: m.pub, fingerprint: m.fingerprint });
      await act(out, `/cases/${current!.row.id}/grants`, { memberId: m.id, wrapped });
    })));
  }
  wrap.append(out);
  return wrap;
}

function actions(): HTMLElement {
  const { row, data, ck, report } = current!;
  const out = statusBox();
  const wrap = el('div', { className: 'space-y-4' });
  if (ck) wrap.append(el('div', {}, button('Print closing report', () => printCase(), 'primary')));
  if (session.isEthics()) {
    const { sel, wrap: pick } = select(STATUSES.map(s => [s, statusLabel(s)]), 'Status');
    sel.value = row.status;
    wrap.append(el('div', { className: 'flex flex-wrap gap-2 items-center' }, pick,
      button('Set status', () => act(out, `/cases/${row.id}/status`, { status: sel.value }))));
    if (ck && !data.events.some(e => e.kind === 'acknowledge')) {
      const email = contactEmail(report?.contact as string | undefined);
      const { ta, wrap: field } = textarea('Acknowledgment message to the reporter (optional, sealed)', 3);
      const notify = el('input', { attrs: { type: 'checkbox', id: 'ev-notify' } });
      notify.checked = !!email;
      notify.disabled = !email;
      wrap.append(el('div', { className: 'space-y-2' }, field,
        el('label', { className: 'text-sm flex gap-2 items-center', attrs: { for: 'ev-notify' } }, notify,
          email ? 'Email the reporter a no-content notice at the address they gave (the address is not stored)' : 'The reporter gave no email address'),
        button('Acknowledge', async () => {
          const body: Record<string, unknown> = {};
          if (ta.value.trim()) body.message = await seal(ck, enc(ta.value.trim()));
          if (email && notify.checked) body.notifyEmail = email;
          await act(out, `/cases/${row.id}/acknowledge`, body);
        })));
    }
    if (row.flags.includes('disposal-due')) {
      wrap.append(el('div', {}, button('Request or confirm disposal', async () => {
        if (confirm(`Dispose of ${row.code}? This deletes its content for good; two Ethics Committee members must agree.`)) {
          await act(out, `/cases/${row.id}/dispose`, {});
        }
      })));
    }
  }
  wrap.append(out);
  return wrap;
}

function log(): HTMLElement {
  return el('table', { className: 'w-full text-xs' },
    el('thead', {}, el('tr', {}, ...['When', 'Member', 'Event', 'Detail'].map(t => el('th', { className: 'text-left px-2 py-1', text: t })))),
    el('tbody', {}, ...current!.data.events.map(e => el('tr', { className: 'border-t border-rule' },
      ...[manilaDateTime(e.at), e.memberName ?? '', e.kind.replace(/_/g, ' '), detail(e)].map(t => el('td', { className: 'px-2 py-1', text: t }))))));
}

const detail = (e: CaseData['events'][number]) =>
  (['block', 'grant', 'revoke'].includes(e.kind) ? session.name(e.detail) : e.kind === 'file_open' ? 'attachment'
    : e.kind === 'open' ? OPEN_PURPOSE[e.detail ?? ''] ?? '' : e.detail ?? '');
const OPEN_PURPOSE: Record<string, string> = { 'after-action': 'reload after an action', activation: 'key activation (re-sealing)' };

/** Runs a case action, then reloads the case (a logged open) so the record on screen is current. */
async function act(out: HTMLElement, path: string, body: unknown, method = 'POST'): Promise<void> {
  try {
    const res = await api<Record<string, unknown>>(path, method, body);
    if (res.disposed) {
      await showCaseList();
      return;
    }
    await reopen();
  } catch (e) {
    if ((e as { status?: number }).status === 401) throw e; // the button handler locks the viewer
    say(out, e instanceof Error ? e.message : 'The action failed.', false);
  }
}

/** POST /print first (logged, returns the token), then the watermarked closing report. */
async function printCase(): Promise<void> {
  const { row, data, ck, report } = current!;
  const p = await api<{ printToken: string; printedAt: string; memberName: string }>(`/cases/${row.id}/print`, 'POST', {});
  const body: Node[] = [
    facts([['Reference code', row.code], ['Received', manilaDateTime(row.receivedAt)], ['Channel', channelLabel(row.channel)],
      ['Status', statusLabel(row.status)], ['Printed by', p.memberName], ['Printed', manilaDateTime(p.printedAt)]]),
    h3('Report'),
    report ? facts(FIELDS.map(([k, t]) => [t, k === 'category' ? label(CATEGORIES, report[k]) : k === 'relationship'
      ? label(RELATIONSHIPS, report[k]) : (report[k] as string | undefined)])) : el('p', { text: 'The report could not be opened.' }),
    el('p', { className: 'text-sm', text: `Attachments: ${data.files.length} (not printed; viewed in the committee viewer).` }),
    h3('Thread with the reporter'),
    ...(await Promise.all(data.messages.map(async m => el('div', { className: 'mb-3 text-sm' },
      el('div', { className: 'text-xs', text: `${m.author === 'reporter' ? 'Reporter' : session.name(m.memberId)} · ${manilaDateTime(m.createdAt)}` }),
      el('p', { className: 'whitespace-pre-wrap', text: await text(ck!, m) }))))),
    h3('Internal notes'),
    ...(await Promise.all(data.notes.map(async n => el('div', { className: 'mb-3 text-sm' },
      el('div', { className: 'text-xs', text: `${session.name(n.memberId)} · ${manilaDateTime(n.createdAt)}` }),
      el('p', { className: 'whitespace-pre-wrap', text: await text(ck!, n) }))))),
    h3('Step-asides'),
    el('p', { className: 'text-sm', text: data.stepAsides.map(s => `${session.name(s.memberId)} (${manilaDateTime(s.createdAt)})`).join('; ') || 'None.' }),
    h3('Opening log'), log(),
  ];
  printSheet(`Closing report ${row.code}`, body, watermarkText({ memberName: p.memberName, printedAt: p.printedAt, code: row.code, printToken: p.printToken }));
}
