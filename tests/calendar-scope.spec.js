import { test, expect } from '@playwright/test';

/* Day / week / month on the Today tab.

   The three scopes are three drawings of the same data — the same
   resolved blocks, the same logs, the same selected date. What these
   tests pin down is that they agree: a block that repeats Mon–Fri shows
   up on five columns of the week and on every weekday cell of the
   month, and tapping any of those days lands the day view exactly
   there.

   The clock is pinned because the Today tab resets selectedDate to the
   real today on load (landToday) — without it these fixtures stop being
   "today" the day after they're written. 2026-07-29 is a Wednesday, and
   its week (Mon 27 Jul – Sun 2 Aug) deliberately straddles a month
   boundary. */

const DAILY = [0,1,2,3,4,5,6];

const BLOCKS = [
  { id: 'b-deep',    title: 'Deep work', pillar: 'tech',     start:  9*60, end: 11*60, every: [1,2,3,4,5] },
  { id: 'b-council', title: 'Council',   pillar: 'strategy', start: 14*60, end: 15*60, every: [1] },
];

const HABITS = [
  { id: 'h-fajr', name: 'Fajr in jama', pillar: 'deen', days: DAILY, created: 1, reminder: null },
  { id: 'h-gym',  name: 'Gym',          pillar: 'combat', days: [1,3,5], created: 1, reminder: null },
];

const STATE = (over = {}) => ({
  habits: HABITS, tasks: [], blocks: BLOCKS, logs: {}, people: [], pomodoroLogs: [],
  lists: [{ id: 'l-inbox', name: 'Inbox', color: '#9a9788' }],
  ui: { view: 'today', selectedDate: '2026-07-29' },
  ...over,
});

const boot = async (page, state = STATE()) => {
  await page.clock.install({ time: new Date('2026-07-29T09:30:00') });
  await page.addInitScript((s) => {
    if (!localStorage.getItem('madinah_v1')) localStorage.setItem('madinah_v1', JSON.stringify(s));
  }, state);
  await page.goto('/');
  await page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });
};

const stored     = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1') || '{}'));
const scope      = (page, name) => page.getByTestId(`scope-${name}`).click();
const weekBlock  = (page, title) => page.getByTestId('week-time-block').filter({ hasText: title });
const monthCell  = (page, date) => page.locator(`[data-testid="month-day"][data-date="${date}"]`);

test.describe('choosing a scope', () => {
  test('opens on the agenda — the day as a list, not a grid to scroll', async ({ page }) => {
    await boot(page);
    await expect(page.getByTestId('agenda')).toBeVisible();
    await expect(page.getByTestId('time-block')).toHaveCount(0);
    await expect(page.getByTestId('week-calendar')).toHaveCount(0);
    await expect(page.getByTestId('month-calendar')).toHaveCount(0);
  });

  test('the hour grid is still there, one tap away', async ({ page }) => {
    await boot(page);
    await scope(page, 'day');
    await expect(page.getByTestId('time-block').first()).toBeVisible();
    await expect(page.getByTestId('agenda')).toHaveCount(0);
  });

  test('week and month replace the timeline, not sit alongside it', async ({ page }) => {
    await boot(page);

    await scope(page, 'week');
    await expect(page.getByTestId('week-calendar')).toBeVisible();
    await expect(page.getByTestId('time-block')).toHaveCount(0);

    await scope(page, 'month');
    await expect(page.getByTestId('month-calendar')).toBeVisible();
    await expect(page.getByTestId('week-calendar')).toHaveCount(0);

    await scope(page, 'day');
    await expect(page.getByTestId('time-block').first()).toBeVisible();
  });

  test('the chosen scope survives a reload', async ({ page }) => {
    /* Device-local, deliberately kept out of the synced blob — so it has
       to be its own localStorage key, not part of state. */
    await boot(page);
    await scope(page, 'month');
    await expect(page.getByTestId('month-calendar')).toBeVisible();

    await page.reload();
    await page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });
    await expect(page.getByTestId('month-calendar')).toBeVisible();

    const s = await stored(page);
    expect(s.ui.todayScope).toBeUndefined();
  });
});

