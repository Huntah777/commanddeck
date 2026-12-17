import { test, expect } from './fixtures.js';
import { buildTodaysSchedule } from '../push-worker/index.js';

/* In-distress mode: when a lot is going on, only the essentials are asked
   of you. They're what Today and the Habits page show, what the day's %
   and the streaks count, and the only habits that remind you. The rest are
   resting: tickable, but missing one costs nothing. */

const DAILY = [0, 1, 2, 3, 4, 5, 6];
const DAY = '2026-07-29';   // a Wednesday
const H = (id, name, extra = {}) => ({ id, name, pillar: 'deen', days: DAILY, created: 1, reminder: null, ...extra });
const HABITS = [
  H('h-fard',    'Fard Prayers'),
  H('h-am',      'Morning adhkar'),
  H('h-pm',      'Evening adhkar'),
  H('h-quran',   "Qur'an - Daily"),
  H('h-walk',    '45 minute walk'),
  H('h-journal', 'Journal / reflection', { reminder: '20:20' }),
  H('h-cal',     'Callisthenics', { days: [2, 3, 5] }),
  H('h-kb',      'Kettlebells',   { days: [0, 6] }),
  H('h-stretch', 'Stretching',  { reminder: '07:15' }),
  H('h-skin',    'Skin Care'),
  H('h-fiction', 'Read Fiction'),
];
const ESSENTIAL = ['h-fard', 'h-am', 'h-pm', 'h-quran', 'h-walk', 'h-journal', 'h-cal', 'h-kb'];

const STATE = (over = {}) => ({
  habits: HABITS, tasks: [], blocks: [], logs: {}, people: [], pomodoroLogs: [],
  lists: [{ id: 'l-inbox', name: 'Inbox', color: '#9a9788' }],
  ui: { view: 'today', selectedDate: DAY, notif: true, timezone: 'Europe/London' },
  ...over,
});
const ON = (over = {}) => STATE({ admin: { distress: [{ start: '2026-07-27' }], essentials: ESSENTIAL }, ...over });

test.use({ timezoneId: 'Europe/London' });
const boot = async (page, state = STATE(), view = 'today') => {
  await page.clock.install({ time: new Date(`${DAY}T06:00:00+01:00`) });
  await page.addInitScript(([s, v]) => {
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'granted' });
    if (!localStorage.getItem('madinah_v1')) localStorage.setItem('madinah_v1', JSON.stringify({ ...s, ui: { ...s.ui, view: v } }));
    localStorage.setItem('madinah_ui_local_v1', JSON.stringify({ view: v }));
  }, [state, view]);
  await page.goto('/');
  await page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });
};
const stored = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1')));
const openCard = async (page) => {
  await page.getByTestId('admin-nav').getByRole('button', { name: 'Setup' }).click();
  return page.getByTestId('distress-card');
};

