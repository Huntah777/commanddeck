import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/* The Content-Security-Policy in _headers. The local test server doesn't
   apply _headers, so here every same-origin response is served with the
   real policy, read from the file — the test can't drift from what
   Cloudflare sends.

   Two things are protected. The policy doesn't break the app: every tab
   renders and nothing it does trips a violation. And it does its job:
   script injected into the page doesn't run. */

const headers = readFileSync(join(process.cwd(), '_headers'), 'utf8');
const CSP = headers.match(/^\s*Content-Security-Policy:\s*(.+)$/m)[1].trim();

test.use({ serviceWorkers: 'block' });

const withCsp = async (page) => {
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'localhost') return route.continue();
    const resp = await route.fetch();
    await route.fulfill({ response: resp, headers: { ...resp.headers(), 'content-security-policy': CSP } });
  });
  const violations = [];
  await page.exposeFunction('__cspViolation', (v) => violations.push(v));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) =>
      window.__cspViolation(`${e.violatedDirective} ${e.blockedURI}`));
  });
  return violations;
};
const mounted = (page) =>
  page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 15_000 });
const goTab = (page, name) =>
  page.locator('nav button').filter({ hasText: new RegExp(`^${name}$`) }).first().click();

test('the policy forbids inline script and eval', () => {
  const script = CSP.match(/script-src ([^;]+)/)[1];
  expect(script).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
  expect(CSP).toMatch(/object-src 'none'/);
  expect(CSP).toMatch(/base-uri 'self'/);
  expect(CSP).toMatch(/frame-ancestors 'none'/);
});

test('the page has no inline script left to block', () => {
  const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  expect(html).not.toMatch(/\son[a-z]+=["']/);
  expect(html).not.toMatch(/text\/babel/);
});

test('every tab renders under the policy, with no violations', async ({ page }) => {
  const violations = await withCsp(page);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await mounted(page);
  for (const tab of ['Today', 'Habits', 'Tasks', 'Matrix', 'Admin', 'Focus', 'Beats', 'Goals']) {
    await goTab(page, tab);
    await expect(page.locator('main')).not.toBeEmpty();
  }
  /* The parts that reach outside: Ambience's scenes, Beats' audio graph
     and its media-element route, a background photo. */
  await page.getByRole('button', { name: 'Ambience' }).first().click();
  await page.getByRole('group', { name: 'Scene' }).getByRole('button', { name: 'Old library' }).click();
  await page.keyboard.press('Escape');
  await goTab(page, 'Beats');
  await page.getByRole('button', { name: 'Play beats' }).click();
  await page.getByRole('group', { name: 'Playback mode' }).getByRole('button', { name: 'Lock screen' }).click();
  await page.getByRole('group', { name: 'Sound bed' }).getByRole('button', { name: 'Rain' }).click();
  await expect.poll(() => page.evaluate(() => Beats.inspect().output)).toBe('media-element');
  await page.getByRole('button', { name: 'Stop beats' }).click();

  expect(errors).toEqual([]);
  expect(violations).toEqual([]);
});

test('injected inline script does not run', async ({ page }) => {
  const violations = await withCsp(page);
  await page.goto('/');
  await mounted(page);
  await page.evaluate(() => {
    const s = document.createElement('script');
    s.textContent = 'window.__pwned = true';
    document.body.appendChild(s);
    const img = document.createElement('img');
    img.setAttribute('onerror', 'window.__pwned2 = true');
    img.src = 'data:,nope';
    document.body.appendChild(img);
  });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  expect(await page.evaluate(() => window.__pwned2)).toBeUndefined();
  expect(violations.some(v => v.startsWith('script-src'))).toBe(true);
});