test.describe('the week', () => {
  test('runs Monday to Sunday over the week holding the selected day', async ({ page }) => {
    await boot(page);
    await scope(page, 'week');

    const headers = page.getByTestId('week-day-header');
    await expect(headers).toHaveCount(7);
    /* Mon 27 Jul → Sun 2 Aug, so the week crosses into August. */
    await expect(headers.nth(0)).toContainText('MON');
    await expect(headers.nth(0)).toContainText('27');
    await expect(headers.nth(6)).toContainText('SUN');
    await expect(headers.nth(6)).toContainText('2');
    await expect(page.getByTestId('period-label')).toHaveText('27 Jul – 2 Aug 2026');
  });

  test('a block appears on exactly the days it repeats on', async ({ page }) => {
    await boot(page);
    await scope(page, 'week');
    await expect(weekBlock(page, 'Deep work')).toHaveCount(5);   // Mon–Fri
    await expect(weekBlock(page, 'Council')).toHaveCount(1);     // Mondays only
  });

  test('stepping a period moves a whole week, not a day', async ({ page }) => {
    await boot(page);
    await scope(page, 'week');

    await page.getByTestId('period-next').click();
    await expect(page.getByTestId('period-label')).toHaveText('3–9 Aug 2026');
    await expect(page.getByTestId('week-day-header').nth(0)).toContainText('3');

    await page.getByTestId('period-prev').click();
    await page.getByTestId('period-prev').click();
    await expect(page.getByTestId('period-label')).toHaveText('20–26 Jul 2026');

    await page.getByTestId('period-today').click();
    await expect(page.getByTestId('period-label')).toHaveText('27 Jul – 2 Aug 2026');
  });

  test('tapping a date opens that day', async ({ page }) => {
    await boot(page);
    await scope(page, 'week');
    await page.getByRole('button', { name: 'Open Friday 31 July' }).click();

    await expect(page.getByTestId('week-calendar')).toHaveCount(0);
    await expect(page.locator('header')).toContainText('Friday');
    await expect(page.locator('header')).toContainText('31 July 2026');
    const s = await stored(page);
    expect(s.ui.selectedDate).toBe('2026-07-31');
  });

  test('clicking an empty hour drops the block on that column, not the selected day', async ({ page }) => {
    /* The whole point of adding from a week grid: the day you clicked
       is the day it lands on. Selected date is Wednesday throughout. */
    await boot(page);
    await scope(page, 'week');

    await page.getByLabel('Add block on Fri at 16:00').click();
    await page.getByPlaceholder('Deep work · Asbab al-Nuzul · etc.').fill("Jumu'ah prep");
    await page.getByRole('button', { name: 'Save block' }).click();

    await expect.poll(async () => (await stored(page)).blocks?.length, { timeout: 10_000 }).toBe(3);
    const saved = (await stored(page)).blocks.find(b => b.title === "Jumu'ah prep");
    expect(saved.every).toEqual([5]);     // Friday
    expect(saved.start).toBe(960);        // 16:00
  });
});

test.describe('the month', () => {
  test('draws whole weeks, dated from the month it is showing', async ({ page }) => {
    await boot(page);
    await scope(page, 'month');

    /* July 2026 starts on a Wednesday and ends on a Friday — five whole
       Monday-start weeks, 29 Jun through 2 Aug. */
    await expect(page.getByTestId('month-day')).toHaveCount(35);
    await expect(monthCell(page, '2026-06-29')).toBeVisible();
    await expect(monthCell(page, '2026-08-02')).toBeVisible();
    await expect(page.getByTestId('period-label')).toHaveText('July 2026');
  });

  test('stepping a period moves a whole month', async ({ page }) => {
    await boot(page);
    await scope(page, 'month');

    await page.getByTestId('period-next').click();
    await expect(page.getByTestId('period-label')).toHaveText('August 2026');
    await expect(page.getByTestId('month-day')).toHaveCount(42);

    await page.getByTestId('period-today').click();
    await expect(page.getByTestId('period-label')).toHaveText('July 2026');
  });

  test('a day shows how many of its habits are done', async ({ page }) => {
    /* Wednesday runs Fajr only (Gym is Mon/Wed/Fri — so Wed runs both).
       28 Jul is a Tuesday: Fajr only, and it is ticked. */
    await boot(page, STATE({ logs: { '2026-07-28': { 'h-fajr': 1 }, '2026-07-29': { 'h-fajr': 1 } } }));
    await scope(page, 'month');

    await expect(monthCell(page, '2026-07-28')).toHaveAttribute('data-habits', '1/1');
    await expect(monthCell(page, '2026-07-29')).toHaveAttribute('data-habits', '1/2');
  });

  test('tapping a day opens it', async ({ page }) => {
    await boot(page);
    await scope(page, 'month');
    await monthCell(page, '2026-07-16').click();

    await expect(page.getByTestId('month-calendar')).toHaveCount(0);
    await expect(page.locator('header')).toContainText('16 July 2026');
    const s = await stored(page);
    expect(s.ui.selectedDate).toBe('2026-07-16');
  });

  test('tasks due that day are counted on the cell', async ({ page }) => {
    await boot(page, STATE({ tasks: [
      { id: 't1', title: 'File accounts', due: '2026-07-30', done: false, quadrant: 'do', created: 1 },
      { id: 't2', title: 'Call Yusuf',    due: '2026-07-30', done: false, quadrant: 'do', created: 1 },
      { id: 't3', title: 'Done already',  due: '2026-07-30', done: true,  quadrant: 'do', created: 1 },
    ] }));
    await scope(page, 'month');
    /* Three tasks on the day, one already done — the badge counts what
       is still outstanding. */
    await expect(monthCell(page, '2026-07-30').getByTestId('month-due')).toHaveText('2');
  });
});