test.describe('in-distress mode', () => {
  test('suggests the essentials from the names: prayer, adhkar, Qur\'an, walk, journal, workouts', async ({ page }) => {
    await boot(page, STATE(), 'admin');
    const card = await openCard(page);
    const pressed = await card.getByTestId('essentials').getByRole('button', { pressed: true }).allTextContents();
    expect(pressed.sort()).toEqual(['45 minute walk', 'Callisthenics', 'Evening adhkar', 'Fard Prayers',
      'Journal / reflection', 'Kettlebells', 'Morning adhkar', "Qur'an - Daily"]);
    await expect(card).toContainText('SUGGESTED');
  });

  test('start it: the list is saved, and can be changed', async ({ page }) => {
    await boot(page, STATE(), 'admin');
    const card = await openCard(page);
    await card.getByRole('button', { name: 'Start distress mode' }).click();
    await expect(card).toContainText('On since');
    await expect.poll(async () => (await stored(page)).admin?.distress?.[0]?.start).toBe(DAY);
    expect((await stored(page)).admin.essentials.sort()).toEqual([...ESSENTIAL].sort());

    await card.getByTestId('essentials').getByRole('button', { name: 'Skin Care' }).click();
    await expect.poll(async () => (await stored(page)).admin.essentials).toContain('h-skin');

    await card.getByRole('button', { name: 'End distress mode' }).click();
    await expect(card.getByRole('button', { name: 'Start distress mode' })).toBeVisible();
  });

  test('Today asks only for the essentials; the rest are resting, out of the way', async ({ page }) => {
    await boot(page, ON());
    await expect(page.getByTestId('distress-banner')).toContainText('3 habits are resting');
    const asked = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Habits', exact: true }) }).getByTestId('checklist-habit');
    await expect(asked.filter({ visible: true })).toHaveCount(7);                                  // Kettlebells isn't on a Wednesday
    await expect(page.getByTestId('resting-habits')).toContainText('RESTING · 3');
    await expect(page.getByTestId('distress-on')).toContainText('ESSENTIALS ONLY');
  });

  test('the day is done when the essentials are, and a resting miss breaks no streak', async ({ page }) => {
    const essentialsWed = ESSENTIAL.filter(id => id !== 'h-kb');
    const logs = { [DAY]: Object.fromEntries(essentialsWed.map(id => [id, 1])) };
    await boot(page, ON({ logs }));
    await expect(page.getByText('100%').first()).toBeVisible();          // the header's day %, essentials only

    const r = await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem('madinah_v1'));
      const h = s.habits.find(x => x.id === 'h-stretch');
      /* Ticked every day up to the 19th; in distress from the 20th, and not since —
         nine missed days, more than any grace covers. */
      for (let d = 1; d <= 19; d++) s.logs[`2026-07-${String(d).padStart(2, '0')}`] = { 'h-stretch': 1 };
      const on  = habitStreakRun({ ...s, admin: { ...s.admin, distress: [{ start: '2026-07-20' }] } }, h, parseKey('2026-07-29')).streak;
      const off = habitStreakRun({ ...s, admin: {} }, h, parseKey('2026-07-29')).streak;
      return { on, off };
    });
    expect(r.on).toBe(19);    // paused, not broken
    expect(r.off).toBe(0);    // without the mode, the run is gone
  });

  test('only the essentials remind: in the app\'s plan and the push worker\'s', async ({ page }) => {
    await boot(page, ON());
    const ids = await page.evaluate(() => buildPlan(JSON.parse(localStorage.getItem('madinah_v1'))).map(n => n.id));
    expect(ids).toContain('h-h-journal');
    expect(ids).not.toContain('h-h-stretch');

    const PARTS = { y: 2026, mo: 7, d: 29, dow: 3, key: DAY };
    const plan = async (st) => (await buildTodaysSchedule(st, 'Europe/London', PARTS)).schedule.map(n => n.id);
    const worker = await plan(ON());
    expect(worker).toContain('h-h-journal');
    expect(worker).not.toContain('h-h-stretch');
    expect(await plan(STATE())).toContain('h-h-stretch');   // and back to normal without it
  });

  test('the Habits page puts the resting ones under their own heading, still tickable', async ({ page }) => {
    await boot(page, ON(), 'habits');
    const resting = page.getByTestId('habit-list-resting');
    await expect(resting).toContainText('Stretching');
    await expect(page.getByTestId('habit-list')).not.toContainText('Stretching');
    await expect(page.getByTestId('habits-progress')).toContainText('0 / 7 DONE');
  });

  const NORMAL = [
    { id: 'b-stretch', habitId: 'h-stretch', start: 7 * 60 + 15, end: 7 * 60 + 30, alerts: true },   // a habit's slot
    { id: 'b-walk',  title: '45 minute walk', pillar: 'deen', start: 17 * 60, end: 17 * 60 + 45, every: DAILY, alerts: true },
    { id: 'b-work',  title: 'Deep work', pillar: 'tech', start: 9 * 60, end: 11 * 60, every: DAILY, alerts: true },
  ];
  const HEAVY = { id: 'b-heavy-walk', mode: 'distress', title: '45 minute walk', pillar: 'deen', start: 12 * 60, end: 12 * 60 + 20, every: DAILY, alerts: true };
  const row = (p, id) => p.locator(`[data-testid="agenda-row"][data-block="${id}"]`);

  test('in distress the agenda is a clean slate: only what was added for it shows', async ({ page }) => {
    await boot(page, ON({ blocks: [...NORMAL, HEAVY] }));
    await expect(row(page, 'b-heavy-walk')).toBeVisible();
    for (const b of NORMAL) await expect(row(page, b.id)).toHaveCount(0);   // everything usual, gone

    const ids = await page.evaluate(() => buildPlan(JSON.parse(localStorage.getItem('madinah_v1'))).map(n => n.id));
    expect(ids.filter(id => id.startsWith('b-')).every(id => id.startsWith('b-b-heavy-walk'))).toBe(true);
    expect(ids).toContain('b-b-heavy-walk-15');

    const PARTS = { y: 2026, mo: 7, d: 29, dow: 3, key: DAY };
    const worker = (await buildTodaysSchedule(ON({ blocks: [...NORMAL, HEAVY] }), 'Europe/London', PARTS)).schedule.map(n => n.id);
    expect(worker.filter(id => id.startsWith('b-')).every(id => id.startsWith('b-b-heavy-walk'))).toBe(true);
  });

  test('out of it, the usual agenda is back and the distress one is put away', async ({ page }) => {
    await boot(page, STATE({ blocks: [...NORMAL, HEAVY] }));
    for (const b of NORMAL) await expect(row(page, b.id)).toBeVisible();
    await expect(row(page, 'b-heavy-walk')).toHaveCount(0);
  });

  test('only an essential can be added, and it is linked to its habit', async ({ page }) => {
    await boot(page, ON());
    await expect(page.getByText('A clean slate')).toBeVisible();
    await page.getByTestId('agenda-add-empty').click();
    await expect(page.getByRole('heading', { name: 'Add an essential' }).or(page.getByText('Add an essential').last())).toBeVisible();
    await expect(page.getByPlaceholder(/Deep work/)).toHaveCount(0);                 // no free-text title
    const pick = page.getByTestId('distress-essential-pick');
    expect((await pick.getByRole('button').allTextContents()).sort()).toEqual(
      ['45 minute walk', 'Callisthenics', 'Evening adhkar', 'Fard Prayers', 'Journal / reflection', 'Kettlebells', 'Morning adhkar', "Qur'an - Daily"]);
    await expect(pick).not.toContainText('Stretching');

    await pick.getByRole('button', { name: '45 minute walk' }).click();
    await page.getByTestId('block-durations').getByRole('button', { name: '45m', exact: true }).click();
    await page.getByRole('button', { name: 'Save block' }).click();
    await expect.poll(async () => (await stored(page)).blocks?.[0]).toMatchObject({ mode: 'distress', title: '45 minute walk', start: 540, end: 585 });

    const id = (await stored(page)).blocks[0].id;
    await row(page, id).getByTestId('agenda-tick').click();
    await expect.poll(async () => (await stored(page)).logs?.[DAY]?.['h-walk']).toBeTruthy();   // ticks the habit too
  });

  test('the week strip\'s bars count the essentials on a distress day', async ({ page }) => {
    const logs = { [DAY]: Object.fromEntries(ESSENTIAL.filter(id => id !== 'h-kb').map(id => [id, 1])) };
    await boot(page, ON({ logs }));
    const bar = (k) => page.locator(`[data-testid="week-strip-day"][data-date="${k}"] [title$="of habits done"]`);
    await expect(bar(DAY)).toHaveAttribute('title', '100% of habits done');
    await page.evaluate(() => { const s = JSON.parse(localStorage.getItem('madinah_v1')); s.admin = {}; localStorage.setItem('madinah_v1', JSON.stringify(s)); });
    await page.reload();
    await expect(bar(DAY)).toHaveAttribute('title', '70% of habits done');   // 7 of 10 without the mode
  });
});
