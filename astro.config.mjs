import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import tailwindcss from '@tailwindcss/vite';

// Deployed commit shown in the committee viewer footer (spec 3.1.3). Pages builds set CF_PAGES_COMMIT_SHA;
// the GitHub Actions deploy sets GITHUB_SHA.
const PUBLIC_COMMIT = (process.env.CF_PAGES_COMMIT_SHA ?? process.env.GITHUB_SHA ?? 'dev').slice(0, 8);

export default defineConfig({
  site: 'https://isatucmpc.coop',
  compressHTML: true,
  integrations: [mdx(), sitemap({ filter: page => !page.includes('/404') && !page.includes('/pmes/') && !page.includes('/ethics/') && !page.includes('/ethics-tipline/follow-up/') })],
  build: { inlineStylesheets: 'auto' },
  vite: {
    plugins: [tailwindcss()],
    define: { 'import.meta.env.PUBLIC_COMMIT': JSON.stringify(PUBLIC_COMMIT) },
    resolve: { alias: { '~': new URL('./src', import.meta.url).pathname },
    },
  },
});
