import { test, expect } from './fixtures.js';

/* Beside the agenda on a wide screen: what's on now, what's next, and how
   much of the day is still free. */

const DAY = '2026-12-16';   // a Wednesday
const STATE = {
  habits: [], tasks: [], logs: {}, people: [], pomodoroLogs: [],
  lists: [{ id: 'l-inbox', name: 'Inbox', color: '#9a9788' }],
  blocks: [
    { id: 'b1', title: 'Deep work', pillar: 'tech',      start: 540,  end: 660,  every: [3] },
    { id: 'b2', title: 'Lunch',     pillar: 'character', start: 750,  end: 810,  every: [3] },
    { id: 'b3', title: 'Gym',       pillar: 'combat',    start: 1080, end: 1140, every: [3] },
  ],
  ui: { view: 'today', selectedDate: DAY },
};
const boot = async (page, at) => {
  await page.clock.install({ time: new Date(`${DAY}T${at}:00`) });
  await page.addInitScript((s) => localStorage.setItem('madinah_v1', JSON.stringify(s)), STATE);
  await page.goto('/');
  await page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });
};
const panel = (page) => page.getByTestId('day-panel');

test('in the middle of something: it, its time left, and what comes next', async ({ page }) => {
  await boot(page, '12:40');
  await expect(panel(page).getByTestId('day-panel-now')).toContainText('Lunch');
  await expect(panel(page).getByTestId('day-panel-now')).toContainText('50 min left · until 13:30');
  await expect(panel(page).getByTestId('day-panel-next')).toContainText('Gym');
  await expect(panel(page).getByTestId('day-panel-next')).toContainText('18:00 · in 5h 20m');
  // 12:40–22:00 is 9h 20m: Lunch's last 50 minutes and Gym's hour are booked.
  await expect(panel(page).getByTestId('day-panel-time')).toContainText('1h 50m booked');
  await expect(panel(page).getByTestId('day-panel-time')).toContainText('7h 30m free');
  await expect(panel(page).getByTestId('day-panel-done')).toContainText('0 / 3');
});

test('between things: free until the next one', async ({ page }) => {
  await boot(page, '14:00');
  await expect(panel(page).getByTestId('day-panel-now')).toHaveText(/Free until 18:00/);
});

test('it is not on a phone, where the list needs the width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await boot(page, '12:40');
  await expect(page.getByTestId('agenda')).toBeVisible();
  await expect(panel(page)).toBeHidden();
});
