import { test, expect } from '@playwright/test';
import { buildTodaysSchedule, habitNameKey } from '../push-worker/index.js';

/* Blocks linked to habits by title. Book a block named after a habit —
   case, spacing and punctuation aside — and it shares the habit's tick:
   tick the block and the habit is ticked, and so is every other block of
   that name. Nothing is stored to make the link; it is read off the titles,
   so it follows renames. A habit's prayer-anchored block gives way on a day
   you have booked one of your own. And, once, the Qur'an habit's anchor
   comes off the agenda. */

const DAILY = [0, 1, 2, 3, 4, 5, 6];
const DAY = '2026-07-29';   // a Wednesday; the clock is pinned to it

const QURAN = { id: 'h-quran', name: "Qur'an - Daily", pillar: 'deen', days: DAILY, created: 1, reminder: null };
const GYM   = { id: 'h-gym',   name: 'Gym',            pillar: 'combat', days: DAILY, created: 2, reminder: null };

const STATE = (over = {}) => ({
  habits: [QURAN, GYM], tasks: [], logs: {}, people: [], pomodoroLogs: [],
  lists: [{ id: 'l-inbox', name: 'Inbox', color: '#9a9788' }],
  blocks: [
    { id: 'b-q1',   title: 'Qur’an – Daily', pillar: 'deen', start: 6 * 60,  end: 6 * 60 + 30,  every: DAILY },
    { id: 'b-q2',   title: 'quran daily',    pillar: 'deen', start: 21 * 60, end: 21 * 60 + 20, every: DAILY },
    { id: 'b-work', title: 'Deep work',      pillar: 'tech', start: 9 * 60,  end: 11 * 60,      every: DAILY },
  ],
  ui: { view: 'today', selectedDate: DAY },
  ...over,
});

const boot = async (page, state = STATE()) => {
  await page.clock.install({ time: new Date(`${DAY}T12:00:00`) });
  await page.addInitScript((s) => {
    if (!localStorage.getItem('madinah_v1')) localStorage.setItem('madinah_v1', JSON.stringify(s));
  }, state);
  await page.goto('/');
  await page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });
};

const stored = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1')));
const row    = (page, id) => page.locator(`[data-testid="agenda-row"][data-block="${id}"]`);
const tick   = (page, id) => row(page, id).getByTestId('agenda-tick').click();
const chip   = (page, name) => page.getByTestId('habit-chip').filter({ hasText: name });

