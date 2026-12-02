/* Loaded first, from <head>, before the stylesheet paints. A file rather
   than inline script so the Content-Security-Policy (see _headers) can
   forbid inline script outright. Plain ES2017-ish, no build step. */

/* Must run before any other script so the event isn't missed */
window._installPrompt = null;
window.addEventListener('beforeinstallprompt', function(e) {
  e.preventDefault();
  window._installPrompt = e;
  window.dispatchEvent(new Event('installpromptready'));
});
window.addEventListener('appinstalled', function() {
  window._installPrompt = null;
  window.dispatchEvent(new Event('appinstalled_done'));
});

/* Apply theme + background before CSS loads to prevent flash */
try {
  /* Study Café is the default. A device that had a theme saved switches
     over once — after that its choice in Admin → Appearance stands. */
  if (!localStorage.getItem('madinah_cafe_switched')) {
    localStorage.setItem('madinah_theme', 'cafe');
    localStorage.setItem('madinah_cafe_switched', '1');
  }
  document.documentElement.setAttribute('data-theme', localStorage.getItem('madinah_theme') || 'cafe');
  try {
    const _c = JSON.parse(localStorage.getItem('madinah_cafe_v1') || '{}') || {};
    document.documentElement.setAttribute('data-cafe-style', ['paper','frosted','espresso'].includes(_c.style) ? _c.style : 'paper');
  } catch { document.documentElement.setAttribute('data-cafe-style', 'paper'); }
  const _bg = JSON.parse(localStorage.getItem('madinah_bg'));
  if (_bg && typeof _bg.url === 'string' && /^https:\/\//i.test(_bg.url)) {
    const s = document.documentElement.style;
    s.setProperty('--app-bg-img', 'url(' + JSON.stringify(_bg.url) + ')');
    s.setProperty('--app-bg-scrim', 'rgba(10,10,11,0.78)');
    s.setProperty('--body-bg', 'transparent');
  }
  /* The Clear ↔ Tinted slider (0–100). Same reason as the theme: set it
     now so the header doesn't paint at the default and then jump. */
  const _g = parseInt(localStorage.getItem('madinah_glass'), 10);
  if (Number.isFinite(_g)) document.documentElement.style.setProperty('--glass-level', Math.min(100, Math.max(0, _g)) / 100);
} catch {}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', function() {
    navigator.serviceWorker.register('/sw.js').catch(function(err) {
      console.warn('SW registration failed:', err);
    });
  });
}