/* A 24-hour view is mostly empty of anything you need right now — the
   day timeline and the week grid both used to open scrolled to the top,
   so "where am I" meant scrolling to go and find out. They should land
   already there instead.

   These read the container's real clientHeight rather than assuming a
   pixel value, so they hold regardless of the test browser's actual
   viewport — what's asserted is the RELATIONSHIP (a fifth of the way
   down from the top of whatever's visible), not a specific number. */
test.describe('landing on now, without scrolling to find it', () => {
  const TIMELINE_HOUR_PX = 56;
  const nowTopFor = (hh, mm) => ((hh * 60 + mm) / 60) * TIMELINE_HOUR_PX;
  const scrollGeometry = (locator) => locator.evaluate(el => ({ scrollTop: el.scrollTop, clientHeight: el.clientHeight }));
  const expectLandedOn = async (locator, hh, mm) => {
    const { scrollTop, clientHeight } = await scrollGeometry(locator);
    const expected = Math.max(0, nowTopFor(hh, mm) - clientHeight * 0.2);
    expect(scrollTop).toBeGreaterThan(0);
    expect(Math.abs(scrollTop - expected)).toBeLessThanOrEqual(2);
  };

  test('the day timeline opens already scrolled to now', async ({ page }) => {
    await boot(page); // clock pinned at 2026-07-29T09:30:00 — today
    await scope(page, 'day');
    await expectLandedOn(page.getByTestId('timeline-scroll'), 9, 30);
  });

  test('a day that is not today does not get scrolled to any "now" position', async ({ page }) => {
    /* Seeding selectedDate directly to a non-today date isn't reachable
       here: the Today tab always resets to the real today on load
       (landToday) — the only way to a different day is to navigate
       there, same as a real user would. Stepping to it must leave the
       scroll exactly where it already was, not reset it to the top —
       there is a "now" line only on today, so there is nothing for the
       effect to do on any other day. */
    await boot(page); // lands on today, already auto-scrolled
    await scope(page, 'day');
    const scroller = page.getByTestId('timeline-scroll');
    const { scrollTop: landed } = await scrollGeometry(scroller);
    expect(landed).toBeGreaterThan(0);

    await page.getByRole('button', { name: 'Previous day' }).click(); // yesterday
    expect(await scroller.evaluate(el => el.scrollTop)).toBe(landed);
  });

  test('stepping back to today re-triggers the landing', async ({ page }) => {
    await boot(page);
    await scope(page, 'day');
    const scroller = page.getByTestId('timeline-scroll');

    await page.getByRole('button', { name: 'Previous day' }).click(); // yesterday
    await scroller.evaluate(el => { el.scrollTop = 5; }); // as if the user had scrolled around

    await page.getByRole('button', { name: 'TODAY', exact: true }).click();
    await expectLandedOn(scroller, 9, 30); // snaps back, overriding the manual scroll
  });

  test('a manual scroll survives an unrelated re-render', async ({ page }) => {
    /* nowMin ticks every 30s while the app is open, and any other state
       change re-renders the timeline too — neither should drag the view
       back to "now" out from under someone who scrolled away on
       purpose. Only a change of DAY does that. */
    await boot(page);
    await scope(page, 'day');
    const scroller = page.getByTestId('timeline-scroll');
    await scroller.evaluate(el => { el.scrollTop = 5; });

    await page.getByRole('button', { name: 'Tick Fajr in jama' }).first().click();
    await page.waitForTimeout(150);

    expect(await scroller.evaluate(el => el.scrollTop)).toBe(5);
  });

  test("the week grid lands on today's column the same way", async ({ page }) => {
    await boot(page);
    await scope(page, 'week');
    await expectLandedOn(page.getByTestId('week-scroll'), 9, 30);
  });

  test('paging to a week without today leaves the scroll exactly where it was', async ({ page }) => {
    /* The grid doesn't remount between weeks, so there is a real scroll
       position to protect here — paging away must not reset it to the
       top any more than it should drag it to some new "now" that isn't
       on screen. Only landing on a week that DOES hold today acts on
       the scroll at all. */
    await boot(page);
    await scope(page, 'week');
    const scroller = page.getByTestId('week-scroll');
    const { scrollTop: landed } = await scrollGeometry(scroller);
    expect(landed).toBeGreaterThan(0); // sanity: this week did land on today

    await page.getByTestId('period-next').click(); // 3–9 Aug — no "now" column in it
    expect(await scroller.evaluate(el => el.scrollTop)).toBe(landed);
  });

  test('paging back to the week holding today re-triggers the landing', async ({ page }) => {
    await boot(page);
    await scope(page, 'week');
    await page.getByTestId('period-next').click();
    const scroller = page.getByTestId('week-scroll');

    await page.getByTestId('period-today').click();
    await expectLandedOn(scroller, 9, 30);
  });
});

