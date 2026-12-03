import { test, expect } from '@playwright/test';
import { join } from 'node:path';

/* Binaural beats. What is being protected:

   One: it is actually binaural — two tones, hard left and hard right,
   exactly the beat frequency apart. Get the panning wrong and it still
   "plays", it just stops being the thing it says it is.

   Two: it keeps playing while you use the rest of the app. The engine is
   a module outside React, so a tab switch can't unmount it, and the
   header pill is the proof (and the way to stop it) from anywhere.

   Three: by default it plays straight to the speakers, the route that
   mixes underneath other audio. The media-element route is opt-in. */

const mounted = (page) =>
  page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });

const boot = async (page) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await mounted(page);
};

const goTab = (page, name) =>
  page.locator('nav button').filter({ hasText: new RegExp(`^${name}$`) }).first().click();

const play = (page) => page.getByRole('button', { name: 'Play beats' }).click();
const engine = (page) => page.evaluate(() => Beats.inspect());

/* Frequencies glide to a new value over ~50 ms rather than jumping (a
   jump is a click), so they are polled to within a hair of the target. */
const near = (page, ear, want) => async () => Math.abs((await engine(page))[ear] - want) < 0.5;

/* The header draws the pill twice — the desktop row and the phone row —
   and hides whichever doesn't fit, same as the timer pill. */
const pill = (page) => page.locator('[data-testid="beats-pill"]:visible');

