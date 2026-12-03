-- One row per Manila month whose online PMES code was emailed to the coop (nightly cron, src/pmes/monthly.ts).
-- A month without a row is emailed again on the next run, so a failed send is retried.
CREATE TABLE pmes_online_notices (
  month TEXT PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES pmes_sessions(id),
  sent_at TEXT NOT NULL
);
