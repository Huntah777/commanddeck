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

test.describe('the habit waits for every routine of the day', () => {
  test('until then its tick opens the routine instead, and a step undone unticks it', async ({ page }) => {
    await boot(page, { at: `${WED}T08:00:00`, day: WED,
      state: STATE(WED, { logs: { [WED]: { 'step:h-skin:a1': 1, 'step:h-skin:a2': 1, 'step:h-skin:b1': 1 } } }) });
    // AM done, one of the night's two steps done: not yet.
    await page.getByRole('button', { name: 'Finish the Skincare routine to tick it' }).click();
    const r = routine(page, 'h-skin');
    await expect(r.getByTestId('routine-toggle')).toHaveAttribute('aria-expanded', 'true');
    expect((await stored(page)).logs[WED]['h-skin']).toBeFalsy();

    await r.getByTestId('routine-pick').filter({ hasText: 'Retinol night' }).click();
    await r.getByRole('button', { name: 'Tick Retinol' }).click();
    await expect(page.getByTestId('habit-row').filter({ hasText: 'Skincare' })).toHaveAttribute('data-done', '1');

    await r.getByRole('button', { name: 'Untick Retinol' }).click();
    await expect(page.getByTestId('habit-row').filter({ hasText: 'Skincare' })).toHaveAttribute('data-done', '0');
    await expect.poll(async () => (await stored(page)).logsOff?.[WED]?.['h-skin']).toBeTruthy();
  });

  test('its block on the agenda opens the routine too', async ({ page }) => {
    await boot(page, { at: `${WED}T07:00:00`, day: WED, view: 'today',
      state: STATE(WED, { blocks: [{ id: 'b-h-skin', habitId: 'h-skin', start: 7 * 60, end: 7 * 60 + 15 }] }) });
    await page.getByTestId('agenda-row').filter({ hasText: 'Skincare' }).getByRole('button', { name: /Tick|Untick|done/i }).first().click();
    await expect(routine(page, 'h-skin').getByTestId('routine-toggle')).toHaveAttribute('aria-expanded', 'true');
    expect((await stored(page)).logs?.[WED]?.['h-skin']).toBeFalsy();
  });
});

