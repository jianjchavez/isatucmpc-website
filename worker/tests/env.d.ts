import type { D1Migration } from '@cloudflare/vitest-pool-workers';
import type { TiplineEnv } from '../src/tipline/env';

declare global {
  namespace Cloudflare {
    interface Env extends TiplineEnv {
      WEBSITE_APP_PULL: string;
      TEST_MIGRATIONS: D1Migration[];
      TEST_TIP_MIGRATIONS: D1Migration[];
      TIP_DB: D1Database;
      TIP_FILES: R2Bucket;
    }
  }
}

export {};
