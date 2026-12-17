import { test, expect } from './fixtures.js';

/* Routines: the steps a habit is made of, which change with the day and
   the time of day. The habit shows the routine due now; its steps tick
   off into the same day log as the habit, and the last step ticks the
   habit itself. */

const WED = '2026-12-16', THU = '2026-12-17';

const SKIN = {
  id: 'h-skin', name: 'Skincare', pillar: 'character', days: [0,1,2,3,4,5,6], created: 1,
  routine: [
    { id: 'r-am',  label: 'AM', part: 'morning', days: [],
      steps: [{ id: 'a1', text: 'Cleanser' }, { id: 'a2', text: 'SPF 50' }] },
    { id: 'r-ret', label: 'Retinol night', part: 'evening', days: [1,3,5],
      steps: [{ id: 'b1', text: 'Oil cleanse' }, { id: 'b2', text: 'Retinol' }] },
    { id: 'r-rec', label: 'Recovery night', part: 'evening', days: [0,2,4,6],
      steps: [{ id: 'c1', text: 'Oil cleanse' }, { id: 'c2', text: 'Ceramide cream' }] },
  ],
};
const GYM = {
  id: 'h-gym', name: 'Workout', pillar: 'combat', days: [1,2,3,4,5], created: 2,
  routine: [
    { id: 'w-push', label: 'Push', part: 'any', days: [1,4], steps: [{ id: 'p1', text: 'Bench press 4×8' }] },
    { id: 'w-legs', label: 'Legs', part: 'any', days: [3],   steps: [{ id: 'l1', text: 'Squat 5×5' }, { id: 'l2', text: 'Kettlebell swings' }] },
  ],
};
const PLAIN = { id: 'h-walk', name: 'Walk', pillar: 'combat', days: [0,1,2,3,4,5,6], created: 3 };

const STATE = (day, over = {}) => ({
  habits: [SKIN, GYM, PLAIN], tasks: [], blocks: [], logs: {}, people: [], pomodoroLogs: [],
  lists: [{ id: 'l-inbox', name: 'Inbox', color: '#9a9788' }],
  ui: { view: 'habits', selectedDate: day }, ...over,
});

const boot = async (page, { at, day, view = 'habits', state } = {}) => {
  await page.clock.install({ time: new Date(at) });
  await page.addInitScript(([s, v]) => {
    localStorage.setItem('madinah_v1', JSON.stringify(s));
    localStorage.setItem('madinah_ui_local_v1', JSON.stringify({ view: v, selectedDate: s.ui.selectedDate }));
  }, [state || STATE(day), view]);
  await page.goto('/');
  await page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });
};
const stored  = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1') || '{}'));
const routine = (page, habitId) => page.locator(`[data-testid="routine"][data-habit="${habitId}"]`).first();
const nameOf  = (page, habitId) => routine(page, habitId).getByTestId('routine-name');

