// The committee session, held in this module's memory only: the bearer token, the signed-in member, the
// unlocked (non-extractable) private key and the member directory. Nothing is ever written to storage or the URL;
// a reload, the Lock button or 15 minutes idle wipes it all and the member signs in again.
import { TIPLINE_API } from '~/data/tipline';
import { apiErrorText } from '~/components/tipline-viewer-logic';

export type Me = { id: string; role: 'ethics' | 'audit'; displayRole: string; status: 'pending' | 'active'; fingerprint: string };
export type Member = {
  id: string; displayName: string; displayRole: string; role: 'ethics' | 'audit'; status: string; fingerprint: string | null;
  pub: string | null; activatedBy: string | null; replacesMemberId: string | null;
};

let token: string | null = null;
let me: Me | null = null;
let priv: CryptoKey | null = null;
let members: Member[] = [];
const blobUrls = new Set<string>();

export const session = {
  me: () => me,
  key: () => priv,
  members: () => members,
  isEthics: () => me?.role === 'ethics' && me.status === 'active',
  name: (id: string | null) => (id && members.find(m => m.id === id)?.displayName) || 'a former member',
};

export function signIn(t: string, m: Me): void { token = t; me = m; }
export function setKey(k: CryptoKey): void { priv = k; }
export function dropKey(): void { priv = null; }

/** Drops the token, the key and every decrypted blob URL. */
export function wipe(): void {
  token = null;
  me = null;
  priv = null;
  members = [];
  revokeBlobs();
}

export function blobUrl(bytes: Uint8Array<ArrayBuffer>, type: string): string {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  blobUrls.add(url);
  return url;
}
export function revokeBlobs(): void {
  for (const u of blobUrls) URL.revokeObjectURL(u);
  blobUrls.clear();
}

export class ApiError extends Error {
  constructor(public status: number, public code?: string) { super(apiErrorText(status, code)); }
}

async function call(path: string, method = 'GET', body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${TIPLINE_API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' });
  if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({})) as { error?: string }).error);
  return res;
}

export const api = async <T>(path: string, method = 'GET', body?: unknown): Promise<T> => (await call(path, method, body)).json() as Promise<T>;
export const apiBytes = async (path: string): Promise<Uint8Array> => new Uint8Array(await (await call(path)).arrayBuffer());

export async function loadMembers(): Promise<Member[]> {
  members = (await api<{ members: Member[] }>('/members')).members;
  return members;
}
