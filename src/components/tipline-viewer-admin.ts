// Ethics-only screens: key holders (invite, activate with re-sealing, deactivate), offline report entry and the
// quarterly figures. Activation re-seals, in this browser, every case key the activating member can open
// (spec 4.4); the Worker refuses an activation that misses a case or covers one the new key is blocked from.
import { CATEGORIES, TIPLINE_API } from '~/data/tipline';
import {
  fingerprintOf, generateKeyPair, newContentKey, newPhrase, phraseAuthToken, protectWithPhrase, seal, wrapContentKey,
} from '~/lib/tipline-crypto';
import { buildReportJson, statusLabel, validateReport, type ReportFields } from '~/components/tipline-report-logic';
import { prepareFiles, randomSalt, sealFiles, uploadFiles } from '~/components/tipline-client';
import { channelLabel, quarterRange, rekeyCaseIds } from '~/components/tipline-viewer-logic';
import { openCaseKey, rekeyForTarget } from '~/components/tipline-viewer-keys';
import { $, actionError, button, el, facts, h3, say, statusBox } from '~/components/tipline-viewer-dom';
import { api, loadMembers, session, type Member } from '~/components/tipline-viewer-session';
import { printSheet } from '~/components/tipline-viewer-print';
import type { CaseData, CaseRow } from '~/components/tipline-viewer-case';

/** A failed call in a handler with its own catch: a 401 goes to the shared handler (locks), anything else shows here. */
const failed = (out: HTMLElement, e: unknown) =>
  ((e as { status?: number }).status === 401 ? actionError(e) : say(out, (e as Error).message || 'The action failed.', false));

// ---- Key holders ----

export async function showMembers(note = ''): Promise<void> {
  const members = await loadMembers();
  const out = statusBox();
  const rows = members.map(m => {
    const li = el('li', { className: 'p-3 rounded border-2 border-rule text-sm space-y-2' },
      el('div', { className: 'font-semibold', text: `${m.displayName} · ${m.displayRole} · ${m.status}` }),
      el('div', {}, 'Key fingerprint: ', el('span', { className: 'font-mono font-bold', text: m.fingerprint ?? 'none' })));
    if (m.status === 'pending' && m.id !== session.me()!.id) li.append(activation(m, out));
    if (m.status === 'active' && m.id !== session.me()!.id) {
      li.append(button('Deactivate this key', async () => {
        if (!confirm(`Deactivate the key of ${m.displayName}? The key loses access to every case.`)) return;
        try {
          await api(`/members/${m.id}/deactivate`, 'POST', {});
          await showMembers(`${m.displayName} is deactivated.`);
        } catch (e) {
          failed(out, e);
        }
      }));
    }
    return li;
  });
  $('ev-members-list').replaceChildren(el('ul', { className: 'space-y-3' }, ...rows), out);
  if (note) say(out, note);
  const replaces = $<HTMLSelectElement>('ev-inv-replaces');
  replaces.replaceChildren(el('option', { text: 'No (new member)', attrs: { value: '' } }),
    ...members.filter(m => m.status !== 'inactive').map(m => el('option', { text: `${m.displayName} (${m.role})`, attrs: { value: m.id } })));
}

function activation(m: Member, out: HTMLElement): HTMLElement {
  const id = `ev-confirm-${m.id}`;
  const check = el('input', { attrs: { type: 'checkbox', id } });
  return el('div', { className: 'space-y-2' },
    el('label', { className: 'flex gap-2 items-center', attrs: { for: id } }, check,
      'The member read this fingerprint aloud to me, and it matches the one on their enrollment screen.'),
    button('Activate this key', async () => {
      if (!check.checked) return say(out, 'Confirm the fingerprint aloud with the member first.', false);
      try {
        await activate(m, msg => say(out, msg));
        await showMembers(`${m.displayName} is now active.`);
      } catch (e) {
        failed(out, e);
      }
    }, 'primary'));
}

