# ISATUCMPC Website — Architecture & Technical Specification

> **⚠️ Keep this current.** This document is the single source of truth for the
> site's architecture. Whenever you change the stack, hosting, build/deploy,
> site structure, components/data, integrations, or security configuration,
> **update the relevant section here in the same change** (see `CLAUDE.md`).
> Last verified against the codebase: 2026-12-13.

---

## 1. Identity & purpose

- **Organization:** Iloilo Science and Technology University (ISAT U) and Community Multi-Purpose Cooperative — **ISATUCMPC**. Founded 1964. CDA Reg. No. `9520-06008210`.
- **Type:** Static marketing/informational website + a serverless backend for form submissions.
- **Live URLs:** `https://isatucmpc.coop` and `https://www.isatucmpc.coop` (primary). `https://isatucmpc.pages.dev` (Cloudflare Pages origin, also live).
- **Repository:** `github.com/jianjchavez/isatucmpc-website`. Local: `~/Code/CoopSuite/Website` — a **standalone git repo** nested under, but **excluded from**, the CoopSuite pnpm workspace.

## 2. Hosting & infrastructure

| Layer | Service / detail |
|---|---|
| Site hosting | Cloudflare Pages (project `isatucmpc`, proxied) |
| DNS | Cloudflare (nameservers `darwin`/`luciana.ns.cloudflare.com`) |
| Registrar | Gandi |
| Form backend | Cloudflare Worker `isatucmpc-forms` (`isatucmpc-forms.jianjchavez.workers.dev`) |
| Email delivery | Resend (region Tokyo `ap-northeast-1`; sender `noreply@isatucmpc.coop`) |
| Bot protection | Cloudflare Turnstile (Managed mode) |
| Inbound mail | Gandi MX (`spool.mail.gandi.net` / `fb.mail.gandi.net`) |
| TLS | Cloudflare-managed (Google Trust Services certificates) |
| Cloudflare account | personal (`jianjchavez@gmail.com`, acct ID `2ef7540f84fa35081c572c223734e8db`); coop Gmail is a Super Admin member |

DNS cutover (Gandi → Cloudflare) completed 2026-06-02 — see `docs/T27-DNS-CUTOVER.md`.

## 3. Frontend stack