test.describe('the routine due now', () => {
  test('follows the time of day: AM in the morning, the night routine in the evening', async ({ page }) => {
    await boot(page, { at: `${WED}T08:00:00`, day: WED });
    await expect(nameOf(page, 'h-skin')).toHaveText('AM');

    await page.clock.setFixedTime(new Date(`${WED}T19:30:00`));
    await page.reload();
    await expect(nameOf(page, 'h-skin')).toHaveText('Retinol night');
  });

  test('follows the day: a different night routine and a different workout on Thursday', async ({ page }) => {
    await boot(page, { at: `${WED}T19:30:00`, day: WED });
    await expect(nameOf(page, 'h-gym')).toHaveText('Legs');
    await expect(nameOf(page, 'h-skin')).toHaveText('Retinol night');

    await boot(page, { at: `${THU}T19:30:00`, day: THU });
    await expect(nameOf(page, 'h-gym')).toHaveText('Push');
    await expect(nameOf(page, 'h-skin')).toHaveText('Recovery night');
  });

  test('a habit without a routine shows none', async ({ page }) => {
    await boot(page, { at: `${WED}T19:30:00`, day: WED });
    await expect(routine(page, 'h-walk')).toHaveCount(0);
  });

  test('Today keeps to the chips — routines live on the Habits tab', async ({ page }) => {
    await boot(page, { at: `${WED}T19:30:00`, day: WED, view: 'today' });
    await expect(page.getByTestId('habit-chip').filter({ hasText: 'Skincare' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Habits', exact: true })).toHaveCount(0);
    await expect(page.getByTestId('routine')).toHaveCount(0);
  });
});

test.describe('the round habit buttons on Today', () => {
  test('a habit with a routine today opens it on the Habits tab instead of ticking', async ({ page }) => {
    await boot(page, { at: `${WED}T19:30:00`, day: WED, view: 'today' });
    await page.getByRole('button', { name: 'Open Skincare routine' }).click();

    const r = routine(page, 'h-skin');
    await expect(r.getByTestId('routine-toggle')).toHaveAttribute('aria-expanded', 'true');
    await expect(r.getByRole('button', { name: 'Tick Retinol' })).toBeInViewport();
    expect((await stored(page)).logs?.[WED]?.['h-skin']).toBeFalsy();               // nothing ticked on the way
    await expect(routine(page, 'h-gym').getByTestId('routine-toggle')).toHaveAttribute('aria-expanded', 'false');
  });

  test('a habit without one still ticks in place', async ({ page }) => {
    await boot(page, { at: `${WED}T19:30:00`, day: WED, view: 'today' });
    await page.getByRole('button', { name: 'Tick Walk' }).click();
    await expect(page.getByTestId('habit-chip').filter({ hasText: 'Walk' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('habit-chips')).toBeVisible();                     // still on Today
  });

  test('a day with no routine for the habit ticks it in place too', async ({ page }) => {
    await boot(page, { at: '2026-12-19T19:30:00', day: '2026-12-19', view: 'today',
      state: STATE('2026-12-19', { habits: [{ ...SKIN, routine: [SKIN.routine[1]] }] }) });   // Retinol night: Mon/Wed/Fri
    await expect(page.getByRole('button', { name: 'Tick Skincare' })).toBeVisible();
  });
});

test.describe('doing a routine', () => {
  test('steps tick into the day log, and the last of the day\'s steps ticks the habit', async ({ page }) => {
    await boot(page, { at: `${WED}T08:00:00`, day: WED });
    const r = routine(page, 'h-skin');
    await r.getByTestId('routine-toggle').click();
    await r.getByRole('button', { name: 'Tick Cleanser' }).click();
    await r.getByRole('button', { name: 'Tick SPF 50' }).click();
    await expect(r.getByTestId('routine-progress')).toHaveText('2/2');

    let s = await stored(page);
    expect(s.logs[WED]['step:h-skin:a1']).toBeTruthy();
    expect(s.logs[WED]['h-skin']).toBeFalsy();                 // the evening is still to do

    await r.getByTestId('routine-pick').filter({ hasText: 'Retinol night' }).click();
    await r.getByRole('button', { name: 'Tick Oil cleanse' }).click();
    await r.getByRole('button', { name: 'Tick Retinol' }).click();
    await expect(page.getByTestId('habit-row').filter({ hasText: 'Skincare' })).toHaveAttribute('data-done', '1');

    await r.getByRole('button', { name: 'Untick Retinol' }).click();
    s = await stored(page);
    expect(s.logs[WED]['step:h-skin:b2']).toBeFalsy();
    expect(s.logsOff[WED]['step:h-skin:b2']).toBeTruthy();     // recorded, so the sync merge can't bring it back
  });

  test('the routine chips mark the one due now and the ones finished', async ({ page }) => {
    await boot(page, { at: `${WED}T19:30:00`, day: WED,
      state: STATE(WED, { logs: { [WED]: { 'step:h-skin:a1': 1, 'step:h-skin:a2': 1 } } }) });
    const r = routine(page, 'h-skin');
    await r.getByTestId('routine-toggle').click();
    await expect(r.getByTestId('routine-pick')).toHaveText(['AM ✓', 'Retinol night · now']);
  });
});

test.describe('editing routines', () => {
  test('steps paste in from notes, one per line, bullets and all', async ({ page }) => {
    await boot(page, { at: `${WED}T09:00:00`, day: WED });
    await page.getByRole('button', { name: 'Edit Walk' }).click();
    await page.getByTestId('routine-add').click();
    await page.getByLabel('Routine 1 name').fill('Long walk');
    await page.getByLabel('Routine 1 steps').fill('- Stretch\n• 8k steps\n1. Water\n\n[ ] Log it');
    await page.getByLabel('Routine 1 days').getByRole('button', { name: 'Sat' }).click();
    await page.getByRole('button', { name: 'Save' }).click();

    await expect.poll(async () => (await stored(page)).habits.find(h => h.id === 'h-walk')?.routine?.[0]?.steps?.map(s => s.text))
      .toEqual(['Stretch', '8k steps', 'Water', 'Log it']);
    const v = (await stored(page)).habits.find(h => h.id === 'h-walk').routine[0];
    expect(v.label).toBe('Long walk');
    expect(v.days).toEqual([0, 1, 2, 3, 4, 5]);               // everything but Saturday
  });

  test('editing one step keeps the others, and today\'s ticks on them', async ({ page }) => {
    await boot(page, { at: `${WED}T19:30:00`, day: WED });
    await page.getByRole('button', { name: 'Edit Workout' }).click();
    const legs = page.getByTestId('routine-draft').nth(1);
    await legs.getByLabel('Routine 2 steps').fill('Squat 5×5\nKettlebell swings 3×20');
    await page.getByRole('button', { name: 'Save' }).click();

    await expect.poll(async () => (await stored(page)).habits.find(h => h.id === 'h-gym').routine[1].steps)
      .toEqual([{ id: 'l1', text: 'Squat 5×5' }, expect.objectContaining({ text: 'Kettlebell swings 3×20' })]);
  });

  test('a routine left with no steps is dropped', async ({ page }) => {
    await boot(page, { at: `${WED}T19:30:00`, day: WED });
    await page.getByRole('button', { name: 'Edit Workout' }).click();
    await page.getByLabel('Remove routine 1').click();
    await page.getByLabel('Routine 1 steps').fill('');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect.poll(async () => (await stored(page)).habits.find(h => h.id === 'h-gym').routine).toBe(null);
    await expect(routine(page, 'h-gym')).toHaveCount(0);
  });
});
