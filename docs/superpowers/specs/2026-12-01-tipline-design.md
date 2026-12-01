# Ethics Tip Line — Design

Date: 2026-12-01 · Status: DRAFT for owner review · Repo: `isatucmpc-website` · Branch (when built): `feat/tipline`

## 1. Intent

The Board allowed a tip line for anonymous reports, received by the Ethics Committee (Regular Meeting, 25 November 2026, Internal Controls Program, Option C). The draft Whistleblower Policy v0.1 (`Claude_Docs/2026-12 Regular BOD Meeting (date TBD)/PDF/Policy Draft - Whistleblower Policy 2026-12.pdf`) names an online form as one of five channels (Sec. 6), promises confidentiality (Sec. 10), sets deadlines of 7 / 14 / 60 days and 3 months (Sec. 8), and calls for a confidential case register (Sec. 14, Annex B).

This feature is that online channel plus the register. A person reports from any browser without an account. The report is sealed in the reporter's browser so that only Ethics Committee members can read it. Committee members read reports in a private viewer that records every opening. Downloads are replaced by a logged, watermarked print for the closing report.

Owner decisions (fixed, 2026-12-01): build it into the existing website and `isatucmpc-forms` Worker (not GlobaLeaks, not a paid service); no emailed or downloadable copies of report content; an "opened" counter on every case; ship behind a switch that stays off until the Ethics Committee approves the policy and names its key holders. Owner rulings on the Section 14 items: page path `/ethics-tipline/`; Audit Committee members get their own keys, granted per case (4.6); blocking a member from a case needs both other Ethics members; closed cases are due for disposal 5 years after closing (a setting, `TIPLINE_RETENTION_YEARS = "5"`, so the Board's ruling on policy Sec. 18 can change it without code).

## 2. Goals, non-goals, anti-goals

Goals
- A reporter finishes a report in under 10 minutes on a phone, named or anonymous, with up to 5 attachments.
- The Worker, D1, R2, Cloudflare logs, staff, the Gmail inbox and the developer never hold readable report content.
- Every time a committee member opens a case or an attachment, or prints a case, the server records who and when, and all members see that log.
- An anonymous reporter can come back with a reference code and a secret phrase to see the status and answer questions.
- Reports from the other channels (drop box, email, phone, in person) are entered into the same sealed register, so there is one register and one set of quarterly figures.

Non-goals (v1): SMS intake; Hiligaynon version (copy is short, can follow); automatic transfer to the Board; mobile app; file preview of Office documents (images and PDF only in the viewer; others are opened after a logged save, see 8.4).

Anti-goals: report content in any email, log line, analytics event or plaintext column; a server-side route that returns decrypted content; storing a reporter's IP address, user agent or device fingerprint; an opening that is not logged.

## 3. Threat model and honest limits

| Who | Protected? | How |
|---|---|---|
| Staff, management, other officers | Yes | No access to the viewer; content sealed |
| Someone who gets the D1 database or R2 bucket (leak, stolen token) | Yes | Only ciphertext and non-identifying metadata are stored |
| The coop Gmail / Resend | Yes | Alerts carry only a reference code |
| A curious committee member | Partly | Can read (that is the job) but every opening and print is logged and visible to the other members |
| A committee member who is the subject of a report | Partly | The other members can block that member from the case (server refuses to serve it); the member still sees that a case exists |
| Cloudflare | Partly | Sees the reporter's IP at the edge as for any website; we store none of it |
| The developer (who also serves as consultant) | **Partly — stated openly** | Cannot read stored reports. But whoever controls the website code could change the page to capture what is typed before it is sealed, or add a rogue key. Mitigations in 3.1. No web-delivered system fully removes this; it is the same limit as any online tip line run by the organization itself. |

### 3.1 Mitigations for the developer limit
1. **Key fingerprints are public.** The report page shows the short fingerprint of every key a report is sealed to, with the holder's role (e.g. "Ethics Committee Chair — 4F2A 91C0"). The same list is posted at the Coop Building and printed in the policy's channel notice. Any change shows up.
2. **Any change to the recipient list emails all key holders and the Board Chair** (role only, no content).
3. **Code changes to the tip line go through a PR** with a note to the Ethics Committee Chair; the deployed commit hash is shown in the viewer footer.
4. The report page tells reporters who want the strongest anonymity to use a device and network not linked to the coop, or the drop box.

## 4. Actors and flows

### 4.1 Reporter (public, no account)
1. Opens `/ethics-tipline/` (linked in the footer and the Contact page as "Report a concern (Ethics Committee)").
2. Reads a short notice: what to report, that the Ethics Committee alone can read it, that anonymous is fine, that retaliation and knowingly false reports are grave offenses, and the RA 10173 notice.
3. Fills the form (fields from Annex A of the policy): what happened (required), who was involved, when and where, how they know, evidence and where it is, who else knows, reported before, relationship to the coop (incl. "prefer not to say"), category (list from Annex B), optional name and contact.
4. Attaches up to 5 files (JPG, PNG, PDF, max 10 MB total). Images are re-encoded in the browser to strip EXIF/location data before sealing.
5. Passes Turnstile, submits. The browser seals everything (Section 6) and uploads ciphertext only.
6. Sees, once: the reference code `WB-2026-NNN` and a six-word secret phrase, with "write these down; we cannot recover them." Optional: download them as a small text file.

### 4.2 Reporter follow-up
1. `/ethics-tipline/follow-up/`: enters code + phrase.
2. Sees status (Received, Under assessment, Under investigation, Closed), dates, and messages from the committee; can reply and add files. Replies are sealed the same way.

### 4.3 Committee member
1. **Enrolment (once per term):** opens an invite link issued by the Ethics Committee Chair (or, for the first Chair, by the bootstrap in 4.5). Sets a sign-in password and, separately, a key passphrase (minimum 5 random words; the page generates a suggestion). The browser creates the member's key pair; the private key is wrapped with the passphrase and stored on the server; the passphrase never leaves the browser. The member's fingerprint is shown and must be read aloud and confirmed by another member before the key becomes active (4.4).
2. **Sign in** at `/ethics/` (noindex) with username + password; unlock the key with the passphrase (kept in memory for the tab only; auto-lock after 15 minutes idle).
3. **Case list:** reference code, date received, channel, category, status, days open, deadline flags (7 / 14 / 60 days, 3 months), opened count, last opened by. No content.
4. **Case view:** decrypts in the browser after a logged fetch. Shows the report, attachments, the thread with the reporter, internal notes (sealed), step-aside records, and the full opening log for the case.
5. **Actions:** acknowledge (sends the reporter's status page a message, and an email if they gave one), change status, message the reporter, add a sealed note, record a step-aside, block a member from the case (needs the other two members), print the closing report (8.3), log an offline report (4.3.6).
6. **Offline reports:** a member enters a drop-box letter, email or call into the same form; channel is recorded; the member's name is recorded as the person who logged it.
7. **Quarterly figures:** counts by category, channel and status; average days to acknowledge and to close; overdue cases. Printable for the Board and the General Assembly (no names, no content).

### 4.4 Activating a key holder
A new key becomes active only when **another active member** confirms its fingerprint in the viewer. On activation, the confirming member's browser re-seals the content keys of all open and closed cases to the new key (the server cannot do this). Activation and re-sealing are logged and emailed to all key holders and the Board Chair.

### 4.5 Bootstrap and the vault key
- **Vault key:** generated offline on a laptop by the Ethics Committee Chair with a small script (`worker/scripts/tipline-vault-key.mjs`); the private key is printed as a QR code and 24 words, sealed in an envelope signed across the flap by the Chair and the Board Secretary, kept in the coop vault, opened only on a Board resolution (lost keys, or a whole committee replaced). Every report is sealed to the vault key as well.
- **First Chair:** the deploy creates one invite for the Ethics Committee Chair (printed on paper, handed over in person). The Chair's key is activated by the vault-key ceremony (the Chair scans the vault QR once in the viewer to confirm, then the envelope is resealed). After that, members activate each other (4.4).
- **Term change (1-year terms):** outgoing members are deactivated by the Chair (or by the Board Chair if the Chair is outgoing, via the vault key); new members enroll and are activated by a remaining member or by the vault ceremony.

### 4.6 Audit Committee access (per case)
Audit Committee members enroll like Ethics members (role `audit`) but are **not** recipients of new reports. An Ethics member grants an Audit member access to one case ("Work this case with the Audit Committee"); the Ethics member's browser re-seals that case's content key to the Audit member's key. The grant, every opening and every print by the Audit member are logged like any other. An Ethics member can revoke the grant (server stops serving the case; the Audit member is told that any printouts must be returned). Audit keys are activated by an Ethics member (4.4), never by another Audit member.

## 5. Pages (Astro, static, client logic in `src/components/tipline-*.ts`)

| Path | Purpose | Notes |
|---|---|---|
| `/ethics-tipline/` | Report form | `noIndex` false (should be findable); **no Cloudflare Web Analytics** on this page and the next (confirm Pages auto-inject is off or excluded) |
| `/ethics-tipline/follow-up/` | Reporter status and replies | noindex |
| `/ethics/` | Committee sign-in, case list, case view, figures | noindex, `Cache-Control: no-store`, own stricter CSP (no third-party script except Turnstile on the public form) |
| `/ethics/enroll/` | Invite-based enrolment | noindex |

Footer and `/contact/` get a link. `docs/ARCHITECTURE.md` updated in the same PR (new pages, R2, CSP).

## 6. Sealing (WebCrypto only, no new crypto library)

- **Keys:** ECDH P-256 key pairs (supported in every current browser's WebCrypto). Fingerprint = first 8 bytes of SHA-256 of the raw public key, shown as 4 groups of 4 hex.
- **Per case:** a random 256-bit content key (CK). Report JSON, each attachment, each message and each note are encrypted with AES-256-GCM under CK (fresh 96-bit IV each).
- **Wrapping CK to each recipient:** ephemeral ECDH P-256 → HKDF-SHA-256 (info = `isatucmpc-tipline v1` + case id + recipient fingerprint) → AES-GCM wraps CK. Stored per recipient.
- **Recipients of a new report:** all active key holders + vault key + the reporter's own key.
- **Reporter key:** generated at submit; private key wrapped with a key derived from the six-word phrase (PBKDF2-SHA-256, 600,000 iterations, random salt). The server stores the wrapped key and a separate PBKDF2 verifier of the phrase (different salt) to authorize follow-up.
- **Member private keys:** wrapped with PBKDF2 (600,000 iterations) from the key passphrase; stored server-side so members can use any device.
- **Six-word phrase:** drawn from a 2,048-word list in the browser (`crypto.getRandomValues`), about 66 bits.

## 7. Worker API (`worker/src/tipline/`, Hono, same Worker; all routes 404 unless `TIPLINE_ENABLED = "on"`)

Public
- `GET /api/tipline/recipients` → active public keys, fingerprints, roles.
- `POST /api/tipline/reports` → Turnstile token + ciphertext bundle + plaintext metadata (category, relationship, has-attachments) → `{ code }`. Attachments go to R2 by a follow-up `PUT /api/tipline/reports/:code/files/:n` with a one-time upload token.
- `POST /api/tipline/follow-up` → code + phrase proof → wrapped reporter key + status + sealed thread.
- `POST /api/tipline/follow-up/messages` → sealed reply (and files).

Committee (signed bearer token, same pattern as `worker/src/pmes/auth.ts`)
- `POST /api/tipline/auth/login`, `POST /api/tipline/auth/enroll`, `POST /api/tipline/keys/:id/activate` (with re-sealed CK bundle).
- `GET /api/tipline/cases` → metadata only.
- `GET /api/tipline/cases/:id` → ciphertext + this member's wrapped CK. **Writes an `open` event before responding.** Refuses if the member is blocked from the case.
- `GET /api/tipline/cases/:id/files/:n` → ciphertext stream from R2. **Writes a `file_open` event.**
- `POST /api/tipline/cases/:id/print` → writes a `print` event, returns a print token embedded in the watermark.
- `POST /api/tipline/cases/:id/{status,messages,notes,step-aside,block}`. `block` takes effect only when the two other active Ethics members have both recorded it.
- `POST /api/tipline/cases/:id/grants` / `DELETE .../grants/:memberId` → per-case Audit Committee access (4.6), body carries the re-sealed CK.
- `GET /api/tipline/stats?from&to`.

Logging rules: no `console.log` of bodies or headers in tipline routes; Workers Logs / Logpush must exclude `/api/tipline/*` (or log only status codes). Rate limits use the existing `ratelimits` bindings (in memory, not stored). Turnstile verification omits `remoteip`.

## 8. Data

### 8.1 D1 (new database `isatucmpc-tipline`, binding `TIP_DB`, separate from PMES so access and backups are separate)
- `tip_cases(id, code UNIQUE, received_at, channel, category, relationship, status, acknowledged_at, assessed_at, opened_investigation_at, reported_to_board_at, feedback_at, closed_at, disposed_at, logged_by_member_id NULL, report_ct BLOB, report_iv)`
- `tip_case_keys(case_id, recipient_fingerprint, wrapped_ck, eph_pub)` — one row per recipient.
- `tip_reporter_keys(case_id, wrapped_priv, salt, verifier, verifier_salt, failed_attempts, locked_until)`
- `tip_messages(id, case_id, author ENUM(reporter, member), member_id NULL, created_at, body_ct, iv)`; `tip_notes` the same, members only.
- `tip_files(id, case_id, message_id NULL, r2_key, size, iv, created_at)`
- `tip_members(id, username, role ENUM(ethics, audit), password_hash, password_salt, pub_key, fingerprint, wrapped_priv, priv_salt, status ENUM(invited, pending, active, inactive), activated_by, activated_at, deactivated_at)`
- `tip_blocks(case_id, member_id, blocked_by_1, blocked_by_2, created_at)` (effective only when both set); `tip_grants(case_id, member_id, granted_by, granted_at, revoked_by, revoked_at)`; `tip_step_asides(case_id, member_id, reason_ct, iv, created_at)`
- `tip_events(id, case_id, member_id, kind ENUM(open, file_open, print, status, message, note, block, step_aside, activate, deactivate, dispose), at, detail)` — append-only; no UPDATE or DELETE route; a trigger rejects updates and deletes.

### 8.2 R2 (new bucket `isatucmpc-tipline-files`, binding `TIP_FILES`)
Ciphertext only, object key = random id (not the case code). Lifecycle: none; deletion only through disposal (8.5).

### 8.3 Print (instead of downloads)
"Print closing report" calls the print route, then renders a print view with a diagonal watermark: member's name, date and time, reference code and the print token, on every page. The browser's print dialog saves or prints it. The event is logged. The case list shows prints next to openings. This is the only sanctioned way to take content out of the system; the policy says so.

### 8.4 Attachments the viewer cannot show
For file types outside the viewer, "Save attachment" is a logged `file_open` and the file is decrypted to the member's device; the viewer warns that the copy is outside the log and must be deleted after use.

### 8.5 Retention and disposal
Cases closed more than `TIPLINE_RETENTION_YEARS` (default 5) years ago (policy Sec. 14; the Board may change it under Sec. 18) appear on a "Due for disposal" list. Disposal needs two members; it deletes ciphertext rows, wrapped keys and R2 objects and keeps the metadata row with `disposed_at`. Logged.

## 9. Emails (Resend, sender `ISATUCMPC <noreply@isatucmpc.coop>`)
- To each active key holder's personal address: "New report WB-2026-NNN received on <date> via <channel>. Open the Ethics viewer." Nothing else.
- Deadline reminders to key holders at day 5 (acknowledge), day 12 (assess), day 55 (investigate), day 80 (feedback).
- Recipient-list changes: to all key holders and the Board Chair.
- To a reporter who gave an email: "There is an update on your report. Use your code and phrase at <link>." No content, no code.
- Nothing goes to `isatucmpc1964@gmail.com`.

## 10. Configuration
`TIPLINE_ENABLED = "off"`, `TIPLINE_RETENTION_YEARS = "5"` (vars); `TIPLINE_RECIPIENT_ALERT_TO` (Board Chair's address, secret); new D1 and R2 bindings; Turnstile reuses `TURNSTILE_SECRET`; vault public key in vars `TIPLINE_VAULT_PUB`.

## 11. Testing
- Worker (vitest, existing setup): every route behind the switch; `open`/`file_open`/`print` events written before content is returned; blocked member gets 403; events table rejects UPDATE/DELETE; no tipline handler logs bodies (test with a spy on `console`); Turnstile failure rejects; phrase lockout after 10 failures for 1 hour.
- Crypto (vitest in Node WebCrypto): seal → unwrap round trip for member, vault and reporter keys; re-seal on activation; wrong passphrase fails; tampered ciphertext fails (GCM tag).
- Browser: submit on a phone-size viewport; EXIF removed from a geotagged JPEG; follow-up round trip; member enrolment + activation; print watermark present; CSP has no third-party analytics on `/ethics-tipline/` and `/ethics/`.
- Fixture only: no real reports, no real names in tests or seeds.

## 12. Rollout
1. Build and merge with `TIPLINE_ENABLED = "off"` (pages show "Coming soon" with the other channels; API 404).
2. Ethics Committee reviews the policy and this design; Board approves the policy.
3. Vault-key ceremony and Chair enrolment at the coop; other members enroll and are activated.
4. Test report end to end by the committee on production, then disposed.
5. Switch on; post the fingerprints and the link at the Coop Building and ventures; announce at the next PMES and in staff briefing.
6. Policy updates: Sec. 6 (online form = this tool, fingerprints notice), Sec. 10 (sealing, opening log, print-only), Annex B (register kept in the viewer).

## 13. Effort and route
About 1.5–2 days of build: Worker routes and tables (0.5), sealing module and tests (0.5), report and follow-up pages (0.25), committee viewer and print (0.5), docs, CSP and ops (0.25). Security-sensitive, so `/auto` with an independent review before merge, not `/tiered`.

## 14. Owner rulings (2026-12-01) and what is still open
Settled: path `/ethics-tipline/`; Audit keys per case (4.6); block needs both other Ethics members; retention 5 years as a setting.
Still open (does not block the build): the Board Chair's address for recipient-change alerts, set as the secret `TIPLINE_RECIPIENT_ALERT_TO` before switch-on; the Ethics Committee's review of the policy (sent 2026-12-01).