/* ============================================================
   The agenda
   ------------------------------------------------------------
   The day as a list rather than a grid: what happens, in order, with
   the empty stretches stated instead of scrolled through. Same blocks,
   same salah, same ticks as the hour grid — a second drawing of one
   day's data, not a second copy of it.
   ============================================================ */
test.describe('the agenda', () => {
  const row  = (page) => page.getByTestId('agenda-row');
  const gap  = (page) => page.getByTestId('agenda-gap');

  /* A morning with deliberate holes in it: 09:00–11:00 and 14:00–15:00
     on the Wednesday the clock is pinned to, so the gap between them is
     a known 3h. */
  const DAY = STATE({ blocks: [
    { id: 'b-deep',    title: 'Deep work', pillar: 'tech',     start:  9*60, end: 11*60, every: [1,2,3,4,5] },
    { id: 'b-council', title: 'Council',   pillar: 'strategy', start: 14*60, end: 15*60, every: [3] },
  ] });

  test('lists what happens, in order, with times and lengths', async ({ page }) => {
    await boot(page, DAY);
    await expect(row(page)).toHaveCount(2);
    await expect(row(page).nth(0)).toContainText('Deep work');
    await expect(row(page).nth(0)).toContainText('09:00–11:00');
    await expect(row(page).nth(0)).toContainText('2h');
    await expect(row(page).nth(1)).toContainText('Council');
    await expect(row(page).nth(1)).toContainText('1h');
  });

  test('states the empty stretches rather than drawing them to scale', async ({ page }) => {
    /* The whole reason for the list: three hours of nothing is one line
       here and three screens of blank grid in the hour view. */
    await boot(page, DAY);
    await expect(gap(page)).toHaveCount(1);
    await expect(gap(page).first()).toContainText('3h free');
  });

  test('a gap too small to use is not called free time', async ({ page }) => {
    await boot(page, STATE({ blocks: [
      { id: 'b-a', title: 'A', pillar: 'tech', start: 9*60,      end: 10*60,     every: [1,2,3,4,5] },
      { id: 'b-b', title: 'B', pillar: 'tech', start: 10*60 + 5, end: 11*60,     every: [1,2,3,4,5] },
    ] }));
    await expect(row(page)).toHaveCount(2);
    await expect(gap(page)).toHaveCount(0);   // five minutes is a join, not a gap
  });

  test('overlapping blocks do not invent a gap between them', async ({ page }) => {
    await boot(page, STATE({ blocks: [
      { id: 'b-a', title: 'A', pillar: 'tech', start:  9*60, end: 12*60, every: [1,2,3,4,5] },
      { id: 'b-b', title: 'B', pillar: 'tech', start: 10*60, end: 11*60, every: [1,2,3,4,5] },
    ] }));
    await expect(row(page)).toHaveCount(2);
    await expect(gap(page)).toHaveCount(0);
  });

  test('now sits where it actually falls in the day', async ({ page }) => {
    // Clock is 09:30 — inside Deep work, so after it and before Council.
    await boot(page, DAY);
    await expect(page.getByTestId('agenda-now')).toHaveCount(1);
    await expect(page.getByTestId('agenda-now')).toContainText('09:30');

    const order = await page.locator('[data-testid="agenda-row"], [data-testid="agenda-now"]')
      .evaluateAll(els => els.map(e => e.dataset.testid));
    expect(order).toEqual(['agenda-row', 'agenda-now', 'agenda-row']);
  });

  test('a day that is not today carries no now marker', async ({ page }) => {
    await boot(page, DAY);
    await page.getByRole('button', { name: 'Previous day' }).click();
    await expect(page.getByTestId('agenda-now')).toHaveCount(0);
  });

  test('a habit on the calendar can be ticked from its row', async ({ page }) => {
    await boot(page, STATE({ blocks: [{ id: 'b-h-fajr', habitId: 'h-fajr', start: 6*60, end: 6*60+30 }] }));
    await row(page).getByRole('button', { name: 'Tick Fajr in jama' }).click();

    await expect.poll(async () => (await stored(page)).logs?.['2026-07-29']?.['h-fajr'], { timeout: 10_000 }).toBeTruthy();
    await expect(row(page).first()).toHaveAttribute('data-done', '1');
  });

  test('an empty day says so, and offers the way out of it', async ({ page }) => {
    await boot(page, STATE({ blocks: [] }));
    await expect(page.getByTestId('agenda')).toContainText('Nothing blocked in for this day');
    await expect(row(page)).toHaveCount(0);
  });

  test('a plain block ticks off too — everything on the day does', async ({ page }) => {
    /* A block standing for nothing but itself ("Wake up") still has a
       done state: it happened, or it didn't. */
    await boot(page, DAY);
    await row(page).filter({ hasText: 'Deep work' })
      .getByRole('button', { name: 'Tick Deep work' }).click();

    await expect.poll(async () => (await stored(page)).logs?.['2026-07-29']?.['b-deep'],
      { timeout: 10_000 }).toBeTruthy();
    await expect(row(page).filter({ hasText: 'Deep work' })).toHaveAttribute('data-done', '1');
  });

  test('and ticking it makes it neither a task nor a habit', async ({ page }) => {
    /* The tick is a mark in the day's log under the block's own id.
       Nothing is promoted on the way: the task list and the habit list
       are exactly as long afterwards as they were before. */
    await boot(page, DAY);
    const before = await stored(page);
    await row(page).filter({ hasText: 'Deep work' })
      .getByRole('button', { name: 'Tick Deep work' }).click();
    await expect.poll(async () => (await stored(page)).logs?.['2026-07-29']?.['b-deep'],
      { timeout: 10_000 }).toBeTruthy();

    const after = await stored(page);
    expect(after.tasks).toHaveLength(before.tasks.length);
    expect(after.habits).toHaveLength(before.habits.length);
  });

  test('un-ticking a plain block is recorded, not merely dropped', async ({ page }) => {
    await boot(page, DAY);
    const tickRow = row(page).filter({ hasText: 'Deep work' });
    await tickRow.getByRole('button', { name: 'Tick Deep work' }).click();
    await expect(tickRow).toHaveAttribute('data-done', '1');

    await tickRow.getByRole('button', { name: 'Untick Deep work' }).click();
    await expect(tickRow).not.toHaveAttribute('data-done', '1');
    await expect.poll(async () => {
      const st = await stored(page);
      return !!st.logsOff?.['2026-07-29']?.['b-deep'] && !st.logs?.['2026-07-29']?.['b-deep'];
    }, { timeout: 10_000 }).toBe(true);
  });

  test('the tick is the same one the hour grid shows', async ({ page }) => {
    await boot(page, DAY);
    await row(page).filter({ hasText: 'Deep work' })
      .getByRole('button', { name: 'Tick Deep work' }).click();
    await expect(row(page).filter({ hasText: 'Deep work' })).toHaveAttribute('data-done', '1');

    await scope(page, 'day');
    const grid = page.getByTestId('time-block').filter({ hasText: 'Deep work' }).first();
    await expect(grid.locator('.tick.on')).toHaveCount(1);
  });

  test('a task block still completes the task, not a log entry of its own', async ({ page }) => {
    /* "Everything ticks" must not flatten the three kinds into one: a
       block standing for a task has a task to complete, and that is
       still where the tick has to land. */
    await boot(page, STATE({
      tasks:  [{ id: 't-1', title: 'Write the deck', listId: 'l-inbox', quadrant: 'do', done: false, created: 1 }],
      blocks: [{ id: 'b-t1', taskId: 't-1', date: '2026-07-29', start: 9*60, end: 10*60 }],
    }));
    await row(page).getByRole('button', { name: 'Tick Write the deck' }).click();

    await expect.poll(async () => (await stored(page)).tasks?.[0]?.done, { timeout: 10_000 }).toBe(true);
    expect((await stored(page)).logs?.['2026-07-29']?.['b-t1']).toBeFalsy();
  });

  test('the prayer-times controls come with it, not just with the grid', async ({ page }) => {
    /* They own the location prompt and the manual fallback. Left in the
       hour grid, defaulting to the agenda would have hidden the only
       route to loading prayer times at all. */
    await boot(page, DAY);
    await expect(page.getByTestId('agenda').getByText('SALAH')).toBeVisible();
    await expect(page.getByTestId('agenda').getByRole('button', { name: /GET LOCATION|RESYNC/ })).toBeVisible();
  });
});

