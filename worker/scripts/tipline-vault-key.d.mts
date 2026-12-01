// Types for tipline-vault-key.mjs (imported by worker tests).
export function b64url(buf: ArrayBuffer | Uint8Array): string;
export function fromB64url(s: string): Uint8Array<ArrayBuffer>;
export function fingerprint(raw: ArrayBuffer | Uint8Array): Promise<string>;
export function loadWords(): Promise<string[]>;
export function dToWords(d: Uint8Array, words: readonly string[]): Promise<string>;
export function wordsToD(phrase: string, words: readonly string[]): Promise<Uint8Array>;
export function vaultKey(words: readonly string[]): Promise<{ pub: string; fingerprint: string; privPkcs8: string; words: string }>;
