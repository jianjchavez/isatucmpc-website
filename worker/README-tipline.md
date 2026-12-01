# Ethics tip line — switch-on runbook

Run by the owner, once, in this order. Spec: `docs/superpowers/specs/2026-12-01-tipline-design.md` (section 12).
There are three switches:
- `TIPLINE_ENABLED` in `worker/wrangler.toml`: until it is on, every `/api/tipline/*` route answers 404.
- `TIPLINE_COMMITTEE_LIVE` in `src/data/tipline.ts`: opens `/ethics/` and `/ethics/enroll/`.
- `TIPLINE_LIVE` in `src/data/tipline.ts`: opens the public form and follow-up. It goes on last.

Never paste a secret on a command line: `wrangler secret put` prompts for it. Every `wrangler.toml` change below goes
through a PR (branch → PR → merge). The database id and the vault public key are not secrets. Any later
`wrangler deploy` must run from an up-to-date `main` that includes them, or the deploy drops the bindings.

## 1. Create the database and the bucket

**Mac Terminal (in ~/Code/CoopSuite/Website/worker)**

```bash
npx wrangler d1 create isatucmpc-tipline
npx wrangler r2 bucket create isatucmpc-tipline-files
```

Copy the `database_id` the first command prints.

## 2. Add the bindings to `worker/wrangler.toml`

Below the existing `PMES_DB` block:

```toml
[[d1_databases]]
binding = "TIP_DB"
database_name = "isatucmpc-tipline"
database_id = "<database_id from step 1>"
migrations_dir = "migrations-tipline"

[[r2_buckets]]
binding = "TIP_FILES"
bucket_name = "isatucmpc-tipline-files"
```

Keep `TIPLINE_ENABLED = "off"`. Commit the `wrangler.toml` change on a branch, open a PR and merge it. Pull `main` before you go on.

## 3. Apply the migrations

**Mac Terminal (in ~/Code/CoopSuite/Website/worker, on an up-to-date main)**

```bash
npx wrangler d1 migrations apply isatucmpc-tipline --remote
```

## 4. Set the secrets (each command prompts)

**Mac Terminal (in ~/Code/CoopSuite/Website/worker)**

```bash
npx wrangler secret put TIPLINE_SESSION_SECRET      # random, at least 32 characters (e.g. openssl rand -base64 48)
npx wrangler secret put TIPLINE_FAKE_SALT_SECRET    # random, at least 32 characters
npx wrangler secret put TIPLINE_RECIPIENT_ALERT_TO  # the Board Chair's email address
```

## 5. Vault key ceremony (Ethics Committee Chair + Board Secretary, at the coop)

You need an offline laptop with Node 20 or later and a copy of this repository at the merged commit (USB stick). The
script reads the word list from `src/data/tipline-words.ts` and refuses to run if it is not the official BIP-39 list.

**Offline laptop — Terminal (in the copied `Website/worker` folder)**

```bash
node scripts/tipline-vault-key.mjs
```

1. Write the 24 numbered words on paper, in order, and check them twice against the screen. Seal the paper in an
   envelope; the Chair and the Board Secretary sign across the flap. Vault it. The words are the vault private key.
2. Clear the terminal. The script writes nothing to disk.
3. Add the public key to `worker/wrangler.toml` under `[vars]`: `TIPLINE_VAULT_PUB = "<public key>"`. Commit the `wrangler.toml` change on a branch, open a PR and merge it.
4. Write down the vault fingerprint for the posted list (step 9).

## 6. Deploy the Worker (still off) and create the two bootstrap invites

The bootstrap needs the `TIP_DB` binding (step 2) and the tables (step 3).

**Mac Terminal (in ~/Code/CoopSuite/Website/worker, on an up-to-date main)**

```bash
npx wrangler deploy
node scripts/tipline-bootstrap.mjs <chair-username>
node scripts/tipline-bootstrap.mjs <second-member-username> --member
```

Each script run prints a `wrangler d1 execute ... --remote` command. Run each as printed, in the same terminal and folder.
Print both invite URLs on paper and hand them over in person (Chair; second Ethics member). Each works once and expires in 7 days.

Why two: the member who issues an invite can never activate the key it produces (two-person rule). These two
bootstrap invites have no issuer, so the Chair can activate the second member; from then on the two of them
activate each other's invitees.

## 7. Worker on, committee pages live

1. In `worker/wrangler.toml` set `TIPLINE_ENABLED = "on"`. Commit the `wrangler.toml` change on a branch, open a PR and merge it.

   **Mac Terminal (in ~/Code/CoopSuite/Website/worker, on an up-to-date main)**

   ```bash
   npx wrangler deploy
   ```

2. Set `TIPLINE_COMMITTEE_LIVE = true` in `src/data/tipline.ts` (leave `TIPLINE_LIVE = false`). Open a PR, merge it and wait for the Pages deploy to finish.