/* Things that happen inside other things.

   A prayer lands in the middle of a study block; a call lands in the
   middle of a workshop. Drawn as two rival rows at the same level, the
   day reads as a clash it isn't. Nested, it reads as what it is: the
   study block, with a prayer in it. */
test.describe('one thing inside another', () => {
  const row   = (page) => page.getByTestId('agenda-row');
  const gap   = (page) => page.getByTestId('agenda-gap');
  const depths = (page) => row(page).evaluateAll(els => els.map(e => Number(e.dataset.depth)));
  const ids    = (page) => row(page).evaluateAll(els => els.map(e => e.dataset.block));

  test('the shorter one is nested under the longer, in order', async ({ page }) => {
    await boot(page, STATE({ blocks: [
      { id: 'b-study', title: 'Study',  pillar: 'tech', start:  9*60, end: 17*60, every: [1,2,3,4,5] },
      { id: 'b-call',  title: 'Call',   pillar: 'tech', start: 13*60, end: 13*60+30, every: [1,2,3,4,5] },
    ] }));
    await expect(row(page)).toHaveCount(2);
    expect(await ids(page)).toEqual(['b-study', 'b-call']);
    expect(await depths(page)).toEqual([0, 1]);
  });

  test('a nested thing does not cut a gap out of its parent', async ({ page }) => {
    /* Eight hours of study with a half-hour call in it is not "4h free,
       call, 3.5h free" — the time either side of the call is still
       study, and it is already on the screen. */
    await boot(page, STATE({ blocks: [
      { id: 'b-study', title: 'Study', pillar: 'tech', start:  9*60, end: 17*60, every: [1,2,3,4,5] },
      { id: 'b-call',  title: 'Call',  pillar: 'tech', start: 13*60, end: 13*60+30, every: [1,2,3,4,5] },
    ] }));
    await expect(gap(page)).toHaveCount(0);
  });

  test('the parent says how much of it is already spoken for', async ({ page }) => {
    /* Eight clear hours is what an eight-hour block looks like until it
       tells you three of them are booked. */
    await boot(page, STATE({ blocks: [
      { id: 'b-study', title: 'Study',   pillar: 'tech',     start:  9*60, end: 17*60,    every: [1,2,3,4,5] },
      { id: 'b-call',  title: 'Standup', pillar: 'strategy', start: 11*60, end: 11*60+15, every: [1,2,3,4,5] },
      { id: 'b-1to1',  title: '1:1',     pillar: 'strategy', start: 13*60, end: 13*60+30, every: [1,2,3,4,5] },
      { id: 'b-rev',   title: 'Review',  pillar: 'strategy', start: 15*60, end: 16*60,    every: [1,2,3,4,5] },
    ] }));
    await expect(row(page).filter({ hasText: 'Study' })).toContainText('3 inside');
    /* Only the container says it — the things inside contain nothing. */
    await expect(page.getByTestId('agenda-inside')).toHaveCount(1);
  });

  test('it counts everything inside, not just what sits directly under it', async ({ page }) => {
    await boot(page, STATE({ blocks: [
      { id: 'b-study', title: 'Study',   pillar: 'tech',     start:  9*60, end: 17*60,    every: [1,2,3,4,5] },
      { id: 'b-block', title: 'Workshop',pillar: 'strategy', start: 10*60, end: 14*60,    every: [1,2,3,4,5] },
      { id: 'b-call',  title: 'Standup', pillar: 'strategy', start: 11*60, end: 11*60+15, every: [1,2,3,4,5] },
    ] }));
    await expect(row(page).filter({ hasText: 'Study' })).toContainText('2 inside');
    await expect(row(page).filter({ hasText: 'Workshop' })).toContainText('1 inside');
  });

  test('a block with nothing in it says nothing', async ({ page }) => {
    await boot(page, STATE({ blocks: [
      { id: 'b-a', title: 'A', pillar: 'tech',     start:  9*60, end: 11*60, every: [1,2,3,4,5] },
      { id: 'b-b', title: 'B', pillar: 'strategy', start: 14*60, end: 15*60, every: [1,2,3,4,5] },
    ] }));
    await expect(row(page)).toHaveCount(2);
    await expect(page.getByTestId('agenda-inside')).toHaveCount(0);
  });

  test('a partial overlap is a clash, and stays side by side', async ({ page }) => {
    /* Neither contains the other, so neither is subordinate to it —
       nesting here would claim a relationship that isn't there. */
    await boot(page, STATE({ blocks: [
      { id: 'b-a', title: 'A', pillar: 'tech', start:  9*60, end: 12*60, every: [1,2,3,4,5] },
      { id: 'b-b', title: 'B', pillar: 'tech', start: 11*60, end: 13*60, every: [1,2,3,4,5] },
    ] }));
    expect(await depths(page)).toEqual([0, 0]);
  });

  test('two things filling exactly the same slot are a clash, not a nest', async ({ page }) => {
    await boot(page, STATE({ blocks: [
      { id: 'b-a', title: 'A', pillar: 'tech', start: 9*60, end: 11*60, every: [1,2,3,4,5] },
      { id: 'b-b', title: 'B', pillar: 'tech', start: 9*60, end: 11*60, every: [1,2,3,4,5] },
    ] }));
    expect(await depths(page)).toEqual([0, 0]);
  });

  test('what follows the parent still gets its gap measured from the parent', async ({ page }) => {
    await boot(page, STATE({ blocks: [
      { id: 'b-study', title: 'Study', pillar: 'tech',     start:  9*60, end: 12*60, every: [1,2,3,4,5] },
      { id: 'b-call',  title: 'Call',  pillar: 'tech',     start: 10*60, end: 10*60+30, every: [1,2,3,4,5] },
      { id: 'b-later', title: 'Later', pillar: 'strategy', start: 14*60, end: 15*60, every: [1,2,3,4,5] },
    ] }));
    await expect(gap(page)).toHaveCount(1);
    await expect(gap(page).first()).toContainText('2h free');   // 12:00 → 14:00
  });
});

