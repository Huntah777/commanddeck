import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { mergeState } from '../functions/api/state.js';
import { onRequest as musicApi, MAX_MUSIC_BYTES } from '../functions/api/music/[id].js';

/* Your music, synced. The details (name, loop) travel in the state blob as
   `musicTracks`; the audio travels through R2 (functions/api/music/[id].js).
   The two-device test below runs the REAL merge and the REAL music endpoint
   against in-memory stand-ins for D1 and R2, shared by two browser
   contexts — two devices on one deck. */

const TOKEN = 'test-token';

/* ── The endpoint on its own ─────────────────────────────────────────── */
const fakeR2 = () => {
  const objects = new Map();
  return {
    objects,
    async put(key, body, opts) { objects.set(key, { body: new Uint8Array(body), ...opts }); },
    async get(key) {
      const o = objects.get(key);
      return o && { body: o.body, size: o.body.byteLength, customMetadata: o.customMetadata };
    },
    async delete(key) { objects.delete(key); },
  };
};
const call = (method, id, { token = TOKEN, env = {}, body, headers = {} } = {}) => musicApi({
  request: new Request(`https://deck.test/api/music/${id}`, {
    method, body, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  }),
  env: { SYNC_TOKEN: TOKEN, ...env },
  params: { id },
});

