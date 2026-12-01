import type { PmesEnv } from '../pmes/env';

export type TiplineEnv = PmesEnv & {
  /** Not in wrangler.toml until rollout; tests bind it in vitest.config.ts. */
  TIP_DB?: D1Database;
  TIP_FILES?: R2Bucket;
  /** "on" enables the tip line; anything else (or a missing binding) makes every route 404. */
  TIPLINE_ENABLED?: string;
  TIPLINE_RETENTION_YEARS?: string;
  TIPLINE_SESSION_SECRET?: string;
  TIPLINE_VAULT_PUB?: string;
  TIPLINE_RECIPIENT_ALERT_TO?: string;
  TIPLINE_FAKE_SALT_SECRET?: string;
};

export function tiplineOn(env: TiplineEnv): env is TiplineEnv & { TIP_DB: D1Database; TIP_FILES: R2Bucket } {
  return env.TIPLINE_ENABLED === 'on' && !!env.TIP_DB && !!env.TIP_FILES;
}

/** Allowed tip_events.kind values (ruling: TEXT validated in app code, no CHECK constraint). */
export const EVENT_KINDS = [
  'open', 'file_open', 'print', 'status', 'acknowledge', 'message', 'note', 'block', 'step_aside', 'grant',
  'revoke', 'invite', 'enroll', 'activate', 'deactivate', 'dispose_request', 'dispose', 'reminder', 'logged',
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