/* Prayer times land in the middle of whatever else is booked, which is
   the case nesting exists for — and they tick off like anything else. */
test.describe('prayer inside a booked block', () => {
  const LOC = { lat: 51.5, lon: -0.12 };
  const TIMINGS = { Fajr: '04:20 (BST)', Dhuhr: '13:10 (BST)', Asr: '17:20 (BST)',
                    Maghrib: '21:00 (BST)', Isha: '22:30 (BST)' };

  const withSalah = async (page) => {
    await page.route('**api.aladhan.com/v1/calendar/**', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ data: Array.from({ length: 31 }, (_, i) => ({
        date: { gregorian: { date: `${String(i+1).padStart(2,'0')}-07-2026` } }, timings: TIMINGS,
      })) }),
    }));
    await boot(page, STATE({
      blocks: [{ id: 'b-study', title: 'Study', pillar: 'tech', start: 9*60, end: 17*60, every: [1,2,3,4,5] }],
      ui: { view: 'today', selectedDate: '2026-07-29', salahLoc: LOC },
    }));
  };

  test('Dhuhr sits inside the study block rather than beside it', async ({ page }) => {
    await withSalah(page);
    const dhuhr = page.getByTestId('agenda-row').filter({ hasText: 'Dhuhr' });
    await expect(dhuhr).toHaveCount(1);
    await expect(dhuhr).toHaveAttribute('data-depth', '1');
    await expect(page.getByTestId('agenda-row').filter({ hasText: 'Study' }))
      .toHaveAttribute('data-depth', '0');
  });

  test('and Asr, which the study block does not reach, does not', async ({ page }) => {
    await withSalah(page);   // Asr 17:20, study ends 17:00
    await expect(page.getByTestId('agenda-row').filter({ hasText: 'Asr' }))
      .toHaveAttribute('data-depth', '0');
  });

  test('a prayer ticks off like everything else on the day', async ({ page }) => {
    await withSalah(page);
    await page.getByTestId('agenda-row').filter({ hasText: 'Dhuhr' })
      .getByRole('button', { name: 'Tick Dhuhr' }).click();

    /* Under the prayer's own stable id — it is not a habit and must not
       become one. */
    await expect.poll(async () => (await stored(page)).logs?.['2026-07-29']?.['salah-Dhuhr'],
      { timeout: 10_000 }).toBeTruthy();
    await expect(page.getByTestId('agenda-row').filter({ hasText: 'Dhuhr' }))
      .toHaveAttribute('data-done', '1');
    expect((await stored(page)).habits).toHaveLength(2);   // the two seeded ones
  });
});

