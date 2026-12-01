// Committee sessions (spec 7): signed bearer token like worker/src/pmes/auth.ts, but member ids are
// UUIDs, so the token is `${memberId}.${expiresAt}.${sigHex}` signed with TIPLINE_SESSION_SECRET.
// Passwords reuse the PMES PBKDF2 helpers. Never log a token, body or header here.
import type { Context, MiddlewareHandler } from 'hono';
import type { TiplineEnv } from './env';

export { hashPassword, verifyPassword } from '../pmes/auth';

export const SESSION_TTL_MS = 8 * 3600_000;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const enc = new TextEncoder();

export type Member = { id: string; role: 'ethics' | 'audit'; status: 'pending' | 'active'; displayName: string };
export type MemberApp = { Bindings: TiplineEnv; Variables: { member: Member } };
export type MC = Context<MemberApp>;

const hmacKey = (secret: string, usage: KeyUsage) =>
  crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
const toHex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');

/** A session secret shorter than 32 characters counts as not configured. */
export const secretOk = (secret: string | undefined): secret is string => !!secret && secret.length >= 32;

export async function signMemberSession(memberId: string, now: number, secret: string): Promise<string> {
  const payload = `${memberId}.${now + SESSION_TTL_MS}`;
  return `${payload}.${toHex(await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), enc.encode(payload)))}`;
}

export async function verifyMemberSession(value: string, secret: string, now: number): Promise<string | null> {
  const [id, exp, sig, extra] = value.split('.');
  if (extra !== undefined || !ID.test(id ?? '') || !/^\d+$/.test(exp ?? '') || !/^[0-9a-f]{64}$/.test(sig ?? '')) return null;
  const sigBytes = Uint8Array.from(sig.match(/../g)!, h => parseInt(h, 16));
  // subtle.verify compares the MAC in constant time.
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), sigBytes, enc.encode(`${id}.${exp}`));
  return ok && now < Number(exp) ? id : null;
}

/** Any signed-in key holder that is not inactive; status is read fresh on every request. */
export const requireMember: MiddlewareHandler<MemberApp> = async (c, next) => {
  const secret = c.env.TIPLINE_SESSION_SECRET;
  if (!secretOk(secret)) return c.json({ error: 'not-configured' }, 503);
  const value = c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
  const id = value ? await verifyMemberSession(value, secret, Date.now()) : null;
  const row = id
    ? await c.env.TIP_DB!.prepare("SELECT id, role, status, display_name FROM tip_members WHERE id = ? AND status IN ('pending', 'active')")
        .bind(id).first<{ id: string; role: Member['role']; status: Member['status']; display_name: string }>()
    : null;
  if (!row) return c.json({ error: 'unauthorized' }, 401);
  c.set('member', { id: row.id, role: row.role, status: row.status, displayName: row.display_name });
  await next();
};

/** After requireMember: only an active key holder (pending keys see nothing). */
export const requireActive: MiddlewareHandler<MemberApp> = async (c, next) => {
  if (c.var.member.status !== 'active') return c.json({ error: 'forbidden' }, 403);
  await next();
};

/** After requireMember: only an active Ethics Committee key holder. */
export const requireActiveEthics: MiddlewareHandler<MemberApp> = async (c, next) => {
  const m = c.var.member;
  if (m.status !== 'active' || m.role !== 'ethics') return c.json({ error: 'forbidden' }, 403);
  await next();
};
