/* Stamps a build id into index.html and sw.js after esbuild runs
   (`npm run build` does both). Same scheme as Folio.

   The app's own files are always served at the same paths, so a
   service-worker cache or the browser's HTTP/memory cache (iOS especially)
   could keep handing back an old /app.js after a deploy. Each build
   references /app.js?v=<id> (and boot.js / tw-config.js) — a new deploy
   means new URLs, which no cache can answer with stale content — and the id
   is written into sw.js, so every deploy is also a new service worker with
   a new cache. */
import fs from 'node:fs';
import crypto from 'node:crypto';

const STAMPED = ['app.js', 'boot.js', 'tw-config.js'];
const strip = s => s.replace(/(\/(?:app|boot|tw-config)\.js)\?v=[0-9a-f]+/g, '$1');

const index = fs.readFileSync('index.html', 'utf8');
const h = crypto.createHash('sha256');
for (const f of STAMPED) h.update(fs.readFileSync(f));
h.update(strip(index));
for (const f of fs.readdirSync('vendor').sort()) h.update(f);   /* a new vendor file is a new build too */
const id = h.digest('hex').slice(0, 10);

const stampUrls = s => strip(s).replace(/(\/(?:app|boot|tw-config)\.js)(?=["'])/g, `$1?v=${id}`);
fs.writeFileSync('index.html', stampUrls(index));

let sw = fs.readFileSync('sw.js', 'utf8');
sw = stampUrls(sw).replace(/const BUILD = '[^']*';/, `const BUILD = '${id}';`);
fs.writeFileSync('sw.js', sw);
console.log('build', id);