async function activate(m: Member, progress: (msg: string) => void): Promise<void> {
  if (!m.pub || !m.fingerprint || (await fingerprintOf(m.pub)) !== m.fingerprint) throw new Error('This key does not match its fingerprint. Do not activate it.');
  let keys: Awaited<ReturnType<typeof rekeyForTarget>> = [];
  if (m.role === 'ethics') {
    const { cases } = await api<{ cases: CaseRow[] }>('/cases');
    const opened: { caseId: string; ck: string; blocks: CaseData['blocks'] }[] = [];
    for (const [i, c] of cases.entries()) {
      progress(`Re-sealing case keys: ${i + 1} of ${cases.length} (each one is logged as an activation opening)…`);
      const data = await api<CaseData>(`/cases/${c.id}?purpose=activation`);
      const got = await openCaseKey(data.myKey, c.id, session.key()!);
      if (!('ck' in got)) throw new Error(`${c.code}: ${got.error}`);
      opened.push({ caseId: c.id, ck: got.ck, blocks: data.blocks });
    }
    const wanted = new Set(rekeyCaseIds(opened.map(o => ({ id: o.caseId, blocks: o.blocks })), m.id, m.replacesMemberId));
    keys = await rekeyForTarget(opened.filter(o => wanted.has(o.caseId)), { pub: m.pub, fingerprint: m.fingerprint });
  }
  await api(`/members/${m.id}/activate`, 'POST', { keys });
}

export function initInvite(): void {
  const form = $<HTMLFormElement>('ev-invite');
  const out = $('ev-invite-out');
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const d = new FormData(form);
    const body: Record<string, string> = {
      role: String(d.get('role')), displayRole: String(d.get('displayRole')).trim(), username: String(d.get('username')).trim(),
    };
    if (d.get('replaces')) body.replacesMemberId = String(d.get('replaces'));
    try {
      const { inviteUrl } = await api<{ inviteUrl: string }>('/invites', 'POST', body);
      form.reset();
      out.replaceChildren(el('p', { text: 'One-time invite link (works once, expires in 7 days). Hand it over in person; do not email it:' }),
        el('p', { className: 'font-mono break-all font-semibold', text: inviteUrl }));
      out.className = 'mt-3 p-3 rounded bg-brand-bg text-sm';
    } catch (e) {
      failed(out, e);
    }
  });
}

// ---- Offline report entry (spec 4.3.6) ----

type Recipient = { fingerprint: string; pub: string; role: string; kind: 'member' | 'vault' };

export function initOffline(): void {
  const form = $<HTMLFormElement>('ev-offline');
  const out = $('ev-offline-out');
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const d = new FormData(form);
    const t = (k: string) => String(d.get(k) ?? '');
    const fields: ReportFields = {
      what: t('what'), who: t('who'), whenWhere: t('whenWhere'), howKnow: t('howKnow'), evidence: t('evidence'), othersKnow: t('othersKnow'),
      reportedBefore: t('reportedBefore'), category: t('category'), relationship: t('relationship'), name: t('name'), contact: t('contact'),
    };
    const picked = Array.from($<HTMLInputElement>('ev-off-files').files ?? []);
    const early = validateReport(fields, picked.map(f => f.size));
    if (early) return say(out, early, false);
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submit.disabled = true;
    say(out, 'Sealing…');
    try {
      const res = await fetch(`${TIPLINE_API}/recipients`, { cache: 'no-store' });
      if (!res.ok) throw new Error('The key list could not be loaded.');
      const { recipients } = await res.json() as { recipients: Recipient[] };
      for (const r of recipients) {
        if ((r.kind !== 'member' && r.kind !== 'vault') || (await fingerprintOf(r.pub)) !== r.fingerprint) throw new Error('A key on the list does not match its fingerprint. Stop and tell the Chair.');
      }
      const files = await prepareFiles(picked);
      const invalid = validateReport(fields, files.map(f => f.bytes.length));
      if (invalid) throw new Error(invalid);
      const caseId = crypto.randomUUID();
      const ck = await newContentKey();
      const report = await seal(ck, new TextEncoder().encode(buildReportJson(fields, files.map(f => f.kind))));
      const sealedFiles = await sealFiles(ck, files);
      const keys: unknown[] = await Promise.all(recipients.map(async r => ({ ...(await wrapContentKey(ck, caseId, r)), kind: r.kind })));
      const body: Record<string, unknown> = {
        caseId, category: fields.category, relationship: fields.relationship, channel: t('channel'), report, keys, filesExpected: files.length,
      };
      let phrase: string | null = null;
      if (d.get('giveKey')) {
        phrase = newPhrase();
        const kp = await generateKeyPair();
        const authSalt = randomSalt();
        body.reporterKey = { pub: kp.pub, wrappedPriv: await protectWithPhrase(kp.privPkcs8, phrase), authSalt, authToken: await phraseAuthToken(phrase, authSalt) };
        keys.push({ ...(await wrapContentKey(ck, caseId, kp)), kind: 'reporter' });
      }
      const created = await api<{ code: string; uploads: { slot: number; token: string }[] }>('/cases/offline', 'POST', body);
      const failed = await uploadFiles(caseId, created.uploads, sealedFiles);
      form.reset();
      out.replaceChildren(el('p', { text: `Logged as ${created.code}.${failed ? ` ${failed} file(s) did not upload.` : ''}` }),
        ...(phrase ? [el('p', { text: 'Give the reporter, on paper, the code and this phrase for online follow-up (shown once):' }),
          el('p', { className: 'font-mono font-bold', text: phrase })] : []));
      out.className = 'mt-3 p-3 rounded bg-brand-bg text-sm';
    } catch (e) {
      failed(out, e);
    } finally {
      submit.disabled = false;
    }
  });
}

