// Types for tipline-bootstrap.mjs (imported by worker tests).
export function bootstrapInvite(
  username: string, siteUrl: string, now?: Date, opts?: { member?: boolean },
): Promise<{ token: string; url: string; sql: string; command: string }>;