test.describe('workout steps', () => {
  const LIFT = (steps, over = {}) => STATE(WED, {
    habits: [{ ...GYM, routine: [{ id: 'w-legs', label: 'Legs', part: 'any', days: [3], steps }] }], ...over });
  const openGym = async (page) => {
    await routine(page, 'h-gym').getByTestId('routine-toggle').click();
  };
  const wlog = async (page, sid) => (await stored(page)).workoutLogs?.find(w => w.id === `wl-${WED}-h-gym-${sid}`);

  test('sets × reps at a weight: each set logs what was lifted, and the last set ticks the step and habit', async ({ page }) => {
    await boot(page, { at: `${WED}T18:00:00`, day: WED, state: LIFT([{ id: 'sq', text: 'Squat 3x5 @100kg' }]) });
    await openGym(page);
    const step = page.getByTestId('workout-step');
    await expect(step.getByTestId('workout-plan')).toHaveText('3 sets × 5 reps @ 100 kg');
    await expect(page.getByLabel('Squat set 1 reps')).toHaveValue('5');
    await expect(page.getByLabel('Squat set 1 weight')).toHaveValue('100');

    await page.getByRole('button', { name: 'Done: Squat set 1' }).click();
    await page.getByLabel('Squat set 2 reps').fill('4');
    await page.getByRole('button', { name: 'Done: Squat set 2' }).click();
    await page.getByLabel('Squat set 3 weight').fill('95');
    await page.getByLabel('Squat set 3 reps').fill('5');
    await page.getByRole('button', { name: 'Done: Squat set 3' }).click();

    await expect(step).toHaveAttribute('data-done', '1');
    await expect(page.getByTestId('habit-row').filter({ hasText: 'Workout' })).toHaveAttribute('data-done', '1');
    const w = await wlog(page, 'sq');
    expect(w.sets.map(s => [s.done, s.reps, s.weight])).toEqual([[true, 5, 100], [true, 4, 100], [true, 5, 95]]);

    await page.getByRole('button', { name: 'Undo: Squat set 2' }).click();
    await expect(step).toHaveAttribute('data-done', '0');
    await expect(page.getByTestId('habit-row').filter({ hasText: 'Workout' })).toHaveAttribute('data-done', '0');
  });

  test('a done set can be corrected, and the correction is kept', async ({ page }) => {
    await boot(page, { at: `${WED}T18:00:00`, day: WED, state: LIFT([{ id: 'sq', text: 'Squat 2x5 @100kg' }]) });
    await openGym(page);
    await page.getByRole('button', { name: 'Done: Squat set 1' }).click();
    await page.getByLabel('Squat set 1 reps').fill('3');
    await page.getByLabel('Squat set 1 weight').click();
    await expect.poll(async () => (await wlog(page, 'sq'))?.sets[0].reps).toBe(3);
  });

  test('last time is shown, and its weight carries over when the plan names none', async ({ page }) => {
    const prev = { id: 'wl-2026-12-09-h-gym-rows', date: '2026-12-09', habitId: 'h-gym', stepId: 'rows',
      sets: [{ done: true, reps: 10, weight: 40 }, { done: true, reps: 9, weight: 40 }], modifiedAt: 1 };
    await boot(page, { at: `${WED}T18:00:00`, day: WED,
      state: LIFT([{ id: 'rows', text: 'Rows 2x10' }], { workoutLogs: [prev] }) });
    await openGym(page);
    await expect(page.getByTestId('workout-last')).toHaveText('· last Wed: 40×10 · 40×9');
    await expect(page.getByLabel('Rows set 2 weight')).toHaveValue('40');
  });

  test('a timed round counts down, chimes, and ticks itself', async ({ page }) => {
    await boot(page, { at: `${WED}T18:00:00`, day: WED, state: LIFT([{ id: 'pl', text: 'Plank 2 x 1min' }]) });
    await openGym(page);
    await expect(page.getByTestId('workout-plan')).toHaveText('2 × 1 min');
    await page.getByRole('button', { name: 'Start timer: Plank round 1' }).click();
    await page.clock.runFor(30_000);
    await expect(page.getByTestId('round-timer-left').first()).toHaveText('0:30');
    await page.clock.runFor(31_000);
    await expect(page.getByTestId('workout-set').first()).toHaveAttribute('data-done', '1');
    await expect(page.getByTestId('workout-progress')).toHaveText('1/2');
  });

  test('an AMRAP with a cap counts down, then asks for the reps', async ({ page }) => {
    await boot(page, { at: `${WED}T18:00:00`, day: WED, state: LIFT([{ id: 'bu', text: 'Burpees AMRAP 2 x 5min' }]) });
    await openGym(page);
    await expect(page.getByTestId('workout-plan')).toHaveText('AMRAP in 5 min · 2 sets');
    await page.getByRole('button', { name: 'Start timer: Burpees set 1' }).click();
    await page.clock.runFor(301_000);
    await expect(page.getByLabel('Burpees set 1 reps')).toBeFocused();
    await expect(page.getByTestId('workout-set').first()).toHaveAttribute('data-done', '0');    // not done until the reps are in
    await page.keyboard.type('42');
    await page.getByRole('button', { name: 'Done: Burpees set 1' }).click();
    const w = await wlog(page, 'bu');
    expect([w.sets[0].reps, w.sets[0].secs]).toEqual([42, 300]);
  });

  test('an AMRAP without a cap gets a stopwatch, and keeps the time', async ({ page }) => {
    await boot(page, { at: `${WED}T18:00:00`, day: WED, state: LIFT([{ id: 'pu', text: 'Pull-ups AMRAP x3' }]) });
    await openGym(page);
    await page.getByRole('button', { name: 'Start stopwatch: Pull-ups set 1' }).click();
    await page.clock.runFor(45_000);
    await page.getByRole('button', { name: 'Pause stopwatch: Pull-ups set 1' }).click();
    await expect(page.getByTestId('round-timer-left').first()).toHaveText('0:45');
    await page.getByLabel('Pull-ups set 1 reps').fill('12');
    await page.getByRole('button', { name: 'Done: Pull-ups set 1' }).click();
    const w = await wlog(page, 'pu');
    expect([w.sets[0].reps, w.sets[0].secs]).toEqual([12, 45]);
  });

  test('EMOM: one clock for the block; each minute that ends ticks its round at what its row says', async ({ page }) => {
    await boot(page, { at: `${WED}T18:00:00`, day: WED, state: LIFT([{ id: 'kb', text: 'KB swings EMOM 3 min 10 reps @16kg' }]) });
    await openGym(page);
    await expect(page.getByTestId('workout-plan')).toHaveText('EMOM 3 min · 10 reps @ 16 kg');
    await expect(page.getByTestId('workout-set')).toHaveCount(3);
    await page.getByLabel('KB swings min 2 reps').fill('8');                 // planned to fall short in the second minute
    await page.getByLabel('KB swings min 2 weight').click();

    await page.getByRole('button', { name: 'Start EMOM: KB swings' }).click();
    await page.clock.runFor(20_000);
    await expect(page.getByTestId('emom-status')).toHaveText('Min 1 of 3');
    await expect(page.getByTestId('emom-left')).toHaveText('0:40');
    await page.clock.runFor(41_000);
    await expect(page.getByTestId('emom-status')).toHaveText('Min 2 of 3');
    await expect(page.getByTestId('workout-progress')).toHaveText('1/3');

    await page.clock.runFor(120_000);
    await expect(page.getByTestId('emom-status')).toHaveText('Done');
    await expect(page.getByTestId('workout-step')).toHaveAttribute('data-done', '1');
    const w = await wlog(page, 'kb');
    expect(w.sets.map(s => [s.done, s.reps, s.weight])).toEqual([[true, 10, 16], [true, 8, 16], [true, 10, 16]]);
  });

  test('EMOM: a missed minute can be undone, and pausing stops the clock', async ({ page }) => {
    await boot(page, { at: `${WED}T18:00:00`, day: WED, state: LIFT([{ id: 'cl', text: 'E2MOM 6 min: 3 cleans @60kg' }]) });
    await openGym(page);
    await expect(page.getByTestId('workout-plan')).toHaveText('Every 2 min × 3 · 3 reps @ 60 kg');
    await page.getByRole('button', { name: 'Start EMOM: cleans' }).click();
    await page.clock.runFor(121_000);
    await expect(page.getByTestId('emom-status')).toHaveText('Round 2 of 3');
    await page.getByRole('button', { name: 'Pause EMOM: cleans' }).click();
    await page.clock.runFor(300_000);
    await expect(page.getByTestId('emom-status')).toHaveText('Round 2 of 3');   // paused: no time passes

    await page.getByRole('button', { name: 'Undo: cleans round 1' }).click();
    await expect(page.getByTestId('workout-progress')).toHaveText('0/3');
  });

  test('the editor shows how each line was read, and a new weight keeps the exercise\'s history', async ({ page }) => {
    await boot(page, { at: `${WED}T18:00:00`, day: WED, state: LIFT([{ id: 'sq', text: 'Squat 5x5 @100kg' }]) });
    await page.getByRole('button', { name: 'Edit Workout' }).click();
    await page.getByLabel('Routine 1 steps').fill('Squat 5x5 @102.5kg\nPlank 3 x 1min\nAMRAP 10 min: burpees\nStretch');
    await expect(page.getByTestId('routine-preview').locator('li')).toHaveText([
      'Squat — 5 sets × 5 reps @ 102.5 kg', 'Plank — 3 × 1 min', 'burpees — AMRAP in 10 min']);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect.poll(async () => (await stored(page)).habits.find(h => h.id === 'h-gym').routine[0].steps[0])
      .toEqual({ id: 'sq', text: 'Squat 5x5 @102.5kg' });
  });
});