// ---- Quarterly figures (spec 4.3.7) ----

type Stats = {
  from: string; to: string; total: number; byCategory: Record<string, number>; byChannel: Record<string, number>;
  byStatus: Record<string, number>; meanDaysToAcknowledge: number | null; meanDaysToClose: number | null;
  overdue: Record<string, number>;
};

const table = (title: string, counts: Record<string, number>, name: (k: string) => string) => el('div', {}, h3(title),
  el('table', { className: 'text-sm' }, el('tbody', {}, ...Object.entries(counts).map(([k, v]) =>
    el('tr', {}, el('td', { className: 'pr-6 py-0.5', text: name(k) }), el('td', { className: 'text-right', text: String(v) }))))));

function statsView(s: Stats): Node[] {
  const cat = (k: string) => CATEGORIES.find(c => c.slug === k)?.label ?? k;
  return [
    facts([['Period', `${s.from} to ${s.to} (Asia/Manila)`], ['Reports received', String(s.total)],
      ['Average days to acknowledge', s.meanDaysToAcknowledge?.toString() ?? '—'], ['Average days to close', s.meanDaysToClose?.toString() ?? '—']]),
    table('By category', s.byCategory, cat), table('By channel', s.byChannel, channelLabel), table('By status', s.byStatus, statusLabel),
    table('Overdue now', s.overdue, k => k[0].toUpperCase() + k.slice(1)),
    el('p', { className: 'mt-4 text-xs', text: 'Counts only. No names, codes or report content. Cases a member is blocked from are not counted in that member\'s view.' }),
  ];
}

export function initFigures(): void {
  const form = $<HTMLFormElement>('ev-figures');
  const out = $('ev-figures-out');
  const year = $<HTMLSelectElement>('ev-fig-year');
  const now = new Date().getFullYear();
  year.replaceChildren(...[0, 1, 2, 3, 4].map(i => el('option', { text: String(now - i), attrs: { value: String(now - i) } })));
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const d = new FormData(form);
    const range = quarterRange(Number(d.get('year')), Number(d.get('fromQ')), Number(d.get('toQ')));
    if (!range) return say(out, 'The first quarter must not come after the last.', false);
    try {
      const s = await api<Stats>(`/stats?from=${range.from}&to=${range.to}`);
      const view = statsView(s);
      out.replaceChildren(...view, button('Print figures', () => printSheet(`Ethics Committee figures, ${s.from} to ${s.to}`, statsView(s), null)));
      out.className = 'mt-4';
    } catch (e) {
      failed(out, e);
    }
  });
}
