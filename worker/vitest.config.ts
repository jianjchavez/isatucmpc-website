import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(path.join(__dirname, 'migrations'));
      const tipMigrations = await readD1Migrations(path.join(__dirname, 'migrations-tipline'));
      return {
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          // Tip line bindings exist only in tests; wrangler.toml keeps it off and unbound.
          d1Databases: ['TIP_DB'],
          r2Buckets: ['TIP_FILES'],
          bindings: {
            TEST_MIGRATIONS: migrations,
            TEST_TIP_MIGRATIONS: tipMigrations,
            TIPLINE_ENABLED: 'on',
            TIPLINE_SESSION_SECRET: 'test-tipline-session-secret-32-chars-min',
            TIPLINE_VAULT_PUB: 'test-vault-pub',
            TIPLINE_FAKE_SALT_SECRET: 'test-fake-salt-secret-at-least-32-characters',
          },
        },
      };
    }),
  ],
  // Tip line tests import the site's sealing library (src/lib/tipline-crypto.ts), which uses the site's `~` alias.
  resolve: { alias: { '~': path.join(__dirname, '../src') } },
  test: { setupFiles: ['./tests/setup.ts'] },
});
