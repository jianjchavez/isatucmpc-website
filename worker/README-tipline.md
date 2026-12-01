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

You need an offline laptop with Node 20 or later and a copy of `worker/scripts/tipline-vault-key.mjs`.

**Offline laptop — Terminal (in the folder holding the script)**

```bash
node tipline-vault-key.mjs
```

1. Print the private key line on paper. Seal it in an envelope; the Chair and the Board Secretary sign across the flap. Vault it.
2. Clear the terminal. The script writes nothing to disk.
3. Add the public key to `worker/wrangler.toml` under `[vars]`: `TIPLINE_VAULT_PUB = "<public key>"`. Commit the `wrangler.toml` change on a branch, open a PR and merge it.
4. Write down the vault fingerprint for the posted list (step 9).

## 6. Deploy the Worker (still off) and create the Chair's invite

The bootstrap needs the `TIP_DB` binding (step 2) and the tables (step 3).

**Mac Terminal (in ~/Code/CoopSuite/Website/worker, on an up-to-date main)**

```bash
npx wrangler deploy
node scripts/tipline-bootstrap.mjs <chair-username>
```

The script prints a `wrangler d1 execute ... --remote` command. Run it as printed, in the same terminal and folder.
Print the invite URL on paper and hand it to the Chair in person. It works once and expires in 7 days.

## 7. Worker on, committee pages live

1. In `worker/wrangler.toml` set `TIPLINE_ENABLED = "on"`. Commit the `wrangler.toml` change on a branch, open a PR and merge it.

   **Mac Terminal (in ~/Code/CoopSuite/Website/worker, on an up-to-date main)**

   ```bash
   npx wrangler deploy
   ```

2. Set `TIPLINE_COMMITTEE_LIVE = true` in `src/data/tipline.ts` (leave `TIPLINE_LIVE = false`). Open a PR, merge it and wait for the Pages deploy to finish.

The Worker refuses every report (`503 no-recipients`) until at least one Ethics key is active. It never seals a report to the vault alone.

## 8. Enrol the committee

1. The Chair opens the invite at `/ethics/enroll/#...` and enrols. The first Chair key is active at once. Then the Chair signs in at `/ethics/`.
2. The Chair invites each Ethics and Audit Committee member (Key holders → Invite) and hands each link over in person.
3. Each member enrols and reads the fingerprint aloud. The Chair (or another active Ethics member) ticks the confirmation and activates the key.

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

## Turning it off

Set `TIPLINE_ENABLED = "off"` (PR, merge, `npx wrangler deploy` from `main`): every route answers 404 at once. Then set `TIPLINE_LIVE = false` and `TIPLINE_COMMITTEE_LIVE = false` through a PR.
