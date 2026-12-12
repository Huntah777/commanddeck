import { test, expect } from './fixtures.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/* Breathe: guided breathing in Motivation, picked by what you want from it,
   for 1, 3 or 5 minutes (4-7-8 in rounds), with spoken cues in your
   affirmations voice, a tone, or silence. */

const boot = async (page) => {
  await page.clock.install({ time: new Date('2026-07-29T09:00:00') });
  await page.route(u => new URL(u).pathname === '/api/shorts', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"shorts":[]}' }));
  const fetched = [];
  await page.route(u => new URL(u).pathname.startsWith('/audio/breath/'), r => { fetched.push(new URL(r.request().url()).pathname); r.continue(); });
  await page.addInitScript(() => {
    if (!localStorage.getItem('madinah_v1')) localStorage.setItem('madinah_v1', JSON.stringify({ habits: [], tasks: [], blocks: [], logs: {}, lists: [{ id: 'l-inbox', name: 'Inbox' }], ui: { view: 'shorts' } }));
    localStorage.setItem('madinah_ui_local_v1', JSON.stringify({ view: 'shorts' }));
  });
  await page.goto('/');
  await page.getByTestId('shorts-breathe').click();
  await expect(page.getByTestId('breathe')).toBeVisible();
  return fetched;
};
const phase = (page) => page.getByTestId('breathe-phase');
const count = (page) => page.getByTestId('breathe-count');
const circle = (page) => page.getByTestId('breathe-circle');