test.describe('Binaural beats', () => {
  test.beforeEach(async ({ page }) => { await boot(page); await goTab(page, 'Beats'); });

  test('two tones, one per ear, exactly the beat apart', async ({ page }) => {
    await expect(page.getByTestId('beats-hz')).toHaveText('10 Hz');
    await play(page);

    await expect.poll(async () => (await engine(page)).ctxState).toBe('running');
    const e = await engine(page);
    expect(e.playing).toBe(true);
    expect(e.left).toBe(200);
    expect(e.right).toBe(210);
    expect(e.noise).toBe('on');
    await expect(page.getByTestId('beats-status')).toHaveText('Playing');
  });

  test('keeps playing on every other tab, and can be stopped from the header', async ({ page }) => {
    await play(page);
    await expect.poll(async () => (await engine(page)).ctxState).toBe('running');

    for (const tab of ['Today', 'Habits', 'Focus', 'Admin']) {
      await goTab(page, tab);
      await expect(pill(page)).toHaveCount(1);
      const e = await engine(page);
      expect(e.playing).toBe(true);
      expect(e.ctxState).toBe('running');
    }

    await pill(page).getByRole('button', { name: 'Stop binaural beats' }).click();
    await expect(page.getByTestId('beats-pill')).toHaveCount(0);
    expect((await engine(page)).playing).toBe(false);
  });

  test('presets and sliders retune what is already playing', async ({ page }) => {
    await play(page);
    await page.getByRole('group', { name: 'Presets' }).getByRole('button', { name: /^40 Hz/ }).click();
    await expect(page.getByTestId('beats-hz')).toHaveText('40 Hz');
    await expect.poll(near(page, 'right', 240)).toBe(true);

    await page.getByTestId('beats-carrier').focus();
    await page.keyboard.press('ArrowRight');   // one 5 Hz step
    await expect.poll(near(page, 'left', 205)).toBe(true);
    await expect.poll(near(page, 'right', 245)).toBe(true);

    await page.getByRole('group', { name: 'Sound bed' }).getByRole('button', { name: 'None' }).click();
    await expect.poll(async () => (await engine(page)).noise).toBe('off');
  });

  test('every preset lands on its own frequency, decimals included', async ({ page }) => {
    const presets = page.getByRole('group', { name: 'Presets' }).getByRole('button');
    await expect(presets).toHaveCount(15);
    await play(page);

    await presets.filter({ hasText: 'Schumann' }).click();
    await expect(page.getByTestId('beats-hz')).toHaveText('7.8 Hz');
    await expect(page.getByTestId('beats-use')).toHaveText('Schumann resonance');
    await expect.poll(near(page, 'right', 207.8)).toBe(true);

    await presets.filter({ hasText: 'Deep sleep' }).click();
    await expect(page.getByTestId('beats-hz')).toHaveText('1 Hz');
    await expect.poll(near(page, 'right', 201)).toBe(true);

    /* Off-preset values are named by their band instead */
    await page.getByTestId('beats-beat').focus();
    await page.keyboard.press('ArrowRight');       // 0.1 Hz step
    await expect(page.getByTestId('beats-hz')).toHaveText('1.1 Hz');
    await expect(page.getByTestId('beats-use')).toHaveText('Sleep · deep rest');
  });

  test('mixes straight to the speakers unless lock-screen mode is chosen', async ({ page }) => {
    await play(page);
    expect((await engine(page)).output).toBe('speakers');
    expect(await page.evaluate(() => navigator.mediaSession?.metadata ?? null)).toBeNull();

    const mode = page.getByRole('group', { name: 'Playback mode' });
    await mode.getByRole('button', { name: 'Lock screen' }).click();
    await expect.poll(async () => (await engine(page)).output).toBe('media-element');
    expect(await page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe('Calm focus · 10 Hz binaural beat');

    await mode.getByRole('button', { name: 'Mix with other audio' }).click();
    await expect.poll(async () => (await engine(page)).output).toBe('speakers');
    expect(await page.evaluate(() => navigator.mediaSession?.metadata ?? null)).toBeNull();
  });

  test('settings are remembered on this device, and kept out of the synced state', async ({ page }) => {
    await page.getByRole('group', { name: 'Presets' }).getByRole('button', { name: /^6 Hz/ }).click();
    await page.getByRole('group', { name: 'Sound bed' }).getByRole('button', { name: 'Pink' }).click();
    await page.getByRole('group', { name: 'Stop after' }).getByRole('button', { name: '30m' }).click();

    await page.reload();
    await mounted(page);
    await goTab(page, 'Beats');
    await expect(page.getByTestId('beats-hz')).toHaveText('6 Hz');
    await expect(page.getByRole('group', { name: 'Sound bed' }).getByRole('button', { name: 'Pink' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('group', { name: 'Stop after' }).getByRole('button', { name: '30m' })).toHaveAttribute('aria-pressed', 'true');

    const synced = await page.evaluate(() => JSON.parse(localStorage.getItem('madinah_v1') || '{}'));
    expect(synced.beats).toBeUndefined();
    expect(synced.binaural).toBeUndefined();
  });
});

test.describe('Beats sleep timer', () => {
  test('stops by itself, even if the tab was frozen through the deadline', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-07-29T21:00:00') });
    await boot(page);
    await goTab(page, 'Beats');
    await page.getByRole('group', { name: 'Stop after' }).getByRole('button', { name: '15m' }).click();
    await play(page);
    await expect(page.getByTestId('beats-status')).toHaveText(/stops in 1[45]:\d\d/);

    await page.clock.fastForward('15:01');
    await expect.poll(async () => (await engine(page)).playing).toBe(false);
    await expect(page.getByTestId('beats-status')).toHaveText('Headphones on, then press play');
  });
});

/* The bed: noise, nature and hums, all synthesised. renderBed is pure, so
   it is checked directly rather than through a speaker. */
test.describe('Beats sound bed', () => {
  test.beforeEach(async ({ page }) => { await boot(page); });

  test('every sound is a finite, level-matched loop with no seam', async ({ page }) => {
    const report = await page.evaluate(() => BED_SOUNDS.filter(s => s.secs).map(s => {
      const r = renderBed(s.id, 16000, 200);
      const stats = (x) => {
        let sum = 0, peak = 0, step = 0, finite = true;
        for (let i = 0; i < x.length; i++) {
          if (!Number.isFinite(x[i])) finite = false;
          sum += x[i] * x[i]; peak = Math.max(peak, Math.abs(x[i]));
          if (i) step += Math.abs(x[i] - x[i - 1]);
        }
        /* The jump from the last sample back to the first, against the
           typical sample-to-sample step. A cut shows up as a big ratio. */
        const seam = Math.abs(x[0] - x[x.length - 1]) / (step / (x.length - 1));
        return { rms: Math.sqrt(sum / x.length), peak, seam, finite, len: x.length };
      };
      return { id: s.id, secs: s.secs, rate: r.sr, same: r.left === r.right, L: stats(r.left), R: stats(r.right) };
    }));
    expect(report).toHaveLength(11);
    for (const s of report) {
      for (const c of [s.L, s.R]) {
        expect(c.finite, s.id).toBe(true);
        expect(c.len, s.id).toBe(s.secs * s.rate);
        expect(c.peak, s.id).toBeLessThanOrEqual(0.6001);
        expect(c.rms, s.id).toBeGreaterThan(0.04);
        expect(c.rms, s.id).toBeLessThanOrEqual(0.2001);
        expect(c.seam, s.id).toBeLessThan(8);
      }
    }
    /* Every sound has some width: nothing is the same signal in both ears. */
    const same = Object.fromEntries(report.map(s => [s.id, s.same]));
    expect(same).toMatchObject({ dreampad: false, drift8d: false, rain: false, ocean: false, brown: false });
  });

  /* The hums' one hard rule: nothing within 50 Hz of the tone. Two notes
     N Hz apart flutter at N Hz, and the beat lives below 40. So the band
     from 45 Hz under the tone to 55 Hz over it (where the other ear's
     tone sits) has to be empty — while the music is in the tone's key:
     its bass lands on the tone's pitch an octave down. */
  test('the hums are in the tone\'s key and leave the tone a clear 50 Hz either side', async ({ page }) => {
    const r = await page.evaluate(() => {
      const at = (x, f, sr) => {
        const w = 2 * Math.PI * f / sr, c = 2 * Math.cos(w);
        let s1 = 0, s2 = 0;
        for (let i = 0; i < x.length; i++) { const s0 = x[i] + c * s1 - s2; s2 = s1; s1 = s0; }
        return s1 * s1 + s2 * s2 - c * s1 * s2;
      };
      const out = [];
      for (const id of ['dreampad', 'drift8d']) for (const carrier of [200, 250]) {
        const { left: x, sr } = renderBed(id, 8000, carrier);
        let B = carrier; while (B < 200) B *= 2;
        const loud = at(x, 1.5 * B, sr);                       // a chord tone, for scale
        let zone = 0;
        for (let f = carrier - 45; f <= carrier + 55; f += 1) zone = Math.max(zone, at(x, f, sr));
        out.push({ id, carrier, bass: at(x, carrier / 2, sr) / at(x, carrier / 2 + 7, sr), zone: zone / loud });
      }
      return out;
    });
    for (const p of r) {
      expect(p.bass, `${p.id} @${p.carrier}`).toBeGreaterThan(1000);   // the bass is ON the key note
      expect(p.zone, `${p.id} @${p.carrier}`).toBeLessThan(1e-3);      // 30 dB down near the tone
    }
  });

  /* The pads are modelled on BetterSleep's "Spa Dreamscape" and Endel's
     "8D Odyssey". What has to hold: 8D drift really travels from ear to
     ear (Endel's swings about ±20 dB), and neither pad flutters anywhere
     in the 1–40 Hz range the beat lives in — all their movement is
     slower than once a second. */
  test('the pads move slowly, and 8D drift travels from ear to ear', async ({ page }) => {
    const r = await page.evaluate(() => {
      const SR = 16000, out = {};
      for (const id of ['dreampad', 'drift8d']) {
        const { left, right } = renderBed(id, SR, 200);
        /* Loudness per 50 ms, each ear and both together */
        const hop = SR / 20, L = [], R = [], M = [];
        for (let s = 0; s + hop <= left.length; s += hop) {
          let l = 0, r2 = 0, m = 0;
          for (let i = s; i < s + hop; i++) { l += left[i] ** 2; r2 += right[i] ** 2; m += ((left[i] + right[i]) / 2) ** 2; }
          L.push(Math.sqrt(l / hop)); R.push(Math.sqrt(r2 / hop)); M.push(Math.sqrt(m / hop));
        }
        const bal = L.map((l, i) => 20 * Math.log10((l + 1e-9) / (R[i] + 1e-9)));
        /* How much the loudness wobbles faster than 1 Hz, against slower */
        const mean = M.reduce((a, b) => a + b, 0) / M.length, e = M.map(v => v - mean), n = e.length;
        let slow = 0, fast = 0;
        for (let k = 1; k < n / 2; k++) {
          const hz = k * 20 / n;
          let re = 0, im = 0;
          for (let i = 0; i < n; i++) { re += e[i] * Math.cos(2 * Math.PI * k * i / n); im -= e[i] * Math.sin(2 * Math.PI * k * i / n); }
          if (hz < 1) slow += re * re + im * im; else fast += re * re + im * im;
        }
        out[id] = { swing: Math.max(...bal) - Math.min(...bal), fastShare: fast / (slow + fast) };
      }
      return out;
    });
    expect(r.drift8d.swing).toBeGreaterThan(30);     // ±15 dB and more
    expect(r.dreampad.swing).toBeLessThan(16);       // wide but it stays put (Spa Dreamscape: ~10 dB)
    for (const p of Object.values(r)) expect(p.fastShare).toBeLessThan(0.15);
  });

  test('switching sound while playing swaps the bed; moving the pitch retunes a hum', async ({ page }) => {
    await goTab(page, 'Beats');
    await play(page);
    const bed = page.getByRole('group', { name: 'Sound bed' });
    await bed.getByRole('button', { name: 'Ocean' }).click();
    await expect.poll(async () => (await engine(page)).bed).toMatch(/^ocean@/);

    await bed.getByRole('button', { name: 'Dream pad' }).click();
    await expect.poll(async () => (await engine(page)).bed).toMatch(/^dreampad@\d+@200$/);
    await page.getByTestId('beats-carrier').focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await engine(page)).bed).toMatch(/^dreampad@\d+@205$/);
  });
});

