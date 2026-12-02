# Command Deck · Developing

## Editing the app

The app's source is **`src/app.jsx`**. The page loads the compiled
**`/app.js`**, so after any change:

```
npm install        # once
npm run build      # src/app.jsx → app.js (esbuild: JSX only), then stamps a build id
```

and commit what it changes: `app.js`, plus `index.html` and `sw.js`, which
the build stamps with a build id (`scripts/stamp.mjs`). The id goes into the
script URLs (`/app.js?v=…`, `/boot.js?v=…`, `/tw-config.js?v=…`) and into the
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
`tw-config.js` holds the Tailwind config.

Anything stored or fetched that ends up in a link or a CSS `url()` goes
through `safeHttpUrl()` / `cssUrl()` in `src/app.jsx` (http(s) only, quoted).

If the app needs a new outside host — an API to `fetch`, an embed — add it to
the matching directive in `_headers` (`connect-src`, `frame-src`, …).
`tests/csp.spec.js` serves the app with the real policy from `_headers` and
fails on any violation.