The Worker refuses every report (`503 no-recipients`) until at least one Ethics key is active. It never seals a report to the vault alone.

## 8. Enroll the committee

1. The Chair opens the invite at `/ethics/enroll/#...` and enrolls. The first Chair key is active at once. Then the Chair signs in at `/ethics/`.
2. The second member enrolls with the second bootstrap invite and reads the fingerprint aloud; the Chair confirms it and activates the key.
3. The Chair invites each remaining Ethics and Audit Committee member (Key holders → Invite) and hands each link over in person.
4. Each member enrolls and reads the fingerprint aloud. An active Ethics member **other than the one who issued that invite**
   ticks the confirmation and activates the key (the Worker refuses the issuer: `issuer-cannot-activate`).

## 8a. Logging check (before the public form opens)

The Worker never logs a body, header or IP, but Cloudflare can keep request logs of its own. **Cloudflare dashboard
(browser):** Workers & Pages → `isatucmpc-forms` → Settings → Observability: Workers Logs must be **off** (or, if the
owner needs it for the other routes, head-sampled with invocation logs off — Workers Logs cannot exclude a path, so off
is the safe answer). Then Analytics & Logs → Logpush: no job may push Workers Trace Events for `isatucmpc-forms`, or
the job must filter out `/api/tipline/*`. `worker/wrangler.toml` has no `[observability]` block; keep it that way.
Record the date of the check in the register.

## 9. Post the fingerprints

Post the list at the Coop Building and the ventures: the role and fingerprint of every active Ethics key, plus the vault fingerprint.

## 10. Open the public form

Set `TIPLINE_LIVE = true` in `src/data/tipline.ts`. Open a PR, merge it and wait for the Pages deploy. The fingerprints on `/ethics-tipline/` must match the posted list.

## 11. Verify

**Mac Terminal (any folder)**

```bash
for p in ethics-tipline/ ethics/ ethics/enroll/; do echo "== /$p"; curl -sI "https://isatucmpc.coop/$p" | grep -iE 'content-security-policy|cache-control|x-robots-tag'; done
curl -s https://isatucmpc-forms.jianjchavez.workers.dev/api/tipline/recipients
```

- Each page shows two `Content-Security-Policy` values (one header joined by a comma, or two lines). The second one has no `cloudflareinsights`.
- `/ethics/` and `/ethics/enroll/` show `Cache-Control: no-store` and `X-Robots-Tag: noindex`.
- `recipients` is JSON listing every active Ethics key (`kind: member`) and the vault (`kind: vault`).
- The viewer footer's deployed commit equals the merged commit on `main`.

## 12. End-to-end test report (committee, on production)

1. Send a test report through `/ethics-tipline/`. Put "TEST" in "What happened" and attach one small photo and one small PDF.
2. Follow up with the code and phrase and send one reply.
3. In the viewer: open the case and both attachments. If the PDF does not show inline, record that and use the logged save instead. Then acknowledge, reply, add a note, print the closing report (check the watermark on every page) and set the status to "closed".
4. Disposal needs two members and is allowed only five years after closing, so the test case cannot be disposed now. Leave it closed and record it in the register as a test report.
5. The test case counts in that quarter's figures. The Ethics Committee footnotes it in the quarterly report to the Board.

## Term change (one-year terms)

Order matters: a case must never be left without an active, unblocked Ethics key that can open it.

1. New members enroll (invites from a remaining member) and are activated **first**, by an active Ethics member who is
   **not blocked from any case** (activation re-seals every case key to the new key; a member blocked from a case
   cannot re-seal it, and is told `incomplete-rekey`). The activator must not be the one who issued that invite.
2. Only then are outgoing members deactivated (Key holders → Deactivate). The Worker refuses a deactivation that would
   leave a case with no active, unblocked Ethics key holder (`would-orphan-case`) or no active Ethics key at all
   (`last-key-holder`). Deactivating a key also revokes that member's live Audit grants.
3. If every remaining key holder lost their passphrase, use the vault recovery below.

## Vault recovery (Board resolution only)

For lost keys or a whole committee replaced. The vault private key is the 24 words in the envelope.

1. **Board resolution** authorizing the opening of the envelope and naming the Ethics member whose key receives the
   cases. Before naming them, check (step 3, second query) that this person is **not blocked from any case**: recovery
   uses a **new username**, so blocks recorded against the person's old key do not follow them. If the person was blocked
   from a case, name a different member.
2. **Mac Terminal (in ~/Code/CoopSuite/Website/worker)** — the operator issues the invite, because no member with a
   working key may exist to issue one. Use a **new** username (for example `chair2027`), since the old username still
   has an active key and enrollment would be refused:

   ```bash
   node scripts/tipline-bootstrap.mjs <new-username> --member
   ```

   Run the printed `wrangler d1 execute` command, hand the invite link to the member in person, and have them enroll at
   it. They read the fingerprint aloud to the Chair and the Board Secretary. Their key is now **pending**.
