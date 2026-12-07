import { test, expect } from '@playwright/test';

/* The block editor: say how long rather than when it ends, hear about it
   when the end runs into the next thing (you want a minute between them),
   and a week that starts on Monday. */

const DAILY = [0, 1, 2, 3, 4, 5, 6];
const DAY = '2026-07-29';   // a Wednesday

const STATE = (over = {}) => ({
  habits: [{ id: 'h-gym', name: 'Gym', pillar: 'combat', days: [1, 3, 5], created: 1, reminder: null }],
  tasks: [], logs: {}, people: [], pomodoroLogs: [],
  lists: [{ id: 'l-inbox', name: 'Inbox', color: '#9a9788' }],
  blocks: [
    { id: 'b-standup', title: 'Standup', pillar: 'tech', start: 10 * 60 + 30, end: 11 * 60, every: DAILY },
    { id: 'b-class',   title: 'Arabic class', pillar: 'deen', start: 9 * 60 + 30, end: 10 * 60, every: [2] },  // Tuesdays
  ],
  ui: { view: 'today', selectedDate: DAY },
  ...over,
});

const boot = async (page, state = STATE()) => {
  await page.clock.install({ time: new Date(`${DAY}T08:00:00`) });
  await page.addInitScript((s) => {
    if (!localStorage.getItem('madinah_v1')) localStorage.setItem('madinah_v1', JSON.stringify(s));
  }, state);
  await page.goto('/');
  await page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });
};

const openNew = async (page) => {
  await page.getByTestId('agenda-add').click();          // opens at 09:00–10:00 on the day shown
  await page.getByPlaceholder(/Deep work/).fill('Reading');
};
const lasts = (page, label) => page.getByTestId('block-durations').getByRole('button', { name: label, exact: true });
const end   = (page) => page.getByRole('textbox', { name: 'End', exact: true });
const clash = (page) => page.getByTestId('block-clash');

test.describe('block editor: how long, clashes, Monday first', () => {
  test('pick a length and the end follows; move the start and the length holds', async ({ page }) => {
    await boot(page);
    await openNew(page);
    await lasts(page, '45m').click();
    await expect(end(page)).toHaveValue('09:45');
    await expect(lasts(page, '45m')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('End · 45 min')).toBeVisible();

    await page.getByRole('textbox', { name: 'Start', exact: true }).fill('13:00');
    await expect(end(page)).toHaveValue('13:45');

    await lasts(page, '2h').click();
    await expect(end(page)).toHaveValue('15:00');
    await lasts(page, '5m').click();
    await expect(end(page)).toHaveValue('13:05');
  });

  test('an end that runs into the next block says so, and offers to end a minute before', async ({ page }) => {
    await boot(page);
    await openNew(page);
    await lasts(page, '1h30m').click();                   // 09:00–10:30: Standup starts at 10:30, no gap
    await expect(clash(page)).toContainText('Runs into Standup');
    await page.getByTestId('block-clash-fix').click();
    await expect(end(page)).toHaveValue('10:29');
    await expect(clash(page)).toHaveCount(0);             // a minute's gap is enough

    await page.getByRole('button', { name: 'Save block' }).click();
    const saved = (await page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1')))).blocks.find(b => b.title === 'Reading');
    expect(saved).toMatchObject({ start: 540, end: 629 });
  });

  test('checked on every day it repeats on', async ({ page }) => {
    await boot(page);
    await openNew(page);
    await expect(clash(page)).toHaveCount(0);             // Wednesday 09:00–10:00 is clear
    await page.getByTestId('block-days').getByRole('button', { name: 'TUE' }).click();
    await expect(clash(page)).toContainText('Runs into Arabic class');
    await expect(clash(page)).toContainText('Tue');
    await expect(page.getByTestId('block-clash-fix')).toContainText('End at 09:29');
  });

  test('one already under way when it starts is an overlap, with no end to fix it', async ({ page }) => {
    await boot(page);
    await openNew(page);
    await page.getByRole('textbox', { name: 'Start', exact: true }).fill('10:45');
    await expect(clash(page)).toContainText('Overlaps Standup');
    await expect(page.getByTestId('block-clash-fix')).toHaveCount(0);
  });

  test('the day\'s prayers count too, on that day only', async ({ page }) => {
    await boot(page);
    const r = await page.evaluate(() => {
      const extras = [
        { id: 'salah-Dhuhr', title: 'Dhuhr', start: 13 * 60 + 10, end: 13 * 60 + 25, isSalah: true },
      ];
      const c = blockClashes({ start: 12 * 60, end: 13 * 60 + 10, dows: [3], blocks: [], dayExtras: extras, dKey: '2026-07-29', viewDow: 3 });
      const other = blockClashes({ start: 12 * 60, end: 13 * 60 + 10, dows: [4], blocks: [], dayExtras: extras, dKey: '2026-07-29', viewDow: 3 });
      return { titles: c.list.map(x => x.block.title), fix: c.fixEnd, otherDay: other.list.length };
    });
    expect(r).toEqual({ titles: ['Dhuhr'], fix: 13 * 60 + 9, otherDay: 0 });   // that day's times only
  });

  test('the week starts on Monday: the repeat days, and the habit schedule', async ({ page }) => {
    await boot(page);
    await page.getByTestId('agenda-add').click();
    const days = await page.getByTestId('block-days').getByRole('button').allTextContents();
    expect(days).toEqual(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);
    await page.getByTestId('block-days').getByRole('button', { name: 'SUN' }).click();
    await page.getByPlaceholder(/Deep work/).fill('Family');
    await page.getByRole('button', { name: 'Save block' }).click();
    const saved = (await page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1')))).blocks.find(b => b.title === 'Family');
    expect(saved.every).toEqual([0, 3]);                  // stored as before: 0 is still Sunday
  });
});
