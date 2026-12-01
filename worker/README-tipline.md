# Ethics tip line — switch-on runbook

Owner-run, once, in order. Spec: `docs/superpowers/specs/2026-12-01-tipline-design.md` (section 12).
Until step 9 every `/api/tipline/*` route answers 404 and the site pages show "coming soon" / "not yet open".

Never paste a secret on a command line: `wrangler secret put` prompts for it.

## 1. Create the database and the bucket

**Mac Terminal (in ~/Code/CoopSuite/Website/worker)**

```bash
npx wrangler d1 create isatucmpc-tipline
npx wrangler r2 bucket create isatucmpc-tipline-files
```

Copy the `database_id` the first command prints.

## 2. Add the bindings to `worker/wrangler.toml`

Edit the file (below the existing `PMES_DB` block):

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

Keep `TIPLINE_ENABLED = "off"` for now.

## 3. Apply the migrations

**Mac Terminal (in ~/Code/CoopSuite/Website/worker)**

```bash
npx wrangler d1 migrations apply isatucmpc-tipline --remote
```

## 4. Set the secrets (each one prompts)

**Mac Terminal (in ~/Code/CoopSuite/Website/worker)**

```bash
npx wrangler secret put TIPLINE_SESSION_SECRET      # random, at least 32 characters (e.g. openssl rand -base64 48)
npx wrangler secret put TIPLINE_FAKE_SALT_SECRET    # random, at least 32 characters
npx wrangler secret put TIPLINE_RECIPIENT_ALERT_TO  # the Board Chair's email address
```

## 5. Vault key ceremony (Ethics Committee Chair + Board Secretary, at the coop)

On an offline laptop with Node 20 or later and a copy of `worker/scripts/tipline-vault-key.mjs`:

**Offline laptop — Terminal (in the folder holding the script)**

```bash
node tipline-vault-key.mjs
```

1. Print the private key line on paper. Seal it in an envelope; the Chair and the Board Secretary sign across the flap. Vault it.
2. Clear the terminal; the script writes nothing to disk.
3. Put the public key in `worker/wrangler.toml` under `[vars]`: `TIPLINE_VAULT_PUB = "<public key>"`.
4. Write down the vault fingerprint for the posted list (step 8).

## 6. Deploy the Worker (still off), then create the Chair's invite

The bootstrap needs the `TIP_DB` binding from step 2 and the tables from step 3.

**Mac Terminal (in ~/Code/CoopSuite/Website/worker)**

```bash
npx wrangler deploy
node scripts/tipline-bootstrap.mjs <chair-username>
```

The script prints a `wrangler d1 execute ... --remote` command: run it as printed (same terminal, same folder).
Print the invite URL on paper and hand it to the Chair in person. It works once, for 7 days.

## 7. Turn the Worker on and enrol the committee

1. In `worker/wrangler.toml` set `TIPLINE_ENABLED = "on"`.

   **Mac Terminal (in ~/Code/CoopSuite/Website/worker)**

   ```bash
   npx wrangler deploy
   ```

2. Site: set `TIPLINE_LIVE = true` in `src/data/tipline.ts`; open a PR, merge it, and let the Pages deploy finish.
   One switch opens both the committee pages and the public form, so do not announce the link until step 8:
   until the members are active, a report is sealed only to the keys active at that moment and the vault.
3. The Chair opens the invite at `/ethics/enroll/#...`, enrols (the first Chair key is active at once) and signs in at `/ethics/`.
4. The Chair invites each Ethics and Audit Committee member (Key holders → Invite). Each member enrols; the Chair (or another active Ethics member) hears the fingerprint read aloud, ticks the confirmation and activates the key.

## 8. Post the fingerprints

Post the list (role + fingerprint of every active Ethics key, plus the vault fingerprint) at the Coop Building and the ventures. It must match `/ethics-tipline/`.

## 9. Verify

**Mac Terminal (any folder)**

```bash
curl -sI https://isatucmpc.coop/ethics-tipline/ | grep -i content-security-policy   # two policies; the second has no cloudflareinsights
curl -sI https://isatucmpc.coop/ethics/ | grep -iE 'cache-control|x-robots-tag'      # no-store, noindex
curl -s https://isatucmpc-forms.jianjchavez.workers.dev/api/tipline/recipients       # JSON list: each member key and the vault key
```

Check the viewer footer: the deployed commit equals the merged commit on `main`.

## 10. End-to-end test report (committee, on production)

1. Send a test report through `/ethics-tipline/` with "TEST" in "What happened" and one small photo.
2. Follow up with the code and phrase; send one reply.
3. In the viewer: open, acknowledge, reply, add a note, print the closing report (check the watermark), set status "closed".
4. Disposal needs two members and is allowed only five years after closing, so the test case cannot be disposed now. Leave it closed and record it in the register as a test report.

## Turning it off

Set `TIPLINE_ENABLED = "off"` and deploy the Worker (every route 404s at once), then set `TIPLINE_LIVE = false` through a PR.