test.describe('the week strip', () => {
  const strip = (page) => page.getByTestId('week-strip');
  const day   = (page, k) => page.locator(`[data-testid="week-strip-day"][data-date="${k}"]`);

  test('shows the week around the selected day, Monday first', async ({ page }) => {
    await boot(page);
    await expect(strip(page).getByTestId('week-strip-day')).toHaveCount(7);
    await expect(strip(page)).toContainText('MON');
    await expect(day(page, '2026-07-27')).toBeVisible();   // Monday
    await expect(day(page, '2026-08-02')).toBeVisible();   // Sunday
  });

  test('tapping a date moves the day without leaving the agenda', async ({ page }) => {
    await boot(page);
    await day(page, '2026-07-31').click();
    await expect(page.getByTestId('agenda')).toBeVisible();
    expect((await stored(page)).ui.selectedDate).toBe('2026-07-31');
    await expect(day(page, '2026-07-31')).toHaveAttribute('aria-current', 'date');
  });

  test('it comes along to the hour grid, but not to week or month', async ({ page }) => {
    /* On week and month the grid already is the date picker — a second
       one above it would be two things to tap for one job. */
    await boot(page);
    await scope(page, 'day');
    await expect(strip(page)).toBeVisible();

    await scope(page, 'week');
    await expect(strip(page)).toHaveCount(0);
    await scope(page, 'month');
    await expect(strip(page)).toHaveCount(0);
  });
});

