import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import wranglerToml from '../../wrangler.toml?raw';

const db = () => env.TIP_DB;

const tables = async () =>
  (await db().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'tip_%' ORDER BY name").all<{ name: string }>())
    .results.map(r => r.name);
const cols = async (table: string) =>
  (await db().prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()).results.map(r => r.name);

describe('tipline schema', () => {
  it('creates every tipline table', async () => {
    expect(await tables()).toEqual([
      'tip_blocks', 'tip_case_keys', 'tip_cases', 'tip_counters', 'tip_events', 'tip_files', 'tip_followup_guards', 'tip_grants',
      'tip_invites', 'tip_members', 'tip_messages', 'tip_notes', 'tip_reporter_keys', 'tip_step_asides', 'tip_upload_tokens',
    ]);
  });

  it('has the columns the later tasks rely on', async () => {
    expect(await cols('tip_cases')).toEqual(expect.arrayContaining(['code', 'files_expected', 'report_ct', 'report_iv', 'disposed_at']));
    expect(await cols('tip_case_keys')).toEqual(['case_id', 'recipient_fingerprint', 'recipient_kind', 'wrapped_ck', 'eph_pub']);
    expect(await cols('tip_reporter_keys')).toEqual(['case_id', 'wrapped_priv', 'wrap_salt', 'auth_salt', 'auth_hash']);
    expect(await cols('tip_followup_guards')).toEqual(['key_hash', 'failed_attempts', 'locked_until', 'updated_at']);
    expect(await cols('tip_invites')).toEqual(['id', 'token_hash', 'role', 'display_role', 'username', 'replaces_member_id', 'activate_on_enroll', 'issued_by', 'expires_at', 'used_at']);
    expect(await cols('tip_members')).toContain('invited_by');
    expect(await cols('tip_upload_tokens')).toEqual(['token_hash', 'case_id', 'message_id', 'slot', 'expires_at', 'used_at']);
    expect(await cols('tip_counters')).toEqual(['year', 'last_no']);
    const members = (await db().prepare('PRAGMA table_info(tip_members)').all<{ name: string; notnull: number }>()).results;
    expect(members.filter(c => c.notnull).map(c => c.name)).toEqual(expect.arrayContaining(['display_name', 'display_role']));
  });

  it('a username has at most one active and one pending row (re-enrollment waits beside the active one)', async () => {
    const add = (id: string, username: string, status: string) =>
      db().prepare("INSERT INTO tip_members (id, username, display_name, display_role, role, status) VALUES (?, ?, 'A. Member', 'Chair', 'ethics', ?)")
        .bind(id, username, status).run();
    await add('m1', 'chair', 'inactive');
    await add('m2', 'chair', 'active');
    await add('m3', 'Chair', 'pending');
    await expect(add('m4', 'CHAIR', 'active')).rejects.toThrow(/UNIQUE/);
    await expect(add('m5', 'chair', 'invited')).rejects.toThrow(/UNIQUE/);
    await add('m6', 'chair', 'inactive');
  });

  it('tip_reporter_keys requires the wrapped key, both salts and the auth hash', async () => {
    const { results } = await db().prepare('PRAGMA table_info(tip_reporter_keys)').all<{ name: string; notnull: number }>();
    const required = results.filter(r => r.notnull).map(r => r.name);
    expect(required).toEqual(expect.arrayContaining(['wrapped_priv', 'wrap_salt', 'auth_salt', 'auth_hash']));
    await expect(db().prepare("INSERT INTO tip_reporter_keys (case_id) VALUES ('c1')").run()).rejects.toThrow(/NOT NULL/);
  });

  it('UPDATE and DELETE on tip_events are rejected', async () => {
    await db().prepare("INSERT INTO tip_events (case_id, member_id, kind, at, detail) VALUES ('c1', 'm1', 'open', '2026-12-01T00:00:00Z', NULL)").run();
    await expect(db().prepare("UPDATE tip_events SET kind = 'print'").run()).rejects.toThrow(/append-only/);
    await expect(db().prepare('DELETE FROM tip_events').run()).rejects.toThrow(/append-only/);
    const { results } = await db().prepare('SELECT kind FROM tip_events').all<{ kind: string }>();
    expect(results).toEqual([{ kind: 'open' }]);
  });

  // The pattern is applied per snake_case word, so "recipient" or "relationship" (which merely
  // contain the letters "ip") are not false positives; ip, client_ip, user_agent, ua, *_addr, remote_*, agent are caught.
  it('no tipline table has a column matching /ip|user_agent|ua$/', async () => {
    const suspicious = /(^|_)(ip|ip_address|user_agent|useragent|ua|addr|remote|agent)(_|$)/;
    const offenders: string[] = [];
    for (const table of await tables()) {
      for (const col of await cols(table)) if (suspicious.test(col)) offenders.push(`${table}.${col}`);
    }
    expect(offenders).toEqual([]);
  });

  it('wrangler.toml declares no TIP_DB or TIP_FILES binding', () => {
    expect(wranglerToml).not.toMatch(/TIP_DB|TIP_FILES/);
    expect(wranglerToml).toMatch(/^TIPLINE_ENABLED = "off"/m);
    expect(wranglerToml).toMatch(/^TIPLINE_RETENTION_YEARS = "5"/m);
  });
});
