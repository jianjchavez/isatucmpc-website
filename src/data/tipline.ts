// Ethics tip line: public switch, Worker base URL and the fixed report lists.
// CATEGORIES and RELATIONSHIPS mirror worker/src/tipline/lists.ts exactly
// (tests/tipline-report-logic.test.ts keeps the two equal).

/** Off until the rollout (spec 12): the pages show the other channels and "coming soon", no form. */
export const TIPLINE_LIVE = false;

export const TIPLINE_API = 'https://isatucmpc-forms.jianjchavez.workers.dev/api/tipline';

/** GET /recipients marks the vault key only by this role label (worker/src/tipline/intake.ts VAULT_ROLE). */
export const VAULT_ROLE = 'Vault (sealed envelope)';

/** Annex B: what the report is about. */
export const CATEGORIES = [
  { slug: 'fraud-theft', label: 'Fraud or theft' },
  { slug: 'false-records', label: 'False records' },
  { slug: 'conflict-dosri', label: 'Conflict of interest or DOSRI' },
  { slug: 'control-override', label: 'Control override' },
  { slug: 'law-policy', label: 'Violation of law or policy' },
  { slug: 'data-misuse', label: 'Data misuse' },
  { slug: 'safety-harassment', label: 'Safety or harassment' },
  { slug: 'retaliation', label: 'Retaliation' },
  { slug: 'other', label: 'Other' },
] as const;

/** Annex A: the reporter's relationship to the cooperative. */
export const RELATIONSHIPS = [
  { slug: 'member', label: 'Member' },
  { slug: 'employee', label: 'Employee' },
  { slug: 'officer', label: 'Officer or committee member' },
  { slug: 'boarder-tenant', label: 'Boarder or tenant' },
  { slug: 'supplier', label: 'Supplier' },
  { slug: 'other', label: 'Other' },
  { slug: 'prefer-not-to-say', label: 'Prefer not to say' },
] as const;