/* Your music: a track you add yourself plays as the bed, stays on this
   device across a reload, and can be removed. */
test.describe('Beats: your music', () => {
  /* Two seconds of a quiet 330 Hz tone as a WAV — a stand-in for a song. */
  const wav = () => {
    const sr = 22050, n = sr * 2, b = Buffer.alloc(44 + n * 2);
    b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28);
    b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 330 * i / sr)), 44 + i * 2);
    return b;
  };

  test('add a track, hear it under the beat, keep it, remove it', async ({ page }) => {
    await boot(page);
    await goTab(page, 'Beats');
    const music = page.getByTestId('your-music');
    await music.getByTestId('add-music').setInputFiles({ name: 'Evening walk.wav', mimeType: 'audio/wav', buffer: wav() });
    const chip = music.getByRole('button', { name: 'Evening walk', exact: true });
    await expect(chip).toHaveAttribute('aria-pressed', 'true');           // adding picks it

    await play(page);
    await expect.poll(async () => (await engine(page)).music?.playing, { timeout: 10_000 }).toBe(true);
    await expect.poll(async () => (await engine(page)).music?.time).toBeGreaterThan(0.2);
    expect((await engine(page)).bed).toMatch(/^music:m-/);
    await page.getByRole('button', { name: 'Stop beats' }).click();

    await page.reload(); await mounted(page); await goTab(page, 'Beats');
    await expect(music.getByRole('button', { name: 'Evening walk', exact: true })).toHaveAttribute('aria-pressed', 'true');

    await music.getByRole('button', { name: 'Remove Evening walk' }).click();
    await expect(music.getByRole('button', { name: 'Evening walk', exact: true })).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Sound bed' }).getByRole('button', { name: 'Dream pad' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('a device that had a retired hum picked moves to the Dream pad', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => { localStorage.clear(); localStorage.setItem('madinah_beats_v1', JSON.stringify({ noise: 'bowl' })); });
    await page.reload(); await mounted(page); await goTab(page, 'Beats');
    await expect(page.getByRole('group', { name: 'Sound bed' }).getByRole('button', { name: 'Dream pad' })).toHaveAttribute('aria-pressed', 'true');
    for (const gone of ['Deep drone', 'Voice hum', 'Resonant bowl', 'Fan']) {
      await expect(page.getByRole('group', { name: 'Sound bed' }).getByRole('button', { name: gone })).toHaveCount(0);
    }
  });
});

