import { test, expect } from './fixtures.js';

/* The + button in Up next: it is the only capture box Today has. It sits
   in the card, not floating over the page. It opens a sheet with the capture box, ready to type into,
   and stays open for adding several. */

const PHONE = { width: 390, height: 844 };

async function boot(page, { view = 'today', viewport = PHONE } = {}) {
  await page.setViewportSize(viewport);
  await page.addInitScript((view) => {
    if (!localStorage.getItem('madinah_v1')) {
      localStorage.setItem('madinah_v1', JSON.stringify({
        habits: [{ id: 'h-1', title: 'Read', pillar: 'deen', days: [0, 1, 2, 3, 4, 5, 6], created: 1 }],
        tasks: [], blocks: [], logs: {},
        lists: [{ id: 'l-inbox', name: 'Inbox', color: '#9a9788' }, { id: 'l-work', name: 'Work', color: '#22d3ee' }],
        ui: { view },
      }));
    }
    localStorage.setItem('madinah_ui_local_v1', JSON.stringify({ view }));
  }, view);
  await page.goto('/');
  await page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });
}

const fab   = (page) => page.getByTestId('quick-capture-fab');
const sheet = (page) => page.getByTestId('quick-capture-sheet');
const input = (page) => sheet(page).getByPlaceholder(/Capture a task/);
const saved = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1')).tasks);

test.describe('quick capture on a phone', () => {
  test('Today has no capture box of its own; the + button is in reach', async ({ page }) => {
    await boot(page);
    await expect(page.getByPlaceholder(/Capture a task/)).toHaveCount(0);
    await expect(fab(page)).toBeInViewport();
  });

  test('tap +, type, Enter — added, ready for the next, and on today\'s list', async ({ page }) => {
    await boot(page);
    await fab(page).click();
    await expect(sheet(page)).toBeVisible();
    await expect(input(page)).toBeFocused();              // straight into typing

    await page.keyboard.type('Call the bank');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('quick-capture-added')).toContainText('ADDED · 1');
    await expect(input(page)).toHaveValue('');
    await expect(input(page)).toBeFocused();

    await page.keyboard.type('Book the dentist');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('quick-capture-added')).toContainText('ADDED · 2');

    await expect.poll(async () => (await saved(page)).map(t => t.title).sort()).toEqual(['Book the dentist', 'Call the bank']);
    const today = await page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1')).ui.selectedDate);
    for (const t of await saved(page)) expect(t.due).toBe(today);   // the day you're looking at

    await page.getByRole('button', { name: 'Close' }).click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(fab(page)).toBeVisible();
    await expect(page.getByText('Call the bank').first()).toBeAttached();   // in today's tasks (and the agenda)
  });

  test('the sheet opens at the top, clear of the keyboard', async ({ page }) => {
    await boot(page);
    await fab(page).click();
    const box = await sheet(page).boundingBox();
    expect(box.y + box.height).toBeLessThan(PHONE.height * 0.45);   // the keyboard takes the bottom ~half
  });

  test('the date and list can be set before adding', async ({ page }) => {
    await boot(page);
    await fab(page).click();
    await sheet(page).getByLabel('List').selectOption('l-work');
    await sheet(page).getByLabel('Due date').fill('2030-01-15');
    await input(page).fill('Quarterly report');
    await sheet(page).getByRole('button', { name: 'Add' }).click();
    await expect.poll(async () => (await saved(page))[0]).toMatchObject({ title: 'Quarterly report', listId: 'l-work', due: '2030-01-15' });
  });

  test('it sits in Up next, not floating', async ({ page }) => {
    await boot(page);
    await expect(page.getByTestId('up-next').getByTestId('quick-capture-fab')).toBeVisible();
    expect(await fab(page).evaluate(el => getComputedStyle(el).position)).not.toBe('fixed');
  });

  test('other pages have none', async ({ page }) => {
    await boot(page, { view: 'habits' });
    await expect(page.getByTestId('up-next')).toHaveCount(0);
    await expect(fab(page)).toHaveCount(0);
  });

  test('Escape or tapping outside closes it', async ({ page }) => {
    await boot(page);
    await fab(page).click();
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toHaveCount(0);
    await fab(page).click();
    await page.mouse.click(195, 700);                     // the scrim, below the sheet
    await expect(sheet(page)).toHaveCount(0);
  });

  test('not over the Motivation player', async ({ page }) => {
    await page.route(u => new URL(u).pathname === '/api/shorts', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"shorts":[]}' }));
    await boot(page, { view: 'shorts' });
    await expect(page.getByTestId('shorts')).toBeVisible();
    await expect(fab(page)).toHaveCount(0);
  });

  test('on a desktop too', async ({ page }) => {
    await boot(page, { viewport: { width: 1280, height: 900 } });
    await expect(fab(page)).toBeInViewport();
    await fab(page).click();
    await expect(input(page)).toBeFocused();
  });
});
