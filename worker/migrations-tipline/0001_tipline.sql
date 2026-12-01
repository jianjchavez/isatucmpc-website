-- Ethics tip line (docs/superpowers/specs/2026-12-01-tipline-design.md section 8.1).
-- Separate D1 database (binding TIP_DB). Ciphertext only; no column stores IP, user agent
-- or any device-fingerprinting data. "fingerprint" columns are public-key fingerprints.

CREATE TABLE tip_cases (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,                 -- WB-YYYY-NNN
  received_at TEXT NOT NULL,
  channel TEXT NOT NULL,
  category TEXT,
  relationship TEXT,
  status TEXT NOT NULL,
  acknowledged_at TEXT,
  assessed_at TEXT,
  opened_investigation_at TEXT,
  reported_to_board_at TEXT,
  feedback_at TEXT,
  closed_at TEXT,
  disposed_at TEXT,
  logged_by_member_id TEXT,
  report_ct BLOB,
  report_iv BLOB,
  files_expected INTEGER NOT NULL DEFAULT 0  -- files received is derived from tip_files (ruling)
);

CREATE TABLE tip_case_keys (
  case_id TEXT NOT NULL,
  recipient_fingerprint TEXT NOT NULL,
  recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('member', 'vault', 'reporter')),
  wrapped_ck BLOB NOT NULL,
  eph_pub BLOB NOT NULL,
  PRIMARY KEY (case_id, recipient_fingerprint)
);

-- A row exists only when a reporter key exists (ruling: plan columns only, no salt/verifier).
CREATE TABLE tip_reporter_keys (
  case_id TEXT PRIMARY KEY,
  wrapped_priv BLOB NOT NULL,
  wrap_salt BLOB NOT NULL,
  auth_salt BLOB NOT NULL,
  auth_hash BLOB NOT NULL
);

-- Follow-up lockout per reference code, known or unknown, so a lock never reveals that a code exists.
-- key_hash = hex HMAC-SHA-256(TIPLINE_FAKE_SALT_SECRET, "guard|" + code); never the code itself.
CREATE TABLE tip_followup_guards (
  key_hash TEXT PRIMARY KEY,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT                            -- last attempt; the daily cron prunes idle unlocked rows after 24 h
);

CREATE TABLE tip_messages (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  author TEXT NOT NULL CHECK (author IN ('reporter', 'member')),
  member_id TEXT,
  created_at TEXT NOT NULL,
  body_ct BLOB NOT NULL,
  iv BLOB NOT NULL
);
CREATE INDEX tip_messages_case ON tip_messages (case_id, created_at);

-- Same as tip_messages, members only.
CREATE TABLE tip_notes (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  body_ct BLOB NOT NULL,
  iv BLOB NOT NULL
);
CREATE INDEX tip_notes_case ON tip_notes (case_id, created_at);

CREATE TABLE tip_files (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  message_id TEXT,                           -- NULL = attached to the original report
  r2_key TEXT NOT NULL UNIQUE,               -- random id, never the case code
  size INTEGER NOT NULL,
  iv BLOB NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX tip_files_case ON tip_files (case_id, message_id);

-- Re-enrolment adds a NEW pending row (replaces_member_id = the old row); activating it sets the old
-- row inactive in the same batch, so the event history keeps which key opened what and there is never
-- a moment with fewer key holders. Per username: at most one active row and at most one pending row.
CREATE TABLE tip_members (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  display_name TEXT NOT NULL,                -- printed on watermarks
  display_role TEXT NOT NULL,                -- copied from the invite
  alert_email TEXT,                          -- personal address for no-content alerts; never logged
  role TEXT NOT NULL CHECK (role IN ('ethics', 'audit')),
  password_hash BLOB,
  password_salt BLOB,
  pub_key BLOB,
  fingerprint TEXT UNIQUE,                   -- public-key fingerprint
  wrapped_priv BLOB,
  priv_salt BLOB,
  status TEXT NOT NULL CHECK (status IN ('invited', 'pending', 'active', 'inactive')),
  activated_by TEXT,
  activated_at TEXT,
  deactivated_at TEXT,
  replaces_member_id TEXT,                   -- re-enrolment: the row this key retires on activation
  invited_by TEXT                            -- tip_invites.issued_by; that person never activates this key (two-person rule)
);
CREATE UNIQUE INDEX tip_members_username_active ON tip_members (lower(username)) WHERE status = 'active';
CREATE UNIQUE INDEX tip_members_username_pending ON tip_members (lower(username)) WHERE status IN ('invited', 'pending');

-- Effective only when both blocked_by_1 and blocked_by_2 are set.
CREATE TABLE tip_blocks (
  case_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  blocked_by_1 TEXT,
  blocked_by_2 TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (case_id, member_id)
);

CREATE TABLE tip_grants (
  case_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  revoked_by TEXT,
  revoked_at TEXT
);
CREATE INDEX tip_grants_case_member ON tip_grants (case_id, member_id);

CREATE TABLE tip_step_asides (
  case_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  reason_ct BLOB,
  iv BLOB,
  created_at TEXT NOT NULL
);

-- Append-only log. kind is validated in app code against EVENT_KINDS (ruling: no CHECK).
CREATE TABLE tip_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT,
  member_id TEXT,
  kind TEXT NOT NULL,
  at TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX tip_events_case ON tip_events (case_id, at);

CREATE TRIGGER tip_events_no_update BEFORE UPDATE ON tip_events
BEGIN
  SELECT RAISE(ABORT, 'tip_events is append-only');
END;

CREATE TRIGGER tip_events_no_delete BEFORE DELETE ON tip_events
BEGIN
  SELECT RAISE(ABORT, 'tip_events is append-only');
END;

CREATE TABLE tip_invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('ethics', 'audit')),
  display_role TEXT,
  username TEXT NOT NULL,                    -- lowercased; enrolment must use exactly this username
  replaces_member_id TEXT,                   -- re-enrolment of this member (same role, same username)
  activate_on_enroll INTEGER NOT NULL DEFAULT 0,
  issued_by TEXT,                            -- member id; NULL only for the bootstrap invites (tipline-bootstrap.mjs)
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE tip_upload_tokens (
  token_hash TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  message_id TEXT,
  slot INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- Reference-code counter per Asia/Manila year; numbers are never reused.
CREATE TABLE tip_counters (
  year INTEGER PRIMARY KEY,
  last_no INTEGER NOT NULL
);