test.describe('blocks linked to habits by title', () => {
  test('the name matches whatever the case, spacing or punctuation', () => {
    expect(habitNameKey("Qur'an - Daily")).toBe(habitNameKey('quran daily'));
    expect(habitNameKey("Qur'an - Daily")).toBe(habitNameKey('Qur’an – Daily'));
    expect(habitNameKey('Gym')).not.toBe(habitNameKey('Gym session'));
  });

  test('tick one block: the habit and the other block of that name are ticked too', async ({ page }) => {
    await boot(page);
    await expect(row(page, 'b-q1')).toContainText('linked habit');
    await expect(row(page, 'b-work')).not.toContainText('linked habit');

    await tick(page, 'b-q1');
    await expect(row(page, 'b-q1')).toHaveAttribute('data-done', '1');
    await expect(row(page, 'b-q2')).toHaveAttribute('data-done', '1');           // the other one
    await expect(chip(page, "Qur'an")).toHaveAttribute('aria-pressed', 'true');   // and the habit
    expect((await stored(page)).logs[DAY]['h-quran']).toBeTruthy();
    await expect(row(page, 'b-work')).not.toHaveAttribute('data-done', '1');      // an unrelated block isn't

    /* And back, from the habit's side. */
    await chip(page, "Qur'an").click();
    await expect(row(page, 'b-q1')).not.toHaveAttribute('data-done', '1');
    await expect(row(page, 'b-q2')).not.toHaveAttribute('data-done', '1');
  });

  test('ticking the habit ticks its blocks', async ({ page }) => {
    await boot(page);
    await chip(page, "Qur'an").click();
    await expect(row(page, 'b-q1')).toHaveAttribute('data-done', '1');
    await expect(row(page, 'b-q2')).toHaveAttribute('data-done', '1');
  });

  test('it follows the names: a renamed block is no longer linked', async ({ page }) => {
    await boot(page, STATE({ blocks: STATE().blocks.map(b => b.id === 'b-q2' ? { ...b, title: 'Tafsir' } : b) }));
    await tick(page, 'b-q1');
    await expect(row(page, 'b-q1')).toHaveAttribute('data-done', '1');
    await expect(row(page, 'b-q2')).not.toHaveAttribute('data-done', '1');
    await expect(row(page, 'b-q2')).not.toContainText('linked habit');
  });

  test('the block editor says when a title links to a habit, and offers the names', async ({ page }) => {
    await boot(page);
    await page.getByTestId('agenda-add').click();
    const title = page.getByPlaceholder(/Deep work/);
    await title.fill('gym');
    await expect(page.getByTestId('block-linked-hint')).toContainText('Linked to your habit “Gym”');
    await title.fill('Gym class');
    await expect(page.getByTestId('block-linked-hint')).toHaveCount(0);
    const names = await page.locator('#block-habit-names option').evaluateAll(os => os.map(o => o.value));
    expect(names).toEqual(["Qur'an - Daily", 'Gym']);
  });

  test('a habit\'s prayer-anchored block gives way to one you booked yourself', async ({ page }) => {
    await boot(page);
    const kept = await page.evaluate(() => {
      const anchors = [
        { id: 'anchor-h-quran', habitId: 'h-quran', title: "Qur'an - Daily", start: 389, end: 466 },
        { id: 'anchor-h-adhkar', habitId: 'h-adhkar', title: 'Morning adhkar', start: 374, end: 466 },
      ];
      const day = resolveBlocks(JSON.parse(localStorage.getItem('madinah_v1')));
      return dropLinkedAnchors(anchors, day).map(a => a.habitId);
    });
    expect(kept).toEqual(['h-adhkar']);
  });

  test('once: the Qur\'an habit\'s prayer anchor comes off; other anchors stay', async ({ page }) => {
    const ADHKAR = { id: 'h-adhkar', name: 'Morning adhkar', pillar: 'deen', days: DAILY, created: 3,
      salahAnchor: { startPrayer: 'Fajr', endPrayer: 'Sunrise', startOffset: 5, endOffset: 5 } };
    await boot(page, STATE({ habits: [
      { ...QURAN, salahAnchor: { startPrayer: 'Fajr', endPrayer: 'Sunrise', startOffset: 20, endOffset: 5 } },
      ADHKAR,
    ] }));
    /* Like every one-off fix, it is saved with the next change (the first
       load is never written back); until then it is re-applied on load. */
    await chip(page, 'Morning adhkar').click();
    await expect.poll(async () => (await stored(page)).admin?.quranAnchorDropped).toBe(true);
    const habits = (await stored(page)).habits;
    expect(habits.find(h => h.id === 'h-quran').salahAnchor).toBeNull();
    expect(habits.find(h => h.id === 'h-adhkar').salahAnchor).toEqual(ADHKAR.salahAnchor);
  });

  test('…and only once: an anchor set again afterwards stays', async ({ page }) => {
    await boot(page, STATE({
      habits: [{ ...QURAN, salahAnchor: { startPrayer: 'Fajr', endPrayer: 'Sunrise', startOffset: 20, endOffset: 5 } }],
      admin: { quranAnchorDropped: true },
    }));
    await chip(page, "Qur'an").click();
    await expect.poll(async () => (await stored(page)).logs?.[DAY]?.['h-quran']).toBeTruthy();
    expect((await stored(page)).habits[0].salahAnchor).not.toBeNull();
  });
});

test.describe('linked blocks in the notification plan', () => {
  const PARTS = { y: 2026, mo: 7, d: 15, dow: 3, key: '2026-07-15' };
  const plan = (logs = {}) => buildTodaysSchedule({
    habits: [QURAN],
    blocks: [{ id: 'q', title: 'quran daily', every: DAILY, start: 6 * 60, end: 6 * 60 + 30, alerts: true }],
    logs,
  }, 'Europe/London', PARTS);

  test('alerts while the habit is still to do, none once it is ticked', async () => {
    expect((await plan()).schedule.some(n => n.id.startsWith('b-q-'))).toBe(true);
    expect((await plan({ '2026-07-15': { 'h-quran': 1 } })).schedule.some(n => n.id.startsWith('b-q-'))).toBe(false);
  });
});