test.describe('Breathe', () => {
  test('the sessions: rounds to fill the minutes, and 4-7-8 kept short', async ({ page }) => {
    await boot(page);
    const r = await page.evaluate(() => {
      const P = (id) => BREATH_PATTERNS.find(p => p.id === id);
      return {
        box3: breathPlan(P('box'), '3'), sigh1: breathPlan(P('sigh'), '1'), coh5: breathPlan(P('coherent'), '5'),
        f478: breathPlan(P('478'), '3'), f478x8: breathPlan(P('478'), '8'),
        mid: breathAt(P('box'), breathPlan(P('box'), '1'), 9.5),
      };
    });
    expect(r.box3).toEqual({ cycle: 16, rounds: 11, total: 176 });
    expect(r.sigh1.rounds).toBe(7);
    expect(r.coh5.rounds).toBe(27);                 // ~5.5 breaths a minute
    expect(r.f478.rounds).toBe(4);                  // minutes don't apply: four rounds
    expect(r.f478x8.rounds).toBe(8);
    expect(r.mid).toMatchObject({ round: 0, phase: 2, done: false });   // 9.5 s into box: breathing out
    expect(r.mid.left).toBeCloseTo(2.5);
  });

  test('box breathing: in, hold, out, hold — the circle grows and shrinks with it', async ({ page }) => {
    await boot(page);
    await page.getByTestId('breathe-pattern-box').click();
    await page.getByTestId('breathe-cue-off').click();
    await page.getByTestId('breathe-length-1').click();
    await expect(page.getByTestId('breathe-progress')).toContainText('ROUND 1 / 4');
    await page.getByTestId('breathe-toggle').click();

    await expect(phase(page)).toHaveText('Breathe in');
    await expect(count(page)).toHaveText('4');
    await expect(circle(page)).toHaveAttribute('data-scale', '1');
    await page.clock.runFor(4_100);
    await expect(phase(page)).toHaveText('Hold');
    await expect(circle(page)).toHaveAttribute('data-scale', '1');       // full, held
    await page.clock.runFor(4_000);
    await expect(phase(page)).toHaveText('Breathe out');
    await expect(circle(page)).toHaveAttribute('data-scale', '0.45');
    await page.clock.runFor(8_000);
    await expect(phase(page)).toHaveText('Breathe in');
    await expect(page.getByTestId('breathe-progress')).toContainText('ROUND 2 / 4');
  });

  test('pause holds it where it is; play carries on; the end says well done', async ({ page }) => {
    await boot(page);
    await page.getByTestId('breathe-pattern-box').click();
    await page.getByTestId('breathe-cue-off').click();
    await page.getByTestId('breathe-length-1').click();
    await page.getByTestId('breathe-toggle').click();
    await page.clock.runFor(5_000);
    await page.getByRole('button', { name: 'Pause' }).click();
    await page.clock.runFor(30_000);
    await expect(phase(page)).toHaveText('Hold');                          // still where it was paused
    await page.getByRole('button', { name: 'Resume' }).click();
    await page.clock.runFor(60_000);                                       // 4 × 16 s = 64 s in all
    await expect(page.getByTestId('breathe-finished')).toContainText('4 rounds');
    await expect(page.getByRole('button', { name: 'Breathe again' })).toBeVisible();
  });

  test('cyclic sighing: a sip in on top of the breath in', async ({ page }) => {
    await boot(page);
    await page.getByTestId('breathe-pattern-sigh').click();
    await page.getByTestId('breathe-cue-off').click();
    await page.getByTestId('breathe-toggle').click();
    await expect(circle(page)).toHaveAttribute('data-scale', '0.85');      // most of the way…
    await page.clock.runFor(2_100);
    await expect(phase(page)).toHaveText('Sip in');
    await expect(circle(page)).toHaveAttribute('data-scale', '1');         // …then the top-up
    await page.clock.runFor(1_000);
    await expect(phase(page)).toHaveText('Breathe out');
    await expect(count(page)).toHaveText('6');
  });

  test('voice cues are spoken in the affirmations voice; the clips exist', async ({ page }) => {
    for (const v of ['michael', 'nicole']) for (const c of ['in', 'top', 'hold', 'out', 'done'])
      expect(existsSync(join(process.cwd(), 'audio', 'breath', v, `${c}.mp3`)), `${v}/${c}`).toBe(true);
    await page.addInitScript(() => localStorage.setItem('cd.affirm.voice', 'nicole'));
    const fetched = await boot(page);
    await page.getByTestId('breathe-cue-voice').click();
    await page.getByTestId('breathe-toggle').click();
    await expect.poll(() => fetched).toContain('/audio/breath/nicole/in.mp3');
  });

  test('4-7-8 is counted in rounds; the choices are remembered', async ({ page }) => {
    await boot(page);
    await page.getByTestId('breathe-pattern-478').click();
    await expect(page.getByTestId('breathe-length-4')).toHaveText('4 rounds');
    await expect(page.getByTestId('breathe-length-3')).toHaveCount(0);
    await page.getByTestId('breathe-length-8').click();
    await page.getByTestId('breathe-cue-tone').click();
    await page.reload();
    await page.getByTestId('shorts-breathe').click();
    await expect(page.getByTestId('breathe-pattern-478')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('breathe-length-8')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('breathe-cue-tone')).toHaveAttribute('aria-checked', 'true');
  });

  const engine = (page) => page.evaluate(() => Beats.inspect());
  const beatHz = async (page) => { const e = await engine(page); return e.playing ? Math.round((e.right - e.left) * 10) / 10 : null; };

  test('each exercise suggests a beat; play it, and the breathing and cues run over it', async ({ page }) => {
    const fetched = await boot(page);
    await page.getByTestId('breathe-pattern-box').click();
    await expect(page.getByTestId('breathe-beat-name')).toContainText('10 Hz · Calm focus');
    await page.getByTestId('breathe-beat').click();
    await expect.poll(() => beatHz(page)).toBe(10);
    await expect(page.getByTestId('breathe-beat')).toHaveText('Playing · Stop');

    await page.getByTestId('breathe-cue-voice').click();
    await page.getByTestId('breathe-toggle').click();
    await page.clock.runFor(4_100);
    await expect(phase(page)).toHaveText('Hold');
    expect(await beatHz(page)).toBe(10);                                   // still playing under it
    await expect.poll(() => fetched).toContain('/audio/breath/michael/hold.mp3');
    expect((await engine(page)).ducked).toBe(false);                     // cues don't pull the beat down

    await page.getByTestId('breathe-beat').click();                       // stop
    await expect.poll(async () => (await engine(page)).playing).toBe(false);
    await expect(phase(page)).toHaveText('Hold');                          // the breathing carries on
  });

  test('another beat already playing: switch to this exercise\'s', async ({ page }) => {
    await boot(page);
    await page.getByTestId('breathe-pattern-coherent').click();
    await page.getByTestId('breathe-beat').click();
    await expect.poll(() => beatHz(page)).toBe(6);
    await page.getByTestId('breathe-pattern-box').click();
    await expect(page.getByTestId('breathe-beat')).toHaveText('Switch from 6 Hz');
    await page.getByTestId('breathe-beat').click();
    await expect.poll(() => beatHz(page)).toBe(10);
  });

  test('"Start it with the breathing" starts the suggested beat with the session, and is remembered', async ({ page }) => {
    await boot(page);
    await page.getByTestId('breathe-pattern-478').click();
    await page.getByTestId('breathe-cue-off').click();
    await page.getByTestId('breathe-with-beat').check();
    expect(await beatHz(page)).toBe(null);
    await page.getByTestId('breathe-toggle').click();
    await expect.poll(() => beatHz(page)).toBe(4);
    expect(await page.evaluate(() => localStorage.getItem('cd.breathe.withBeat'))).toBe('1');
  });
});
