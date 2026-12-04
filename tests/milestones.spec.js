import { test, expect } from '@playwright/test';
import { mergeState } from '../functions/api/state.js';

/* Habit milestones (22 / 44 / 66 sessions in a row). Which ones have been
   announced is remembered per device, so it is lost with the app's storage —
   which is exactly when the sync token has to be entered again. Months of
   old milestones used to fire all at once when the habits came back from
   the server. A milestone is now news only when it has just been reached. */

const p2 = (n) => String(n).padStart(2, '0');
const key = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d; };
/* A daily habit ticked on each of the last `n` days, today included. */
const ticked = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [key(daysAgo(i)), { h1: daysAgo(i).getTime() }]));
const HABIT = { id: 'h1', name: 'Read Quran', pillar: 'deen', days: [0, 1, 2, 3, 4, 5, 6], created: 1, modifiedAt: 1 };

/* Notifications allowed, and every one the app asks for is written down. */
const watchNotifications = (page) => page.addInitScript(() => {
  window.__shown = [];
  class N { static permission = 'granted'; static requestPermission() { return Promise.resolve('granted'); } }
  window.Notification = N;
  Object.defineProperty(navigator.serviceWorker, 'controller', {
    configurable: true,
    get: () => ({ postMessage: (m) => { if (m?.type === 'SHOW_NOTIFICATION') window.__shown.push(m.tag); } }),
  });
});
const shown = (page) => page.evaluate(() => window.__shown.filter(t => t.startsWith('habit-ms-')));
const mounted = (page) => page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });

test.use({ serviceWorkers: 'block' });

test('entering the sync token on a fresh device announces none of the old milestones', async ({ page }) => {
  /* The server holds 100 days of Read Quran — 22, 44 and 66 all long past. */
  const server = { state: { habits: [HABIT], tasks: [], logs: ticked(100) }, v: 1 };
  await page.route('**/api/state', async (route) => {
    const req = route.request();
    if (req.method() === 'PUT') server.state = mergeState(server.state, JSON.parse(req.postData() || '{}'));
    return route.fulfill({ status: 200, headers: { 'Content-Type': 'application/json', ETag: `"v${++server.v}"` },
      body: JSON.stringify(req.method() === 'PUT' ? { ok: true, data: server.state } : server.state) });
  });
  await watchNotifications(page);
  /* A device with nothing stored — no token, no record of milestones. */
  await page.goto('/');
  await mounted(page);
  await page.locator('button[title="Configure D1 sync"]:visible').first().click();
  await page.locator('input[type="password"]').fill('test-token');
  await page.getByRole('button', { name: 'Connect' }).click();
  /* The habits arrive with their streak… */
  await expect(page.getByText('Read Quran').first()).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(1000);
  /* …and nothing is announced. */
  expect(await shown(page)).toEqual([]);
  /* They are remembered as seen, so nothing fires later either. */
  const store = await page.evaluate(() => JSON.parse(localStorage.getItem('madinah_habit_milestones_v1') || '{}'));
  expect(Object.keys(store).sort()).toEqual(['h1-22', 'h1-44', 'h1-66']);
});

test('a milestone reached today is still announced — once', async ({ page }) => {
  await watchNotifications(page);
  await page.addInitScript((s) => {
    if (sessionStorage.getItem('seeded')) return; sessionStorage.setItem('seeded', '1');
    localStorage.clear();
    localStorage.setItem('madinah_v1', JSON.stringify(s));
  }, { habits: [HABIT], tasks: [], logs: ticked(22), ui: { view: 'today' } });
  await page.goto('/');
  await mounted(page);
  await expect.poll(() => shown(page)).toEqual(['habit-ms-h1-22']);
  await page.reload(); await mounted(page);
  await page.waitForTimeout(800);
  expect(await shown(page)).toEqual([]);
});

test('ticking the session that reaches a milestone announces it', async ({ page }) => {
  await watchNotifications(page);
  /* 21 days in a row up to yesterday; today's tick makes 22. */
  const logs = ticked(22); delete logs[key(new Date())];
  await page.addInitScript((s) => {
    if (sessionStorage.getItem('seeded')) return; sessionStorage.setItem('seeded', '1');
    localStorage.clear();
    localStorage.setItem('madinah_v1', JSON.stringify(s));
  }, { habits: [HABIT], tasks: [], logs, ui: { view: 'habits' } });
  await page.goto('/');
  await mounted(page);
  await page.waitForTimeout(500);
  expect(await shown(page)).toEqual([]);
  await page.getByRole('button', { name: 'Tick Read Quran' }).first().click();
  await expect.poll(() => shown(page)).toEqual(['habit-ms-h1-22']);
});
