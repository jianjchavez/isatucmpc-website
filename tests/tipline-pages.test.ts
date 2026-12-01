// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { TIPLINE_COMMITTEE_LIVE, TIPLINE_LIVE } from '~/data/tipline';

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
  it('the viewer may show decrypted attachments from blob: URLs; the public tip line pages may not', () => {
    for (const p of ['/*', '/ethics/*']) expect(csp(block(p)), p).toMatch(/img-src 'self' data: blob:[^;]*;[\s\S]*frame-src 'self' blob:/);
    expect(csp(block('/ethics-tipline/*'))).not.toContain('blob:');
  });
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
  it('the follow-up sign-in and reply forms each carry Turnstile and post its token, reset after each attempt', () => {
    const src = comps[1][1];
    const markup = src.slice(0, src.indexOf('<script>'));
    const sitekey = comps[0][1].match(/class="cf-turnstile" data-sitekey="([^"]+)"/)![1];
    for (const id of ['tf-form', 'tf-reply']) {
      const form = markup.match(new RegExp(`<form id="${id}"[\\s\\S]*?</form>`))![0];
      expect(form, id).toContain(`<div class="cf-turnstile" data-sitekey="${sitekey}"></div>`);
    }
    const script = src.slice(src.indexOf('<script>'));
    expect(script).toMatch(/postJson\('\/follow-up', \{ turnstile/);
    expect(script).toMatch(/postJson\('\/follow-up\/messages', \{\s*turnstile/);
    expect(script.match(/resetTurnstile\(/g)!.length).toBeGreaterThanOrEqual(2);
    expect(src).not.toMatch(/Too many attempts|423/);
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
  it('the follow-up page loads the Turnstile script', () => {
    expect(follow).toContain('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit');
  });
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

describe('committee viewer sources', () => {
  const viewerPage = readFileSync('src/pages/ethics/index.astro', 'utf8');
  const enrollPage = readFileSync('src/pages/ethics/enroll.astro', 'utf8');
  const comps = ['src/components/EthicsViewer.astro', 'src/components/EthicsEnroll.astro'].map(f => [f, readFileSync(f, 'utf8')] as const);
  it('the viewer and enroll clients render only when TIPLINE_COMMITTEE_LIVE is on (separate from the public switch)', () => {
    expect(viewerPage).toContain('{TIPLINE_COMMITTEE_LIVE ? <EthicsViewer /> : (');
    expect(enrollPage).toContain('{TIPLINE_COMMITTEE_LIVE ? <EthicsEnroll /> : (');
    for (const p of [viewerPage, enrollPage]) expect(p).not.toMatch(/\bTIPLINE_LIVE\b/);
  });
  it('both switches default to off', () => {
    expect(TIPLINE_LIVE).toBe(false);
    expect(TIPLINE_COMMITTEE_LIVE).toBe(false);
  });
  it('both /ethics/ pages are noindex and opt out of third-party scripts', () => {
    for (const p of [viewerPage, enrollPage]) {
      expect(p).toContain('noIndex={true}');
      expect(p).toContain('thirdParty={false}');
    }
  });
  it('every viewer form has method="dialog" and a disabled submit in the markup', () => {
    let forms = 0;
    for (const [f, src] of comps) {
      const markup = src.slice(0, src.indexOf('<script>'));
      for (const m of markup.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)) {
        forms++;
        expect(m[0], f).toMatch(/^<form\b[^>]*\bmethod="dialog"/);
        expect(m[1].match(/<button\b[^>]*type="submit"[^>]*>/)?.[0], f).toMatch(/\bdisabled\b/);
      }
    }
    expect(forms).toBeGreaterThanOrEqual(6);
  });
  it('the footer shows the deployed commit from PUBLIC_COMMIT, set in astro.config.mjs', () => {
    expect(readFileSync('src/components/EthicsShell.astro', 'utf8')).toContain('import.meta.env.PUBLIC_COMMIT');
    expect(readFileSync('astro.config.mjs', 'utf8')).toMatch(/PUBLIC_COMMIT[\s\S]{0,200}CF_PAGES_COMMIT_SHA/);
  });
  it('the sitemap leaves out /ethics/', () => {
    expect(readFileSync('astro.config.mjs', 'utf8')).toContain("!page.includes('/ethics/')");
  });
  it('the enroll page reads the invite token from the fragment and removes it from the URL', () => {
    const src = readFileSync('src/components/tipline-viewer-enroll.ts', 'utf8');
    expect(src).toContain('location.hash');
    expect(src).toContain("history.replaceState(null, '', location.pathname)");
  });
});

const VIEWER = 'dist/ethics/index.html';
const ENROLL = 'dist/ethics/enroll/index.html';
const viewerBuilt = existsSync(VIEWER) && existsSync(ENROLL);
describe.skipIf(!viewerBuilt)('built committee pages', () => {
  const pages = viewerBuilt ? [readFileSync(VIEWER, 'utf8'), readFileSync(ENROLL, 'utf8')] : [];
  it('/ethics/ page is noindex and loads no analytics', () => {
    for (const html of pages) {
      expect(html).toContain('<meta name="robots" content="noindex,nofollow"');
      expect(html).not.toMatch(/<script[^>]*cloudflareinsights|beacon\.min\.js/);
      expect(html).not.toContain('challenges.cloudflare.com/turnstile');
      expect(html).not.toContain('/forms.js');
    }
  });
  it('the footer shows a commit', () => {
    for (const html of pages) expect(html).toMatch(/Deployed commit <code[^>]*>[0-9a-z]{3,8}<\/code>/);
  });
  it.skipIf(TIPLINE_COMMITTEE_LIVE)('not-yet-open state carries no viewer code', () => {
    for (const html of pages) {
      expect(html).toMatch(/not yet open/i);
      expect(html).not.toMatch(/Ethics(Viewer|Enroll)[^"']*\.js/);
      expect(html).not.toContain('id="ev-signin"');
      expect(html).not.toContain('id="en-form"');
    }
  });
});

describe('committee viewer behavior (source)', () => {
  const app = readFileSync('src/components/tipline-viewer-app.ts', 'utf8');
  it('pagehide runs the full wipe without reloading; a page restored from the back-forward cache reloads', () => {
    const hide = app.match(/addEventListener\('pagehide', ([^\n]*)\)/)?.[1] ?? '';
    expect(hide).toContain('wipeScreen');
    expect(hide).not.toContain('reload');
    expect(app).toMatch(/addEventListener\('pageshow', \(?e\)? => \{?\s*if \(\(e as PageTransitionEvent\)\.persisted\) location\.reload\(\)/);
    const wipe = app.slice(app.indexOf('function wipeScreen'), app.indexOf('function lockNow'));
    for (const part of ['wipe()', 'closeCase()', 'clearSheet()', "'ev-case'", "'ev-offline-out'", "'ev-invite-out'", "'ev-app'"]) expect(wipe, part).toContain(part);
  });
  it('reloads after an action and activation openings are labeled with their purpose', () => {
    expect(readFileSync('src/components/tipline-viewer-case.ts', 'utf8')).toContain("'?purpose=after-action'");
    expect(readFileSync('src/components/tipline-viewer-admin.ts', 'utf8')).toContain('?purpose=activation');
  });
  it('the idle lock starts at sign-in, before the unlock or pending screen', () => {
    const signin = app.slice(app.indexOf("signin.addEventListener('submit'"), app.indexOf("unlock.addEventListener('submit'"));
    expect(signin).toMatch(/startIdleLock\(\)[\s\S]*ev-pending/);
  });
  it('a failure after the key is unlocked (loading members) drops the key', () => {
    const unlock = app.slice(app.indexOf("unlock.addEventListener('submit'"));
    expect(unlock.slice(unlock.indexOf('catch'))).toMatch(/dropKey\(\)/);
  });
  it('action errors reach the page: the shared button handler is wired to the error box and 401 locks', () => {
    expect(app).toMatch(/onButtonError\(e => handleActionError\(e, msg => say\(err, msg, false\), lockNow\)\)/);
  });
});

describe('fix round 2: no autofill of report or case text; 401 locks everywhere', () => {
  const files = ['TiplineReportForm', 'TiplineFollowUp', 'EthicsViewer', 'EthicsEnroll'].map(n => [n, readFileSync(`src/components/${n}.astro`, 'utf8')] as const);
  it('every tip line and viewer form has autocomplete="off" except the committee sign-in form', () => {
    let n = 0;
    for (const [f, src] of files) {
      for (const m of src.matchAll(/<form\b[^>]*>/g)) {
        n++;
        if (m[0].includes('id="ev-signin"')) expect(m[0], f).not.toContain('autocomplete="off"');
        else expect(m[0], `${f}: ${m[0].slice(0, 30)}`).toContain('autocomplete="off"');
      }
    }
    expect(n).toBe(9);
  });
  it('the enroll page lets a password manager see only the username and the new sign-in password', () => {
    const src = files[3][1];
    for (const m of src.matchAll(/<input\b[^>]*>/g)) {
      const ac = m[0].match(/autocomplete="([^"]*)"/)?.[1];
      expect(['off', 'username', 'new-password'], m[0]).toContain(ac);
      if (ac === 'new-password') expect(m[0]).toContain('type="password"');
    }
  });
  it('textareas the viewer builds (reply, note, reasons) are autocomplete off', () => {
    expect(readFileSync('src/components/tipline-viewer-dom.ts', 'utf8')).toMatch(/el\('textarea'[^\n]*autocomplete: 'off'/);
  });
  it('wipeScreen also resets the offline form and its file input', () => {
    const app = readFileSync('src/components/tipline-viewer-app.ts', 'utf8');
    const wipe = app.slice(app.indexOf('function wipeScreen'), app.indexOf('function lockNow'));
    expect(wipe).toMatch(/\$<HTMLFormElement>\('ev-offline'\)\.reset\(\)/);
    expect(wipe).toMatch(/\$<HTMLInputElement>\('ev-off-files'\)\.value = ''/);
  });
  it('admin handlers with their own catch send a 401 to the shared handler (which locks)', () => {
    const admin = readFileSync('src/components/tipline-viewer-admin.ts', 'utf8');
    const catches = [...admin.matchAll(/catch \(e\) \{\s*([^\n]*)/g)].map(m => m[1]);
    expect(catches.length).toBeGreaterThanOrEqual(5);
    for (const c of catches) expect(c).toMatch(/^failed\(/);
    expect(admin).toMatch(/const failed = [\s\S]{0,200}status === 401[\s\S]{0,80}actionError\(e\)/);
  });
});
