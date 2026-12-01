// Types for tipline-vault-recover.mjs (imported by worker tests).
type W = { fingerprint: string; ephPub: string; iv: string; ct: string };
export function unwrap(w: W, caseId: string, priv: CryptoKey): Promise<Uint8Array>;
export function wrap(ck: Uint8Array, caseId: string, to: { pub: string; fingerprint: string }): Promise<W>;
export function vaultPrivateKey(d: Uint8Array, vaultPub: string): Promise<{ priv: CryptoKey; fingerprint: string }>;
export function parseRows(json: unknown): { case_id: string; wrapped_ck: string; eph_pub: string; recipient_fingerprint: string }[];
export function recoverySql(
  rows: { case_id: string; wrapped_ck: string; eph_pub: string; recipient_fingerprint: string }[],
  vault: { priv: CryptoKey; fingerprint: string },
  member: { pub: string; fingerprint: string },
  opts?: { activate?: boolean; now?: Date },
): Promise<string>;