- **Framework:** Astro **7.3.3** (static output) + MDX (`@astrojs/mdx` **8.0.0**)
- **Styling:** Tailwind CSS **4.3** via `@tailwindcss/vite` — CSS-first `@theme` config in `src/styles/global.css` (no `tailwind.config.js`)
- **Fonts:** Montserrat (display) + Open Sans (body), self-hosted via `@fontsource`
- **Icons:** `lucide-astro`
- **Map:** Leaflet 1.9.4 (contact page; tiles from OpenStreetMap, CSS/markers from unpkg)
- **PDF generation:** `pdf-lib` (client-side filling of the applicant's copy; the Worker also uses it for the office copy)
- **QR codes:** `qrcode` 1.5.4 (build-time, vector website QR on PMES print documents; `@types/qrcode` dev)
- **SEO/feeds:** `astro-seo`, `@astrojs/sitemap`, `@astrojs/rss`
- **Path alias:** `~` → `src/` (configured in `astro.config.mjs`)
- **`astro.config.mjs`:** `site: 'https://isatucmpc.coop'`; sitemap filters out `/404`, `/pmes/*` (all PMES pages are `noindex`), `/ethics/*` and `/ethics-tipline/follow-up/` (`noindex`); `vite.define` sets `import.meta.env.PUBLIC_COMMIT` (first 8 characters of `CF_PAGES_COMMIT_SHA`, else `GITHUB_SHA` from the deploy workflow, else `dev`) for the committee viewer footer; `inlineStylesheets: 'auto'`; `compressHTML: true` preserves pre-Astro-7 whitespace.

## 4. Forms + PMES backend (Cloudflare Worker)

- **Location:** `worker/` (own `package.json` + `wrangler.toml` + `migrations/` + `scripts/` + tests)
- **Runtime:** Cloudflare Worker `isatucmpc-forms`, **Hono** router, TypeScript. One Worker, three route groups (forms, PMES, ethics tip line).
- **Forms endpoint:** `POST /api/submit` with `hono/cors` middleware (CORS preflight handled — see lessons in commit history)
- **PMES route group `/api/pmes/*`** (spec `docs/superpowers/specs/2026-10-21-pmes-quiz-design.md` §5; same CORS allowlist; errors are `{ error: "<kebab-code>" }`):
  - attendee `POST start` (Turnstile + rate limit; validates the session code and attempt count, draws 20 questions server-side, returns them **without** answers) and `POST submit` (scores server-side; issues the certificate on a pass; sends the result emails)
  - `GET certificate?no=&key=` (full record, needs the per-certificate key) and `GET verify?no=` (public subset, no contact details)
  - admin `POST admin/login` → `{ presenter: { id, displayName }, token, expiresAt }`, `GET|POST admin/sessions`, `POST admin/sessions/:id/close`, `POST admin/sessions/:id/override`, `POST admin/sessions/:id/resend-email`, `GET admin/sessions/:id/roster` and `roster.csv` — presenter session = HMAC-signed bearer token (12 h) returned by login, sent as `Authorization: Bearer`; stored by the page in sessionStorage; no cookies, so it works in Safari and private windows (HMAC-SHA256 with `PMES_SESSION_SECRET`; logout is client-side; CSRF is blocked by the Origin allowlist on every POST)
  - modules in `worker/src/pmes/`: `bank.ts` (imports `src/data/pmes-questions.json` from the site, filtered by status), `draw.ts`, `score.ts`, `sessions.ts` (code `PMES-XXXX`, valid on its Asia/Manila day; a standing online session stores `session_date` as `YYYY-MM` and is valid for that whole Manila month, only while `PMES_SELF_PACED = "on"`; at most one per month, migration `0003`), `auth.ts` (PBKDF2-SHA256 passwords, session-token signing, `requirePresenter` middleware), `certificates.ts` (`PMES-YYYY-NNNN` from `pmes_counters`), `email.ts`, `env.ts`
- **Membership office packet (`worker/src/membership/`):** for a membership submission the Worker re-checks the share subscription (`shares` ≥ 500 whole, `years` 2 to 3; owner ruling 2026-12-13; else `400 invalid-subscription`, before Turnstile), then fills `office-packet.pdf` (Data Privacy Consent, Depositor's Information Sheet + Savings Terms, Signature Card) from the form's `applicant` JSON with `pdf-lib` and attaches it to the coop notification email (the applicant's acknowledgement has no attachment). The template is bundled as a Data module (`[[rules]] type = "Data"` for `**/*.pdf`; typed in `worker/src/pdf.d.ts`); field positions in `office-fields.json`. If the details cannot be read the email still goes out with a note to print blank forms. For a Regular applicant who is an ISAT U employee it appends a fourth page, the **Authority to Deduct from Salary** (`authority-to-deduct.pdf`, fields in `authority-fields.json`): page 0 of the template carries the PHP 200 Welfare Fund line (ages 18-55), page 1 leaves it off; the monthly capital share is the unpaid subscription after the 50 shares paid at the office, over `years × 12` months (`deduction.ts`). The application record also carries `employeeNumber`, `office` and `pmesMode` (`online` | `in-person` | `''`; optional, so forms cached before 2026-11-16 still parse); the acknowledgement points online applicants to `/pmes/` only while `PMES_SELF_PACED` is on. **Application form copy (`application-pdf.ts`, 2026-12-11):** for a parsed application record the coop email also carries, as its first attachment, the same 2-page application + Subscription Agreement the applicant downloads, filled by the shared `src/lib/pdf-fill.ts` (`fillApplicationPdf` takes a template loader: the browser fetches `/forms/*.pdf`, the Worker passes bundled copies of `public/forms/{Regular,Associate}_Application_Form.pdf` and `Subscription_Agreement.pdf`). The photo is not drawn on the coop copy, so its 2 × 2 box is empty; **applicant photo to MemberFolio (2026-12-13, switch off):** only when `APPLICATION_PHOTO_UPLOAD = "on"` (Worker var) and `WEBSITE_APP_PULL` is on does the Worker keep the form's `photo` (base64 JPEG, 200 KB or less, FF D8 FF; anything else is dropped, never the application) as `photoJpegBase64` inside the stored `application_payloads` JSON, so the MemberFolio acknowledgement and the 89-day purge delete it with the application; beneficiary age is computed from the birth date. A failure only adds a note; legacy nine-field forms get no form copy. `wrangler.toml` `[alias] pdf-lib` keeps a single pdf-lib in the bundle. A passing **applicant** (not a member) gets an office-visit checklist in the result email and, when both Telegram secrets are set, a send-only alert (first name + APP no.) goes to the staff group (`worker/src/telegram.ts`).
- **Shared:** `worker/src/resend.ts` (`resend()` + `escapeHtml()`; messages may carry base64 `attachments`) and `worker/src/turnstile.ts` (`verifyTurnstile()`), both extracted from `index.ts` and used by both route groups
- **Config (`worker/wrangler.toml`):** `compatibility_date 2026-05-27`; vars `SITE_ORIGIN` (comma-separated allowlist: `https://isatucmpc.coop,https://isatucmpc.pages.dev`), `TO_EMAIL=isatucmpc1964@gmail.com`, `PMES_DRAW_STATUS` (`approved`; `draft` for rehearsals), `PMES_PASS_MARK=16`, `PMES_QUIZ_SIZE=20`, `PMES_MAX_ATTEMPTS=3`, `PMES_SELF_PACED=off` (`on` = monthly online session + public `GET /api/pmes/online-session`; off answers 404 like an unknown route), `SITE_URL=https://isatucmpc.coop`
- **Bindings:** D1 `PMES_DB` → database `isatucmpc-pmes` (`migrations_dir = "migrations"`, schema `migrations/0001_pmes.sql`: `pmes_presenters`, `pmes_sessions`, `pmes_attempts`, `pmes_certificates`, `pmes_counters`, `pmes_overrides`); rate limit `PMES_RL` (10/min per IP + identity) and `PMES_RL_IP` (60/min per IP) and `PUBLIC_RL` (30/min per IP: `/api/submit`, PMES online-session/answer/resume and the public tip line routes) (`[[ratelimits]]`, 10 per IP per 60 s window — the binding only offers 10 s / 60 s periods, so the spec's 10-per-10-minutes budget is backed by the attempt limit)
- **Secrets (via `wrangler secret put`):** `RESEND_API_KEY`, `TURNSTILE_SECRET`, `PMES_SESSION_SECRET`; optional `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` (staff alert on an applicant's PMES pass; unset = no alert)
- **Presenter seeding:** `worker/scripts/seed-presenter.mjs "<Full Name>"` prompts for a password (hidden) and prints the `wrangler d1 execute` line; no self-registration. Owner-run deploy steps: `worker/README-pmes.md`.
- **Tests:** Vitest + `@cloudflare/vitest-pool-workers` (`worker/vitest.config.ts` reads `migrations/` via `readD1Migrations`; `tests/setup.ts` applies them to an isolated `PMES_DB` per test file; `tests/env.d.ts` types `cloudflare:test` env through `Cloudflare.Env`). Covers CORS preflight, codes and Manila-day validity, draw composition, scoring, certificate numbering, auth, emails.
- **Ethics tip line sub-app `/api/tipline/*`** (`worker/src/tipline/`, mounted from `routes.ts`; spec `docs/superpowers/specs/2026-12-01-tipline-design.md` §7): public `GET recipients`, `POST reports` (sealed report + wrapped keys + reporter key, Turnstile without `remoteip`), `PUT reports/:caseId/files/:slot` (ciphertext body, `x-upload-token` + `x-iv`), `POST follow-up/salts`, `POST follow-up` and `POST follow-up/messages` (both with Turnstile without `remoteip`; no per-code lockout); committee `auth/*`, `invites`, `members/*`, `cases/*`, `stats`. **Every route answers 404 unless `TIPLINE_ENABLED = "on"` and both bindings exist.** The server stores only ciphertext and never logs a body, header or IP. Public routes rate-limit through `PUBLIC_RL` keyed by IP (`tip:`/`tipfu:` prefixes); the IP is used for the limit only and never stored. `GET recipients` returns `{ fingerprint, pub, role, kind: 'member' | 'vault' }` per key. `GET cases/:id` takes an optional `purpose` that the server only honors when true (`after-action`: the member's latest event on the case is their own state-changing action under 60 s old; `activation`: an active Ethics caller while a key is pending; otherwise null, a counted open), stored as the open event's detail, and also returns `blocks` (`memberId`, `blockedBy1`, `blockedBy2`, `effective`) and live `grants`; `GET members` returns `replacesMemberId` (activation leaves out cases the replaced key is blocked from). Switch-on runbook: `worker/README-tipline.md`.
  - **Switch-on only (not in `wrangler.toml` until rollout):** D1 `TIP_DB` → `isatucmpc-tipline` (`migrations-tipline/`), R2 `TIP_FILES` → `isatucmpc-tipline-files`; secrets `TIPLINE_SESSION_SECRET` and `TIPLINE_FAKE_SALT_SECRET` (each at least 32 characters, else `503 not-configured`), optional `TIPLINE_RECIPIENT_ALERT_TO`; var `TIPLINE_VAULT_PUB` (public key from `scripts/tipline-vault-key.mjs`). Vars now: `TIPLINE_ENABLED = "off"`, `TIPLINE_RETENTION_YEARS = "5"`. Tests get the bindings from `worker/vitest.config.ts` (miniflare).
  - **Crons (`[triggers]`):** `0 18 * * *` (02:00 Manila, PMES retention) and `0 0 * * *` (08:00 Manila, tip line deadline reminders and disposal sweep of leftover R2 objects, each case in its own try/catch; a no-op while off); `scheduled()` dispatches by `controller.cron`.
  - **Key rules:** two-person rule (the member who issued an invite, `tip_invites.issued_by` → `tip_members.invited_by`, never activates its key; bootstrap invites have no issuer); deactivation refuses `last-key-holder` and `would-orphan-case` (a case left with no active, unblocked Ethics key holder) inside the guarded UPDATE and revokes the member's live grants; intake writes the case only if the submitted member keys still equal the active Ethics keys (inside the batch, else `400 recipients-stale`).
  - **Offline ceremony scripts (`worker/scripts/`, Node ≥ 20, no dependencies, write nothing):** `tipline-vault-key.mjs` (vault key pair; private scalar as 24 BIP-39 words with checksum, word list read from `src/data/tipline-words.ts` and hash-checked), `tipline-vault-recover.mjs` (Board-authorized recovery: words at a hidden prompt + exported vault rows → `tip_case_keys` INSERT SQL re-sealed to a member key, optional activation), `tipline-bootstrap.mjs` (the Chair's auto-activating invite and, with `--member`, the second Ethics member's). Runbook: `worker/README-tipline.md`.
  - **Three switches:** `TIPLINE_ENABLED` (Worker), `TIPLINE_COMMITTEE_LIVE` in `src/data/tipline.ts` (`/ethics/` and `/ethics/enroll/`; false = "Not yet open", no viewer code) and `TIPLINE_LIVE` (public pages; false = the other channels and "Online form coming soon", no form and no sealing script). Order: Worker on, committee pages, enrollment and activation, fingerprints posted, then `TIPLINE_LIVE` (runbook `worker/README-tipline.md`). `POST reports` and `POST cases/offline` answer `503 no-recipients` while no Ethics key is active (never sealed to the vault alone).
- **Flow (forms):** browser → `public/forms.js` (JSON `POST`) → Turnstile verification → Resend send → notification email to coop (membership: + application form PDF + office packet PDF) **+** auto-acknowledgement to submitter
- **Flow (PMES):** `/pmes/` page → `start` → quiz → `submit` → result on page + result email to the attendee and a copy (with contact details and attempt number, `reply_to` the attendee) to `TO_EMAIL`; a pass gets a certificate link `/pmes/certificate/?no=&key=`

## 5. Repository, tooling & build

- **Node:** `>=22.19` (the resolved Undici 8 dependency requires this; CI runs Node **24**). **pnpm 11.0.4** (`packageManager`). Security overrides live in `pnpm-workspace.yaml`, which includes only the site root; `worker/` retains its separate lockfile.
- **Build output:** **21** generated HTML pages + the RSS feed → `dist/` (**22** HTML files including the copied public how-to page).
- **Scripts:** `dev`, `build`, `preview`, `check` (astro check), `test` (vitest), `lint` (eslint), `format` (prettier), `a11y` (pa11y-ci).
- **Quality gates:** `astro check` (target 0 errors / 0 warnings), ESLint 10 + `eslint-plugin-astro`, Prettier, pa11y-ci accessibility (`.pa11yci.json`).
- **Whitespace regression:** `tests/astro-config.test.ts` validates the actual Astro config and requires `compressHTML: true`; it runs without build artifacts and cannot skip when `dist/` is absent.
- ⚠️ **pnpm v11 gotcha:** root installs use `pnpm install --frozen-lockfile --ignore-scripts`; invoke binaries via `./node_modules/.bin/` (astro, wrangler) because pnpm's strict-build policy otherwise silently exits. See `[[reference_pnpm_v11_ci_workaround]]`.
  Keep workspace loading enabled: `pnpm-workspace.yaml` isolates the site and supplies its security overrides.
  The independently locked Worker uses `cd worker && pnpm install --ignore-workspace --frozen-lockfile --ignore-scripts`.

## 6. Site structure (pages)

```
/                  src/pages/index.astro          Home: hero, trust strip (+ .coop badge), services snapshot
/about             src/pages/about.astro          History, vision/mission, 9 goals, 7 ICA principles, BOD, affiliations
/services          src/pages/services.astro       Service catalog (10 services)
/membership        src/pages/membership.astro     Eligibility check + Regular/Associate application forms
/contact           src/pages/contact.astro        Contact form + Leaflet map
/privacy           src/pages/privacy.astro        RA 10173 privacy notice (DPO contact, form data flows, member rights)
/news/             src/pages/news/index.astro     News listing
/news/[...slug]    src/pages/news/[...slug].astro  MDX article pages
/news/rss.xml      src/pages/news/rss.xml.ts       RSS feed
/404               src/pages/404.astro
/pmes/             src/pages/pmes/index.astro             PMES quiz: identity form, session code, 20 questions, result (noindex)
/pmes/certificate/ src/pages/pmes/certificate.astro       Certificate of Completion by ?no=&key=, A4 print, Tier 0 letterhead (noindex)
/pmes/verify/      src/pages/pmes/verify.astro            Public certificate check by ?no= (noindex)
/pmes/admin/       src/pages/pmes/admin/index.astro       Presenter sign-in, sessions, create, roster, override, close, CSV (noindex)
/pmes/admin/results-sheet/  src/pages/pmes/admin/results-sheet.astro  Session Results Sheet, A4 print, Tier 1 letterhead (noindex)
/pmes/admin/walk-in/        src/pages/pmes/admin/walk-in.astro        Walk-in attendance (noindex)
/ethics-tipline/            src/pages/ethics-tipline/index.astro      Ethics tip line: notice, other channels, sealed report form (form only when TIPLINE_LIVE)
/ethics-tipline/follow-up/  src/pages/ethics-tipline/follow-up.astro  Reporter follow-up by code + phrase: status, thread, sealed reply (noindex)
/ethics/                    src/pages/ethics/index.astro              Committee viewer: sign-in, key unlock, cases, actions, print, key holders, offline entry, figures (noindex, viewer only when TIPLINE_COMMITTEE_LIVE)
/ethics/enroll/             src/pages/ethics/enroll.astro             Committee key enrollment by invite link #token (noindex, form only when TIPLINE_COMMITTEE_LIVE)
```

The two `/ethics-tipline/` pages are linked from the footer and `/contact` ("Report a concern (Ethics Committee)"). They load no Cloudflare Web Analytics (blocked by their own CSP, §10). The committee pages `/ethics/` and `/ethics/enroll/` use `EthicsShell.astro` (no site header, menu or member modal; `BaseLayout thirdParty={false}` drops Turnstile and `/forms.js`), are `noindex`, excluded from the sitemap and sent with `no-store` (§10). The switch-on runbook is `worker/README-tipline.md`.

The six `/pmes/` pages are static shells; all data comes from the Worker (`/api/pmes/*`). They are `noindex` and excluded from the sitemap.

**Public assets (non-page):** `public/memberfolio-howto.html` — embedded how-to slide deck (13 slides) served as a static asset and loaded inside the `MemberLoginModal` iframe. It is not a routed page; the modal is mounted globally in `PageLayout.astro`.

## 7. Components, layouts & data

- **Layouts:** `BaseLayout.astro` (head, SEO tags, Turnstile explicit-render loader and `/forms.js`, both left out with `thirdParty={false}`), `PageLayout.astro`.
- **Components (`src/components/`):** Header, Footer, Button, Eyebrow, GradientOrb, ServiceCard, BenefitCard, BodCard, NewsCard, Timeline, HistoryNarrative, MembershipProcess, MembershipForm, ContactForm, ContactMap, EligibilityCheck, FaqAccordion, CoopMarque (+ `eligibility-logic.ts`), `MemberLoginModal.astro` (global MemberFolio access pop-up — gateway link + how-to iframe — mounted in `PageLayout.astro`; interaction logic in `memberfolio-modal-logic.ts`).
- **PMES components:** `PmesLetterhead.astro` (`tier="full"` Tier 0 with seal for the certificate, `tier="lean"` Tier 1 for the results sheet; org name only from `~/lib/letterhead`), `PmesDocFooter.astro` (website QR 12 mm bottom-right, verify URL, signature validity line), `pmes-qr.ts` (build-time navy vector QR via `qrcode`), `pmes-logic.ts` (API shapes, answer state, timer, progress, error messages; tested in `tests/pmes-logic.test.ts`), `PmesOnline.astro` + `pmes-online.ts` (self-paced video modules on `/pmes/`, rendered only when `PMES_SELF_PACED` in `src/data/pmes-online.ts` is true; YouTube or direct-file URLs; the month's code is fetched only after the last module, a nudge rather than a control; tested in `tests/pmes-online.test.ts`), `pmes-admin-logic.ts` (roster totals, CSV, Manila date helpers; tested in `tests/pmes-admin-logic.test.ts`).
- **Ethics tip line components:** `TiplineReportForm.astro` and `TiplineFollowUp.astro` (rendered only when `TIPLINE_LIVE`; all sealing happens in the browser with `src/lib/tipline-crypto.ts`), `tipline-client.ts` (file type check by magic bytes, images re-encoded through `<canvas>` as JPEG 0.9 to drop EXIF, sealed uploads, save-as-text), `tipline-report-logic.ts` (pure: `validateReport` and `validateReply` (UTF-8 size of the sealed text under the Worker's 256 KB cap, 5 files / 10 MB), `fileTypeOk`, `buildReportJson`, `reportOutcome` (a `recipients-stale` answer reloads the key list and stops; the reporter checks it and sends again), status labels, follow-up errors; tested in `tests/tipline-report-logic.test.ts`). The reference code and phrase are shown once, cleared on `pagehide`, and never written to storage or the URL. Every tip line form is `method="dialog"` with its submit disabled until the script attaches (no native submit fallback); the follow-up phrase field is CSS-masked text, not a password field. The follow-up sign-in and reply forms each render a Turnstile widget (the report form's sitekey, loaded by `BaseLayout`), send its token, and reset it after every attempt; after a reply the thread is updated from what was sent (no re-fetch, which would need another token).
- **Committee viewer components (`/ethics/*`, rendered only when `TIPLINE_COMMITTEE_LIVE`):** `EthicsShell.astro` (frame + footer with the deployed commit), `EthicsViewer.astro` (markup, Tier 1 lean print letterhead via `PmesLetterhead`, print CSS with a `position: fixed` diagonal watermark repeated on every page), `EthicsEnroll.astro`. Client code by concern: `tipline-viewer-session.ts` (bearer token, member, non-extractable private `CryptoKey`, member directory and blob URLs, all in module memory only; `api()` wrapper), `tipline-viewer-keys.ts` (unlock the passphrase-wrapped key, `openCaseKey` checks each case key really opens and otherwise shows "This case's key could not be opened with your key — ask another member to re-share it", `rekeyForTarget`), `tipline-viewer-case.ts` (case list with flags and open/print counts; case view: decrypted report, attachments (images and PDFs inline from revoked-on-navigation blob URLs, other types saved with the out-of-log warning), thread, notes, step-asides, blocks, grants, opening log; actions per role; print = `POST /print` then the watermarked closing report), `tipline-viewer-admin.ts` (key holders: invite, activate after the fingerprint is confirmed aloud, re-sealing every case key except cases the target or the key it replaces is blocked from; deactivate; offline entry sealed like the public form; quarterly figures, printable), `tipline-viewer-print.ts`, `tipline-viewer-dom.ts` (textContent-only DOM helpers), `tipline-viewer-enroll.ts` (invite token read from the fragment and removed with `history.replaceState`; key pair made in the browser, passphrase of at least five words, five-word suggestion from `WORDS`), `tipline-viewer-app.ts` (wiring; the 15-minute idle lock starts at sign-in; Lock and idle wipe and reload; `pagehide` wipes token, key, open case, blob URLs and one-time outputs; a page restored from the back-forward cache reloads; failed actions show in the error box and a 401 locks; tip line and viewer forms are `autocomplete="off"` except the committee sign-in), `tipline-viewer-logic.ts` (pure: `watermarkText`, `idleLock`, `deadlineFlagsLabel`, `rekeyCaseIds`/`blockEffective` (mirrors the Worker's block rule), `quarterRange`, `contactEmail`, labels; tested in `tests/tipline-viewer-logic.test.ts`, which also guards the viewer files and built JS against browser storage). The key passphrase is normalized like the reporter phrase. Every case fetch is logged: reloads after the member's own action use `?purpose=after-action` (logged, not counted in the list's open count) and activation re-sealing uses `?purpose=activation`.
- **Co-operative Marque (`CoopMarque.astro` + `public/coop-marque/`):** the official ICA Co-operative Marque, used as an *alignment device* per the ICA marque guidelines (no dependency added; PNG masters served statically). `CoopMarque.astro` is the **single compliant chokepoint** — it picks the correct unaltered master file by `variant` (marque / slogan / message) and `color`, prevents distortion (`object-contain`, derived height), reserves the exclusion-zone clear space, and emits alt text. Placed in the footer (white slogan lockup on navy), home trust strip + About affiliations (orange marque on light), and a light identity band after the About principles section (black key-message 1, "People together are stronger"). Light-bg colour = orange/black; dark/navy = white/reversed. (Note: the ICA `English_key_messages` zip ships a mislabeled `coop_white_message1_en.png` — it is actually the spring-green artwork, not white — so message 1 is used in black on a light background. Messages 2–7 white masters are correct.) **Never** recolor, stretch, box, or use plum. Design spec: `docs/superpowers/specs/2026-06-08-coop-marque-website-design.md`.
- **Data (`src/data/`, typed TS):** `services` (10), `benefits`, `board`, `faq`, `goals` (9), `principles` (7), `stats`, `timeline`. `stats` and `timeline` auto-compute from the 1964 founding year.
- **PMES question bank (`src/data/pmes-questions.json`):** 10 sections, 63 questions, each with four options, the correct index, the deck slide and a `status` (`draft` → `approved` by the committee). The Worker bundles this same file (`worker/src/pmes/bank.ts`); `tests/pmes-questions.test.ts` enforces ≥4 questions per section. Correct answers never ship to the browser: the site build does not render them, and the Worker strips them before returning a draw.
- **Applicant photo switch (`src/data/membership-photo.ts`):** `APPLICATION_PHOTO_UPLOAD` (false). The form offers **Take photo** (`capture="user"`) and **Upload a photo** (plain file picker); both go through the same 288 × 288 crop. False: the photo stays in the browser and the help text says so. True: the photo is sent as `photo` with the submission and the help text says it goes to the coop as the member photo. Turn on together with the Worker's `APPLICATION_PHOTO_UPLOAD = "on"`, after the DPO approves the privacy wording.
- **Tip line data (`src/data/tipline.ts`):** `TIPLINE_LIVE` (false), `TIPLINE_COMMITTEE_LIVE` (false), `TIPLINE_API`, `CATEGORIES` (Annex B) and `RELATIONSHIPS` (Annex A); the lists mirror `worker/src/tipline/lists.ts` and a root test keeps them equal. `tipline-words.ts` is the 2,048-word phrase list.
- **Content collection:** `src/content/news/` (MDX articles).
- **Lib (`src/lib/`):** `brand.ts` (color/font tokens), `pdf-fill.ts` (PDF coordinate maps for Regular + Associate forms; places the optional applicant photo, center-cropped in the browser (uploaded only while `APPLICATION_PHOTO_UPLOAD` is on), in the 2 × 2 ID picture box (`PHOTO_BOX`); appends the filled Subscription Agreement from `subscription-fields.json`), `subscription.ts` (PHP 50 par, 500-share minimum, amounts in words), `seo.ts` (schema.org Organization + LocalBusiness builders), `tipline-crypto.ts` (WebCrypto only: ECDH P-256 + HKDF wrap of a per-case AES-256-GCM key, PBKDF2 600,000 phrase/passphrase keys, `sealBytes` for raw file ciphertext), `letterhead.ts` (organization identity strings copied from the `isatucmpc-letterhead` skill — two-line uppercase name, address, CDA/CIN/TIN, signature captions; never retype the name; the site Header shows the two-line name and CDA Reg. No. from here, with the desktop nav from `xl` up).

## 8. Design system

- **Colors:** navy `#010066`, orange `#FE9900`, gold `#FFC001`, red `#FF3F00`, blue `#0102FD`, green `#23CD63`; ink `#111827`, slate `#6B7280`, rule `#E8E8E8`, background `#F5F5F5`.
- **Brand gradient:** navy → orange → gold (3px `.brand-rule`).
- **Typography:** Montserrat headings (weights 800/700/600), Open Sans body; tight heading letter-spacing.
- **Accessibility:** orange `focus-visible` outline, semantic headings, pa11y CI.
- Tokens are defined twice for parity: Tailwind `@theme` (utilities) and `:root` CSS vars (raw use). Keep both in sync with `src/lib/brand.ts`.

## 9. Key features

- **Membership applications:** client-side eligibility check (`EligibilityCheck` + `eligibility-logic.ts`). On submit the applicant downloads a 2-page PDF filled in the browser: the **Regular** or **Associate** application + the Membership Subscription Agreement (shares ≥ 500 at PHP 50 paid over 2 to 3 years, at least 50 paid with the application; ISAT U regular applicants also see their monthly salary deduction, and a PMES online/in-person choice appears only while `PMES_SELF_PACED` is on). The coop email carries the same 2-page form (without the photo) plus the 3-page office copy, both built by the Worker (§4). All templates use the Tier 0 letterhead and are generated by `scripts/forms/build.py` (Chrome + PyMuPDF via `uv`) from the HTML sources in `scripts/forms/` and the untouched originals in `scripts/forms/originals/`; it writes `public/forms/*.pdf` (incl. the blank `Office_Packet.pdf` for walk-ins and as the email fallback), `src/lib/subscription-fields.json`, `worker/src/membership/office-packet.pdf` and `office-fields.json`, `worker/src/membership/authority-to-deduct.pdf` and `authority-fields.json`, and the blank `public/forms/Authority_to_Deduct.pdf`. ⚠️ `office-fields.json` carries a hand-added `applicationNo` entry that the script does not produce: restore it (`git checkout`) after a rebuild. Re-run it after editing any form source.
- **Forms email pipeline:** Turnstile (explicit-render, with `localhost` test-key fallback) → Worker → Resend; dual email (notification + auto-ack).
- **PMES certification quiz (`/pmes/*` + Worker `/api/pmes/*` + D1):** after the Pre-Membership Education Seminar an attendee enters identity (application or member number, name, mobile, email, consent), the presenter's session code (`PMES-XXXX`, valid only on its Asia/Manila date or until closed) and Turnstile, then answers 20 questions (2 per section, drawn and shuffled server-side, 20-minute timer by default). Pass mark 16/20; 3 attempts per identity per session, plus 3 more per presenter override with a reason. A pass issues certificate `PMES-YYYY-NNNN` (atomic counter per year) with a per-certificate key for the print page; `/pmes/verify/?no=` is the public check with no contact details. Results go to the page and by email to the attendee and the coop inbox. Presenters sign in by full name + password (PBKDF2, HMAC bearer token) at `/pmes/admin/`, run sessions and print the Session Results Sheet. Spec: `docs/superpowers/specs/2026-10-21-pmes-quiz-design.md`.
- **News/blog:** MDX content collection + RSS feed.
- **SEO:** Organization + LocalBusiness schema.org JSON-LD, sitemap, OG image (`og-default.svg`).
- **Favicon set (coop seal):** `favicon.ico`, `favicon-16/32.png`, `apple-touch-icon.png`, `android-chrome-192/512.png`, `site.webmanifest` (theme `#010066`).
- **`.coop` verified credential:** shown in footer (site-wide), About affiliations card, and home trust-strip badge. Currently text; **TODO** in those files to swap in the official COOP Marque image once DotCoop sends it (requested via identity.coop/claim-your-marque).

## 10. Security headers (`public/_headers`)

Applied to every route by Cloudflare Pages:

- **Content-Security-Policy** — `default-src 'self'`; scripts allow `'unsafe-inline'` + `challenges.cloudflare.com` (Turnstile) + `static.cloudflareinsights.com`; styles allow `'unsafe-inline'` + `unpkg.com` (Leaflet); img allows OpenStreetMap tiles + unpkg + `data:` + `blob:`; connect allows the forms Worker (also serves `/api/pmes/*`; the presenter pages call it with `credentials: 'include'`, no new host) + Turnstile + CF Insights; `frame-src` allows `'self'` (same-origin how-to iframe in `MemberLoginModal`) + `blob:` (committee viewer PDFs) + `challenges.cloudflare.com` (Turnstile widget) + `www.youtube-nocookie.com` (online PMES modules); `frame-ancestors 'none'`; `form-action 'self'` + forms Worker; `object-src 'none'`; `upgrade-insecure-requests`.
- **Strict-Transport-Security** `max-age=31536000`
- **X-Frame-Options** `DENY`, **X-Content-Type-Options** `nosniff`
- **Referrer-Policy** `strict-origin-when-cross-origin`
- **Permissions-Policy** disables camera/mic/geolocation/payment/usb/interest-cohort
- **Cross-Origin-Opener-Policy** `same-origin`

- **Ethics tip line blocks:** `/ethics-tipline/*` and `/ethics/*` add a second `Content-Security-Policy` without `cloudflareinsights` (Pages joins the two into one comma-separated header; browsers enforce both, so the Web Analytics beacon is blocked there) that still allows Turnstile and the forms Worker; `/ethics/*` also sends `Cache-Control: no-store` and `X-Robots-Tag: noindex`. The site-wide policy and `/ethics/*` allow `blob:` in `img-src` and `frame-src` (attachments the viewer decrypted in the browser); `/ethics-tipline/*` does not.

> When adding any third-party (font CDN, video embed, analytics), extend the matching CSP directive in `public/_headers`.

## 11. CI/CD

- **Workflow:** `.github/workflows/` — triggers on push to `main` + manual `workflow_dispatch`. Concurrency group cancels in-progress deploys per ref.
- **Steps:** `actions/checkout@v6` → `pnpm/action-setup@v6` → `actions/setup-node@v6` (Node 24, pnpm cache) → `pnpm install --frozen-lockfile --ignore-scripts` → `pnpm build` → `npx wrangler@latest pages deploy dist --project-name=isatucmpc --branch=main`.
- **Auth:** secret `CLOUDFLARE_API_TOKEN` + var `CLOUDFLARE_ACCOUNT_ID`.
- **Branching convention:** feature branch → PR → squash-merge to `main` (auto-deploys to production) → delete branch. Direct push to `main` is blocked; use `gh pr merge`.

## 12. External services

Cloudflare (Pages, Workers, D1 `isatucmpc-pmes`, Workers rate limiting, DNS, Turnstile) · Resend (email) · Gandi (registrar + inbound MX) · DotCoop / identity.coop (`.coop` verification + pending COOP Marque) · GitHub (repo + Actions) · OpenStreetMap (map tiles) · Facebook (`facebook.com/isatu.cmpc`).

## 13. Open follow-ups

- **COOP Marque image** — swap into the 3 `.coop`-credential spots once DotCoop sends the asset.
- **T28** — Facebook launch post + update FB Page "Website" field `pages.dev` → `isatucmpc.coop` (BOD-gated).
- **DMARC** — tighten `_dmarc` from `p=none` → `p=quarantine` ~30 days after clean traffic.