/* Cutting a loop out of your own track. */
test.describe('Beats: looping a section of your music', () => {
  /* Four seconds: 330 Hz for two, then 550 Hz for two. */
  const twoTone = () => {
    const sr = 22050, n = sr * 4, b = Buffer.alloc(44 + n * 2);
    b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28);
    b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * (i < n / 2 ? 330 : 550) * i / sr)), 44 + i * 2);
    return b;
  };

  test('the loop is exactly the section, and its seam is seamless', async ({ page }) => {
    await boot(page);
    const r = await page.evaluate(() => {
      const sr = 22050, ctx = new OfflineAudioContext(1, 1, sr), src = ctx.createBuffer(1, sr * 4, sr), d = src.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.sin(2 * Math.PI * (i < sr * 2 ? 330 : 550) * i / sr);
      const loop = sanitiseLoop({ start: 2, end: 4, xfade: 0.5 }, 4);
      const out = buildLoopBuffer(ctx, src, loop).getChannelData(0);
      const at = (x, f) => { const w = 2 * Math.PI * f / sr, c = 2 * Math.cos(w); let s1 = 0, s2 = 0;
        for (let i = 0; i < x.length; i++) { const s0 = x[i] + c * s1 - s2; s2 = s1; s1 = s0; } return s1 * s1 + s2 * s2 - c * s1 * s2; };
      let step = 0; for (let i = 1; i < out.length; i++) step = Math.max(step, Math.abs(out[i] - out[i - 1]));
      return { secs: out.length / sr, in: at(out, 550), out: at(out, 330),
               seam: Math.abs(out[0] - out[out.length - 1]), step,
               clamp: sanitiseLoop({ start: 0, end: 600, xfade: 9 }, 600), tooShort: sanitiseLoop({ start: 1, end: 1.5 }, 10) };
    });
    expect(r.secs).toBeCloseTo(1.5, 2);                     // 2 s, minus the 0.5 s folded into the seam
    expect(r.in).toBeGreaterThan(r.out * 1000);             // only the second tone
    expect(r.seam).toBeLessThanOrEqual(r.step * 1.01);      // wrapping round is just another sample step
    expect(r.clamp).toEqual({ start: 0, end: 180, xfade: 3 }); // three minutes at most
    expect(r.tooShort).toBeNull();
  });

  test('cut a section in the editor, save it, and it plays as a loop', async ({ page }) => {
    await boot(page);
    await goTab(page, 'Beats');
    const music = page.getByTestId('your-music');
    await music.getByTestId('add-music').setInputFiles({ name: 'Two tones.wav', mimeType: 'audio/wav', buffer: twoTone() });
    await music.getByRole('button', { name: 'Loop a section of Two tones' }).click();
    await expect(page.getByTestId('loop-wave')).toBeVisible();
    await page.getByLabel('Loop start (s)').fill('2');
    await page.getByLabel('Loop end (s)').fill('4');
    await expect(page.getByTestId('loop-length')).toHaveText('0:01.5');
    await page.getByRole('button', { name: 'Preview loop' }).click();
    await expect(page.getByRole('button', { name: 'Stop preview' })).toBeVisible();
    await page.getByRole('button', { name: 'Save loop' }).click();

    await expect(music.getByRole('button', { name: /^Two tones · ⟲ 0:01\.5$/ })).toHaveAttribute('aria-pressed', 'true');
    const saved = await page.evaluate(async () => (await MusicStore.list())[0].loop);
    expect(saved).toEqual({ start: 2, end: 4, xfade: 0.5 });

    await play(page);
    await expect.poll(async () => (await engine(page)).music?.kind, { timeout: 10_000 }).toBe('loop');
    expect((await engine(page)).music.length).toBeCloseTo(1.5, 1);

    /* "Use whole track" goes back to streaming the file. */
    await music.getByRole('button', { name: /Loop a section of Two tones/ }).click();
    await page.getByRole('button', { name: 'Use whole track' }).click();
    await expect.poll(async () => (await engine(page)).music?.kind, { timeout: 10_000 }).toBe('stream');
    await expect(music.getByRole('button', { name: 'Two tones', exact: true })).toBeVisible();
  });
});