test.describe('/api/music', () => {
  test('needs the sync token', async () => {
    expect((await call('GET', 'm-abcd1234-xyz12', { token: 'wrong', env: { MUSIC: fakeR2() } })).status).toBe(401);
    expect((await call('GET', 'm-abcd1234-xyz12', { token: null, env: { MUSIC: fakeR2() } })).status).toBe(401);
  });

  test('says so when no bucket is bound, rather than failing obscurely', async () => {
    const r = await call('GET', 'm-abcd1234-xyz12');
    expect(r.status).toBe(501);
    expect(await r.json()).toEqual({ error: 'not_configured' });
  });

  test('stores, serves and deletes audio — always as an opaque download', async () => {
    const MUSIC = fakeR2();
    const audio = new Uint8Array([1, 2, 3, 4, 5]);
    expect((await call('PUT', 'm-abcd1234-xyz12', { env: { MUSIC }, body: audio, headers: { 'Content-Type': 'audio/mpeg' } })).status).toBe(200);
    const got = await call('GET', 'm-abcd1234-xyz12', { env: { MUSIC } });
    expect(got.status).toBe(200);
    /* Never rendered as a page on the app's own origin. */
    expect(got.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(got.headers.get('Content-Disposition')).toBe('attachment');
    expect(got.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(got.headers.get('Cache-Control')).toContain('no-store');
    expect([...new Uint8Array(await got.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
    expect((await call('DELETE', 'm-abcd1234-xyz12', { env: { MUSIC } })).status).toBe(200);
    expect((await call('GET', 'm-abcd1234-xyz12', { env: { MUSIC } })).status).toBe(404);
  });

  test('turns away what is not audio, too big, or an odd key', async () => {
    const MUSIC = fakeR2();
    const put = (id, type, body = new Uint8Array([1]), headers = {}) =>
      call('PUT', id, { env: { MUSIC }, body, headers: { 'Content-Type': type, ...headers } });
    expect((await put('m-abcd1234-xyz12', 'text/html')).status).toBe(415);
    expect((await put('m-abcd1234-xyz12', 'image/svg+xml')).status).toBe(415);
    expect((await put('m-abcd1234-xyz12', 'audio/mpeg', new Uint8Array([1]), { 'Content-Length': String(MAX_MUSIC_BYTES + 1) })).status).toBe(413);
    for (const bad of ['../state', 'f/abc', 'm-x', 'M-ABCD1234-XYZ12']) expect((await put(bad, 'audio/mpeg')).status).toBe(404);
    expect(MUSIC.objects.size).toBe(0);
  });
});

test.describe('mergeState — musicTracks', () => {
  test('merges per track, newest edit wins, and a delete sticks', () => {
    /* Real timestamps: the server drops tombstones older than 90 days. */
    const T = Date.now() - 60_000;
    const a = { id: 'm-aaaa1111-aaaaa', name: 'Walk', loop: null, cloud: true, modifiedAt: T };
    const b = { id: 'm-bbbb2222-bbbbb', name: 'Rain', loop: null, cloud: false, modifiedAt: T };
    let m = mergeState({ musicTracks: [a] }, { musicTracks: [b] });
    expect(m.musicTracks.map(t => t.id).sort()).toEqual([a.id, b.id]);
    m = mergeState(m, { musicTracks: [{ ...a, loop: { start: 1, end: 9, xfade: 0.5 }, modifiedAt: T + 10 }] });
    expect(m.musicTracks.find(t => t.id === a.id).loop).toEqual({ start: 1, end: 9, xfade: 0.5 });
    m = mergeState(m, { musicTracks: [], deleted: { [b.id]: T + 20 } });
    expect(m.musicTracks.map(t => t.id)).toEqual([a.id]);
  });
});

/* ── Two devices ─────────────────────────────────────────────────────── */
function fakeServer() {
  /* A deck in use: one with no habits at all reads as brand new, and the app seeds it. */
  const HABIT = { id: 'h1', name: 'Read Quran', pillar: 'deen', days: [0, 1, 2, 3, 4, 5, 6], created: 1, modifiedAt: 1 };
  return { state: { habits: [HABIT], tasks: [], logs: {} }, version: 1, MUSIC: fakeR2(), musicPuts: 0, musicGets: 0 };
}
async function wire(context, server) {
  await context.route('**/api/state', async (route) => {
    const req = route.request();
    if (req.method() === 'PUT') {
      server.state = mergeState(server.state, JSON.parse(req.postData() || '{}'));
      server.version++;
      return route.fulfill({ status: 200, headers: { 'Content-Type': 'application/json', ETag: `"v${server.version}"` },
        body: JSON.stringify({ ok: true, data: server.state }) });
    }
    return route.fulfill({ status: 200, headers: { 'Content-Type': 'application/json', ETag: `"v${server.version}"` },
      body: JSON.stringify(server.state) });
  });
  await context.route('**/api/music/**', async (route) => {
    const req = route.request(), id = new URL(req.url()).pathname.split('/').pop();
    if (req.method() === 'PUT') server.musicPuts++;
    if (req.method() === 'GET') server.musicGets++;
    const r = await musicApi({
      request: new Request(req.url(), { method: req.method(), headers: req.headers(), body: ['PUT', 'POST'].includes(req.method()) ? req.postDataBuffer() : undefined }),
      env: { SYNC_TOKEN: TOKEN, ...(server.noBucket ? {} : { MUSIC: server.MUSIC }) }, params: { id },
    });
    return route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) });
  });
  await context.addInitScript((t) => localStorage.setItem('madinah_token', t), TOKEN);
}
const open = async (context) => {
  const page = await context.newPage();
  await page.goto('/');
  await page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, { timeout: 10_000 });
  await page.locator('nav button').filter({ hasText: /^Beats$/ }).first().click();
  return page;
};
const syncNow = (page) => page.locator('button[title="Sync now"]').first().click();
const chip = (page, name) => page.getByTestId('your-music').getByRole('button', { name, exact: true });
const engine = (page) => page.evaluate(() => Beats.inspect());

test.describe('Your music across devices', () => {
  test('added on one device, it plays on the other — and a loop cut there comes back', async ({ browser }) => {
    const server = fakeServer();
    const phone = await browser.newContext(), laptop = await browser.newContext();
    await wire(phone, server); await wire(laptop, server);

    const p = await open(phone);
    await p.getByTestId('add-music').setInputFiles(join(process.cwd(), 'tests', 'fixtures', 'tone.mp3'));
    /* Uploaded, and marked so in the synced details. */
    await expect.poll(() => server.MUSIC.objects.size, { timeout: 10_000 }).toBe(1);
    await expect(chip(p, 'tone')).toHaveAttribute('data-where', 'synced', { timeout: 10_000 });
    await expect.poll(() => server.state.musicTracks?.[0]?.cloud).toBe(true);

    /* The laptop sees it, without its audio yet… */
    const l = await open(laptop);
    await expect(chip(l, 'tone')).toHaveAttribute('data-where', 'remote');
    /* …and gets the audio the first time it's played. */
    await chip(l, 'tone').click();
    await l.getByRole('button', { name: 'Play beats' }).click();
    await expect.poll(async () => (await engine(l)).music?.playing, { timeout: 10_000 }).toBe(true);
    await expect(chip(l, 'tone')).toHaveAttribute('data-where', 'synced');
    expect(server.musicGets).toBe(1);

    /* A loop cut on the laptop is the loop on the phone. */
    await l.getByRole('button', { name: 'Loop a section of tone' }).click();
    await expect(l.getByTestId('loop-wave')).toBeVisible();
    await l.getByLabel('Loop end (s)').fill('2');
    await l.getByRole('button', { name: 'Save loop' }).click();
    await expect.poll(() => server.state.musicTracks?.[0]?.loop?.end, { timeout: 10_000 }).toBe(2);
    await syncNow(p);
    await expect(p.getByTestId('your-music').getByRole('button', { name: /^tone · ⟲/ })).toBeVisible({ timeout: 10_000 });
    expect(server.musicPuts).toBe(1);                    // the audio went up once, and only once

    /* Removed on the phone: gone from the laptop, audio and all. */
    await p.getByRole('button', { name: 'Remove tone' }).click();
    await expect.poll(() => server.MUSIC.objects.size, { timeout: 10_000 }).toBe(0);
    /* The phone saves its state a moment after a change. */
    await expect.poll(() => server.state.musicTracks?.length, { timeout: 10_000 }).toBe(0);
    expect(Object.keys(server.state.deleted).some(k => k.startsWith('m-'))).toBe(true);   // the delete travels as a tombstone
    await syncNow(l);
    await expect(l.getByTestId('your-music').getByRole('button', { name: /^tone/ })).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(() => l.evaluate(() => new Promise(res => {
      const r = indexedDB.open('madinah_music'); r.onsuccess = () => {
        const q = r.result.transaction('tracks').objectStore('tracks').count(); q.onsuccess = () => { res(q.result); r.result.close(); };
      };
    }))).toBe(0);
    await phone.close(); await laptop.close();
  });

  test('a track added before music synced is moved into sync and uploaded', async ({ browser }) => {
    const server = fakeServer();
    const ctx = await browser.newContext();
    await wire(ctx, server);
    /* The old way: audio and details in IndexedDB only. */
    const mp3 = [...readFileSync(join(process.cwd(), 'tests', 'fixtures', 'tone.mp3'))];
    await ctx.addInitScript((bytes) => {
      if (sessionStorage.getItem('seeded')) return; sessionStorage.setItem('seeded', '1');
      const r = indexedDB.open('madinah_music', 2);
      r.onupgradeneeded = () => { r.result.createObjectStore('tracks', { keyPath: 'id' }); r.result.createObjectStore('meta', { keyPath: 'id' }); };
      r.onsuccess = () => {
        const t = r.result.transaction(['tracks', 'meta'], 'readwrite');
        t.objectStore('tracks').put({ id: 'm-old00001-aaaaa', blob: new Blob([new Uint8Array(bytes)], { type: 'audio/mpeg' }), added: 5 });
        t.objectStore('meta').put({ id: 'm-old00001-aaaaa', name: 'Old song', size: bytes.length, type: 'audio/mpeg', added: 5, loop: { start: 0.5, end: 2.5, xfade: 0.5 } });
        t.oncomplete = () => r.result.close();
      };
    }, mp3);
    const page = await open(ctx);
    await expect(page.getByTestId('your-music').getByRole('button', { name: /^Old song · ⟲/ })).toBeVisible();
    await expect.poll(() => server.state.musicTracks?.find(t => t.id === 'm-old00001-aaaaa')?.loop?.end, { timeout: 10_000 }).toBe(2.5);
    await expect.poll(() => server.MUSIC.objects.has('music/m-old00001-aaaaa'), { timeout: 10_000 }).toBe(true);
    await ctx.close();
  });

  test('with no bucket on the server, tracks stay put and the page says why', async ({ browser }) => {
    const server = fakeServer(); server.noBucket = true;
    const ctx = await browser.newContext();
    await wire(ctx, server);
    const page = await open(ctx);
    await page.getByTestId('add-music').setInputFiles(join(process.cwd(), 'tests', 'fixtures', 'tone.mp3'));
    await expect(page.getByTestId('music-sync-off')).toBeVisible({ timeout: 10_000 });
    await expect(chip(page, 'tone')).toHaveAttribute('data-where', 'local');
    await expect.poll(() => server.state.musicTracks?.[0]?.cloud).toBe(false);
    await ctx.close();
  });
});
