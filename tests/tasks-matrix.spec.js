import { test, expect } from './fixtures.js';

/* Tasks and the Matrix share one tab: a List / Matrix switch at the top of
   the page, and no separate Matrix item in the nav. */

const STATE = (view = 'tasks') => ({
  habits: [], blocks: [], logs: {}, people: [], pomodoroLogs: [],
  lists: [{ id: 'l-inbox', name: 'Inbox', color: '#9a9788' }],
  tasks: [{ id: 't-1', title: 'File the tax return', listId: 'l-inbox', quadrant: 'do', done: false, created: 1 }],
  ui: { view },
});

const boot = async (page, view, { width = 1280, url = '/' } = {}) => {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(([s, v]) => {
    if (!localStorage.getItem('madinah_v1')) localStorage.setItem('madinah_v1', JSON.stringify(s));
    localStorage.setItem('madinah_ui_local_v1', JSON.stringify({ view: v }));
  }, [STATE(view), view]);
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });
};
const nav = (page) => page.locator('nav').first();

test.describe('Tasks and the Matrix on one page', () => {
  test('no Matrix in the nav; the Tasks tab switches between the list and the matrix', async ({ page }) => {
    await boot(page, 'today');
    await expect(nav(page).getByRole('button', { name: 'Matrix' })).toHaveCount(0);
    await nav(page).getByRole('button', { name: 'Tasks' }).click();

    await expect(page.getByTestId('task-mode-tasks')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('heading', { name: 'Lists' })).toBeVisible();           // the list, with its lists sidebar

    await page.getByTestId('task-mode-matrix').click();
    await expect(page.getByRole('heading', { name: 'Matrix' })).toBeVisible();
    await expect(page.getByText('File the tax return')).toBeVisible();
    await expect(nav(page).getByRole('button', { name: 'Tasks' })).toHaveAttribute('aria-pressed', 'true');   // still the Tasks tab

    await page.getByTestId('task-mode-tasks').click();
    await expect(page.getByRole('heading', { name: 'Lists' })).toBeVisible();
  });

  test('on a phone, the section menu has no Matrix and reads Tasks while on the matrix', async ({ page }) => {
    await boot(page, 'matrix', { width: 390 });
    const menu = page.getByLabel('Section');
    await expect(menu).toHaveValue('tasks');
    expect(await menu.locator('option').allTextContents()).not.toContain('Matrix');
    await expect(page.getByRole('heading', { name: 'Matrix' })).toBeVisible();
  });

  test('an old ?view=matrix link still opens the matrix', async ({ page }) => {
    await boot(page, 'today', { url: '/?view=matrix' });
    await expect(page.getByRole('heading', { name: 'Matrix' })).toBeVisible();
    await expect(page.getByTestId('task-mode-matrix')).toHaveAttribute('aria-pressed', 'true');
  });
});
