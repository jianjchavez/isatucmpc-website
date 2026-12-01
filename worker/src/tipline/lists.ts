// Fixed report lists from the draft whistleblower policy. src/data/tipline.ts mirrors these
// (a root test keeps the two equal).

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

export const CATEGORY_SLUGS: readonly string[] = CATEGORIES.map(c => c.slug);
export const RELATIONSHIP_SLUGS: readonly string[] = RELATIONSHIPS.map(r => r.slug);
