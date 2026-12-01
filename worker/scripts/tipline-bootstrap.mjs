#!/usr/bin/env node
// Prints a one-time bootstrap invite (spec 4.5) and the SQL that stores its hash. Bootstrap invites carry no issuer
// (issued_by NULL), so any active Ethics member may activate the key they produce.
// Usage: node scripts/tipline-bootstrap.mjs <chair-username> [SITE_URL]            the Chair's invite
//        node scripts/tipline-bootstrap.mjs <username> [SITE_URL] --member        the second Ethics member's invite
// (SITE_URL default https://isatucmpc.coop.) The Chair's invite activates on enrollment only while no Ethics key is
// active. The second member's key stays pending until the Chair activates it; after that the issuer of an invite never
// activates the key it produces (two-person rule), so two active members are needed before anyone else is added.
// The URL is printed once: hand it over on paper. Only the SHA-256 of the token goes into D1.
// Node >= 20 WebCrypto; no dependencies; writes nothing to disk.
const INVITE_TTL_MS = 7 * 24 * 3600_000;

const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256Hex = async s =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), b => b.toString(16).padStart(2, '0')).join('');

/** Token, invite URL, the INSERT and the wrangler command; 7-day expiry. The Chair's invite has activate_on_enroll = 1;
 *  `member: true` makes the plain second-member invite instead. */
export async function bootstrapInvite(username, siteUrl, now = new Date(), { member = false } = {}) {
  if (!/^[A-Za-z0-9._-]{3,40}$/.test(username ?? '')) throw new Error('username: 3-40 letters, digits, dot, dash or underscore');
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString();
  const sql = 'INSERT INTO tip_invites (id, token_hash, role, display_role, username, activate_on_enroll, expires_at) VALUES '
    + `('${crypto.randomUUID()}', '${await sha256Hex(token)}', 'ethics', '${member ? 'Ethics Committee Member' : 'Ethics Committee Chair'}', `
    + `'${username.toLowerCase()}', ${member ? 0 : 1}, '${expiresAt}');`;
  return {
    token,
    url: `${siteUrl.replace(/\/+$/, '')}/ethics/enroll/#${token}`,
    sql,
    command: `npx wrangler d1 execute isatucmpc-tipline --remote --command "${sql}"`,
  };
}

if (globalThis.process?.argv?.[1]?.endsWith('tipline-bootstrap.mjs')) {
  const member = process.argv.includes('--member');
  const args = process.argv.slice(2).filter(a => a !== '--member');
  if (!args[0]) {
    console.error('usage: node scripts/tipline-bootstrap.mjs <username> [SITE_URL] [--member]');
    process.exit(1);
  }
  const out = await bootstrapInvite(args[0], args[1] ?? 'https://isatucmpc.coop', new Date(), { member });
  console.log('1. Run this once from worker/ to store the invite (hash only):\n');
  console.log(out.command);
  console.log(`\n2. Print this one-time invite URL on paper and hand it to the ${member ? 'second Ethics Committee member' : 'Ethics Committee Chair'} in person.`);
  console.log('   It works once and expires in 7 days. Do not email it or save it anywhere:\n');
  console.log(out.url);
}
