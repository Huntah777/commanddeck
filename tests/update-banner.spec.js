import { test, expect } from '@playwright/test';
import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';

/* "A new version is ready · Reload" — with a real service worker and a
   real update, not a faked event. The app is served from a tiny server
   here so the test can "deploy": change what /sw.js says between visits,
   exactly as a new build does (scripts/stamp.mjs writes a new BUILD).

   What is protected:
   - the first install is not mistaken for an update;
   - a deploy is noticed when the app comes back to the front, which is
     the only moment an installed phone app gets to look;
   - the page is NEVER reloaded by itself — an earlier version of this app
     did that and it flashed mid-session — it shows the banner and waits;
   - Reload lands on the new version with a clean address bar. */

const ROOT = process.cwd();
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.css': 'text/css' };
let deploy = 1;
let server, base;

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) { res.writeHead(404); return res.end(); }
    let path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
    if (path === '/' ) path = '/index.html';
    const file = join(ROOT, path);
    if (!file.startsWith(ROOT) || !existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    let body = readFileSync(file);
    if (path === '/sw.js') body = Buffer.from(body.toString().replace(/const BUILD = '[^']*';/, `const BUILD = 'deploy-${deploy}';`));
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(body);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(() => new Promise(r => server.close(r)));
test.beforeEach(() => { deploy = 1; });

const mounted = (page) =>
  page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 15_000 });
const controlled = (page) =>
  page.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 15_000 });
/* What an installed app sees when you switch back to it. */
const comeBack = (page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

test('a new deploy shows the banner when you come back — and nothing reloads by itself', async ({ page }) => {
  await page.goto(base + '/');
  await mounted(page);
  await controlled(page);
  /* The first install is not an update. */
  await comeBack(page);
  await page.waitForTimeout(800);
  await expect(page.getByTestId('update-banner')).toHaveCount(0);

  /* A marker that a reload would wipe. */
  await page.evaluate(() => { window.__sameSession = true; });

  deploy = 2;
  await comeBack(page);
  await expect(page.getByTestId('update-banner')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('update-banner')).toContainText('A new version of Command Deck is ready');
  expect(await page.evaluate(() => window.__sameSession)).toBe(true);

  /* Reload takes the new version and tidies the address bar. */
  await page.getByRole('button', { name: 'Reload' }).click();
  await page.waitForURL(u => !/refresh=/.test(u.search) && u.pathname === '/', { timeout: 15_000 });
  await mounted(page);
  expect(await page.evaluate(() => window.__sameSession)).toBeUndefined();
  await expect(page.getByTestId('update-banner')).toHaveCount(0);
  const cacheNames = await page.evaluate(() => caches.keys());
  expect(cacheNames).toContain('commanddeck-deploy-2');
  expect(cacheNames).not.toContain('commanddeck-deploy-1');
});

test('"Later" puts the banner away for this session', async ({ page }) => {
  await page.goto(base + '/');
  await mounted(page);
  await controlled(page);
  deploy = 3;
  await comeBack(page);
  await expect(page.getByTestId('update-banner')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Later' }).click();
  await expect(page.getByTestId('update-banner')).toHaveCount(0);
});

test('no deploy, no banner', async ({ page }) => {
  await page.goto(base + '/');
  await mounted(page);
  await controlled(page);
  for (let i = 0; i < 3; i++) { await comeBack(page); await page.waitForTimeout(400); }
  await expect(page.getByTestId('update-banner')).toHaveCount(0);
});