test.describe('the habit chips', () => {
  const chip = (page, name) => page.getByTestId('habit-chip').filter({ hasText: name });

  test('the day\'s habits are tickable without going to find them', async ({ page }) => {
    await boot(page);
    // Wednesday: Fajr runs daily, Gym on Mon/Wed/Fri.
    await expect(page.getByTestId('habit-chip')).toHaveCount(2);

    await chip(page, 'Fajr in jama').click();
    await expect.poll(async () => (await stored(page)).logs?.['2026-07-29']?.['h-fajr'], { timeout: 10_000 }).toBeTruthy();
    await expect(chip(page, 'Fajr in jama')).toHaveAttribute('aria-pressed', 'true');
  });

  test('a chip and the checklist are two views of one log', async ({ page }) => {
    await boot(page);
    await chip(page, 'Gym').click();
    await expect(page.getByTestId('checklist-habit').filter({ hasText: 'Gym' })
      .getByRole('button', { name: 'Untick Gym' })).toBeVisible();
  });

  test('ticking a chip marks the corresponding agenda block as done', async ({ page }) => {
    /* A habit that has a time slot appears both as a chip above the
       timeline AND as a block row in the timeline itself. Ticking the
       chip must make the block row reflect done — they are two views of
       the same log entry. */
    await boot(page, STATE({ blocks: [{ id: 'b-h-fajr', habitId: 'h-fajr', start: 6*60, end: 6*60+30 }] }));
    const agendaBlock = page.getByTestId('agenda-row').filter({ hasText: 'Fajr in jama' }).first();
    await expect(agendaBlock).not.toHaveAttribute('data-done', '1');

    await chip(page, 'Fajr in jama').click();
    await expect(chip(page, 'Fajr in jama')).toHaveAttribute('aria-pressed', 'true');
    await expect(agendaBlock).toHaveAttribute('data-done', '1');
  });

  test('ticking a checklist habit marks the corresponding agenda block as done', async ({ page }) => {
    /* The same log entry drives both the checklist tick and the agenda
       block's done state — ticking via the checklist must propagate. */
    await boot(page, STATE({ blocks: [{ id: 'b-h-fajr', habitId: 'h-fajr', start: 6*60, end: 6*60+30 }] }));
    const agendaBlock = page.getByTestId('agenda-row').filter({ hasText: 'Fajr in jama' }).first();
    await expect(agendaBlock).not.toHaveAttribute('data-done', '1');

    await page.getByTestId('checklist-habit').filter({ hasText: 'Fajr in jama' })
      .getByRole('button', { name: 'Tick Fajr in jama' }).click();
    await expect(agendaBlock).toHaveAttribute('data-done', '1');
  });

  test('only the agenda carries them — the grid has its own blocks', async ({ page }) => {
    await boot(page);
    await expect(page.getByTestId('habit-chips')).toBeVisible();
    await scope(page, 'day');
    await expect(page.getByTestId('habit-chips')).toHaveCount(0);
  });
});

/* An installed app on a phone sits in the background for days and opens
   on whatever day it was left showing. A stray tap onto tomorrow the
   night before meant the morning opened on tomorrow — no "now" line,
   because now isn't on it. Coming back after a real absence returns to
   today; a quick look away keeps the day you chose. */
test.describe('coming back to the app', () => {
  const setVisible = (page, visible) => page.evaluate((v) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (v ? 'visible' : 'hidden') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, visible);
  const selected = async (page) => (await stored(page)).ui?.selectedDate;

  test('after a while away, Today is back on today — with its now line', async ({ page }) => {
    await boot(page);
    await page.getByRole('button', { name: 'Next day' }).click();
    await expect.poll(() => selected(page)).toBe('2026-07-30');
    await expect(page.getByTestId('agenda-now')).toHaveCount(0);

    await setVisible(page, false);
    await page.clock.fastForward('20:00');            // twenty minutes away
    await setVisible(page, true);

    await expect.poll(() => selected(page)).toBe('2026-07-29');
    await expect(page.getByTestId('agenda-now')).toHaveCount(1);
  });

  test('a quick look away keeps the day you chose', async ({ page }) => {
    await boot(page);
    await page.getByRole('button', { name: 'Next day' }).click();
    await setVisible(page, false);
    await page.clock.fastForward('02:00');
    await setVisible(page, true);
    await page.waitForTimeout(300);
    expect(await selected(page)).toBe('2026-07-30');
  });
});
