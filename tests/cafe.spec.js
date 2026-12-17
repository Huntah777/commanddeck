import { test, expect } from './fixtures.js';

/* The Study Café theme, brought across from Folio. What is protected:

   - It is the default, and a device that had another theme saved
     switches over exactly once; after that its own choice stands.
   - A scene actually paints behind the page. (It once didn't: the body's
     own background sat in front of it.)
   - Paper cards really are paper: ink on cream inside a card, while text
     written straight onto the scene stays light.
   - The Ambience sheet changes the scene and card style, per device, and
     a section can have its own scene.
   - Today gets the café's top row; Tasks become library cards. */

const mounted = (page) =>
  page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });
const goTab = (page, name) =>
  page.locator('nav button').filter({ hasText: new RegExp(`^${name}$`) }).first().click();
const lum = (rgb) => {
  const [r, g, b] = rgb.match(/[\d.]+/g).map(Number);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const k = (d) => { const x = new Date(); x.setDate(x.getDate() + d); return [x.getFullYear(), String(x.getMonth() + 1).padStart(2, '0'), String(x.getDate()).padStart(2, '0')].join('-'); };
const STATE = {
  habits: [{ id: 'h-1', name: 'Fajr', pillar: 'deen', days: [0,1,2,3,4,5,6], created: 1 }],
  logs: {},
  tasks: [
    { id: 't-today', title: 'Send the report', quadrant: 'do', listId: 'l-inbox', done: false, due: k(0), created: 1 },
    { id: 't-late',  title: 'Renew insurance', quadrant: 'do', listId: 'l-inbox', done: false, due: k(-2), created: 1 },
  ],
  lists: [{ id: 'l-inbox', name: 'Inbox', color: '#9a9788' }],
  blocks: [], people: [], goals: [], pomodoroLogs: [],
  ui: { view: 'today' },
};
const boot = async (page, { theme = null, state = STATE } = {}) => {
  await page.addInitScript(([s, t]) => {
    if (sessionStorage.getItem('booted')) return;
    sessionStorage.setItem('booted', '1');
    localStorage.clear();
    localStorage.setItem('madinah_v1', JSON.stringify(s));
    if (t) localStorage.setItem('madinah_theme', t);
  }, [state, theme]);
  await page.goto('/');
  await mounted(page);
};

test.describe('Study Café', () => {
  test('a device with another theme saved switches to the café once, then keeps its choice', async ({ page }) => {
    await boot(page, { theme: 'night' });
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('cafe');

    await page.evaluate(() => localStorage.setItem('madinah_theme', 'ghibli'));
    await page.reload(); await mounted(page);
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('ghibli');
  });

  test('the scene paints behind the page — nothing in front of it', async ({ page }) => {
    await boot(page);
    const scene = page.getByTestId('cafe-scene');
    await expect(scene).toHaveCount(1);
    expect(await scene.evaluate(el => getComputedStyle(el).backgroundImage)).toMatch(/gradient/);
    /* The body must be see-through or it covers the scene. */
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
    /* And it covers the whole window. */
    const box = await scene.boundingBox();
    const vp = page.viewportSize();
    expect(box.width).toBeGreaterThanOrEqual(vp.width);
    expect(box.height).toBeGreaterThanOrEqual(vp.height);
  });

  test('paper cards are ink on cream; the hero on the scene stays light', async ({ page }) => {
    await boot(page);
    const card = page.locator('.card').first();
    const bg = await card.evaluate(el => getComputedStyle(el).backgroundImage);
    expect(bg).toMatch(/rgb\(25[0-5], 2[3-5]\d, 2[2-4]\d\)/);   // cream
    const ink = await page.getByTestId('cafe-timer').locator('.font-display').first().evaluate(el => getComputedStyle(el).color);
    expect(lum(ink)).toBeLessThan(90);
    const hero = await page.getByTestId('cafe-hero').locator('h1').evaluate(el => getComputedStyle(el).color);
    expect(lum(hero)).toBeGreaterThan(200);
  });

  test('Ambience changes the scene and the card style, and they stick on this device', async ({ page }) => {
    await boot(page);
    await page.getByRole('button', { name: 'Ambience' }).first().click();
    await page.getByRole('group', { name: 'Scene' }).getByRole('button', { name: 'Rainy window' }).click();
    await page.getByRole('group', { name: 'Card style' }).getByRole('button', { name: 'Espresso' }).click();
    await page.locator('[data-modal]').getByRole('button', { name: 'Done' }).click();

    expect(await page.evaluate(() => document.documentElement.dataset.cafeStyle)).toBe('espresso');
    await page.reload(); await mounted(page);
    expect(await page.evaluate(() => document.documentElement.dataset.cafeStyle)).toBe('espresso');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('madinah_cafe_v1')));
    expect(saved.scene).toEqual({ type: 'preset', id: 'rain' });
    /* Device-local: none of it in the synced state */
    const synced = await page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1')));
    expect(JSON.stringify(synced)).not.toContain('rain');
  });

  test('a section can have its own scene; the rest keep the shared one', async ({ page }) => {
    await boot(page);
    await goTab(page, 'Tasks');
    await page.getByRole('button', { name: 'Ambience' }).first().click();
    await page.getByRole('button', { name: 'Give Tasks its own scene' }).click();
    await page.getByRole('group', { name: 'Scene' }).getByRole('button', { name: 'Matcha corner' }).click();
    await page.locator('[data-modal]').getByRole('button', { name: 'Done' }).click();
    const sceneCss = () => page.getByTestId('cafe-scene').evaluate(el => getComputedStyle(el).backgroundImage);
    expect(await sceneCss()).toContain('rgb(125, 146, 104)');          // matcha
    await goTab(page, 'Today');
    expect(await sceneCss()).not.toContain('rgb(125, 146, 104)');      // still the espresso bar
  });

  test('the greeting carries your name, edited in place and synced', async ({ page }) => {
    await boot(page);
    await page.getByRole('button', { name: 'Add your name' }).click();
    await page.getByLabel('Your name').fill('Abdul-Malik');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('cafe-greeting')).toHaveText(/, Abdul-Malik$/);
    const synced = await page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1')));
    expect(synced.admin.displayName).toBe('Abdul-Malik');
  });

  test("Today's Up next lists what is due, and ticking one off completes it", async ({ page }) => {
    await boot(page);
    const board = page.getByTestId('up-next');
    await expect(board).toContainText('Send the report');
    await expect(board).toContainText('Renew insurance');
    await expect(board).toContainText('OVERDUE · 1');
    await board.getByTestId('task-row').filter({ hasText: 'Renew insurance' }).getByRole('button', { name: 'toggle' }).click();
    await expect(board).not.toContainText('Renew insurance');
    const t = await page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1')).tasks.find(x => x.id === 't-late'));
    expect(t.done).toBe(true);
  });

  test('the timer card on Today drives the same timer as the Focus tab', async ({ page }) => {
    await boot(page);
    await page.getByTestId('cafe-timer').getByRole('button', { name: /Start 25m focus/ }).click();
    await goTab(page, 'Focus');
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  });

  test('tasks are library cards with a due stamp', async ({ page }) => {
    await boot(page);
    await goTab(page, 'Tasks');
    await expect(page.getByTestId('cafe-task-stats')).toContainText('Overdue');
    const stamps = page.getByTestId('due-stamp');
    await expect(stamps).toHaveText(['Due today', '2d overdue']);
  });

  test('the other themes are untouched: no scene, no hero, the old task list', async ({ page }) => {
    await boot(page, {});
    await page.evaluate(() => localStorage.setItem('madinah_theme', 'night'));
    await page.reload(); await mounted(page);
    await expect(page.getByTestId('cafe-scene')).toHaveCount(0);
    await expect(page.getByTestId('cafe-hero')).toHaveCount(0);
    await expect(page.getByTestId('cafe-today')).toHaveCount(0);
  });
});