3. **Mac Terminal (in ~/Code/CoopSuite/Website/worker, on an up-to-date main)** — export the vault rows and the new
   member's public key (ciphertext and public data only), and list any blocks against the person's old key:

   ```bash
   npx wrangler d1 execute isatucmpc-tipline --remote --json --command "SELECT case_id, wrapped_ck, eph_pub, recipient_fingerprint FROM tip_case_keys WHERE recipient_kind = 'vault'" > vault-rows.json
   npx wrangler d1 execute isatucmpc-tipline --remote --json --command "SELECT b.case_id FROM tip_blocks b JOIN tip_members m ON m.id = b.member_id WHERE lower(m.username) = '<old-username>' AND b.blocked_by_1 IS NOT NULL AND b.blocked_by_2 IS NOT NULL"
   npx wrangler d1 execute isatucmpc-tipline --remote --json --command "SELECT id, pub_key, fingerprint, status FROM tip_members WHERE lower(username) = '<new-username>' AND status = 'pending'"
   ```

   The second query must return no rows (otherwise go back to step 1). Copy `vault-rows.json` to a USB stick. Check the
   printed fingerprint against the one read aloud.
4. Open the envelope before the Chair and the Board Secretary.
5. **Offline laptop — Terminal (in the copied `Website/worker` folder)**: type the 24 words at the hidden prompt.
   Add `--activate` when no member with a working key can activate the new key (the usual case here); the activation
   is logged as `vault-recovery`.

   ```bash
   TIPLINE_VAULT_PUB=<public key from wrangler.toml> node scripts/tipline-vault-recover.mjs /Volumes/<usb>/vault-rows.json <pub_key> "<fingerprint>" > /Volumes/<usb>/recover.sql
   ```

   The script checks the checksum and that the words match `TIPLINE_VAULT_PUB`, then prints one guarded `INSERT` per case
   (skipped for disposed cases and cases the member is blocked from). `recover.sql` holds only keys sealed to the
   member. Clear the terminal; the script writes nothing else.
6. **Mac Terminal (in ~/Code/CoopSuite/Website/worker)** — apply it, then delete both files from the Mac and the USB stick:

   ```bash
   npx wrangler d1 execute isatucmpc-tipline --remote --file /Volumes/<usb>/recover.sql
   ```

7. The member signs in at `/ethics/` with the new username and opens each case. Then, from the viewer: deactivate the
   lost keys (Key holders → Deactivate; the new key now holds every case, so `would-orphan-case` does not apply), and
   invite and activate the other new members (term change above). A member who lost a key enrolls again under a new
   username; if the committee had blocked them from a case, block the new key again before activating it.
8. **Re-seal the envelope** (new signatures across the flap) or, better, **rotate the vault key**: a new ceremony (step 5
   above), the new `TIPLINE_VAULT_PUB` through a PR, `npx wrangler deploy`, post the new vault fingerprint. Cases
   received before the rotation stay sealed to the old vault key, so keep the old envelope (re-sealed) until those cases
   are disposed, and record in the register which vault fingerprint each period used.

## Notes for the Ethics Committee and the owner

- **Email provider logs.** When the committee ticks "notify" on an acknowledgment, Resend delivers one no-content email to
  the reporter's address and keeps a delivery log of that address for its retention period. The public privacy paragraph
  on `/ethics-tipline/` says so; the policy's privacy section should say the same.
- **Backups after disposal.** D1 Time Travel keeps earlier states of the database (including disposed ciphertext, still
  sealed) for its retention window (30 days on the paid plan, 7 on the free plan). Disposal is complete once that window
  has passed; the register should note the date.
- **Follow-up sign-in.** Signing in to the follow-up page and each reply pass Turnstile (the same `TURNSTILE_SECRET` as
  the report form) and the per-IP rate limit. There is no per-code lockout, so nobody can keep a reporter out by failing
  on purpose with their (sequential) reference code; the six-word phrase (about 66 bits) makes guessing infeasible.
- **Cron triggers.** The Worker now has two cron triggers (`0 18 * * *` PMES, `0 0 * * *` tip line). Before the deploy in
  step 6, check the account's cron-trigger limit for its plan (Cloudflare Workers limits page) against the triggers
  already used by all Workers on the account; a deploy over the limit fails.

## Turning it off

Set `TIPLINE_ENABLED = "off"` (PR, merge, `npx wrangler deploy` from `main`): every route answers 404 at once. Then set `TIPLINE_LIVE = false` and `TIPLINE_COMMITTEE_LIVE = false` through a PR.
