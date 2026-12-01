// Committee viewer wiring (/ethics/): sign in → unlock the key → case list, case view and the Ethics screens.
// The token and the unlocked key live only in tipline-viewer-session.ts memory. Lock and 15 minutes idle (counted
// from sign-in) wipe them and reload; leaving the page wipes them; a page restored from the back-forward cache reloads.
import { normalizePhrase } from '~/lib/tipline-crypto';
import { handleActionError, idleLock } from '~/components/tipline-viewer-logic';
import { unlockPrivateKey } from '~/components/tipline-viewer-keys';
import { $, onButtonError, say } from '~/components/tipline-viewer-dom';
import { api, dropKey, loadMembers, session, setKey, signIn, wipe, type Me } from '~/components/tipline-viewer-session';
import { closeCase, showCaseList } from '~/components/tipline-viewer-case';
import { initFigures, initInvite, initOffline, showMembers } from '~/components/tipline-viewer-admin';
import { clearSheet } from '~/components/tipline-viewer-print';

const VIEWS = ['cases', 'members', 'offline', 'figures'] as const;
type View = (typeof VIEWS)[number];

/** Drops the token, the key, the open case (and its content key), blob URLs and every decrypted or one-time text. */
function wipeScreen(): void {
  wipe();
  closeCase();
  clearSheet();
  for (const id of ['ev-case', 'ev-list', 'ev-offline-out', 'ev-invite-out', 'ev-members-list', 'ev-figures-out']) $(id).replaceChildren();
  $<HTMLFormElement>('ev-offline').reset();
  $<HTMLInputElement>('ev-off-files').value = '';
  $<HTMLFormElement>('ev-invite').reset();
  $('ev-app').hidden = true;
}

function lockNow(): void {
  wipeScreen();
  location.reload();
}

let idle: { touch(): void; stop(): void } | null = null;
function startIdleLock(): void {
  if (idle) return idle.touch();
  idle = idleLock(lockNow);
  for (const t of ['pointerdown', 'keydown', 'scroll', 'touchstart']) addEventListener(t, () => idle!.touch(), { passive: true });
}

async function show(view: View): Promise<void> {
  for (const v of VIEWS) $(`ev-view-${v}`).hidden = v !== view;
  if (view === 'cases') await showCaseList();
  if (view === 'members') await showMembers();
}

export function initViewer(): void {
  const signin = $<HTMLFormElement>('ev-signin');
  const unlock = $<HTMLFormElement>('ev-unlock');
  const err = $('ev-error');
  // The passphrase-wrapped key from sign-in (ciphertext); dropped once unlocked.
  let wrapped: { salt: string; iv: string; ct: string } | null = null;
  onButtonError(e => handleActionError(e, msg => say(err, msg, false), lockNow));

  signin.addEventListener('submit', async ev => {
    ev.preventDefault();
    say(err, '');
    const d = new FormData(signin);
    try {
      const out = await api<{ token: string; member: Me; wrappedPriv: { salt: string; iv: string; ct: string } }>('/auth/login', 'POST',
        { username: String(d.get('username')).trim(), password: String(d.get('password')) });
      signin.reset();
      signin.hidden = true;
      signIn(out.token, out.member);
      startIdleLock();
      if (out.member.status !== 'active') {
        $('ev-pending').hidden = false;
        $('ev-pending-fp').textContent = out.member.fingerprint;
        return;
      }
      wrapped = out.wrappedPriv;
      unlock.hidden = false;
      $<HTMLInputElement>('ev-passphrase').focus();
    } catch (e) {
      say(err, (e as Error).message, false);
    }
  });

  unlock.addEventListener('submit', async ev => {
    ev.preventDefault();
    say(err, '');
    const input = $<HTMLInputElement>('ev-passphrase');
    const submit = unlock.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submit.disabled = true;
    try {
      setKey(await unlockPrivateKey(wrapped!, normalizePhrase(input.value)));
      await loadMembers();
      wrapped = null;
      unlock.reset();
      unlock.hidden = true;
      const me = session.me()!;
      $('ev-who').textContent = `${session.name(me.id)} · ${me.displayRole} · key ${me.fingerprint}`;
      for (const b of document.querySelectorAll<HTMLElement>('[data-ethics-only]')) b.hidden = !session.isEthics();
      $('ev-app').hidden = false;
      await show('cases');
    } catch (e) {
      // Never leave an unlocked key behind a failed unlock (e.g. the member list did not load).
      dropKey();
      if ((e as { status?: number }).status === 401) return lockNow();
      say(err, e instanceof DOMException || (e as Error).name === 'OperationError' ? 'The passphrase is not right.' : (e as Error).message, false);
    } finally {
      input.value = '';
      submit.disabled = false;
    }
  });

  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-view]')) {
    b.addEventListener('click', () => show(b.dataset.view as View).catch(e => handleActionError(e, msg => say(err, msg, false), lockNow)));
  }
  $('ev-lock').addEventListener('click', lockNow);
  addEventListener('pagehide', () => wipeScreen());
  addEventListener('pageshow', e => { if ((e as PageTransitionEvent).persisted) location.reload(); });
  initInvite();
  initOffline();
  initFigures();

  // Enabled only now that the handlers are attached (method="dialog" never navigates).
  for (const f of document.querySelectorAll<HTMLFormElement>('#ev-root form')) f.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled = false;
}
