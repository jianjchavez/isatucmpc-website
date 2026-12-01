// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { TIPLINE_LIVE } from '~/data/tipline';

const REPORT = 'dist/ethics-tipline/index.html';
const FOLLOW = 'dist/ethics-tipline/follow-up/index.html';
const built = existsSync(REPORT) && existsSync(FOLLOW);
if (!built) console.warn(`Skipping built tip line page tests: ${REPORT} absent. Run ./node_modules/.bin/astro build first.`);

const headers = readFileSync('public/_headers', 'utf8');
/** The header lines of one `_headers` block (path line, then indented lines). */
const block = (path: string) => {
  const m = headers.match(new RegExp(`^${path.replace(/[*/]/g, '\\$&')}\\n((?:[ \\t]+.*\\n?)+)`, 'm'));
  return m ? m[1] : '';
};
const csp = (b: string) => b.match(/Content-Security-Policy: (.*)/)?.[1] ?? '';

describe('tip line headers', () => {
  it('_headers gives /ethics/* no-store and noindex', () => {
    const b = block('/ethics/*');
    expect(b).toContain('Cache-Control: no-store');
    expect(b).toContain('X-Robots-Tag: noindex');
  });
  it('both tip line blocks add a CSP without cloudflareinsights that still allows Turnstile and the Worker', () => {
    for (const p of ['/ethics-tipline/*', '/ethics/*']) {
      const policy = csp(block(p));
      expect(policy, p).not.toBe('');
      expect(policy, p).not.toContain('cloudflareinsights');
      expect(policy, p).toContain('https://challenges.cloudflare.com');
      expect(policy, p).toContain('https://isatucmpc-forms.jianjchavez.workers.dev');
    }
  });
});

describe('links', () => {
  it('footer and contact link to /ethics-tipline/', () => {
    for (const f of ['src/components/Footer.astro', 'src/pages/contact.astro']) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).toMatch(/href="\/ethics-tipline\/"[^>]*>[^<]*Report a concern \(Ethics Committee\)/);
    }
  });
});

describe('page sources', () => {
  const report = readFileSync('src/pages/ethics-tipline/index.astro', 'utf8');
  const follow = readFileSync('src/pages/ethics-tipline/follow-up.astro', 'utf8');
  it('the sealing form and the follow-up client render only when TIPLINE_LIVE is on', () => {
    expect(report).toContain('{TIPLINE_LIVE ? <TiplineReportForm /> : (');
    expect(follow).toContain('{TIPLINE_LIVE ? <TiplineFollowUp /> : (');
  });
  it('never stores the phrase or code in browser storage or the URL', () => {
    for (const f of ['src/components/TiplineReportForm.astro', 'src/components/TiplineFollowUp.astro', 'src/components/tipline-client.ts']) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/localStorage|sessionStorage|history\.(push|replace)State|location\.(hash|search)\s*=/);
    }
  });
  const comps = ['src/components/TiplineReportForm.astro', 'src/components/TiplineFollowUp.astro'].map(f => [f, readFileSync(f, 'utf8')] as const);
  it('each tip line form has method="dialog" and a disabled submit in the markup (no native submit fallback)', () => {
    let forms = 0;
    for (const [f, src] of comps) {
      const markup = src.slice(0, src.indexOf('<script>'));
      for (const m of markup.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)) {
        forms++;
        expect(m[0], f).toMatch(/^<form\b[^>]*\bmethod="dialog"/);
        const submit = m[1].match(/<Button\b[^>]*type="submit"[^>]*>/);
        expect(submit?.[0], f).toMatch(/\bdisabled\b/);
      }
    }
    expect(forms).toBe(3);
  });
  it('the scripts enable the submit buttons once attached', () => {
    for (const [f, src] of comps) expect(src.slice(src.indexOf('<script>')), f).toMatch(/\.disabled = false/);
  });
  it('the report form seals to recipients by their kind and never re-sends after recipients-stale', () => {
    const src = comps[0][1];
    expect(src).toContain('r.kind');
    expect(src).not.toContain('VAULT_ROLE');
    expect(src).not.toContain('waitForTurnstile');
    expect(src.match(/await send\(/g)).toHaveLength(1);
  });
  it('the phrase input is masked text, not a password field, with a show toggle', () => {
    const src = comps[1][1];
    const input = src.match(/<input id="tf-phrase"[^>]*>/)![0];
    expect(input).toContain('type="text"');
    expect(input).toContain('autocomplete="off"');
    expect(input).toContain('autocapitalize="off"');
    expect(input).toContain('spellcheck="false"');
    expect(src).toContain('-webkit-text-security: disc');
    expect(src).toContain('id="tf-phrase-show"');
  });
  it('the done screen clears the code and phrase on pagehide', () => {
    expect(comps[0][1]).toMatch(/addEventListener\('pagehide'[\s\S]{0,200}tl-code[\s\S]{0,120}tl-phrase/);
  });
  it('the notice names the Audit Committee route and the disposal wording', () => {
    expect(report).toContain('Only the Ethics Committee can read it. When money matters are involved, the Ethics Committee may share a case with the Audit Committee.');
    expect(report).toContain('Case records are due for disposal five years after the case closes.');
  });
  it('the follow-up page is noindex; the report page is findable', () => {
    expect(follow).toContain('noIndex={true}');
    expect(report).not.toContain('noIndex');
  });
});

describe.skipIf(!built)('built tip line pages', () => {
  const report = built ? readFileSync(REPORT, 'utf8') : '';
  const follow = built ? readFileSync(FOLLOW, 'utf8') : '';
  it('ethics-tipline page has no cloudflareinsights script', () => {
    for (const html of [report, follow]) {
      expect(html).not.toMatch(/<script[^>]*cloudflareinsights/);
      expect(html).not.toContain('beacon.min.js');
    }
  });
  it.skipIf(TIPLINE_LIVE)('coming-soon state shows the other channels and no form when TIPLINE_LIVE is false', () => {
    expect(report).toContain('Online form coming soon');
    expect(report).toMatch(/drop box/i);
    expect(report).toContain('Ethics Committee member');
    expect(report).toMatch(/to be announced/i);
    expect(report).not.toContain('id="tl-form"');
    expect(report).not.toContain('tipline-crypto');
    expect(follow).toMatch(/coming soon/i);
    expect(follow).not.toContain('id="tf-form"');
  });
  it('the coming-soon pages carry no client sealing code', () => {
    if (TIPLINE_LIVE) return;
    // The only module scripts on the page are the site-wide ones; no tip line bundle is referenced.
    for (const html of [report, follow]) {
      expect(html).not.toMatch(/Tipline(Report|FollowUp)[^"']*\.js/);
      expect(html).not.toMatch(/newPhrase|wrapContentKey|phraseAuthToken/);
    }
  });
});
