// Enrollment (/ethics/enroll/#<invite token>, spec 4.3.1): the browser makes the member's key pair, wraps the
// private key with the passphrase and sends only the wrapped key, the public key and the sign-in password.
// The invite token is read from the fragment and removed from the address bar at once; nothing is stored.
import { WORDS } from '~/data/tipline-words';
import { TIPLINE_API } from '~/data/tipline';
import { generateKeyPair, normalizePhrase, protectPrivateKey } from '~/lib/tipline-crypto';
import { apiErrorText } from '~/components/tipline-viewer-logic';
import { $, say } from '~/components/tipline-viewer-dom';

/** Five words from the 2,048-word list (11 bits each, unbiased). */
const suggestion = () => Array.from(crypto.getRandomValues(new Uint16Array(5)), n => WORDS[n & 0x7ff]).join(' ');

export function initEnroll(): void {
  const token = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  const form = $<HTMLFormElement>('en-form');
  const out = $('en-error');
  if (!/^[A-Za-z0-9_-]{20,128}$/.test(token)) {
    form.hidden = true;
    return say(out, 'Open the full invite link you were given. Ask the Ethics Committee Chair for a new one if it was lost.', false);
  }
  const phrase = $<HTMLInputElement>('en-passphrase');
  $('en-suggest').addEventListener('click', () => { phrase.value = suggestion(); });

  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    say(out, '');
    const d = new FormData(form);
    const password = String(d.get('password'));
    const passphrase = normalizePhrase(phrase.value);
    const alertEmail = String(d.get('alertEmail')).trim();
    if (password.length < 12) return say(out, 'The sign-in password needs at least 12 characters.', false);
    if (password !== String(d.get('password2'))) return say(out, 'The two passwords do not match.', false);
    if (passphrase.split(' ').length < 5) return say(out, 'The key passphrase needs at least five words.', false);
    if (passphrase === normalizePhrase(password)) return say(out, 'The key passphrase must differ from the sign-in password.', false);
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submit.disabled = true;
    say(out, 'Making your key. This takes a few seconds.');
    try {
      const kp = await generateKeyPair();
      const body: Record<string, unknown> = {
        inviteToken: token, username: String(d.get('username')).trim(), password, pub: kp.pub, fingerprint: kp.fingerprint,
        wrappedPriv: await protectPrivateKey(kp.privPkcs8, passphrase), displayName: String(d.get('displayName')).trim(),
      };
      if (alertEmail) body.alertEmail = alertEmail;
      const res = await fetch(`${TIPLINE_API}/auth/enroll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({})) as { status?: string; error?: string };
      if (!res.ok) throw new Error(apiErrorText(res.status, json.error));
      form.reset();
      form.hidden = true;
      say(out, '');
      $('en-fp').textContent = kp.fingerprint;
      $('en-status').textContent = json.status === 'active'
        ? 'Your key is active (first Chair). Post this fingerprint with the vault fingerprint at the Coop Building.'
        : 'Your key waits for activation. Read this fingerprint aloud to another active Ethics Committee member; they confirm it in the viewer.';
      $('en-done').hidden = false;
    } catch (e) {
      say(out, (e as Error).message || 'Enrollment failed.', false);
    } finally {
      submit.disabled = false;
    }
  });

  form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled = false;
}
