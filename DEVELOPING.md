# Command Deck · Developing

## Editing the app

The app's source is **`src/app.jsx`**. The page loads the compiled
**`/app.js`**, so after any change:

```
npm install        # once
npm run build      # Tailwind → app.css, src/app.jsx → app.js (esbuild: JSX only), then stamps a build id
```

and commit what it changes: `app.js` and `app.css`, plus `index.html` and `sw.js`, which
the build stamps with a build id (`scripts/stamp.mjs`). The id goes into the
script URLs (`/app.js?v=…`, `/boot.js?v=…`, `/app.css?v=…`) and into the
service worker's cache name, so every deploy is a new service worker and no
cache can serve old scripts. There is no `CACHE` version to bump by hand.

`npm test` builds first (`pretest`), so the tests always run against the
current source.

## Why it's compiled (the Content-Security-Policy)

`_headers` sends a strict policy: `script-src 'self'` — no inline script, no
`eval`, no `onclick="…"`, no `javascript:` URLs. That is what stops injected
markup from ever running script. In-browser Babel needed both inline script
and eval (and was 3 MB to download and run on every launch), so it had to go.

So, in `index.html`: **don't add inline `<script>` blocks or `on…="…"`
attributes.** Put code in `src/app.jsx`, or in `boot.js` if it must run before
the page paints (theme, install prompt, service-worker registration).
Tailwind is compiled at build time from `tailwind.config.cjs` into `app.css`
(it used to run in the browser, rebuilding the stylesheet on every launch and
every render). It finds classes by scanning `index.html`, `boot.js` and
`src/*.jsx`, so write class names whole: `bg-${colour}` built at runtime
won't be found — use a full name per case, or an inline style.

The tests run on every core (`workers: '100%'`) and answer Google Fonts with
an empty stylesheet (`tests/fixtures.js`, which every spec imports instead of
`@playwright/test`).

Anything stored or fetched that ends up in a link or a CSS `url()` goes
through `safeHttpUrl()` / `cssUrl()` in `src/app.jsx` (http(s) only, quoted).

If the app needs a new outside host — an API to `fetch`, an embed — add it to
the matching directive in `_headers` (`connect-src`, `frame-src`, …).
`tests/csp.spec.js` serves the app with the real policy from `_headers` and
fails on any violation.

## Cloudflare bindings

Set in the Pages project (command-deck → Settings → Bindings), not in a
committed `wrangler.toml`:

| Binding | Type | What for |
|---|---|---|
| `DB` | D1 database | the synced state (`/api/state`) |
| `SYNC_TOKEN` | secret | the one token every device uses |
| `MUSIC` | R2 bucket | the audio of "Your music" in Beats (`/api/music/:id`) |

Without `MUSIC`, `/api/music` answers `501 not_configured`: tracks still work
on the device they were added on, their details (name, loop) still sync, and
the Beats page says music sync isn't switched on. Bindings take effect on the
next deployment.

## Affirmation voices

The Motivation tab's affirmations are spoken by pre-rendered clips in
`audio/affirmations/<voice>/`, made with Kokoro (open-source TTS,
Apache-2.0) — no API key at run time or render time. The list itself is
`AFFIRMATIONS` in `src/app.jsx`; each clip is named by `affirmSlug()` of its
text. After adding or rewording one, render the missing clips:

```
python3 -m venv .venv && .venv/bin/pip install kokoro-onnx soundfile
# kokoro-v1.0.int8.onnx and voices-v1.0.bin from
# https://github.com/thewh1teagle/kokoro-onnx/releases (model-files-v1.0)
.venv/bin/python scripts/render-affirmations.py --model-dir <dir> am_michael:michael af_nicole:nicole
```

It skips clips that already exist and lists any that no longer match an
affirmation, to delete. `tests/shorts.spec.js` fails if an affirmation has no
clip. A clip that can't load falls back to the device's own voice.
