// Committee key handling in the browser: unlock the passphrase-wrapped private key into a non-extractable
// CryptoKey, open (and so verify) a case content key, and re-seal content keys to another member's key.
// Nothing here touches the network, the DOM or storage.
import {
  importPrivateKey, unprotectPrivateKey, unwrapContentKey, wrapContentKey, type PublicKeyInfo, type Wrapped,
} from '~/lib/tipline-crypto';
import { CASE_KEY_ERROR } from '~/components/tipline-viewer-logic';

/** Throws on a wrong passphrase (GCM authentication failure). The PKCS8 text is dropped right after import. */
export async function unlockPrivateKey(wrapped: { salt: string; iv: string; ct: string }, passphrase: string): Promise<CryptoKey> {
  return importPrivateKey(await unprotectPrivateKey(wrapped, passphrase));
}

/** Opens this member's wrapped case key. The server only checks the fingerprint label, so a key that does not
 *  open is reported instead of failing silently. */
export async function openCaseKey(myKey: Wrapped | null, caseId: string, priv: CryptoKey): Promise<{ ck: string } | { error: string }> {
  if (!myKey) return { error: CASE_KEY_ERROR };
  try {
    return { ck: await unwrapContentKey(myKey, caseId, priv) };
  } catch {
    return { error: CASE_KEY_ERROR };
  }
}

/** Re-seals each case's content key to the target key (activation of an Ethics key, or an Audit grant). */
export function rekeyForTarget(cases: { caseId: string; ck: string }[], target: PublicKeyInfo): Promise<{ caseId: string; wrapped: Wrapped }[]> {
  return Promise.all(cases.map(async c => ({ caseId: c.caseId, wrapped: await wrapContentKey(c.ck, c.caseId, target) })));
}