/* What "Add music" lets in. It once took only `audio/*` types: MP4s and
   phone screen recordings (video/*) were turned away as "not audio", and
   iPhone's picker greyed out MP3s under that filter. */
test.describe('Beats: adding music files', () => {
  const fixture = (name) => join(process.cwd(), 'tests', 'fixtures', name);

  test('the picker offers audio and video, with every extension spelled out', async ({ page }) => {
    await boot(page);
    await goTab(page, 'Beats');
    const accept = await page.getByTestId('add-music').getAttribute('accept');
    for (const t of ['audio/*', 'video/*', '.mp3', '.m4a', '.mp4', '.mov']) expect(accept.split(',')).toContain(t);
  });

  for (const [file, name] of [['tone.mp3', 'tone'], ['clip.mp4', 'clip']]) {
    test(`an ${file.split('.').pop().toUpperCase()} is added, plays, and loops`, async ({ page }) => {
      await boot(page);
      await goTab(page, 'Beats');
      await play(page);
      const music = page.getByTestId('your-music');
      await music.getByTestId('add-music').setInputFiles(fixture(file));
      await expect(music.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(async () => (await engine(page)).music?.playing, { timeout: 10_000 }).toBe(true);

      await music.getByRole('button', { name: `Loop a section of ${name}` }).click();
      await expect(page.getByTestId('loop-wave')).toBeVisible({ timeout: 15_000 });
      await page.getByRole('button', { name: 'Save loop' }).click();
      await expect.poll(async () => (await engine(page)).music?.kind, { timeout: 10_000 }).toBe('loop');
    });
  }

  test('a file this device cannot play is refused, with a reason', async ({ page }) => {
    await boot(page);
    await goTab(page, 'Beats');
    const music = page.getByTestId('your-music');
    await music.getByTestId('add-music').setInputFiles({ name: 'broken.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('this is not really an mp3 '.repeat(200)) });
    await expect(music).toContainText("This device can't play broken.mp3", { timeout: 15_000 });
    await expect(music.getByRole('button', { name: 'broken', exact: true })).toHaveCount(0);
    await music.getByTestId('add-music').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await expect(music).toContainText("notes.txt isn't an audio or video file");
  });
});

/* Safari loses an audio Blob that is read out of IndexedDB and put back
   (WebKit bug 235687). Saving a loop used to re-save the whole track
   record, audio included, and on an iPhone the track couldn't be read
   afterwards. Chromium doesn't have the bug, so what is pinned here is the
   rule that avoids it: after a track is added, its audio record is never
   written again. */
test.describe('Beats: your music survives editing (Safari blob bug)', () => {
  const fixture = (name) => join(process.cwd(), 'tests', 'fixtures', name);
  /* Log every IndexedDB put/add, by store, from here on. */
  const watchWrites = (page) => page.evaluate(() => {
    window.__writes = [];
    for (const m of ['put', 'add']) {
      const orig = IDBObjectStore.prototype[m];
      IDBObjectStore.prototype[m] = function (...a) { window.__writes.push(this.name); return orig.apply(this, a); };
    }
  });
  const writes = (page) => page.evaluate(() => window.__writes);

  test('opening the editor, saving a loop and going back to the whole track never rewrite the audio', async ({ page }) => {
    await boot(page);
    await goTab(page, 'Beats');
    const music = page.getByTestId('your-music');
    await music.getByTestId('add-music').setInputFiles(fixture('tone.mp3'));
    await expect(music.getByRole('button', { name: 'tone', exact: true })).toBeVisible();

    await watchWrites(page);
    await music.getByRole('button', { name: 'Loop a section of tone' }).click();
    await expect(page.getByTestId('loop-wave')).toBeVisible();
    await page.getByLabel('Loop end (s)').fill('2');
    await page.getByRole('button', { name: 'Save loop' }).click();
    await expect(music.getByRole('button', { name: /^tone · ⟲/ })).toBeVisible();
    await music.getByRole('button', { name: 'Loop a section of tone' }).click();
    await page.getByRole('button', { name: 'Use whole track' }).click();
    await expect(music.getByRole('button', { name: 'tone', exact: true })).toBeVisible();

    const w = await writes(page);
    expect(w.length).toBeGreaterThan(0);          // the edits were saved…
    expect(w).not.toContain('tracks');            // …and none of them touched the audio

    /* And the audio still reads after all that. */
    await music.getByRole('button', { name: 'Loop a section of tone' }).click();
    await expect(page.getByTestId('loop-wave')).toBeVisible();
  });

  test('a track saved before the split keeps its loop and plays — its old record untouched', async ({ page }) => {
    /* Version 1: one store, audio and details together. */
    await page.addInitScript(() => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.clear();
      const sr = 22050, n = sr * 3, b = new DataView(new ArrayBuffer(44 + n * 2));
      const str = (o, t) => [...t].forEach((c, i) => b.setUint8(o + i, c.charCodeAt(0)));
      str(0, 'RIFF'); b.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt '); b.setUint32(16, 16, true);
      b.setUint16(20, 1, true); b.setUint16(22, 1, true); b.setUint32(24, sr, true); b.setUint32(28, sr * 2, true);
      b.setUint16(32, 2, true); b.setUint16(34, 16, true); str(36, 'data'); b.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) b.setInt16(44 + i * 2, Math.round(8000 * Math.sin(2 * Math.PI * 330 * i / sr)), true);
      const blob = new Blob([b.buffer], { type: 'audio/wav' });
      const r = indexedDB.open('madinah_music', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('tracks', { keyPath: 'id' });
      r.onsuccess = () => {
        r.result.transaction('tracks', 'readwrite').objectStore('tracks').put({
          id: 'm-old-1', name: 'Old song', size: blob.size, type: 'audio/wav', added: 1, blob, loop: { start: 0.5, end: 2.5, xfade: 0.5 },
        });
        r.result.close();
      };
    });
    await page.goto('/');
    await mounted(page);
    await watchWrites(page);
    await goTab(page, 'Beats');
    const music = page.getByTestId('your-music');
    const chip = music.getByRole('button', { name: /^Old song · ⟲ 0:01\.5$/ });
    await expect(chip).toBeVisible();
    await chip.click();
    await play(page);
    await expect.poll(async () => (await engine(page)).music?.kind, { timeout: 10_000 }).toBe('loop');
    expect(await writes(page)).not.toContain('tracks');
  });

  test('a track whose audio is gone says so, and can be removed from the editor', async ({ page }) => {
    await boot(page);
    await goTab(page, 'Beats');
    /* What Safari leaves behind: a record whose audio can't be decoded. */
    await page.evaluate(() => new Promise((res) => {
      const r = indexedDB.open('madinah_music', 2);
      r.onupgradeneeded = () => { r.result.createObjectStore('tracks', { keyPath: 'id' }); r.result.createObjectStore('meta', { keyPath: 'id' }); };
      r.onsuccess = () => {
        const t = r.result.transaction(['tracks', 'meta'], 'readwrite');
        t.objectStore('tracks').put({ id: 'm-lost-1', blob: new Blob(['gone'], { type: 'audio/mpeg' }), added: 1 });
        t.objectStore('meta').put({ id: 'm-lost-1', name: 'Lost song', size: 4, added: 1, loop: null });
        t.oncomplete = () => { r.result.close(); res(); };
      };
    }));
    await page.reload(); await mounted(page); await goTab(page, 'Beats');
    const music = page.getByTestId('your-music');
    await music.getByRole('button', { name: 'Loop a section of Lost song' }).click();
    await expect(page.getByTestId('loop-unreadable')).toContainText("can't be read on this device any more");
    await page.getByRole('button', { name: 'Remove this track' }).click();
    await expect(music.getByRole('button', { name: 'Lost song', exact: true })).toHaveCount(0);
  });
});
