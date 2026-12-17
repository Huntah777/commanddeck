/* Command Deck — the app.

   This is the source. The page loads the compiled /app.js, so after any
   change here run `npm run build` (esbuild: JSX → JS, nothing else) and
   commit what it changes — app.js, plus index.html and sw.js, which the
   build stamps with a build id. See DEVELOPING.md.

   It is compiled ahead of time rather than in the browser so the
   Content-Security-Policy can be strict: script-src 'self', no inline
   script and no eval, which is what stops injected markup from ever
   running script. In-browser Babel needed both (and was 3 MB). */
const { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } = React;

/* ------------------------------------------------------------------
   STORAGE  ─ Cloudflare D1 sync layer with localStorage as cache.
   - If a sync token is configured: API is source of truth, cache mirrors it.
   - If not: works fully offline via localStorage. Same data shape both ways.
------------------------------------------------------------------- */
const KEY = 'madinah_v1';
const TOKEN_KEY = 'madinah_token';
const ENDPOINT = '/api/state';
const PARSE_ENDPOINT = '/api/parse';
/* Capture is a foreground interaction and the task already exists
   locally — a slow parse is abandoned rather than left hanging. */
const PARSE_TIMEOUT_MS = 8_000;
const SUGGEST_ENDPOINT = '/api/suggest';
const UI_LOCAL_KEY = 'madinah_ui_local_v1';
const DIRTY_KEY = 'madinah_dirty_v1';
/* Must match sw.js */
const SW_AUTH_CACHE = 'commanddeck-auth';
const SW_TOKEN_URL  = '/__sync_token';

/* view/selectedDate are per-device UI state, not real settings — kept out
   of the synced blob (see Sync.save) and mirrored here instead, so a
   remote pull/merge can never yank this device to a different tab or date
   (this previously caused a remote pull to unmount an active Pomodoro
   session mid-timer). */
const UiLocal = {
  read() {
    try { const v = localStorage.getItem(UI_LOCAL_KEY); return v ? JSON.parse(v) : null; }
    catch { return null; }
  },
  write(view, selectedDate) {
    try { localStorage.setItem(UI_LOCAL_KEY, JSON.stringify({ view, selectedDate })); }
    catch (e) { console.warn('ui-local write failed', e); }
  },
};

/* How much of the calendar the Today tab shows: one day, one week or one
   month. Device-local for the same reason as the view above — the zoom
   level you left the deck on is a fact about this screen, not a setting
   worth pushing to the phone. Kept out of state.ui entirely so it can
   never be dragged around by a sync merge. */
const TODAY_SCOPE_KEY = 'madinah_today_scope_v1';
/* `agenda` is the day as a list of what actually happens, gaps
   summarised in a line rather than drawn to scale; `day` is the same
   day as a proportional hour grid. Both are one day — they differ in
   whether empty time takes up empty space. The agenda is first because
   it is the one worth opening on: a 24-hour grid is mostly a scroll
   past nothing. */
const TODAY_SCOPES = ['agenda', 'day', 'week', 'month'];
const readTodayScope = () => {
  try { const v = localStorage.getItem(TODAY_SCOPE_KEY); return TODAY_SCOPES.includes(v) ? v : 'agenda'; }
  catch { return 'agenda'; }
};
const writeTodayScope = (scope) => { try { localStorage.setItem(TODAY_SCOPE_KEY, scope); } catch {} };

/* ── The running Pomodoro session ─────────────────────────────────
   Device-local, like the view above: a timer is a fact about where you
   are sitting, not a setting. Syncing it would start a countdown on the
   iPad because you started one at the desk.

   Stored as the INSTANT THE PHASE ENDS rather than as seconds
   remaining. A decrementing counter only moves while something is
   ticking it, and nothing ticks reliably once you look away: browsers
   throttle background timers to roughly once a minute, and a
   backgrounded PWA is frozen outright — on iOS often within seconds.
   Against a deadline, "how long is left" is arithmetic on the clock. It
   is right the moment you look at it however long the app was asleep,
   it survives a reload, and it survives the OS killing the app and you
   reopening it. Completion is likewise detected by comparing now
   against the deadline, so a session that finished while the phone was
   in a pocket is finished when you take it out — not paused at the
   second the freeze began. ── */
const TIMER_KEY = 'madinah_timer_v1';

const PHASES = [
  { id: 'work',  label: 'Focus',       color: '#ef4444' },
  { id: 'short', label: 'Short break', color: '#10b981' },
  { id: 'long',  label: 'Long break',  color: '#22d3ee' },
];
const phaseMins     = (cfg, i) => Math.max(1, Number([cfg.workMins, cfg.shortMins, cfg.longMins][i]) || 25);
const effectiveMins = (cfg, session) =>
  (session.timerMode === 'session')
    ? Math.max(1, Number(cfg.sessionMins) || 25)
    : phaseMins(cfg, session.phase);

/* breakAfter defaults true — a completed Focus session rolls into a break
   unless this device has explicitly turned it off. That default is what
   makes the change backwards-compatible: a session persisted before this
   field existed has no opinion, and no opinion should read as "the
   Pomodoro cycle keeps working exactly as it always did", not as "skip
   the break". See the finish() branch in usePomodoro for where this is
   read. */
const IDLE_SESSION = { phase: 0, endsAt: null, leftMs: null, running: false, doneCount: 0, target: null, breakAfter: true, timerMode: 'pomodoro' };

/* 'stats' was this tab's name before it grew into the place everything
   is configured. Manifest shortcuts, bookmarks, and any device that
   synced its view before the rename still say it, so it is accepted
   forever and resolved in one place rather than five. */
const VIEW_ALIASES = { stats: 'admin' };
const normaliseView = (v) => VIEW_ALIASES[v] || v;
const VALID_VIEWS = ['today','habits','tasks','matrix','admin','stats','focus','beats','goals','shorts'];

const TimerStore = {
  read() {
    try {
      const v = JSON.parse(localStorage.getItem(TIMER_KEY) || 'null');
      if (!v || typeof v !== 'object') return null;
      /* Anything persisted is a whole version old at best — take only
         the fields we understand, with the idle defaults behind them. */
      return {
        ...IDLE_SESSION,
        phase:      [0, 1, 2].includes(v.phase) ? v.phase : 0,
        endsAt:     Number.isFinite(v.endsAt) ? v.endsAt : null,
        leftMs:     Number.isFinite(v.leftMs) ? v.leftMs : null,
        running:    v.running === true,
        doneCount:  Number.isFinite(v.doneCount) ? v.doneCount : 0,
        target:     v.target && typeof v.target === 'object' ? v.target : null,
        breakAfter: typeof v.breakAfter === 'boolean' ? v.breakAfter : true,
        timerMode:  v.timerMode === 'session' ? 'session' : 'pomodoro',
      };
    } catch { return null; }
  },
  write(s) {
    try { localStorage.setItem(TIMER_KEY, JSON.stringify(s)); }
    catch (e) { console.warn('timer write failed', e); }
  },
};

const Sync = {
  getToken() { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } },
  setToken(t) {
    try {
      if (t) localStorage.setItem(TOKEN_KEY, t);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (e) { console.warn('token write failed', e); }
    this.mirrorTokenToSW(t);
  },
  configured() { return !!this.getToken(); },
  /* Mirror the token into a cache the service worker can read. The SW has to
     re-register a rotated push subscription while the app is closed and cannot
     see localStorage — see the pushsubscriptionchange handler in sw.js. */
  mirrorTokenToSW(token) {
    try {
      caches?.open(SW_AUTH_CACHE)
        .then(c => (token ? c.put(SW_TOKEN_URL, new Response(token)) : c.delete(SW_TOKEN_URL)))
        .catch(() => {});
    } catch {}
  },
  /* Last server version this device has seen, so an unchanged pull costs a
     304 instead of the whole blob. Kept in memory only — a fresh page load
     should always take one full copy. */
  etag: null,
  async load() {
    const token = this.getToken();
    if (!token) throw new Error('NO_TOKEN');
    const headers = { 'Authorization': `Bearer ${token}` };
    if (this.etag) headers['If-None-Match'] = this.etag;
    const r = await fetch(ENDPOINT, { cache: 'no-store', headers });
    if (r.status === 401) throw new Error('UNAUTHORIZED');
    if (r.status === 304) return { notModified: true };
    if (!r.ok) throw new Error(`HTTP_${r.status}`);
    this.etag = r.headers.get('ETag') || null;
    return { data: await r.json() };
  },
  /* The part of the state that actually syncs. view/selectedDate are
     per-device UI, never round-tripped (see madinah_ui_local_v1 in Cache).
     Shared with the save effect so "did anything syncable change?" can't
     drift from what actually gets sent. */
  body(state) {
    const { view, selectedDate, ...restUi } = state.ui || {};
    return { ...state, ui: restUi };
  },
  async save(state) {
    const token = this.getToken();
    if (!token) throw new Error('NO_TOKEN');
    const body = this.body(state);
    const r = await fetch(ENDPOINT, {
      method: 'PUT',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (r.status === 401) throw new Error('UNAUTHORIZED');
    if (r.status === 413) throw new Error('TOO_LARGE');
    if (!r.ok) throw new Error(`HTTP_${r.status}`);
    /* Our own write is the newest version — record it so the next pull can
       be answered with a 304. */
    this.etag = r.headers.get('ETag') || null;
    return await r.json().catch(() => ({}));
  },
  /* Natural-language capture → filed task. Returns null on any failure:
     the task has already been created locally by the time this is
     called, so a parse that doesn't come back just leaves it where the
     user put it. Never let this throw into the capture path. */
  async parse(text, ctx) {
    const token = this.getToken();
    if (!token) return null;
    try {
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ac ? setTimeout(() => ac.abort(), PARSE_TIMEOUT_MS) : null;
      const r = await fetch(PARSE_ENDPOINT, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, ...ctx }),
        signal: ac?.signal,
      }).finally(() => timer && clearTimeout(timer));
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  },
  /* What the system has learned from being overruled. Free, local-ish
     computation — an endpoint only so the rules live in one place. */
  async suggest(ctx) {
    const token = this.getToken();
    if (!token) return null;
    try {
      const r = await fetch(SUGGEST_ENDPOINT, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(ctx),
      });
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  },
};

const Cache = {
  read() {
    try { const v = localStorage.getItem(KEY); return v ? JSON.parse(v) : null; }
    catch { return null; }
  },
  write(state) {
    try { localStorage.setItem(KEY, JSON.stringify(state)); }
    catch (e) { console.warn('cache write failed', e); }
  },
  /* "This device holds edits the server hasn't acknowledged." Persisted, not
     just held in memory, because the app can be closed mid-flight: on the
     next launch a dirty cache must be pushed (and merged) rather than
     silently replaced by whatever the server has. */
  isDirty() { try { return localStorage.getItem(DIRTY_KEY) === '1'; } catch { return false; } },
  setDirty(on) {
    try { on ? localStorage.setItem(DIRTY_KEY, '1') : localStorage.removeItem(DIRTY_KEY); }
    catch (e) { console.warn('dirty flag write failed', e); }
  },
};

/* ------------------------------------------------------------------
   ICONS  ─ inline SVG (lucide-style)
------------------------------------------------------------------- */
const I = {
  check:   (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>,
  plus:    (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>,
  x:       (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>,
  cal:     (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>,
  flame:   (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 17c1.4 0 2.5-1.1 2.5-2.5 0-1.5-1-2.4-1.5-3 0-.8.5-1.5 1.5-2 .5 1.5 2.5 1.5 3.5 3.5.5 1 .5 2.5-.5 4-2 3-7 3-9 0-1-1.5-1-3 0-4.5C7.5 13 8.5 13.5 8.5 14.5Z"/><path d="M9 11c0-2 .5-3.5 2-5 .5 1 .5 2 0 3 .5.5 1 1.5 1.5 2"/></svg>,
  list:    (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/></svg>,
  grid:    (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>,
  clock:   (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>,
  bar:     (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><line x1="12" y1="20" x2="12" y2="10"/><line x1="18" y1="20" x2="18" y2="4"/><line x1="6"  y1="20" x2="6"  y2="14"/><line x1="3"  y1="20" x2="21" y2="20"/></svg>,
  trash:   (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/></svg>,
  edit:    (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4Z"/></svg>,
  chev:    (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><polyline points="6 9 12 15 18 9"/></svg>,
  star:    (p={}) => <svg {...p} viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="12 2 15 8.5 22 9.3 17 14.1 18.2 21 12 17.8 5.8 21 7 14.1 2 9.3 9 8.5"/></svg>,
  moon:    (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12.8A8.5 8.5 0 0 1 11.2 3a8.5 8.5 0 1 0 9.8 9.8Z"/></svg>,
  drag:    (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="9" cy="6" r="1.2"/><circle cx="9" cy="12" r="1.2"/><circle cx="9" cy="18" r="1.2"/><circle cx="15" cy="6" r="1.2"/><circle cx="15" cy="12" r="1.2"/><circle cx="15" cy="18" r="1.2"/></svg>,
  timer:   (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5"/><path d="M9.5 2.5h5"/><path d="M12 2.5v2"/></svg>,
  refresh: (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/></svg>,
  target:  (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1" fill="currentColor" strokeWidth="0"/></svg>,
  play:    (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="5"/><path d="M10 8.5v7l6-3.5z" fill="currentColor"/></svg>,
  bookmark: ({ filled, ...p } = {}) => <svg {...p} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"><path d="M6 3h12v18l-6-4.5L6 21z"/></svg>,
  volume:  (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>,
  mute:    (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>,
  flag:    (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>,
  shield:  (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M12 3l7 3v6c0 4.5-3 8-7 9-4-1-7-4.5-7-9V6l7-3z"/></svg>,
  cloud:   (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M17.5 19H8a5 5 0 1 1 .9-9.9A6 6 0 0 1 20 11.5 3.75 3.75 0 0 1 17.5 19z"/></svg>,
  cloudDown: (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M7 17.5A4.5 4.5 0 0 1 8 8.6 6 6 0 0 1 19.5 10.5 3.5 3.5 0 0 1 18 17.5"/><path d="M12 12v8"/><path d="m9 17 3 3 3-3"/></svg>,
  cloudUp: (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M7 17.5A4.5 4.5 0 0 1 8 8.6 6 6 0 0 1 19.5 10.5 3.5 3.5 0 0 1 18 17.5"/><path d="M12 20v-8"/><path d="m9 15 3-3 3 3"/></svg>,
  scissors: (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>,
  headphones: (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>,
  sliders: (p={}) => <svg {...p} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="9" cy="6" r="2.2" fill="var(--s0,#0a0a0b)"/><circle cx="15" cy="12" r="2.2" fill="var(--s0,#0a0a0b)"/><circle cx="8" cy="18" r="2.2" fill="var(--s0,#0a0a0b)"/></svg>,
};

/* ------------------------------------------------------------------
   PILLARS  ─ Abdul-Malik's polymath framework
------------------------------------------------------------------- */
const PILLARS = [
  { id:'deen',      name:'Deen',      color:'#10b981', tw:'deen',      arabic:'الدين'  },
  { id:'tech',      name:'Tech',      color:'#22d3ee', tw:'tech',      arabic:'التقنية' },
  { id:'combat',    name:'Combat',    color:'#ef4444', tw:'combat',    arabic:'القتال' },
  { id:'strategy',  name:'Strategy',  color:'#f59e0b', tw:'strategy',  arabic:'الاستراتيجية' },
  { id:'character', name:'Character', color:'#a78bfa', tw:'character', arabic:'الأخلاق' },
];
const pillarById = (id) => PILLARS.find(p => p.id === id) || PILLARS[0];

/* State-aware helpers — merge admin overrides on top of the defaults */
const resolvePillars = (state) =>
  PILLARS.map(p => ({ ...p, ...(state?.admin?.pillars?.[p.id] || {}) }));
const resolveQuads = (state) =>
  QUADS.map(q => ({ ...q, ...(state?.admin?.quads?.[q.id] || {}) }));
const pillarByIdFromState = (id, state) =>
  resolvePillars(state).find(p => p.id === id) || PILLARS[0];

/* ------------------------------------------------------------------
   QUADRANTS  ─ Eisenhower
------------------------------------------------------------------- */
const QUADS = [
  { id:'do',        title:'Do',        sub:'Urgent · Important',         hint:'Crisis. Deadlines. Do it now.', cls:'q-do' },
  { id:'plan',      title:'Schedule',  sub:'Important · Not Urgent',     hint:'Strategic work. Block time for this.', cls:'q-plan' },
  { id:'delegate',  title:'Delegate',  sub:'Urgent · Not Important',     hint:'Interruptions. Pass them on.', cls:'q-delegate' },
  { id:'eliminate', title:'Eliminate', sub:'Not Urgent · Not Important', hint:'Distractions. Cut without guilt.', cls:'q-eliminate' },
];

/* ------------------------------------------------------------------
   GOAL HORIZONS  ─ Timestripe-style nested time scopes
------------------------------------------------------------------- */
const HORIZONS = [
  { id:'lifetime', label:'Lifetime',  sub:'The mission — your reason for being'        },
  { id:'20year',   label:'20 Years',  sub:'The person you are becoming'                },
  { id:'10year',   label:'10 Years',  sub:'The decade vision'                          },
  { id:'5year',    label:'5 Years',   sub:'The medium-run outcome'                     },
  { id:'3year',    label:'3 Years',   sub:'The near horizon'                           },
  { id:'1year',    label:'This Year', sub:'What must be true by December'              },
];

/* ------------------------------------------------------------------
   THEMES
------------------------------------------------------------------- */
const THEME_KEY = 'madinah_theme';
const BG_KEY = 'madinah_bg';
/* Liquid Glass: 0 = Clear … 100 = Tinted. Stored as an integer; the CSS
   wants 0–1, which is applied in App and, before first paint, in <head>. */
const GLASS_KEY = 'madinah_glass';
const GLASS_DEFAULT = 55;
function readGlass() {
  try {
    const v = parseInt(localStorage.getItem(GLASS_KEY), 10);
    return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : GLASS_DEFAULT;
  } catch { return GLASS_DEFAULT; }
}
/* URL sinks. Anything stored or fetched that ends up as a link or a CSS
   url() goes through one of these: http(s) only — a javascript: or data:
   link never reaches an href — and quoted, so nothing in the URL can
   close the url() and write CSS of its own. */
const safeHttpUrl = (u) => {
  if (typeof u !== 'string') return null;
  try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null; }
  catch { return null; }
};
const cssUrl = (u) => { const ok = safeHttpUrl(u); return ok ? `url(${JSON.stringify(ok)})` : 'none'; };

/* {url, source:'url'|'unsplash', attribution:{name,profileUrl}|null} | null */
const BackgroundPref = {
  get()    { try { return JSON.parse(localStorage.getItem(BG_KEY)); } catch { return null; } },
  set(pref){ try { pref ? localStorage.setItem(BG_KEY, JSON.stringify(pref)) : localStorage.removeItem(BG_KEY); } catch {} },
};
function applyBackground(pref) {
  const s = document.documentElement.style;
  if (safeHttpUrl(pref?.url)) {
    s.setProperty('--app-bg-img',   cssUrl(pref.url));
    s.setProperty('--app-bg-scrim', 'color-mix(in srgb, var(--s0) 78%, transparent)');
    s.setProperty('--body-bg', 'transparent');
  } else {
    s.setProperty('--app-bg-img',   'none');
    s.setProperty('--app-bg-scrim', 'transparent');
    s.removeProperty('--body-bg');
  }
}

const THEMES = [
  {
    id: 'cafe',
    name: 'Study Café',
    desc: 'Espresso · paper cards',
    bg: 'linear-gradient(160deg,#3a2418,#1e130d 60%,#140c08)', card: '#fdf9f1', border: '#e2d0b2',
    accent: '#d4a373', text: '#33241a', sub: '#7a5f46',
  },
  {
    id: 'night',
    name: "Warrior's Night",
    desc: 'Dark ink · warm amber',
    bg: '#0a0a0b', card: '#131317', border: '#1f1f24',
    accent: '#f59e0b', text: '#f4f3ee', sub: '#9a9788',
  },
  {
    id: 'cyberpunk',
    name: 'Neon Grid',
    desc: 'Deep purple · electric cyan',
    bg: '#05000f', card: '#0e0220', border: 'rgba(0,229,255,0.14)',
    accent: '#00e5ff', text: '#e0f0ff', sub: '#445568',
  },
  {
    id: 'ghibli',
    name: 'Forest Spirit',
    desc: 'Deep forest · warm parchment',
    bg: '#060b08', card: '#0f1b12', border: '#1c2e1e',
    accent: '#56d470', text: '#f0e8c8', sub: '#786050',
  },
];

const BG_PRESETS = {
  night: [
    { url: 'https://images.unsplash.com/photo-1519817914152-22d216bb9170?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1519817914152-22d216bb9170?auto=format&fit=crop&w=240&q=60', label: 'Grand Mosque' },
    { url: 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=240&q=60', label: 'Night Sky' },
    { url: 'https://images.unsplash.com/photo-1509316785289-025f5b846b35?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1509316785289-025f5b846b35?auto=format&fit=crop&w=240&q=60', label: 'Desert' },
    { url: 'https://images.unsplash.com/photo-1502239608882-93b729c6af43?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1502239608882-93b729c6af43?auto=format&fit=crop&w=240&q=60', label: 'Minarets' },
  ],
  cyberpunk: [
    { url: 'https://images.unsplash.com/photo-1477959858617-67f85cf4f1df?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1477959858617-67f85cf4f1df?auto=format&fit=crop&w=240&q=60', label: 'City Lights' },
    { url: 'https://images.unsplash.com/photo-1542751371-adc38448a05e?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1542751371-adc38448a05e?auto=format&fit=crop&w=240&q=60', label: 'Neon Glow' },
    { url: 'https://images.unsplash.com/photo-1480714378408-67cf0d13bc1b?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1480714378408-67cf0d13bc1b?auto=format&fit=crop&w=240&q=60', label: 'Night City' },
    { url: 'https://images.unsplash.com/photo-1536514498073-a8cbdb60584b?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1536514498073-a8cbdb60584b?auto=format&fit=crop&w=240&q=60', label: 'Neon Alley' },
  ],
  ghibli: [
    { url: 'https://images.unsplash.com/photo-1448375240586-882707db888b?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1448375240586-882707db888b?auto=format&fit=crop&w=240&q=60', label: 'Forest Light' },
    { url: 'https://images.unsplash.com/photo-1511497584788-876760111969?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1511497584788-876760111969?auto=format&fit=crop&w=240&q=60', label: 'Bamboo' },
    { url: 'https://images.unsplash.com/photo-1501854140801-50d01698950b?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1501854140801-50d01698950b?auto=format&fit=crop&w=240&q=60', label: 'Mountains' },
    { url: 'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?auto=format&fit=crop&w=1920&q=80', thumb: 'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?auto=format&fit=crop&w=240&q=60', label: 'Highlands' },
  ],
};

/* ------------------------------------------------------------------
   STUDY CAFÉ  ─ brought across from Folio
   ------------------------------------------------------------------
   A painted scene behind every page, a greeting-style serif header, and
   cards in one of three styles (Paper, Frosted, Espresso). Folio's
   built-in scenes are pure CSS, so they work offline and never depend
   on someone else's image URL; your own photo (Unsplash, or a pasted
   link) is the exception.

   Device-local, like the theme and the glass slider: the scene suits the
   room and the screen you are sitting at, and a slider drag is not worth
   a round-trip to D1. The one synced part is your name in the greeting,
   which lives in admin with the other low-edit settings.

   Each section can have its own scene; until it does it uses the shared
   one. Prefs live in a small store outside React (like the Beats engine)
   so a slider drag repaints the scene and the sheet, not the whole app.
------------------------------------------------------------------- */
const CAFE_KEY = 'madinah_cafe_v1';
const CAFE_SCENES = [
  { id:'espresso', name:'Espresso bar', css:'radial-gradient(ellipse at 20% 12%,rgba(255,196,120,.38),transparent 45%),radial-gradient(ellipse at 85% 85%,rgba(180,90,40,.35),transparent 50%),repeating-linear-gradient(90deg,rgba(255,255,255,.025) 0 2px,transparent 2px 22px),linear-gradient(160deg,#3a2418,#1e130d 60%,#140c08)' },
  { id:'library',  name:'Old library',  css:'radial-gradient(ellipse at 50% -5%,rgba(255,200,120,.34),transparent 55%),radial-gradient(ellipse at center,transparent 35%,rgba(0,0,0,.6)),repeating-linear-gradient(180deg,rgba(18,9,4,.65) 0 12px,transparent 12px 86px,rgba(18,9,4,.92) 86px 96px),repeating-linear-gradient(90deg,#6b2d24 0 14px,#2f4a3a 14px 26px,#8a6a3b 26px 34px,#3b2a4a 34px 48px,#5a1f1a 48px 58px,#2a3d52 58px 72px,#7a5230 72px 80px)' },
  { id:'latte',    name:'Morning latte',css:'radial-gradient(circle at 75% 22%,rgba(255,240,215,.55),transparent 40%),radial-gradient(circle at 15% 88%,rgba(120,72,40,.5),transparent 45%),linear-gradient(140deg,#c49a6c,#956541 55%,#6a462c)' },
  { id:'rain',     name:'Rainy window', css:'radial-gradient(circle at 20% 30%,rgba(255,214,150,.24) 0 6%,transparent 7%),radial-gradient(circle at 70% 18%,rgba(255,190,120,.2) 0 4%,transparent 5%),radial-gradient(circle at 55% 72%,rgba(170,200,255,.16) 0 5%,transparent 6%),radial-gradient(circle at 86% 58%,rgba(255,220,170,.15) 0 8%,transparent 9%),repeating-linear-gradient(100deg,rgba(255,255,255,.04) 0 1px,transparent 1px 9px),linear-gradient(175deg,#2c3a4a,#1c2531 55%,#141a22)' },
  { id:'matcha',   name:'Matcha corner',css:'radial-gradient(ellipse at 80% 8%,rgba(240,235,200,.38),transparent 45%),radial-gradient(ellipse at 10% 100%,rgba(30,40,25,.5),transparent 55%),linear-gradient(150deg,#7d9268,#55684a 50%,#36432f)' },
  { id:'night',    name:'Late-night desk', css:'radial-gradient(circle at 18% 10%,rgba(255,184,92,.48),transparent 38%),radial-gradient(ellipse at 50% 120%,rgba(90,60,30,.5),transparent 60%),linear-gradient(170deg,#1b2033,#121524 60%,#0b0d16)' },
];
const CAFE_CARD_STYLES = [
  { id:'paper',    name:'Paper',    swatch:'linear-gradient(180deg,#fdf9f1,#f0e2c8)' },
  { id:'frosted',  name:'Frosted',  swatch:'linear-gradient(160deg,rgba(255,245,230,.4),rgba(90,60,35,.35)),linear-gradient(140deg,#c49a6c,#6a462c)' },
  { id:'espresso', name:'Espresso', swatch:'linear-gradient(160deg,#3a2a1f,#1f160f)' },
];
const CAFE_PHOTO_IDEAS = ['cozy cafe', 'library', 'rainy window', 'coffee shop', 'reading nook', 'mosque courtyard'];
const CAFE_SECTION_LABELS = { today:'Today', habits:'Habits', tasks:'Tasks', matrix:'Matrix', admin:'Admin', focus:'Focus', beats:'Beats', goals:'Goals', shorts:'Motivation' };
/* The header each page gets while the café is on. Motivation is a
   full-screen player and keeps the whole screen. */
const CAFE_HEROES = {
  today:  { title:'Today',      sub:'Your day at a glance — one cup at a time.' },
  habits: { title:'Habits',     sub:'Small rituals, kept warm every day.' },
  tasks:  { title:'Tasks',      sub:"What's on the counter, and what's next." },
  matrix: { title:'Priorities', sub:'Sort the orders — urgent, important, or neither.' },
  admin:  { title:'Admin',      sub:'The back office: setup, alerts and the look of the place.' },
  focus:  { title:'Focus',      sub:'Pull up a chair and settle in.' },
  beats:  { title:'Beats',      sub:'Headphones on — the room fades out.' },
  goals:  { title:'Goals',      sub:'Where all of this is heading.' },
};

const cafeSceneOf = (v) => {
  if (!v || typeof v !== 'object') return null;
  if (v.type === 'preset' && CAFE_SCENES.some(x => x.id === v.id)) return { type:'preset', id:v.id };
  if (v.type === 'image' && typeof v.url === 'string' && /^https:\/\//i.test(v.url)) {
    const a = v.attribution && typeof v.attribution === 'object' ? v.attribution : null;
    return { type:'image', url:v.url, source:v.source === 'unsplash' ? 'unsplash' : 'url',
             attribution: a ? { name:String(a.name || ''), profileUrl:String(a.profileUrl || '') } : null };
  }
  return null;
};
const cafeAmbOf = (v = {}, base = { scene:{ type:'preset', id:'espresso' }, dim:0, blur:0 }) => ({
  scene: 'scene' in v ? cafeSceneOf(v.scene) : base.scene,
  dim:   Math.round(Math.min(85, Math.max(0, Number(v.dim ?? base.dim) || 0))),
  blur:  Math.round(Math.min(16, Math.max(0, Number(v.blur ?? base.blur) || 0))),
});
const sanitiseCafe = (v = {}) => {
  const scenes = {};
  for (const [k, a] of Object.entries(v?.scenes || {})) {
    if (VALID_VIEWS.includes(k) && a && typeof a === 'object') scenes[k] = cafeAmbOf(a);
  }
  return {
    ...cafeAmbOf(v || {}),
    style: CAFE_CARD_STYLES.some(x => x.id === v?.style) ? v.style : 'paper',
    scenes,
  };
};
/* A scene as a CSS background: a preset's gradients, or a photo. The URL
   is JSON-quoted so nothing in it can close the url() early. */
const cafeSceneCss = (scene) => {
  if (scene?.type === 'preset') return CAFE_SCENES.find(x => x.id === scene.id)?.css || null;
  if (scene?.type === 'image' && scene.url) return safeHttpUrl(scene.url) ? cssUrl(scene.url) : null;
  return null;
};
const cafeAmbFor = (cafe, section) => cafe.scenes?.[section] || { scene:cafe.scene, dim:cafe.dim, blur:cafe.blur };

const CafeStore = (() => {
  let cfg;
  try { cfg = sanitiseCafe(JSON.parse(localStorage.getItem(CAFE_KEY) || '{}') || {}); }
  catch { cfg = sanitiseCafe(); }
  const subs = new Set();
  return {
    get: () => cfg,
    set(patch) {
      cfg = sanitiseCafe(typeof patch === 'function' ? patch(cfg) : { ...cfg, ...patch });
      try { localStorage.setItem(CAFE_KEY, JSON.stringify(cfg)); } catch {}
      document.documentElement.setAttribute('data-cafe-style', cfg.style);
      subs.forEach(fn => fn(cfg));
    },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
  };
})();
function useCafe() {
  const [c, setC] = useState(CafeStore.get);
  useEffect(() => CafeStore.subscribe(setC), []);
  return c;
}

/* What the café pages read: is there a scene behind them, and how to open
   the Ambience sheet. null whenever the café theme is off. */
const CafeCtx = React.createContext(null);

/* Paints the section's scene behind the page and owns the Ambience sheet.
   `children` is the whole app; it is passed through untouched, so a slider
   drag re-renders this and the sheet, never the pages. */
function CafeFrame({ section, children }) {
  const cafe = useCafe();
  const amb  = cafeAmbFor(cafe, section);
  const css  = cafeSceneCss(amb.scene);
  const [open, setOpen] = useState(false);
  const ctx = useMemo(() => ({ onScene: !!css, openAmbience: () => setOpen(true), section }), [!!css, section]);
  return (
    <CafeCtx.Provider value={ctx}>
      <div aria-hidden="true" className="cafe-scene" data-testid="cafe-scene"
        style={{ inset: amb.blur ? -amb.blur * 2 : 0, background: css ? undefined : 'var(--s0)',
                 backgroundImage: css || undefined, filter: amb.blur ? `blur(${amb.blur}px)` : 'none' }}/>
      {css && amb.dim > 0 && <div aria-hidden="true" className="cafe-scene" style={{ inset: 0, background: `rgba(18,12,8,${amb.dim / 100})` }}/>}
      {children}
      {amb.scene?.source === 'unsplash' && amb.scene.attribution?.name && <UnsplashCredit attribution={amb.scene.attribution}/>}
      {open && <AmbienceSheet section={section} onClose={() => setOpen(false)}/>}
    </CafeCtx.Provider>
  );
}

const CAFE_CUP = (
  <svg className="cafe-cup" viewBox="0 0 32 32" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path className="steam s1" d="M11 9c-1.2-1.4 1.2-2.6 0-4"/>
    <path className="steam s2" d="M15.5 9c-1.2-1.4 1.2-2.6 0-4"/>
    <path className="steam s3" d="M20 9c-1.2-1.4 1.2-2.6 0-4"/>
    <path d="M6 13h18v6a7 7 0 0 1-7 7h-4a7 7 0 0 1-7-7z"/>
    <path d="M24 15h1.5a3 3 0 0 1 0 6H23"/>
  </svg>
);

/* Page header in the café's style: greeting line, big serif title,
   subtitle, actions on the right. Light when it sits on a scene. */
function CafeHero({ eyebrow, title, subtitle, actions }) {
  const ctx = React.useContext(CafeCtx);
  return (
    <div data-testid="cafe-hero"
      className={`flex flex-col sm:flex-row sm:items-end justify-between gap-3 sm:gap-4 pt-7 ${ctx?.onScene ? 'cafe-on-scene' : ''}`}>
      <div className="min-w-0">
        {eyebrow && <div className="flex items-center flex-wrap gap-1.5 text-[12.5px] font-semibold opacity-90 mb-1">{eyebrow}</div>}
        <h1 className="font-display text-[28px] sm:text-[36px] font-semibold leading-[1.1] break-words">{title}</h1>
        {subtitle && <div className="text-[13px] opacity-80 mt-1.5">{subtitle}</div>}
      </div>
      {actions && <div className="flex gap-2 shrink-0 flex-wrap">{actions}</div>}
    </div>
  );
}

/* "☕ Good afternoon, <name> ✎". The name is edited in place and synced. */
function GreetingEyebrow({ state, setState }) {
  const [editing, setEditing] = useState(false);
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const name = state.admin?.displayName || '';
  const save = (v) => {
    const next = v.trim().slice(0, 40);
    if (next !== name) setState(s => ({ ...s, admin: { ...s.admin, displayName: next } }));
    setEditing(false);
  };
  return (
    <>
      {CAFE_CUP}
      <span data-testid="cafe-greeting">{greeting}{editing ? ',' : name ? `, ${name}` : ''}</span>
      {editing ? (
        <input autoFocus defaultValue={name} maxLength={40} placeholder="Your name" aria-label="Your name"
          className="cafe-name-input"
          onBlur={e => save(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') { e.currentTarget.value = name; e.currentTarget.blur(); }
          }}/>
      ) : (
        <button type="button" className="cafe-name-btn" onClick={() => setEditing(true)}
          aria-label={name ? 'Change your name' : 'Add your name'} title={name ? 'Change your name' : 'Add your name'}>
          {name
            ? <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
            : '+ Add your name'}
        </button>
      )}
    </>
  );
}

function AmbienceButton() {
  const ctx = React.useContext(CafeCtx);
  if (!ctx) return null;
  return (
    <button type="button" onClick={ctx.openAmbience}
      className={ctx.onScene ? 'cafe-glass-btn' : 'btn-ghost text-sm flex items-center gap-1.5'}>
      <I.sliders className="w-3.5 h-3.5"/>
      Ambience
    </button>
  );
}

/* Small uppercase shelf label ("On the counter"), light on a scene. */
function ShelfLabel({ children, action }) {
  const ctx = React.useContext(CafeCtx);
  return (
    <div className={`flex items-baseline justify-between gap-2 mb-2.5 ${ctx?.onScene ? 'cafe-on-scene' : ''}`}>
      <span className="text-[10.5px] font-bold tracking-[.09em] uppercase opacity-90">{children}</span>
      {action}
    </div>
  );
}

/* Library-card date stamp for anything due. Colours come from tokens so
   the stamp reads on paper and on espresso alike. */
const cafeDueStamp = (due, done) => {
  if (done) return { text:'Done', color:'var(--stamp-done)' };
  if (!due) return null;
  const today = todayKey();
  if (due === today) return { text:'Due today', color:'var(--stamp-warn)' };
  const days = Math.round((parseKey(due) - parseKey(today)) / 86400000);
  if (days < 0) return { text:`${-days}d overdue`, color:'var(--stamp-over)' };
  return { text: days === 1 ? 'Tomorrow' : `${days}d left`, color: days < 3 ? 'var(--stamp-warn)' : 'var(--f2)' };
};

const CAFE_AMB_LABEL = 'text-[10.5px] font-bold tracking-[.06em] uppercase text-bone-400 mb-2';

function AmbienceSheet({ section, onClose }) {
  const cafe  = useCafe();
  const amb   = cafeAmbFor(cafe, section);
  const own   = !!cafe.scenes?.[section];
  const label = CAFE_SECTION_LABELS[section] || 'This page';
  const css   = cafeSceneCss(amb.scene);
  const [url, setUrl]             = useState('');
  const [query, setQuery]         = useState('');
  const [results, setResults]     = useState([]);
  const [searching, setSearching] = useState(false);
  const [msg, setMsg]             = useState(null);

  /* Edits go to this section's own scene if it has one, otherwise to the
     shared scene every other section is using. */
  const setAmb = (patch) => CafeStore.set(c => own
    ? { ...c, scenes: { ...c.scenes, [section]: { ...cafeAmbFor(c, section), ...patch } } }
    : { ...c, ...patch });
  const giveOwn  = () => CafeStore.set(c => ({ ...c, scenes: { ...c.scenes, [section]: cafeAmbFor(c, section) } }));
  const useShared = () => CafeStore.set(c => { const scenes = { ...c.scenes }; delete scenes[section]; return { ...c, scenes }; });

  const pickPhoto = (scene) => setAmb({ scene, dim: Math.max(amb.dim, 30) });
  const applyUrl = () => {
    const u = url.trim();
    if (!/^https:\/\//i.test(u)) { setMsg('Use an https:// image link.'); return; }
    setMsg(null);
    pickPhoto({ type:'image', url:u, source:'url', attribution:null });
  };
  const runSearch = async (q) => {
    const term = (q ?? query).trim();
    if (!term) return;
    setQuery(term);
    if (!Sync.configured()) { setMsg('Set up sync first — the Unsplash proxy uses the same token. Pasting a link still works.'); return; }
    setSearching(true); setMsg(null);
    try {
      const r = await fetch(`/api/unsplash?q=${encodeURIComponent(term)}`, { headers: { Authorization: `Bearer ${Sync.getToken()}` } });
      const data = await r.json();
      if (data.error === 'not_configured') { setResults([]); setMsg('Add UNSPLASH_ACCESS_KEY to enable search — pasting a link still works.'); }
      else if (data.error) { setResults([]); setMsg('Search failed — try again.'); }
      else { setResults(data.results || []); if (!data.results?.length) setMsg('No results.'); }
    } catch { setMsg('Search failed — check your connection.'); }
    setSearching(false);
  };
  const pickResult = (r) => {
    pickPhoto({ type:'image', url:r.fullUrl, source:'unsplash', attribution:r.photographer });
    /* Unsplash's guidelines ask for a ping when a photo is used */
    if (r.downloadLocation && Sync.configured()) {
      fetch('/api/unsplash', {
        method:'POST',
        headers:{ Authorization:`Bearer ${Sync.getToken()}`, 'Content-Type':'application/json' },
        body: JSON.stringify({ downloadLocation: r.downloadLocation }),
      }).catch(() => {});
    }
  };

  return (
    <Modal onClose={onClose} title={`Ambience · ${label}`}>
      <div className="text-xs text-bone-400 -mt-2">
        {own ? `${label} has its own scene.` : 'One scene for every section — or give this one its own.'}
      </div>

      <div>
        <div className={CAFE_AMB_LABEL}>Scene</div>
        <div className="grid grid-cols-3 gap-2" role="group" aria-label="Scene">
          {CAFE_SCENES.map(sc => (
            <button key={sc.id} type="button" className="cafe-tile"
              aria-pressed={amb.scene?.type === 'preset' && amb.scene.id === sc.id}
              onClick={() => setAmb({ scene:{ type:'preset', id:sc.id } })}
              style={{ backgroundImage: sc.css }}>
              <span className="cafe-tile-label">{sc.name}</span>
            </button>
          ))}
          {amb.scene?.type === 'image' && (
            <button type="button" className="cafe-tile" aria-pressed="true" style={{ backgroundImage: css }}>
              <span className="cafe-tile-label">Your photo</span>
            </button>
          )}
          <button type="button" className="cafe-tile" aria-pressed={!amb.scene} onClick={() => setAmb({ scene:null })}
            style={{ background:'var(--fill)', display:'flex', alignItems:'center', justifyContent:'center', fontSize:11.5, fontWeight:600, color:'var(--f2)' }}>
            No scene
          </button>
        </div>
        <div className="flex gap-1.5 flex-wrap mt-2.5">
          {own
            ? <button type="button" className="cafe-chip" onClick={useShared}>Use the shared scene instead</button>
            : <button type="button" className="cafe-chip" onClick={giveOwn}>Give {label} its own scene</button>}
        </div>
      </div>

      <div>
        <div className={CAFE_AMB_LABEL}>Your own photo</div>
        <form onSubmit={e => { e.preventDefault(); runSearch(); }} className="flex gap-2 mb-2">
          <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search Unsplash…"
            className="flex-1 min-w-0 bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-sm text-bone-100"/>
          <button type="submit" className="btn-ghost text-sm" disabled={searching}>{searching ? 'Searching…' : 'Search'}</button>
        </form>
        <div className="flex flex-wrap gap-1.5 mb-2">
          {CAFE_PHOTO_IDEAS.map(q => <button key={q} type="button" className="cafe-chip" onClick={() => runSearch(q)}>{q}</button>)}
        </div>
        {results.length > 0 && (
          <div className="grid grid-cols-3 gap-2 max-h-56 overflow-y-auto scrollbar mb-2">
            {results.map(r => (
              <button key={r.id} type="button" title={r.photographer?.name} onClick={() => pickResult(r)}
                className="cafe-tile" aria-pressed={amb.scene?.url === r.fullUrl}
                style={{ backgroundImage: cssUrl(r.thumbUrl || r.fullUrl) }}/>
            ))}
          </div>
        )}
        <div className="flex gap-2">
          <input value={url} onChange={e => setUrl(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') applyUrl(); }}
            placeholder="…or paste an image link (https://)"
            className="flex-1 min-w-0 bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-sm text-bone-100"/>
          <button type="button" className="btn-primary text-sm" onClick={applyUrl}>Apply</button>
        </div>
        {msg && <div className="text-xs text-bone-400 mt-2">{msg}</div>}
      </div>

      {css && (
        <div>
          <div className={CAFE_AMB_LABEL}>Mood</div>
          <label className="block mb-3">
            <div className="flex justify-between text-[12.5px] text-bone-300 mb-1"><span>Dim the lights</span><span>{amb.dim}%</span></div>
            <input type="range" min="0" max="85" value={amb.dim} className="cafe-range" aria-label="Dim the lights"
              onChange={e => setAmb({ dim: +e.target.value })}/>
          </label>
          <label className="block">
            <div className="flex justify-between text-[12.5px] text-bone-300 mb-1"><span>Soft focus</span><span>{amb.blur}px</span></div>
            <input type="range" min="0" max="16" value={amb.blur} className="cafe-range" aria-label="Soft focus"
              onChange={e => setAmb({ blur: +e.target.value })}/>
          </label>
        </div>
      )}

      <div>
        <div className={CAFE_AMB_LABEL}>Cards · every section</div>
        <div className="cafe-styles" role="group" aria-label="Card style">
          {CAFE_CARD_STYLES.map(st => (
            <button key={st.id} type="button" aria-pressed={cafe.style === st.id} onClick={() => CafeStore.set({ style: st.id })}>
              <span style={{ width:'100%', height:34, borderRadius:8, background:st.swatch, border:'1px solid var(--s3)' }}/>
              {st.name}
            </button>
          ))}
        </div>
      </div>

      <div className="flex justify-between gap-2 pt-1">
        <button type="button" className="btn-ghost text-sm" onClick={() => CafeStore.set(c => ({ ...sanitiseCafe(), style: c.style }))}>Reset scenes</button>
        <button type="button" className="btn-primary text-sm" onClick={onClose}>Done</button>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------
   DATE HELPERS
------------------------------------------------------------------- */
const DAY_NAMES = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const DAY_SHORT = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];

const fmtKey = (d) => {
  const y = d.getFullYear(), m = String(d.getMonth()+1).padStart(2,'0'), day = String(d.getDate()).padStart(2,'0');
  return `${y}-${m}-${day}`;
};
const parseKey = (s) => { const [y,m,d] = s.split('-').map(Number); return new Date(y, m-1, d); };
const sameDay = (a,b) => a.getFullYear()===b.getFullYear() && a.getMonth()===b.getMonth() && a.getDate()===b.getDate();
const addDays = (d, n) => { const r = new Date(d); r.setDate(r.getDate()+n); return r; };
const todayKey = () => fmtKey(new Date());

/* ------------------------------------------------------------------
   HIJRI CALENDAR  +  FASTING DAYS
   ------------------------------------------------------------------
   Fasting days are Hijri facts, not weekday ones. Ramadan, the white
   days, Ashura and Arafah all move through the Gregorian year, and so
   do the days on which fasting is forbidden. A list of weekdays cannot
   express any of that, so the app reads the Islamic date itself.

   Umm al-Qura through Intl rather than an arithmetic table of our own:
   it is what the printed calendars people actually use are based on, and
   the browser and the Cron Worker's runtime carry the same ICU data — so
   both ends land on the same date without shipping a table twice and
   hoping the two copies stay in step.

   A calculated calendar still disagrees with a local moonsighting by a
   day either way, which is what hijriOffset is for. It is applied by
   moving the Gregorian date before conversion, so every rule below stays
   a plain test on a Hijri date.

   MIRRORED in push-worker/index.js, so background push reaches the same
   conclusions with the app closed — change both.
------------------------------------------------------------------- */
const HIJRI_MONTHS = [
  'Muharram', 'Safar', 'Rabi al-Awwal', 'Rabi al-Thani',
  'Jumada al-Ula', 'Jumada al-Akhirah', 'Rajab', 'Shaban',
  'Ramadan', 'Shawwal', 'Dhu al-Qadah', 'Dhu al-Hijjah',
];
const HIJRI_OFFSET_LIMIT = 2;

/* Built once and kept — constructing a DateTimeFormat is expensive enough
   to matter when the agenda asks about thirty days in a row. `null` means
   this engine has no Umm al-Qura data, and every caller below degrades to
   "no Hijri date known" rather than throwing. */
let _hijriFmt;
const hijriFormatter = () => {
  if (_hijriFmt === undefined) {
    try {
      _hijriFmt = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', {
        timeZone: 'UTC', year: 'numeric', month: 'numeric', day: 'numeric',
      });
    } catch { _hijriFmt = null; }
  }
  return _hijriFmt;
};

const clampHijriOffset = (v) =>
  Math.max(-HIJRI_OFFSET_LIMIT, Math.min(HIJRI_OFFSET_LIMIT, Math.round(Number(v) || 0)));

/* 'YYYY-MM-DD' -> { y, m, d, month } in the Hijri calendar, or null.
   Anchored at noon UTC so no timezone can drag the answer onto the
   neighbouring day. */
function hijriOn(dayKey, offset = 0) {
  const f = hijriFormatter();
  if (!f || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey || '')) return null;
  const [y, m, d] = dayKey.split('-').map(Number);
  const at = new Date(Date.UTC(y, m - 1, d, 12) + clampHijriOffset(offset) * 86400000);
  try {
    const p = Object.fromEntries(f.formatToParts(at).map(x => [x.type, x.value]));
    const hy = parseInt(p.year, 10), hm = Number(p.month), hd = Number(p.day);
    if (![hy, hm, hd].every(Number.isFinite)) return null;
    return { y: hy, m: hm, d: hd, month: HIJRI_MONTHS[hm - 1] || `Month ${hm}` };
  } catch { return null; }
}

const fmtHijri      = (h) => h ? `${h.d} ${h.month} ${h.y} AH` : '';
const fmtHijriShort = (h) => h ? `${h.d} ${h.month}` : '';

/* Day-of-week straight off the key, in UTC. parseKey builds a *local*
   Date, and the notification planners work in the user's chosen timezone
   rather than the device's — both have to agree on which day is Monday. */
const dowOf = (dayKey) => {
  const [y, m, d] = String(dayKey).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};

/* n days on from a date key, without a local Date in the middle. */
const addDaysKey = (dayKey, n) => {
  const [y, m, d] = String(dayKey).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
};

/* Each rule is a pure test on a Hijri date. `on` is what applies to
   someone who has never opened the Fasting tab: the fasts whose dates
   are fixed in the calendar are on; the one whose days are a personal
   choice — which six of Shawwal — is off. Weekday fasting is off by
   default too, and lives in admin.fastingDays. */
const FASTING_RULES = [
  { id:'ramadan',   label:'Ramadan',        hint:'The whole month',          on:true,  test:h => h.m === 9 },
  { id:'whiteDays', label:'Ayyam al-Bid',   hint:'13th-15th of every month', on:true,  test:h => h.d >= 13 && h.d <= 15 },
  { id:'ashura',    label:'Ashura',         hint:'9th & 10th Muharram',      on:true,  test:h => h.m === 1 && (h.d === 9 || h.d === 10) },
  { id:'arafah',    label:'Arafah',         hint:'9th Dhu al-Hijjah',        on:true,  test:h => h.m === 12 && h.d === 9 },
  { id:'shawwal',   label:'Six of Shawwal', hint:'2nd-7th Shawwal',          on:false, test:h => h.m === 10 && h.d >= 2 && h.d <= 7 },
];

/* Days on which fasting is forbidden. Not a preference, so not
   toggleable: they override every rule above and any weekday picked by
   hand. This is exactly what a weekday list gets wrong every year — the
   13th of Dhu al-Hijjah is a white day and a day of Tashriq at the same
   time, and the prohibition is the half that counts. */
const FASTING_FORBIDDEN = [
  { label:'Eid al-Fitr',     test:h => h.m === 10 && h.d === 1 },
  { label:'Eid al-Adha',     test:h => h.m === 12 && h.d === 10 },
  { label:'Days of Tashriq', test:h => h.m === 12 && h.d >= 11 && h.d <= 13 },
];

const fastingRulesOn = (admin) =>
  Object.fromEntries(FASTING_RULES.map(r => [r.id, admin?.fastingRules?.[r.id] ?? r.on]));

/* When the night-before reminder goes out. Mirrored in
   push-worker/index.js as FAST_REMINDER_DEFAULTS. */
const FAST_REMINDER_DEFAULTS = { on: true, time: '20:00' };

/* Everything there is to say about one day: its Hijri date, whether it
   is a fast, and why. The "why" is the point — it is what the header
   badge and the night-before reminder both show, and a reminder that
   can't say which fast it means is one you learn to ignore. */
function fastingInfo(dayKey, state) {
  const admin = state?.admin;
  const hijri = hijriOn(dayKey, admin?.hijriOffset);
  const out = { hijri, fasting: false, reasons: [], forbidden: null };
  if (hijri) {
    const blocked = FASTING_FORBIDDEN.find(r => r.test(hijri));
    if (blocked) { out.forbidden = blocked.label; return out; }
    const on = fastingRulesOn(admin);
    for (const r of FASTING_RULES) if (on[r.id] && r.test(hijri)) out.reasons.push(r.label);
  }
  const dow = dowOf(dayKey);
  if ((admin?.fastingDays || []).includes(dow)) out.reasons.push(`${DAY_NAMES[dow]}s`);
  out.fasting = out.reasons.length > 0;
  return out;
}

/* Convert minutes from midnight ↔ "HH:MM" */
const toHM = (mins) => `${String(Math.floor(mins/60)).padStart(2,'0')}:${String(mins%60).padStart(2,'0')}`;
const fromHM = (s) => { const [h,m] = s.split(':').map(Number); return (h||0)*60 + (m||0); };

/* A span of minutes, said the way a person would: "25 min", "1h 30m",
   "3h". Used wherever a duration is shown as prose rather than as a
   position on a grid — the agenda's block lengths and its free-time
   gaps. */
const durLabel = (mins) => {
  const m = Math.max(0, Math.round(mins));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), rest = m % 60;
  return rest ? `${h}h ${rest}m` : `${h}h`;
};

/* ── WEEK AND MONTH GEOMETRY ──────────────────────────────────────
   Day-of-week indices stay JS-native everywhere else in the app — 0 is
   Sunday, which is what habit.days and block.every store, and what
   DAY_NAMES/DAY_SHORT are indexed by. WEEK_START_DOW decides one thing
   only: which column a day lands in, so a week reads Monday→Sunday and
   the weekend stays together instead of being split across both ends. */
const WEEK_START_DOW = 1;
/* Column order for a week grid — [1,2,3,4,5,6,0] on a Monday start. */
const WEEK_DOWS = Array.from({ length: 7 }, (_, i) => (WEEK_START_DOW + i) % 7);

const startOfWeek = (d) => addDays(d, -(((d.getDay() - WEEK_START_DOW) + 7) % 7));
const weekDays    = (d) => { const s = startOfWeek(d); return Array.from({ length: 7 }, (_, i) => addDays(s, i)); };

const daysInMonth  = (y, m) => new Date(y, m + 1, 0).getDate();
const startOfMonth = (d) => new Date(d.getFullYear(), d.getMonth(), 1);
/* Clamped to the target month's length, so stepping off the 31st lands
   on the last day of a shorter month rather than skidding into the one
   after it — new Date(2026, 1, 31) is 3 March, not 28 February. */
const addMonths = (d, n) => {
  const r = new Date(d.getFullYear(), d.getMonth() + n, 1);
  r.setDate(Math.min(d.getDate(), daysInMonth(r.getFullYear(), r.getMonth())));
  return r;
};
/* The whole weeks that cover a month. The leading and trailing cells
   belong to the neighbouring months — real dates, drawn dimmed — so
   every row is seven wide and no week is ever cut in half. */
const monthGridDays = (d) => {
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  const out = [];
  for (let cur = startOfWeek(startOfMonth(d)); cur <= last || out.length % 7; cur = addDays(cur, 1)) out.push(cur);
  return out;
};

/* "28 Jul – 3 Aug 2026", collapsed where the two ends agree. */
const weekLabel = (d) => {
  const s = startOfWeek(d), e = addDays(s, 6);
  const sM = MONTHS[s.getMonth()].slice(0, 3), eM = MONTHS[e.getMonth()].slice(0, 3);
  const sameYear = s.getFullYear() === e.getFullYear();
  if (sameYear && s.getMonth() === e.getMonth()) return `${s.getDate()}–${e.getDate()} ${eM} ${e.getFullYear()}`;
  return `${s.getDate()} ${sM}${sameYear ? '' : ` ${s.getFullYear()}`} – ${e.getDate()} ${eM} ${e.getFullYear()}`;
};
const monthLabel = (d) => `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;

/* ------------------------------------------------------------------
   SALAH TIMES  ─ Aladhan API (free, no key required)
------------------------------------------------------------------- */
const SALAH_LOC_KEY   = 'madinah_salah_loc';
const SALAH_DURATION  = 20; /* minutes of timeline space per prayer */
/* Curated list — the actual value is a free-form IANA string, this is just
   a convenience picker covering common timezones for this app's audience. */
const TIMEZONE_OPTIONS = [
  'Europe/London', 'Europe/Paris', 'Europe/Istanbul',
  'Asia/Dubai', 'Asia/Karachi', 'Asia/Kolkata', 'Asia/Dhaka', 'Asia/Jakarta',
  'Africa/Cairo', 'Africa/Lagos',
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
  'Australia/Sydney',
];
const SALAH_METHODS = [
  { id:  2, label: 'ISNA — North America' },
  { id:  3, label: 'Muslim World League' },
  { id:  4, label: 'Umm Al-Qura — Makkah' },
  { id:  5, label: 'Egyptian General Authority' },
  { id:  1, label: 'Univ. of Islamic Sciences, Karachi' },
  { id:  9, label: 'Kuwait' },
  { id: 10, label: 'Qatar' },
  { id: 12, label: 'UOIF — France' },
  { id: 13, label: 'Diyanet — Turkey' },
  { id: 15, label: 'Moonsighting Committee Worldwide' },
];
const SALAH_NAMES = {
  Fajr:    { en:'Fajr',    ar:'الفجر'  },
  Dhuhr:   { en:'Dhuhr',   ar:'الظهر'  },
  Asr:     { en:'Asr',     ar:'العصر'  },
  Maghrib: { en:'Maghrib', ar:'المغرب' },
  Isha:    { en:'Isha',    ar:'العشاء' },
};

/* Maps a normalised prayer name → the salah block id in the logs.
   Used to keep prayer-named habits and their calendar blocks in sync
   in both directions — see toggleHabitLog and toggleBlockDone. */
const PRAYER_SALAH_BLOCK_ID = {
  fajr:'salah-Fajr', dhuhr:'salah-Dhuhr', asr:'salah-Asr',
  maghrib:'salah-Maghrib', isha:'salah-Isha',
  duha:'salah-Duha',
};

/* Per-prayer adjustment in minutes — e.g. praying Dhuhr with a jama'ah that
   starts 5 minutes after the calculated time. Applied after the API response
   rather than through Aladhan's `tune` parameter, so the client and the Cron
   Worker (which has its own copy of this rule) can't disagree, and changing an
   offset never invalidates a cached timetable. */
/* "just now" / "12m ago" / "3h ago" / "2d ago" */
function agoLabel(at) {
  if (!at) return 'never';
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60)    return 'just now';
  if (s < 3600)  return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

const SALAH_OFFSET_LIMIT = 60;
function salahOffsets(ui) {
  const out = {};
  for (const key of Object.keys(SALAH_NAMES)) {
    const v = Number(ui?.salahOffsets?.[key]);
    out[key] = Number.isFinite(v) ? Math.max(-SALAH_OFFSET_LIMIT, Math.min(SALAH_OFFSET_LIMIT, Math.round(v))) : 0;
  }
  return out;
}

/* Aladhan returns "HH:MM (TZ)". → minutes from midnight, offset applied.
   Clamped into the day: offsets are meant to be a nudge, and letting one spill
   past midnight would silently move a prayer to the wrong date. */
function salahMinutes(raw, offsetMin) {
  if (!raw) return null;
  const base = fromHM(String(raw).split(' ')[0]);
  if (!Number.isFinite(base)) return null;
  return Math.max(0, Math.min(24 * 60 - 1, base + (Number(offsetMin) || 0)));
}

/* Aladhan's monthly calendar → { 'YYYY-MM-DD': timings }. One request covers a
   whole month, so ordinary day-to-day use needs no network at all and a blip
   on any given morning can't leave the app without prayer times. */
function parseSalahCalendar(payload) {
  const days = {};
  for (const entry of payload?.data || []) {
    /* gregorian.date is DD-MM-YYYY */
    const [d, mo, y] = String(entry?.date?.gregorian?.date || '').split('-');
    if (!y || !mo || !d || !entry?.timings) continue;
    days[`${y}-${mo}-${d}`] = entry.timings;
  }
  return days;
}

const SALAH_MONTH_PFX  = 'madinah_salah_cal_';
/* Budgeted so a dead network resolves to a definite error in ~17s rather than
   leaving the strip spinning: two tries, each hard-capped, one short backoff. */
const SALAH_TIMEOUT_MS = 8_000;
const SALAH_ATTEMPTS   = 2;
/* A month's timetable is fixed, but re-validate daily so a changed method or a
   corrected upstream table doesn't sit stale for weeks. */
const SALAH_REVALIDATE_MS = 24 * 60 * 60 * 1000;

const monthCacheKey = (lat, lon, y, mo, m, s) =>
  `${SALAH_MONTH_PFX}${y}-${String(mo).padStart(2, '0')}_${lat.toFixed(3)}_${lon.toFixed(3)}_m${m}_s${s}`;

/* Entries from the superseded one-key-per-day scheme: madinah_salah_<date>_… */
const SALAH_LEGACY_DAY_RE = /^madinah_salah_\d{4}-\d{2}-\d{2}_/;

/* Drop timetables for other months/locations so localStorage doesn't grow
   without bound. Matches the two cache shapes explicitly rather than the
   shared `madinah_salah_` prefix — that also covers madinah_salah_loc, and
   sweeping it would wipe the saved location on every successful fetch. */
function pruneSalahCache(keepKeys) {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (SALAH_LEGACY_DAY_RE.test(k)) { localStorage.removeItem(k); continue; }
      if (k.startsWith(SALAH_MONTH_PFX) && !keepKeys.includes(k)) localStorage.removeItem(k);
    }
  } catch {}
}

/* One month of prayer times, with a hard timeout and a couple of retries.
   fetch() alone has no timeout: a request that never settles is what leaves
   the strip saying "fetching…" forever with nothing to act on. */
async function fetchSalahMonth({ lat, lon, y, mo, method, school }) {
  let lastErr = new Error('unreachable');
  for (let attempt = 0; attempt < SALAH_ATTEMPTS; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 800 * 2 ** (attempt - 1)));
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), SALAH_TIMEOUT_MS);
    try {
      const r = await fetch(
        `https://api.aladhan.com/v1/calendar/${y}/${mo}?latitude=${lat}&longitude=${lon}&method=${method}&school=${school}`,
        { signal: ctl.signal },
      );
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const days = parseSalahCalendar(await r.json());
      if (!Object.keys(days).length) throw new Error('empty timetable');
      return days;
    } catch (e) {
      lastErr = e?.name === 'AbortError' ? new Error('timed out') : e;
    } finally { clearTimeout(timer); }
  }
  throw lastErr;
}

/* The location this device last confirmed. Synced state wins when it has
   one (state.ui.salahLoc); this is the offline/first-paint fallback. */
const readSalahLoc = () => {
  try { return JSON.parse(localStorage.getItem(SALAH_LOC_KEY)); } catch { return null; }
};

/* One day's Aladhan timings → timeline blocks. Shared by the day strip
   and the week grid so both draw prayer at the same place, with the same
   per-prayer offsets applied. */
/* Normalise a prayer/habit name so user-typed variants ("Dhur", "Zuhr")
   match the canonical Aladhan key ("Dhuhr"). */
function normalizePrayerName(n) {
  const VARIANTS = {
    // Fajr
    fajir:'fajr', fajer:'fajr', fajor:'fajr', fejr:'fajr',
    // Dhuhr
    dhur:'dhuhr', zuhr:'dhuhr', zuhur:'dhuhr', duhr:'dhuhr', zohr:'dhuhr', dhohr:'dhuhr', dohur:'dhuhr', zuhor:'dhuhr',
    // Asr
    aser:'asr', asar:'asr', asur:'asr', assr:'asr',
    // Maghrib
    magrib:'maghrib', mughrib:'maghrib', moghrib:'maghrib', maghreb:'maghrib', magreb:'maghrib', moghreb:'maghrib', mugrib:'maghrib',
    // Isha
    esha:'isha', ishaa:'isha', eshaa:'isha', ishha:'isha',
    // Duha
    duha:'duha', dhuha:'duha', doha:'duha', aldhuha:'duha', alduha:'duha', dhoha:'duha', chuha:'duha',
  };
  const s = (n || '').toLowerCase().replace(/[''\s\-]/g, '');
  return VARIANTS[s] || s;
}

function salahBlocksFrom(timings, offsets) {
  if (!timings) return [];
  const sunriseMin = salahMinutes(timings['Sunrise'], 0);

  const blocks = Object.entries(SALAH_NAMES).map(([key, names]) => {
    const start = salahMinutes(timings[key], offsets?.[key] || 0);
    if (start == null) return null;
    /* Fajr window closes at sunrise — that's when prayer becomes impermissible */
    const end = (key === 'Fajr' && sunriseMin != null) ? sunriseMin : start + SALAH_DURATION;
    return { id:`salah-${key}`, title:names.en, subtitle:names.ar, pillar:'deen', start, end, isSalah:true };
  }).filter(Boolean);

  /* Duha — starts 20 min after sunrise (sun fully risen, first forbidden
     window over) and ends 5 min before Dhuhr (zawal, second forbidden window). */
  const dhuhrMin = salahMinutes(timings['Dhuhr'], offsets?.['Dhuhr'] || 0);
  if (sunriseMin != null && dhuhrMin != null) {
    blocks.push({ id:'salah-Duha', title:'Duha', subtitle:'الضحى', pillar:'deen', start: sunriseMin + 20, end: dhuhrMin - 5, isSalah:true });
  }

  /* No Tahajjud: Aladhan's Lastthird is ignored on purpose. Book it as a
     block of your own if you want it on the day. */

  return blocks;
}

function useSalahTimes(dKey, method, school, syncedLoc, offsets, onLocationConfirmed) {
  const [timings, setTimings]   = useState(null);
  const [location, setLocation] = useState(() => syncedLoc || readSalahLoc());
  /* One object rather than loose loading/error flags, so the UI can always say
     something definite: what happened, when, and whether it came from the
     network or the cache. "fetching…" with no resolution was the whole problem. */
  const [status, setStatus] = useState({ state: 'idle', at: 0, source: null, message: null });
  const reqSeq = useRef(0);

  /* Apply a location that arrived from remote sync after initial render */
  useEffect(() => {
    if (!syncedLoc) return;
    setLocation(prev => {
      if (prev?.lat === syncedLoc.lat && prev?.lon === syncedLoc.lon) return prev;
      return syncedLoc;
    });
  }, [syncedLoc?.lat, syncedLoc?.lon]);

  /* Load the timetable covering `dk`. Resolves to true once times are in hand
     — from cache or network — so callers can wait for confirmation before
     committing a location. */
  const load = useCallback(async (loc, dk, m, s, { force = false } = {}) => {
    if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lon)) return false;
    const [y, mo] = dk.split('-').map(Number);
    const key = monthCacheKey(loc.lat, loc.lon, y, mo, m, s);
    const seq = ++reqSeq.current;
    const live = () => seq === reqSeq.current; // a newer request supersedes this one

    let cached = null;
    try { cached = JSON.parse(localStorage.getItem(key) || 'null'); } catch {}

    const showFrom = (days, source, at) => {
      if (!live()) return false;
      setTimings(days?.[dk] || null);
      /* Local notification scheduling reads today's timetable from here, so
         refresh it from whatever month we just loaded even when the user is
         looking at a different day — otherwise browsing back a week left
         today's reminders running on whatever was cached last. */
      const todays = days?.[todayKey()];
      if (todays) { try { localStorage.setItem('madinah_today_salah', JSON.stringify(todays)); } catch {} }
      setStatus({ state: 'ok', at, source, message: null });
      return true;
    };

    const fresh = cached && Date.now() - (cached.at || 0) < SALAH_REVALIDATE_MS;
    if (cached?.days && !force) {
      showFrom(cached.days, 'cache', cached.at || 0);
      if (fresh) return true; // nothing to revalidate
    } else if (live()) {
      setStatus(st => ({ ...st, state: 'loading', message: null }));
    }

    try {
      const days = await fetchSalahMonth({ lat: loc.lat, lon: loc.lon, y, mo, method: m, school: s });
      const at = Date.now();
      try { localStorage.setItem(key, JSON.stringify({ at, days })); } catch {}
      /* Keep the current month too, so paging across a month boundary and
         back doesn't evict the timetable that today's own reminders use. */
      const [ty, tmo] = todayKey().split('-').map(Number);
      pruneSalahCache([key, monthCacheKey(loc.lat, loc.lon, ty, tmo, m, s)]);
      return showFrom(days, 'live', at);
    } catch (e) {
      if (!live()) return false;
      /* A stale timetable is far better than none — prayer times for a fixed
         location barely move day to day, and the month is already downloaded. */
      if (cached?.days?.[dk]) {
        showFrom(cached.days, 'cache', cached.at || 0);
        setStatus({ state: 'stale', at: cached.at || 0, source: 'cache', message: e.message });
        return true;
      }
      setStatus({ state: 'error', at: Date.now(), source: null, message: e.message });
      return false;
    }
  }, []);

  /* Confirm a candidate location by fetching for it FIRST, and only then
     commit it to synced state. Committing up front meant a mistyped or
     unreachable coordinate was pushed to every device — and to the Cron
     Worker, which builds notifications from it — before anyone knew whether
     it produced prayer times at all. */
  const useLocation = useCallback(async (loc) => {
    const ok = await load(loc, dKey, method, school, { force: true });
    if (!ok) return false;
    setLocation(loc);
    try { localStorage.setItem(SALAH_LOC_KEY, JSON.stringify(loc)); } catch {}
    onLocationConfirmed?.(loc);
    return true;
  }, [dKey, method, school, load, onLocationConfirmed]);

  const resyncLocation = useCallback(() => {
    if (!navigator.geolocation) {
      setStatus({ state: 'error', at: Date.now(), source: null, message: 'Geolocation not supported' });
      return;
    }
    setStatus(st => ({ ...st, state: 'locating', message: null }));
    navigator.geolocation.getCurrentPosition(
      pos => { useLocation({ lat: pos.coords.latitude, lon: pos.coords.longitude }); },
      err => setStatus({
        state: 'error', at: Date.now(), source: null,
        message: err?.code === 1 ? 'Location blocked — enter coordinates manually' : 'Location unavailable',
      }),
      { timeout: 10_000, maximumAge: 5 * 60_000 },
    );
  }, [useLocation]);

  const setManualLocation = useCallback((lat, lon) => {
    const loc = { lat: parseFloat(lat), lon: parseFloat(lon) };
    if (!Number.isFinite(loc.lat) || !Number.isFinite(loc.lon)
        || Math.abs(loc.lat) > 90 || Math.abs(loc.lon) > 180) {
      setStatus({ state: 'error', at: Date.now(), source: null, message: 'Coordinates out of range' });
      return Promise.resolve(false);
    }
    return useLocation(loc);
  }, [useLocation]);

  const retry = useCallback(
    () => load(location, dKey, method, school, { force: true }),
    [location, dKey, method, school, load],
  );

  useEffect(() => { if (location) load(location, dKey, method, school); },
    [location, dKey, method, school, load]);

  const salahBlocks = useMemo(() => salahBlocksFrom(timings, offsets), [timings, offsets]);

  return { salahBlocks, timings, offsets, location, status, resyncLocation, setManualLocation, retry };
}

/* Prayer times for a run of days, for the week grid.
   Read-only on purpose. useSalahTimes above owns the location, the
   permission prompt, the retry and every bit of status the day view puts
   in its strip; duplicating that here would give the same errors two
   places to disagree. This reuses the same month cache and the same
   fetch, and where a month is genuinely unavailable it simply returns no
   prayer blocks for those days — a quiet gap in a week overview beats a
   second error surface for something the day view already reports.

   A week can straddle two months, so it loads by month key rather than
   assuming one covers the range. */
function useSalahWeek(dayKeys, method, school, loc, offsets) {
  const [months, setMonths] = useState({});      // 'YYYY-MM' → { 'YYYY-MM-DD': timings }
  const keysId = dayKeys.join(',');
  const wanted = useMemo(() => [...new Set(dayKeys.map(k => k.slice(0, 7)))].sort(), [keysId]);

  useEffect(() => {
    if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lon)) return;
    let live = true;
    (async () => {
      for (const ym of wanted) {
        const [y, mo] = ym.split('-').map(Number);
        let days = null;
        try { days = JSON.parse(localStorage.getItem(monthCacheKey(loc.lat, loc.lon, y, mo, method, school)) || 'null')?.days || null; } catch {}
        /* Not cached — fetch, but don't write it back. The day view's own
           load() prunes the cache down to the months it cares about, so a
           week's write would only be evicted on the next day-view render. */
        if (!days) { try { days = await fetchSalahMonth({ lat: loc.lat, lon: loc.lon, y, mo, method, school }); } catch { continue; } }
        if (!live) return;
        /* Keep only the months still on screen, so paging through a year
           of weeks doesn't accumulate twelve timetables in memory. */
        setMonths(prev => {
          const next = {};
          for (const m of wanted) if (prev[m]) next[m] = prev[m];
          next[ym] = days;
          return next;
        });
      }
    })();
    return () => { live = false; };
  }, [wanted, loc?.lat, loc?.lon, method, school]);

  return useMemo(() => {
    const out = {};
    for (const k of dayKeys) out[k] = salahBlocksFrom(months[k.slice(0, 7)]?.[k], offsets);
    return out;
  }, [months, keysId, offsets]);
}

/* ------------------------------------------------------------------
   HABITS ON THE CALENDAR
   ------------------------------------------------------------------
   A habit given a slot in the day is stored as an ordinary block that
   carries a `habitId` and nothing else of its own: just `{ id, habitId,
   start, end }`. Its title, pillar and which days it runs are read back
   off the habit here rather than copied at save time, so renaming a
   habit, moving it to another pillar or changing its schedule can never
   leave a stale twin sitting on the timeline. A block whose habit has
   been deleted resolves to nothing.

   Being a real block is the point: the timeline, the overlap layout and
   — the reason for the whole feature — the 15-minutes-before,
   5-minutes-before and 5-minutes-from-the-end alerts all already work
   on blocks. A scheduled habit can inherit all of it, and when its slot
   alerts (`alerts: true`, chosen per item) its own optional reminder time
   stops being necessary.

   MIRRORED in push-worker/index.js, which rebuilds the same plan
   server-side and must reach identical conclusions. Change both.
------------------------------------------------------------------- */
/* Blocks linked to habits by title. A plain block named the same as a
   habit — case, spacing and punctuation aside, so "Qur'an – Daily" and
   "quran daily" are one name — shares that habit's tick: ticking the
   block ticks the habit, and with it every other block of that name and
   the habit's chip. Nothing is stored to make the link; it is read off
   the titles every time, so renaming a block or a habit makes or breaks
   it on the spot. The block keeps its own times, days and colour — only
   the tick is shared. */
const habitNameKey = (t) => String(t || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '');
const habitByTitle = (habits, title) => {
  const k = habitNameKey(title);
  return k ? (habits || []).find(h => habitNameKey(h.name) === k) || null : null;
};

const resolveBlocks = (state) => {
  const habits = state?.habits || [];
  const tasks  = state?.tasks  || [];
  return (state?.blocks || []).flatMap(b => {
    if (b?.habitId) {
      const h = habits.find(x => x.id === b.habitId);
      if (!h) return [];
      return [{ ...b, title: h.name, pillar: h.pillar, every: Array.isArray(h.days) ? h.days : [] }];
    }
    if (b?.taskId) {
      const t = tasks.find(x => x.id === b.taskId);
      if (!t) return [];
      /* `every: []` clears any weekday list a stale block arrived with — a
         task happens once, on its date, and must never start recurring.
         Falling back to the due date keeps a block that somehow lost its
         own date visible on the day the task is owed rather than nowhere. */
      return [{ ...b, title: t.title, listId: t.listId, done: !!t.done, date: b.date || t.due || null, every: [] }];
    }
    if (!b) return [];
    const linked = habitByTitle(habits, b.title);
    return [linked ? { ...b, linkHabitId: linked.id } : b];
  });
};

/* A habit's automatic, prayer-anchored block gives way on a day you have
   booked a block of your own with its name: yours says when it happens. */
const dropLinkedAnchors = (anchors, dayBlocks) => {
  const mine = new Set(dayBlocks.filter(b => b.linkHabitId).map(b => b.linkHabitId));
  return mine.size ? anchors.filter(a => !mine.has(a.habitId)) : anchors;
};

/* Does this block belong to this day? Habits and ordinary blocks recur by
   weekday; a task's slot is a one-off and names its date outright. */
const blockOnDay = (b, dayKey, dow) =>
  b?.date ? b.date === dayKey : (b?.every || []).includes(dow);

/* ── LENGTHS AND CLASHES ─────────────────────────────────────────
   A block's length, start to end. A block may run past midnight, so an
   end before its start is the next morning, not a negative length. */
const blockLen = (start, end) => (((end - start) % 1440) + 1440) % 1440;
/* The breathing room you want between one block and the next. */
const BLOCK_GAP = 1;
/* The lengths offered as one tap in the block editor. */
const BLOCK_DURATIONS = [5, 10, 15, 30, 45, 60, 90, 120, 180, 240];

/* What a block from `start` to `end` runs into. Recurring blocks are
   checked on every weekday it repeats on; the day being looked at
   (`dKey`, weekday `viewDow`) also has its prayers, prayer-anchored
   habits and dated task slots in `dayExtras`, which belong to that day
   alone. Two sorts of clash:
     next     — a block that starts before this one ends + BLOCK_GAP;
                the fix is to end BLOCK_GAP before it.
     overlap  — one already running when this one starts.
   Returns one entry per clashing block, with the weekdays it clashes
   on, nearest first; `fixEnd` is the end time that clears every `next`
   clash, or null when no end would (it starts too soon after us). */
function blockClashes({ start, end, dows, date, selfId, blocks, dayExtras = [], dKey, viewDow }) {
  const S = start, E = start + blockLen(start, end);
  const found = new Map();
  const check = (o, dow) => {
    if (!o || o.id === selfId || o.start == null || o.end == null) return;
    const os = o.start, oe = o.start + blockLen(o.start, o.end);
    let kind = null;
    if (os >= S && os < E + BLOCK_GAP) kind = 'next';
    else if (os < S && oe > S) kind = 'overlap';
    if (!kind) return;
    const f = found.get(o.id) || { block: o, kind, dows: [] };
    if (!f.dows.includes(dow)) f.dows.push(dow);
    found.set(o.id, f);
  };
  const recurring = (blocks || []).filter(b => !b.date);
  if (date) {
    const dow = parseKey(date).getDay();
    (blocks || []).filter(b => blockOnDay(b, date, dow)).forEach(o => check(o, dow));
    if (date === dKey) dayExtras.forEach(o => check(o, dow));
  } else {
    for (const dow of dows || []) {
      recurring.filter(b => (b.every || []).includes(dow)).forEach(o => check(o, dow));
      if (dow === viewDow) {
        (blocks || []).filter(b => b.date === dKey).forEach(o => check(o, dow));
        dayExtras.forEach(o => check(o, dow));
      }
    }
  }
  const list = [...found.values()].sort((a, b) => a.block.start - b.block.start);
  const nexts = list.filter(c => c.kind === 'next');
  const firstNext = nexts.length ? Math.min(...nexts.map(c => c.block.start)) : null;
  const fixEnd = firstNext != null && firstNext - BLOCK_GAP > S ? (firstNext - BLOCK_GAP) % 1440 : null;
  return { list, fixEnd };
}

/* What a block is painted with. A task takes the colour of its list — the
   same blue that marks Work in the sidebar marks it on the timeline —
   everything else takes its pillar's. */
const blockAccent = (b, state) => {
  if (b?.taskId) {
    const l = (state?.lists || []).find(x => x.id === b.listId);
    return { color: l?.color || '#9a9788', name: l?.name || 'Task' };
  }
  return pillarByIdFromState(b?.pillar, state);
};

/* The slot a habit occupies, if it has one. */
const slotForHabit = (state, habitId) =>
  (state?.blocks || []).find(b => b?.habitId === habitId) || null;

/* Compute the calendar slot for a habit that carries a salahAnchor.
   Returns { start, end } in minutes-since-midnight, or null when prayer
   times are not yet available. Never persisted — computed fresh each
   render so it tracks sunrise/sunset as they shift through the year. */
function computeAnchoredSlot(habit, timings, offsets) {
  const a = habit?.salahAnchor;
  if (!a || !timings) return null;
  const s = salahMinutes(timings[a.startPrayer], offsets?.[a.startPrayer] ?? 0);
  const e = salahMinutes(timings[a.endPrayer],   offsets?.[a.endPrayer]   ?? 0);
  if (s == null || e == null) return null;
  return { start: s + (a.startOffset ?? 0), end: e - (a.endOffset ?? 0) };
}

/* Build synthetic calendar blocks for all habits that carry a salahAnchor.
   Same shape as blocks in state.blocks so every timeline view can merge
   them in without special-casing. */
function habitAnchorBlocksFrom(habits, timings, offsets) {
  if (!timings || !habits?.length) return [];
  return habits.flatMap(h => {
    if (!h.salahAnchor) return [];
    const slot = computeAnchoredSlot(h, timings, offsets);
    if (!slot) return [];
    return [{ id: `anchor-${h.id}`, habitId: h.id, title: h.name, pillar: h.pillar, icon: h.icon, ...slot }];
  });
}

/* A habit can carry an emoji of its own. It is what makes a list of ten
   habits scannable without reading any of them — you find the prayer
   beads, not the fourth row down — and it is the one thing every tile
   in the app shows in the same place: the agenda's bubble, the chips
   under it, the row in the Habits tab. So it resolves in one place too.
   null means "no icon", and every one of those sites falls back to the
   pillar-coloured flame it drew before. */
const habitIcon = (state, habitId) =>
  (state?.habits || []).find(h => h.id === habitId)?.icon || null;

/* Deliberately a fixed palette rather than a free text box. A keyboard
   emoji picker on a phone is four taps and a search; this is one, and
   it can't end up holding a paragraph. */
const HABIT_ICONS = [
  /* Deen */
  '📿','🕋','🕌','📖','🤲','☪️','🌙','⭐',
  '🛐','📜','🌊','💎','🌺','🌿','✨','🙏',
  /* Tech & Mind */
  '💻','⌨️','🧠','📝','📚','🔬','✍️','🎯',
  /* Body & Combat */
  '🏋️','🏃','🥊','🎾','🧘','💧','🥗','😴',
  /* Life & Character */
  '🗓️','💬','☎️','❤️','🤝','🧹','💰','🌱',
];

/* Sort a habits array by explicit sortOrder, falling back to created
   timestamp for habits that have never been through a reorder. Used
   everywhere habits are listed so the user's preferred sequence is
   consistent across tabs. */
const sortHabits = (habits) =>
  [...habits].sort((a, b) =>
    (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity) ||
    (a.created ?? 0) - (b.created ?? 0)
  );

/* Move a habit earlier or later in the habits array so users can set
   a logical sequence (e.g. Fajr → Quran → Dhikr). */
function reorderHabits(s, fromId, toId) {
  const habits = [...s.habits];
  const fromIdx = habits.findIndex(h => h.id === fromId);
  const toIdx   = habits.findIndex(h => h.id === toId);
  if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return s;
  const [moved] = habits.splice(fromIdx, 1);
  habits.splice(toIdx, 0, moved);
  return { ...s, habits };
}

/* Write a habit and its calendar slot together. `slot` is { start, end },
   or null for "not on the calendar". One transaction because the two are
   only meaningful as a pair: a block pointing at a habit that didn't save
   is a ghost on the timeline, and a habit whose block didn't save is a
   promise the day never keeps. */
function saveHabitWithSlot(s, habit, slot) {
  const habits = s.habits.find(x => x.id === habit.id)
    ? s.habits.map(x => x.id === habit.id ? habit : x)
    : [...s.habits, habit];

  const blocks = s.blocks || [];
  const existing = blocks.find(b => b?.habitId === habit.id);

  if (!slot) {
    /* Removed from the calendar. Tombstoned, not merely dropped — the
       sync merge reads an absent block as "this device hasn't heard about
       it" and would hand it straight back. */
    return existing
      ? tomb({ ...s, habits, blocks: blocks.filter(b => b !== existing) }, existing.id)
      : { ...s, habits };
  }

  const next = existing
    ? { ...existing, ...slot, modifiedAt: Date.now() }
    : { id: `b-${habit.id}`, habitId: habit.id, ...slot, modifiedAt: Date.now() };

  return {
    ...s, habits,
    blocks: existing ? blocks.map(b => b === existing ? next : b) : [...blocks, next],
  };
}

/* Deleting a habit takes its calendar slot with it — resolveBlocks would
   hide the orphan anyway, but leaving it in state means it syncs to every
   other device forever. */
function deleteHabit(s, id) {
  const orphan = (s.blocks || []).find(b => b?.habitId === id);
  const gone = orphan ? [id, orphan.id] : [id];
  return tomb({
    ...s,
    habits: s.habits.filter(x => x.id !== id),
    blocks: (s.blocks || []).filter(b => b?.habitId !== id),
  }, ...gone);
}

/* ── Fard Prayers ─────────────────────────────────────────────────
   The five obligatory prayers are ONE habit, not five. The prayers are
   still recorded one by one — as `salah-Fajr` … `salah-Isha` in the day's
   log, the very ids the calendar's prayer rows tick — and the habit is
   derived from them: it is ticked exactly when all five are, and cannot
   be ticked any other way. Missing one means the habit stays open.

   Stored as an ordinary tick in logs rather than computed at read time,
   so streaks, the 30-day strip, sync and the MCP all keep reading
   `log[habit.id]` and never need to know this habit is special. ── */
const FARD_HABIT_ID = 'h-fard-prayers';
const FARD_PRAYERS  = Object.keys(SALAH_NAMES);
const fardSalahId   = (p) => `salah-${p}`;
const isFardHabit   = (h) => h?.fard === true;
const fardMissing   = (log) => FARD_PRAYERS.filter(p => !log?.[fardSalahId(p)]);
/* When a tick happened. A bare `true` is a legacy tick that predates
   timestamps — it reads as done but ranks lowest (see state.js). */
const tickStamp     = (v) => v === true ? 1 : Number(v) > 0 ? Number(v) : 0;
/* The moment the fifth prayer went in — what completes the habit. Taken
   from the data, not the clock, so reconciling the same day twice on two
   devices writes the same tick. */
const fardStamp     = (log) => Math.max(1, ...FARD_PRAYERS.map(p => tickStamp(log?.[fardSalahId(p)])));

/* Mark a habit done for a given day — the same write TodayView's and
   Timeline's toggleHabit use for a tick (store when it happened, and
   clear any un-tick in logsOff so a later merge can't quietly resurrect
   one). Pulled out here because a third site now ticks a habit
   automatically — usePomodoro.finish(), for a Focus session aimed at a
   habit — and that site must never UNTICK: idempotent, a no-op if the
   habit is already ticked, unlike the toggle those two views use.

   `at` defaults to now but takes the real completion instant when the
   caller has one — a session that finished while the phone was asleep
   should tick as of the moment it actually ended, same as its
   pomodoroLogs entry does, not the moment the app happened to notice. */
function tickHabit(s, dKey, id, at = Date.now()) {
  if ((s.logs?.[dKey] || {})[id]) return s;
  const logs    = { ...(s.logs?.[dKey]    || {}), [id]: at };
  const logsOff = { ...(s.logsOff?.[dKey] || {}) };
  delete logsOff[id];
  return {
    ...s,
    logs:    { ...s.logs,             [dKey]: logs },
    logsOff: { ...(s.logsOff || {}), [dKey]: logsOff },
  };
}

/* The other half of tickHabit. Recorded in logsOff rather than merely
   absent, for the reason tickHabit clears it: bare absence loses the sync
   merge, the stored tick unions straight back over it, and the box
   re-ticks itself a second after you cleared it. */
function untickHabit(s, dKey, id) {
  if (!(s.logs?.[dKey] || {})[id]) return s;
  const logs    = { ...(s.logs?.[dKey]    || {}) };
  const logsOff = { ...(s.logsOff?.[dKey] || {}) };
  delete logs[id];
  logsOff[id] = Date.now();
  return {
    ...s,
    logs:    { ...s.logs,            [dKey]: logs },
    logsOff: { ...(s.logsOff || {}), [dKey]: logsOff },
  };
}

/* ── ROUTINES ──────────────────────────────────────────────────────────
   A habit can carry the steps it is made of — a skincare routine, a
   workout — and those can change with the day and the time of day:
     habit.routine = [{ id, label, part, days: [dow], steps: [{ id, text }] }]
   `part` is any | morning | afternoon | evening; `days` empty means every
   day the habit runs. A step's tick lives in the day's log under
   stepLogId, beside the habit's own — the same write and the same sync
   merge, so a step ticked on the phone is ticked on the laptop. Ticking
   the last of the day's steps ticks the habit. */
const ROUTINE_PARTS = [
  { id: 'any',       label: 'Any time' },
  { id: 'morning',   label: 'Morning' },
  { id: 'afternoon', label: 'Afternoon' },
  { id: 'evening',   label: 'Evening' },
];
const ROUTINE_PART_ORDER = { morning: 0, any: 1, afternoon: 2, evening: 3 };
const routinePartLabel = (id) => ROUTINE_PARTS.find(x => x.id === id)?.label || 'Any time';
/* Morning 04:00–12:00, afternoon to 17:00, evening until 04:00. */
const routinePartAt = (min) => min >= 240 && min < 720 ? 'morning' : min >= 720 && min < 1020 ? 'afternoon' : 'evening';
const stepLogId = (habitId, stepId) => `step:${habitId}:${stepId}`;
const routineName = (v) => v.label?.trim() || routinePartLabel(v.part);
const routineVariants = (h) => (Array.isArray(h?.routine) ? h.routine : [])
  .filter(v => v && Array.isArray(v.steps) && v.steps.length);
/* The routines a habit has on a weekday, in the order the day runs. */
const routinesOn = (h, dow) => routineVariants(h)
  .filter(v => !Array.isArray(v.days) || !v.days.length || v.days.includes(dow))
  .sort((a, b) => (ROUTINE_PART_ORDER[a.part] ?? 1) - (ROUTINE_PART_ORDER[b.part] ?? 1));
/* Which of them is the one to do now: the one for this part of the day,
   else an any-time one, else the next still to come, else the last. Any
   other day than today, the first. */
function currentRoutine(list, dKey, now = new Date()) {
  if (!list.length) return null;
  if (dKey !== fmtKey(now)) return list[0];
  const part = routinePartAt(now.getHours() * 60 + now.getMinutes());
  const at = ROUTINE_PART_ORDER[part];
  return list.find(v => v.part === part)
      || list.find(v => !v.part || v.part === 'any')
      || list.find(v => (ROUTINE_PART_ORDER[v.part] ?? 1) > at)
      || list[list.length - 1];
}
/* The habit Today's chip sent you to, for the Habits tab to open on. Read
   once, by the Habits tab as it mounts. */
let habitToOpen = null;
const openHabitRoutine = (setState, hid) => {
  habitToOpen = hid;
  setState(s => ({ ...s, ui: { ...s.ui, view: 'habits' } }));
};
const routineDone = (log, h, v) => v.steps.filter(st => log?.[stepLogId(h.id, st.id)]).length;
/* The habit is done exactly when every step of every routine it has that
   day is done: the last step ticks it, and taking a step back unticks it. */
function routineSteps(s, dKey, hid) {
  const habit = (s.habits || []).find(x => x.id === hid);
  return habit ? routinesOn(habit, parseKey(dKey).getDay()).flatMap(v => v.steps) : [];
}
function routineComplete(s, dKey, hid) {
  const log = s.logs?.[dKey] || {};
  return routineSteps(s, dKey, hid).every(st => log[stepLogId(hid, st.id)]);
}
/* A habit whose routine for the day is still unfinished: it can't be
   ticked from anywhere until the steps are. */
const routinePending = (s, dKey, hid) =>
  routineSteps(s, dKey, hid).length > 0 && !(s.logs?.[dKey] || {})[hid] && !routineComplete(s, dKey, hid);
function syncRoutineHabit(s, dKey, hid) {
  if (!routineSteps(s, dKey, hid).length) return s;
  const complete = routineComplete(s, dKey, hid), on = !!(s.logs?.[dKey] || {})[hid];
  if (complete && !on) return tickHabit(s, dKey, hid);
  if (!complete && on) return untickHabit(s, dKey, hid);
  return s;
}
function setRoutineStep(s, dKey, hid, stepId, done) {
  const id = stepLogId(hid, stepId), was = !!(s.logs?.[dKey] || {})[id];
  const next = done === was ? s : done ? tickHabit(s, dKey, id) : untickHabit(s, dKey, id);
  return syncRoutineHabit(next, dKey, hid);
}
const toggleRoutineStep = (s, dKey, h, stepId) =>
  setRoutineStep(s, dKey, h.id, stepId, !(s.logs?.[dKey] || {})[stepLogId(h.id, stepId)]);

/* ── Workout steps ─────────────────────────────────────────────────────
   A step's own line says how it's done, in the shorthand you'd write in
   your notes, so a pasted routine works as it is:
     Bench press 4x8 @60kg      sets × reps, at a weight
     Plank 3 x 1min             timed: 3 rounds of a minute
     Pull-ups AMRAP x3          as many reps as you can, 3 sets
     AMRAP 10 min: burpees      as many as you can in 10 minutes
   Anything else is a plain tick. What you actually did — each set's reps
   and weight, each round — is kept in state.workoutLogs, one record per
   step per day, and the step ticks itself once every set is done. */
const DUR_UNIT = '(seconds?|secs?|s|minutes?|mins?|m)';
const durSecs = (n, u) => Math.round(Number(n) * (/^m/i.test(u) ? 60 : 1));
function parseStep(line) {
  let s = ` ${String(line || '')} `;
  const take = (re) => { const m = s.match(re); if (m) s = s.replace(m[0], ' '); return m; };
  const plan = {};
  let m;
  if ((m = take(/@?\s*(\d+(?:\.\d+)?)\s*(kgs?|lbs?)\b/i))) { plan.weight = Number(m[1]); plan.unit = /^l/i.test(m[2]) ? 'lb' : 'kg'; }
  /* EMOM — every minute on the minute (E2MOM: every two): "EMOM 10 min: 5
     pull-ups", "KB swings EMOM 12 10 reps @16kg". Its length is minutes;
     a number of rounds also does ("EMOM x8"). */
  if (/\be\d*mom\b/i.test(s)) {
    const every = (+(s.match(/\be(\d+)mom\b/i)?.[1]) || 1) * 60;
    let rounds = null, reps = null;
    if ((m = take(new RegExp(`\\be\\d*mom\\s*(\\d+(?:\\.\\d+)?)\\s*${DUR_UNIT}?(?=[\\s:,]|$)`, 'i'))))
      rounds = Math.round((m[2] ? durSecs(m[1], m[2]) : Number(m[1]) * 60) / every);
    else {
      take(/\be\d*mom\b/i);
      if ((m = take(new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s*${DUR_UNIT}\\b`, 'i')))) rounds = Math.round(durSecs(m[1], m[2]) / every);
      else if ((m = take(/\b(\d+)\s*(?:rounds?|sets?)\b/i)) || (m = take(/[x×]\s*(\d+)\b/))) rounds = +m[1];
    }
    if ((m = take(/\b(\d+)\s*reps?\b/i)) || (m = take(/^[\s:,–—-]*(\d+)\s+(?=\D)/))) reps = +m[1];
    const name = s.replace(/\s+/g, ' ').replace(/^[\s:,–—-]+|[\s:,–—@-]+$/g, '').trim();
    return { name: name || 'EMOM',
             plan: { kind: 'emom', sets: Math.max(1, Math.min(rounds || 10, 60)), every, reps, secs: null,
                     weight: plan.weight ?? null, unit: plan.unit || 'kg' } };
  }
  const amrap = !!take(/\bamrap\b/i);
  if ((m = take(new RegExp(`\\b(\\d+)\\s*[x×]\\s*(\\d+(?:\\.\\d+)?)\\s*${DUR_UNIT}\\b`, 'i')))) { plan.sets = +m[1]; plan.secs = durSecs(m[2], m[3]); }
  else if ((m = take(new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s*${DUR_UNIT}\\s*[x×]\\s*(\\d+)\\b`, 'i')))) { plan.secs = durSecs(m[1], m[2]); plan.sets = +m[3]; }
  if (!plan.secs && !amrap && (m = take(/\b(\d+)\s*[x×]\s*(\d+)\b/))) { plan.sets = +m[1]; plan.reps = +m[2]; }
  if (!plan.secs && (m = take(new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s*${DUR_UNIT}\\b`, 'i')))) plan.secs = durSecs(m[1], m[2]);
  if (!plan.sets && (m = take(/\b(\d+)\s*(?:sets?|rounds?)\b/i))) plan.sets = +m[1];
  if (!plan.sets && amrap && (m = take(/[x×]\s*(\d+)\b/i))) plan.sets = +m[1];
  const kind = amrap ? 'amrap' : plan.secs ? 'timed' : plan.reps || plan.sets || plan.weight ? 'sets' : null;
  const name = s.replace(/\s+/g, ' ').replace(/^[\s:,–—-]+|[\s:,–—@-]+$/g, '').trim();
  if (!kind) return { name: String(line || '').trim(), plan: null };
  return { name: name || (amrap ? 'AMRAP' : String(line).trim()),
           plan: { kind, sets: Math.max(1, Math.min(plan.sets || 1, 20)), reps: plan.reps || null,
                   secs: plan.secs || null, weight: plan.weight ?? null, unit: plan.unit || 'kg' } };
}
const fmtMMSS = (n) => n >= 60 ? `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}` : `0:${String(n).padStart(2, '0')}`;
const fmtDur  = (n) => n % 60 === 0 ? `${n / 60} min` : n > 60 ? fmtMMSS(n) : `${n}s`;
function planSummary(p) {
  if (!p) return '';
  const w = p.weight != null ? ` @ ${p.weight} ${p.unit}` : '';
  if (p.kind === 'timed') return `${p.sets > 1 ? `${p.sets} × ` : ''}${fmtDur(p.secs)}${w}`;
  if (p.kind === 'emom') return `${p.every === 60 ? `EMOM ${p.sets} min` : `Every ${p.every / 60} min × ${p.sets}`}${p.reps ? ` · ${p.reps} reps` : ''}${w}`;
  if (p.kind === 'amrap') return `AMRAP${p.secs ? ` in ${fmtDur(p.secs)}` : ''}${p.sets > 1 ? ` · ${p.sets} sets` : ''}${w}`;
  return `${p.sets} ${p.sets === 1 ? 'set' : 'sets'}${p.reps ? ` × ${p.reps} reps` : ''}${w}`;
}
const workoutLogId = (dKey, hid, sid) => `wl-${dKey}-${hid}-${sid}`;
/* The most recent earlier day this step was done, for "last time". */
function lastWorkout(s, hid, sid, before) {
  let best = null;
  for (const w of s.workoutLogs || []) {
    if (w.habitId !== hid || w.stepId !== sid || !(w.date < before) || !w.sets?.some(x => x.done)) continue;
    if (!best || w.date > best.date) best = w;
  }
  return best;
}
/* Record one set (or round) done or undone, with what was actually lifted. */
function logWorkoutSet(s, dKey, hid, sid, i, patch, total) {
  const id = workoutLogId(dKey, hid, sid);
  const cur = (s.workoutLogs || []).find(w => w.id === id);
  const sets = Array.from({ length: Math.max(total, cur?.sets?.length || 0) }, (_, k) => ({ ...(cur?.sets?.[k] || { done: false }) }));
  sets[i] = { ...sets[i], ...patch, ...(patch.done ? { at: Date.now() } : {}) };
  const item = { id, date: dKey, habitId: hid, stepId: sid, sets, modifiedAt: Date.now() };
  const next = { ...s, workoutLogs: [...(s.workoutLogs || []).filter(w => w.id !== id), item] };
  return setRoutineStep(next, dKey, hid, sid, sets.slice(0, total).every(x => x.done));
}


/* Bring Fard Prayers on `dKey` into line with the five prayers: ticked if
   and only if all of them are. Returns `s` itself when nothing needed
   changing, so a no-op costs no re-render. */
function syncFardHabits(s, dKey) {
  const log = s.logs?.[dKey] || {};
  const complete = fardMissing(log).length === 0;
  let next = s;
  for (const h of s.habits || []) {
    if (!isFardHabit(h)) continue;
    const on = !!log[h.id];
    if (complete && !on)      next = tickHabit(next, dKey, h.id, fardStamp(log));
    else if (!complete && on) next = untickHabit(next, dKey, h.id);
  }
  return next;
}

/* Tick or un-tick, from wherever you happen to be looking at the day:
   the checklist, the agenda's chips, a habit's own block on the
   timeline, a row in the Habits tab. Four call sites, one write, so
   they cannot drift apart the way three hand-copied versions of this
   were already starting to. */
function toggleHabitLog(s, dKey, id) {
  /* A habit with a routine today is ticked by finishing the routine. */
  if (routinePending(s, dKey, id)) return s;
  let next = !(s.logs?.[dKey] || {})[id] ? tickHabit(s, dKey, id) : untickHabit(s, dKey, id);

  /* If this habit is named after a prayer, keep the calendar's salah block
     in sync — the same bidirectionality toggleBlockDone has the other way.
     The recursive call uses the salah block's own id, which is never found in
     habits, so there is no further recursion. */
  const habit = (next.habits || []).find(h => h.id === id);
  if (habit) {
    const salahId = PRAYER_SALAH_BLOCK_ID[normalizePrayerName(habit.name)];
    if (salahId) {
      const habitOn = !!(next.logs?.[dKey]?.[id]);
      const salahOn = !!(next.logs?.[dKey]?.[salahId]);
      if (habitOn !== salahOn) next = toggleHabitLog(next, dKey, salahId);
    }
  }

  return next;
}

/* Whether a block counts as done on the day whose log this is.

   `logs[day]` is a set of ids that happened that day, and the three
   kinds of block answer from three places: a habit block from its
   habit's tick, a task block from the task record, and everything else
   — a plain block, a prayer — from its OWN id in the same day log.

   That last case is what lets "Wake up" be ticked at all. It has no
   habit and no task behind it and doesn't need one: all a block like
   that needs is a mark saying this thing, on this day, happened. */
const blockDone = (b, log) =>
  b?.habitId ? !!log[b.habitId] : b?.linkHabitId ? !!log[b.linkHabitId] : b?.taskId ? !!b.done : !!log[b?.id];

/* The one tick behind every row on the day. A habit block moves the
   habit, so its streak and its stats move with it; a task block
   completes the task; anything else marks itself under its own id.

   Deliberately NOT by promoting a plain block into a task first: a
   block you ticked off is a block you ticked off, and it has no
   business turning up in the task list afterwards. */
const toggleBlockDone = (s, dKey, b) => {
  if (b.habitId) return toggleHabitLog(s, dKey, b.habitId);
  if (b.taskId)  return toggleTaskDone(s, b.taskId);
  /* A block named after a habit is that habit's tick — see resolveBlocks. */
  if (b.linkHabitId) return toggleHabitLog(s, dKey, b.linkHabitId);

  /* For prayer/salah blocks, also sync any habit whose name matches
     the prayer (e.g. ticking "Dhuhr" prayer also ticks a "Dhur" habit). */
  let next = toggleHabitLog(s, dKey, b.id);
  if (b.isSalah) {
    const prayerNorm = normalizePrayerName(b.title);
    const matchingHabit = (s.habits || []).find(h => normalizePrayerName(h.name) === prayerNorm);
    if (matchingHabit) {
      /* Sync habit state to match the prayer's new state */
      const prayerNowOn = !!(next.logs?.[dKey]?.[b.id]);
      const habitNowOn  = !!(next.logs?.[dKey]?.[matchingHabit.id]);
      if (prayerNowOn !== habitNowOn) next = toggleHabitLog(next, dKey, matchingHabit.id);
    }
  }
  return next;
};

/* ------------------------------------------------------------------
   TASKS ON THE CALENDAR
   ------------------------------------------------------------------
   The same arrangement as habits above, with one difference that runs
   all the way through: a habit recurs and a task happens once. So a
   task's block carries a `date` where a habit's carries the habit's
   weekdays — `{ id, taskId, date, start, end }` — and the day views ask
   blockOnDay rather than reading `every` directly.

   Everything else is deliberately identical. The block stores only the
   pointer and the times; the title, the list it belongs to and whether
   it is done are read back off the task, so renaming or ticking a task
   can never leave a stale twin on the timeline, and a block whose task
   was deleted resolves to nothing. Being a real block, it inherits the
   overlap layout and the 15-before / 5-before / 5-before-the-end alerts.

   MIRRORED in push-worker/index.js. Change both.
------------------------------------------------------------------- */
const slotForTask = (state, taskId) =>
  (state?.blocks || []).find(b => b?.taskId === taskId) || null;

/* Write a task and its calendar slot together. `slot` is { date, start,
   end }, or null for "not on the calendar". One transaction for the same
   reason as saveHabitWithSlot: a block pointing at a task that didn't
   save is a ghost, and a task whose block didn't save is a promise the
   day never keeps. */
function saveTaskWithSlot(s, task, slot) {
  const tasks = s.tasks.find(x => x.id === task.id)
    ? s.tasks.map(x => x.id === task.id ? task : x)
    : [...s.tasks, task];

  const blocks = s.blocks || [];
  const existing = blocks.find(b => b?.taskId === task.id);

  if (!slot) {
    /* Tombstoned, not merely dropped — see saveHabitWithSlot. */
    return existing
      ? tomb({ ...s, tasks, blocks: blocks.filter(b => b !== existing) }, existing.id)
      : { ...s, tasks };
  }

  const next = existing
    ? { ...existing, ...slot, modifiedAt: Date.now() }
    : { id: `b-${task.id}`, taskId: task.id, ...slot, modifiedAt: Date.now() };

  return {
    ...s, tasks,
    blocks: existing ? blocks.map(b => b === existing ? next : b) : [...blocks, next],
  };
}

/* Deleting a task takes its calendar slot with it — resolveBlocks would
   hide the orphan anyway, but leaving it in state means it syncs to
   every other device forever. */
function deleteTask(s, id) {
  const orphan = (s.blocks || []).find(b => b?.taskId === id);
  const gone = orphan ? [id, orphan.id] : [id];
  return tomb({
    ...s,
    tasks: s.tasks.filter(x => x.id !== id),
    blocks: (s.blocks || []).filter(b => b?.taskId !== id),
  }, ...gone);
}

/* Ticking a task off, from its row or from its block on the timeline —
   one write, so the two can't drift. */
const toggleTaskDone = (s, id) => ({
  ...s,
  tasks: s.tasks.map(x => x.id === id
    ? { ...x, done: !x.done, doneAt: !x.done ? Date.now() : null, modifiedAt: Date.now() }
    : x),
});

/* Subtasks live on the task itself, not in a collection of their own —
   a task syncs as one record by modifiedAt, so a checklist carried inside
   it merges with it and can never outlive it. */
const editSubtasks = (s, taskId, fn) => ({
  ...s,
  tasks: s.tasks.map(x => x.id === taskId
    ? { ...x, subtasks: fn(x.subtasks || []), modifiedAt: Date.now() }
    : x),
});
const addSubtask = (s, taskId, title) =>
  editSubtasks(s, taskId, subs => [...subs, { id: `st-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, title, done: false }]);
const toggleSubtask = (s, taskId, subId) =>
  editSubtasks(s, taskId, subs => subs.map(x => x.id === subId ? { ...x, done: !x.done } : x));
const removeSubtask = (s, taskId, subId) =>
  editSubtasks(s, taskId, subs => subs.filter(x => x.id !== subId));

/* Complete a task, at a given instant rather than always "now" — same
   relationship to toggleTaskDone as tickHabit has to the checklist's
   toggle above. Used by usePomodoro.finish() for a session aimed at a
   task, which must only ever COMPLETE it, never flip a done task back to
   open: idempotent, a no-op once `done` is already true, and silently a
   no-op too if the task was deleted mid-session (nothing in `s.tasks`
   matches `id`).

   `doneAt` takes the real completion instant, same as tickHabit's tick
   and the pomodoroLog's own completedAt — so a session finished while the
   device was asleep still completes the task on the day it actually
   ended, not the day the app happened to wake up and notice. `modifiedAt`
   stays wall-clock `Date.now()`: it means "this device last touched this
   record now", the ordinary meaning every other write already gives it,
   and a historical value there would misrepresent a sync merge race
   against a genuinely later edit from another device. */
function completeTask(s, id, at = Date.now()) {
  return {
    ...s,
    tasks: s.tasks.map(x => x.id === id && !x.done
      ? { ...x, done: true, doneAt: at, modifiedAt: Date.now() }
      : x),
  };
}

/* Block writes, shared by every calendar scope. A block edited from the
   week grid has to land in state identically to one edited from the day
   view — same upsert, same tombstone on delete. */
const upsertBlock = (s, b) => ({
  ...s,
  blocks: s.blocks.find(x => x.id === b.id) ? s.blocks.map(x => x.id === b.id ? b : x) : [...s.blocks, b],
});
const removeBlock = (s, id) => tomb({ ...s, blocks: s.blocks.filter(x => x.id !== id) }, id);

/* ------------------------------------------------------------------
   BLOCK LAYOUT  ─ column algorithm so overlapping events don't stack
------------------------------------------------------------------- */
/* Timeline geometry, shared between the overlap check below and the
   Timeline component's own rendering (blockHt) — the two must agree on
   how tall a block actually draws, or the layout columns and the pixels
   on screen disagree. */
const HOUR_PX      = 56; // vertical px per hour on the timeline
const MIN_BLOCK_PX = 24; // floor on a block's rendered height, however short its slot
const BLOCK_GAP_PX = 4;  // breathing room between vertically adjacent blocks

const blockHt = (b) => Math.max(MIN_BLOCK_PX, ((b.end - b.start) / 60) * HOUR_PX - BLOCK_GAP_PX);

/* The shortest slot whose natural height already clears MIN_BLOCK_PX.
   Below it, the rendered box is taller than the time it actually covers
   — a 15-minute block still draws at ~24px tall. Overlap detection has
   to use this instead of the raw duration, or a block starting right
   after such a short one is judged clear of it and drawn on top instead
   of alongside it (see blocksOverlap). */
const MIN_VISUAL_MINS = Math.ceil((MIN_BLOCK_PX + BLOCK_GAP_PX) / HOUR_PX * 60);

/* A block whose end <= start wraps past midnight — split it into the two
   real-clock-time segments it actually occupies for overlap/layout purposes. */
const segmentsOf = (b) => b.end > b.start
  ? [{ start: b.start, end: b.end }]
  : [{ start: b.start, end: 1440 }, { start: 0, end: b.end }];

const blocksOverlap = (a, b) => {
  /* Widened to at least MIN_VISUAL_MINS long — matching the rendered
     box, not the raw time slot — so two blocks whose real times are
     merely close, rather than truly overlapping, still land in separate
     columns if the first one's box is tall enough to reach the second. */
  const widen = (s) => ({ start: s.start, end: Math.min(1440, Math.max(s.end, s.start + MIN_VISUAL_MINS)) });
  const segsA = segmentsOf(a).map(widen), segsB = segmentsOf(b).map(widen);
  return segsA.some(sa => segsB.some(sb => sa.start < sb.end && sb.start < sa.end));
};

function layoutBlocks(blocks) {
  if (!blocks.length) return {};
  const sorted = [...blocks].sort((a,b) => a.start - b.start || a.end - b.end);
  const cols = []; /* cols[i] = blocks already placed in column i */
  const colMap = {};
  for (const b of sorted) {
    let col = cols.findIndex(list => list.every(x => !blocksOverlap(x, b)));
    if (col === -1) { col = cols.length; cols.push([]); }
    cols[col].push(b);
    colMap[b.id] = col;
  }
  const result = {};
  for (const b of sorted) {
    const peers = sorted.filter(x => x.id !== b.id && blocksOverlap(x, b));
    const numCols = Math.max(colMap[b.id], ...peers.map(x => colMap[x.id])) + 1;
    result[b.id] = { col: colMap[b.id], numCols };
  }
  return result;
}

/* ------------------------------------------------------------------
   THE DAY AS A LIST
   ------------------------------------------------------------------
   The agenda's arrangement, as against the hour grid's. A grid draws
   empty time to scale, so a day with four things in it is mostly a
   scroll past nothing; a list drops the empty space and says what was
   in it instead — "3h 5m free" is both shorter and more use than three
   hours of blank rows.

   Rows come out in the order they are drawn: blocks, the gaps between
   them, and the current moment sitting wherever it falls. Kept as a
   pure function of (items, nowMin) so the arithmetic that decides
   what's a gap can be tested without a browser.
------------------------------------------------------------------- */
/* Below this, a gap is just the join between two things rather than
   time you could actually use. */
const AGENDA_GAP_MIN = 15;

/* A block whose end is at or before its start crosses midnight — it
   reaches the end of this day, not backwards into it. */
const blockReach = (b) => (b.end > b.start ? b.end : 1440);
const blockSpan  = (b) => blockReach(b) - b.start;

function agendaRows(items, nowMin = null) {
  /* Longest first among things starting together, so a container is
     always seen before what it contains — which is what makes one pass
     over a stack enough to work out the nesting. */
  const sorted = [...items].sort((a, b) => a.start - b.start || blockSpan(b) - blockSpan(a));
  const rows = [];
  /* How far into the day everything so far reaches. Overlapping blocks
     move it forward but never back, so two things booked over each
     other don't invent a gap between them. */
  let covered = null;
  /* The rows still enclosing whatever comes next, outermost first.
     Rows rather than blocks, so an enclosing one can be counted up as
     its contents are found. */
  const open = [];

  for (const b of sorted) {
    /* Maghrib inside a study block belongs UNDER it, not beside it as a
       rival for the same slot. Strictly inside: something exactly as
       long as its would-be parent is a clash, not a child, and reads
       far better as two rows at the same level. */
    while (open.length && !(blockReach(b) <= blockReach(open[open.length - 1].block)
                            && blockSpan(b) < blockSpan(open[open.length - 1].block))) open.pop();
    const depth = open.length;

    /* Free time is only free at the top level. The stretch either side
       of a prayer inside a study block is still study. */
    if (!depth && covered != null && b.start - covered >= AGENDA_GAP_MIN) {
      rows.push({ kind: 'gap', id: `gap-${covered}`, start: covered, end: b.start });
    }
    const row = { kind: 'block', id: b.id, block: b, depth, inside: 0 };
    rows.push(row);
    /* Every enclosing row, not just the immediate one — "inside" means
       inside, and a prayer within a meeting within a study block is
       still a thing inside the study block. */
    for (const anc of open) anc.inside++;
    open.push(row);
    covered = Math.max(covered ?? 0, blockReach(b));
  }

  if (nowMin == null) return rows;

  /* "Now" goes after everything already under way or finished. Placed
     by start time rather than spliced by index so an overlapping pair
     can't put it in the middle of themselves. */
  const at = rows.findIndex(r => (r.kind === 'gap' ? r.start : r.block.start) > nowMin);
  const marker = { kind: 'now', id: 'now', start: nowMin };
  if (at === -1) rows.push(marker); else rows.splice(at, 0, marker);
  return rows;
}

/* Where "now" should land in a scrolled-to view — a fifth of the way
   down, not centred, so most of what's visible is what's still coming
   rather than what's already past. Shared by the day timeline and the
   week grid so landing on today looks the same in both.

   Called from a useLayoutEffect on mount, which is exactly why both
   callers ALSO set overflowY as an inline style, duplicating their own
   `overflow-y-auto` Tailwind class rather than relying on it alone:
   Tailwind here is the in-browser JIT runtime (vendor/tailwind.min.js),
   which scans the DOM and injects the actual CSS rule asynchronously,
   after React's synchronous commit. A layout effect firing on that same
   commit can land before the rule exists, and scrollTop on an element
   that isn't scrollable yet (overflow still the default `visible`) is
   silently ignored rather than queued — the assignment below would
   appear to run and do nothing. An inline style is a real DOM attribute,
   applied synchronously as part of the same mutation React just made, so
   the element is genuinely scrollable by the time this runs. */
const NOW_SCROLL_FRACTION = 0.2;
function scrollToNow(el, nowTop) {
  if (!el) return;
  el.scrollTop = Math.max(0, nowTop - el.clientHeight * NOW_SCROLL_FRACTION);
}

/* ------------------------------------------------------------------
   WHAT THE DAY HAS LEFT
   ------------------------------------------------------------------
   Capture asks the server whether a task can be done now or has to
   wait (see functions/api/parse.js). That question is unanswerable
   without knowing what the day already holds — so the arithmetic is
   done here, where blocks, habits, tasks and prayer times are already
   resolved for the timeline, and the answer travels with the request.

   Deliberately facts, not judgement: how many minutes are free, how
   many habits are still owed, how many tasks are already due. What
   counts as "enough room" is policy and lives server-side with the
   rest of it.

   Only the waking window is counted. Counting the hours you were
   asleep for would make every single day look half empty.
------------------------------------------------------------------- */
const DAY_START_MIN = 7 * 60;   // 07:00
const DAY_END_MIN   = 22 * 60;  // 22:00
const CAPACITY_DAYS = 14;

/* The salah times already downloaded for this day, if any. Cache-only:
   capture is a foreground interaction and must never wait on a
   timetable fetch. No location or no cached month simply means prayer
   isn't subtracted — an overestimate of free time, which errs towards
   letting you schedule rather than refusing to. */
function salahBlocksCached(state, dayKey) {
  const loc = state?.ui?.salahLoc ?? readSalahLoc();
  if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lon)) return [];
  const [y, mo] = dayKey.split('-').map(Number);
  const key = monthCacheKey(loc.lat, loc.lon, y, mo, state?.ui?.salahMethod ?? 3, state?.ui?.salahSchool ?? 0);
  try {
    const days = JSON.parse(localStorage.getItem(key) || 'null')?.days;
    return salahBlocksFrom(days?.[dayKey], salahOffsets(state?.ui));
  } catch { return []; }
}

/* Minutes on `dayKey` that nothing is booked over, counting from
   `from` onwards. Overlapping blocks are merged rather than summed —
   two things booked on top of each other cost the day one hour, not
   two, and summing them could report a day as more than full. */
function freeMinsOn(blocks, dayKey, dow, from = DAY_START_MIN) {
  const winStart = Math.max(DAY_START_MIN, from);
  if (DAY_END_MIN <= winStart) return 0;

  const segs = blocks
    .filter(b => blockOnDay(b, dayKey, dow))
    .flatMap(segmentsOf)
    .map(s => ({ start: Math.max(s.start, winStart), end: Math.min(s.end, DAY_END_MIN) }))
    .filter(s => s.end > s.start)
    .sort((a, b) => a.start - b.start);

  let busy = 0, covered = winStart;
  for (const s of segs) {
    const start = Math.max(s.start, covered);
    if (s.end > start) { busy += s.end - start; covered = s.end; }
  }
  return Math.max(0, (DAY_END_MIN - winStart) - busy);
}

/* Today and the fortnight after it, as the parser needs to see them.

   `habits` counts only habits with no slot on the timeline: one that
   has a slot is already a block, and its minutes are already gone from
   `free` — counting it again would charge the day twice for it. On
   today, a habit already ticked off is no longer owed. */
function capacitySnapshot(state, todayKey, nowMin) {
  const blocks = resolveBlocks(state);
  const slotted = new Set((state?.blocks || []).filter(b => b?.habitId).map(b => b.habitId));
  const out = [];
  for (let i = 0; i < CAPACITY_DAYS; i++) {
    const d = addDays(parseKey(todayKey), i);
    const k = fmtKey(d), dow = d.getDay();
    const log = state?.logs?.[k] || {};
    const owed = habitsDueOn(state, k, dow).filter(h => !slotted.has(h.id) && !(i === 0 && log[h.id]));
    out.push({
      d: k,
      free: freeMinsOn([...blocks.filter(b => !offAgenda(state, b, k)), ...salahBlocksCached(state, k)], k, dow, i === 0 ? nowMin : DAY_START_MIN),
      habits: owed.length,
      due: (state?.tasks || []).filter(t => !t.done && t.due === k).length,
    });
  }
  return out;
}

/* ------------------------------------------------------------------
   DEFAULT SEED
   No hardcoded personal habits/blocks -- a fresh or fallback (offline/
   load-failure) state must always start empty, never with placeholder
   content that could get merged/pushed over real synced data. See
   hydrate() below and functions/api/state.js's merge for why this matters.
------------------------------------------------------------------- */
const SEED = () => ({
  habits: [],
  /* logs: { 'YYYY-MM-DD': { habitId: true } } */
  logs: {},
  tasks: [],   /* { id, title, notes, due, quadrant, listId, done, doneAt, created } */
  /* keywords: what routes a captured task here without it naming the list
     outright — see matchList in functions/api/parse.js. Inbox is the
     catch-all and deliberately has none: everything else is tried first,
     and whatever matches nothing lands here. */
  lists: [
    { id:'l-inbox',  name:'Inbox',     color:'#9a9788', keywords: [] },
    { id:'l-work',   name:'Work',      color:'#22d3ee', keywords: ['work','meeting','email','client','deadline','report','boss','office','call','invoice','presentation'] },
    { id:'l-deen',   name:'Deen',      color:'#10b981', keywords: ['prayer','salah','quran','dua','masjid','mosque','fast','fasting','dhikr','deen','islamic','sadaqah','zakat'] },
    { id:'l-life',   name:'Life',      color:'#a78bfa', keywords: ['home','family','groceries','house','kids','bills','shopping','birthday','doctor','car','clean','appointment'] },
  ],
  /* blocks: { id, title, pillar, start, end, every: [dow] } — or, for a
     habit given a slot in the day, { id, habitId, start, end } with the
     title/pillar/days read off the habit instead, or for a task given
     one, { id, taskId, date, start, end } with the title/list/done read
     off the task. See resolveBlocks. */
  blocks: [],
  pomodoro: { workMins: 25, shortMins: 5, longMins: 15, longAfter: 4, sessionMins: 25, savedTimers: [] },
  pomodoroLogs: [],
  goals: [],
  /* savedVideos: bookmarked Motivation videos — { id (the YouTube id), title,
     channel, long?, modifiedAt }. A collection like goals: it syncs per item
     and an un-bookmark is a tombstone. */
  savedVideos: [],
  /* musicTracks: the details of "Your music" (Beats) — { id, name, size,
     type, added, loop: {start,end,xfade}|null, cloud (audio is in R2),
     modifiedAt }. The audio itself is in R2 and IndexedDB — see MusicStore. */
  musicTracks: [],
  /* workoutLogs: what was done of a routine's workout steps — one record a
     step a day: { id, date, habitId, stepId, sets: [{ done, reps, weight,
     at }], modifiedAt }. A collection, so it syncs per record. */
  workoutLogs: [],
  /* people: who a task concerns, and how much that raises its
     importance. The weight is policy — it is applied by code, never
     judged by the model. See functions/api/parse.js.
     { id, name, aliases: [], weight: 1..5, modifiedAt } */
  people: [],
  /* salahAlerts: the one AUTOMATIC alert family that is a single switch —
     every prayer time, its warnings and the forbidden windows. Off until
     chosen: it fires whether or not you asked for anything, which is what
     made it noise. Calendar items are the other family and are not here at
     all: each block, habit slot and task slot carries its own `alerts` flag
     (see buildPlan). Reminders you set yourself (habit, task, goal, fasting)
     are not gated by either. */
  ui: { view: 'today', selectedDate: todayKey(), notif: false, salahAlerts: false, salahMethod: 3, salahSchool: 0, salahLoc: null, salahOffsets: { Fajr: 0, Dhuhr: 0, Asr: 0, Maghrib: 0, Isha: 0 }, timezone: 'Europe/London', goalsReminder: { on: true, time: '07:00', eveningOn: true, eveningTime: '18:00' }, fastReminder: { ...FAST_REMINDER_DEFAULTS } },
  admin: {
    pillars: {},          /* { [id]: { name?, color? } } */
    quads: {},            /* { [id]: { title?, sub?, hint? } } */
    /* Fasting is decided by the Hijri calendar (see FASTING_RULES), not
       by a weekday. `fastingDays` is the manual override on top of that
       — an empty list, because Mon/Thu used to be seeded here as though
       everyone had asked for it. Pick them in Admin > Fasting if you
       want them. */
    fastingDays: [],      /* extra weekdays to fast — Sun=0 … Sat=6 */
    fastingRules: {},     /* { [ruleId]: bool } — overrides FASTING_RULES defaults */
    hijriOffset: 0,       /* +/- days, to match the local moonsighting */
  },
  deleted: {},            /* { [id]: deletedAt } — tombstones, see mergeState */
  logsOff: {},            /* { 'YYYY-MM-DD': { [habitId]: unTickedAt } } */
});

/* Mon/Thu used to be seeded into admin.fastingDays as though every user
   had chosen them. They are out of the seed now, but a device that has
   already synced has the pair stored, and changing the seed alone never
   reaches it. So clear it once on load — and only when it is still
   exactly the seeded pair, leaving a hand-picked Mon/Thu alone. The flag
   is what makes it happen once: without it, choosing Mon/Thu again by
   hand would be wiped on the next load. */
const SEEDED_FASTING_DAYS = [1, 4];
function retireSeededFastingDays(admin) {
  const days = Array.isArray(admin?.fastingDays) ? admin.fastingDays : [];
  if (admin?.fastingDaysCleared) return days;
  const stillSeeded = days.length === SEEDED_FASTING_DAYS.length
    && SEEDED_FASTING_DAYS.every(d => days.includes(d));
  return stillSeeded ? [] : days;
}

/* ── Delete bookkeeping ───────────────────────────────────────────
   Deleting has to be recorded, not just applied: the sync merge treats an
   absent item as "this device hasn't heard about it", never as "gone", so
   without a tombstone another device would push the item straight back. ── */
const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/* Mark ids deleted as of now. Wrap the state update that removes them:
   `setState(s => tomb({ ...s, tasks: s.tasks.filter(...) }, t.id))` */
const tomb = (s, ...ids) => ({
  ...s,
  deleted: { ...(s.deleted || {}), ...Object.fromEntries(ids.map(id => [id, Date.now()])) },
});

/* Bulk replacements (wipe, import) delete by omission — diff the id sets and
   tombstone whatever the replacement dropped, so the removal actually syncs
   instead of the old items merging straight back in. */
const COLLECTIONS = ['habits', 'tasks', 'lists', 'blocks', 'goals', 'people', 'savedVideos', 'musicTracks', 'workoutLogs'];
const tombMissing = (prev, next) => {
  const gone = [];
  for (const key of COLLECTIONS) {
    const kept = new Set((next?.[key] || []).map(x => x.id));
    for (const item of prev?.[key] || []) if (!kept.has(item.id)) gone.push(item.id);
  }
  return gone.length ? tomb(next, ...gone) : next;
};

/* ── Five prayer habits → Fard Prayers ────────────────────────────────
   Fajr, Dhuhr, Asr, Maghrib and Isha used to be habits of their own,
   kept in step with the calendar's prayer rows by name. They are one
   derived habit now (see FARD_HABIT_ID), so a state that still holds all
   five is converted once:
     - the five are deleted — tombstoned, with their calendar slots;
     - their history comes with them. A day's old habit tick is copied onto
       that prayer's own `salah-*` entry when the day has none, and every
       day on which all five were done gets the new habit's tick, so a
       streak survives the change;
     - the id is fixed, so two devices converting at the same moment write
       the same habit and the sync merge sees one.
   Needs all five. Someone tracking only Fajr as a habit meant exactly that,
   and "all five prayed" is not what they asked for. Run once, gated on
   admin.fardMerged, so a prayer habit made by hand afterwards is left
   alone. */
function mergePrayerHabitsIntoFard(s) {
  const prayerOf = (h) => FARD_PRAYERS.find(p => normalizePrayerName(h.name) === p.toLowerCase());
  const olds = (s.habits || []).filter(h => !isFardHabit(h) && prayerOf(h));
  if (FARD_PRAYERS.some(p => !olds.some(h => prayerOf(h) === p))) return s;

  const logs = {};
  for (const [date, day] of Object.entries(s.logs || {})) {
    const next = { ...day };
    for (const p of FARD_PRAYERS) {
      if (next[fardSalahId(p)]) continue;
      const stamp = Math.max(0, ...olds.filter(h => prayerOf(h) === p).map(h => tickStamp(day[h.id])));
      if (stamp) next[fardSalahId(p)] = stamp;
    }
    if (!fardMissing(next).length && !next[FARD_HABIT_ID]) next[FARD_HABIT_ID] = fardStamp(next);
    logs[date] = next;
  }

  const existing = (s.habits || []).find(isFardHabit);
  const orders   = olds.map(h => h.sortOrder).filter(Number.isFinite);
  const fard = existing || {
    id: FARD_HABIT_ID, name: 'Fard Prayers', pillar: olds[0].pillar || 'deen',
    days: [0, 1, 2, 3, 4, 5, 6], reminder: null, icon: '🕌', fard: true,
    created: Math.min(Date.now(), ...olds.map(h => h.created).filter(Number.isFinite)),
    ...(orders.length ? { sortOrder: Math.min(...orders) } : {}),
    modifiedAt: Date.now(),
  };

  let next = { ...s, logs, habits: existing ? s.habits : [...s.habits, fard] };
  for (const h of olds) next = deleteHabit(next, h.id);
  return next;
}

/* Bring every day's Fard Prayers tick into line with that day's five
   prayers. A device that heard about the fourth prayer from one device and
   the fifth from another has all five and no habit tick — each side's own
   sync only ever saw its half — so this runs wherever state is adopted. */
/* Fard Prayers is now a plain manually-ticked habit, so there is nothing
   to reconcile against the individual prayer logs. Kept as a no-op so the
   call site at state adoption does not need changing. */
function reconcileFardLogs(s) { return s; }

/* ------------------------------------------------------------------
   NOTIFICATION SCHEDULER  +  WEB PUSH (background)
   SW setTimeout fires while the app is open.
   Web Push (via Cloudflare Cron Worker) fires even when app is closed.
------------------------------------------------------------------- */

/* VAPID public key — must match the private key stored in the Cron Worker */
const VAPID_PUBLIC_KEY = 'BFbFmnxVUcx5X_6pUxHKVv-n8aX78p73b8vbe8WCLqLPSmq9ydXMWdBtKjjDCceMju1CerMDVsRWkzJiM6jrvYo';

function urlB64ToUint8Array(b64) {
  const pad = '='.repeat((4 - b64.length % 4) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}

function notifEnabled() {
  return typeof Notification !== 'undefined' && Notification.permission === 'granted';
}

/* Does an existing subscription belong to the VAPID key we send with?
   Unknown (older browsers don't expose options.applicationServerKey) counts as
   a match — replacing a working subscription on a guess would be worse. */
function subMatchesVapidKey(sub) {
  const key = sub?.options?.applicationServerKey;
  if (!key) return true;
  const a = new Uint8Array(key);
  const b = urlB64ToUint8Array(VAPID_PUBLIC_KEY);
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/* Subscribe this device to Web Push and send the schedule to the server.
   No-ops silently if push is unsupported or sync is not configured. */
async function syncPushSchedule(notifications) {
  if (!Sync.configured() || !notifEnabled()) return;
  try {
    /* Keep the SW's copy of the token current — this also back-fills devices
       that were already connected before the mirror existed. */
    Sync.mirrorTokenToSW(Sync.getToken());

    const reg = await navigator.serviceWorker?.ready;
    if (!reg?.pushManager) return;

    let sub = await reg.pushManager.getSubscription();
    /* A subscription is bound to the VAPID key it was created with. If that
       key is ever rotated the old subscription still looks healthy here but
       every send is rejected, so replace it rather than trusting its presence. */
    if (sub && !subMatchesVapidKey(sub)) {
      try { await sub.unsubscribe(); } catch {}
      sub = null;
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly:    true,
        applicationServerKey: urlB64ToUint8Array(VAPID_PUBLIC_KEY),
      });
    }

    /* Skip the D1 write if the schedule is identical to the last SUCCESSFUL
       sync — and re-send anyway once every few hours. The row can disappear
       from under us (stale-subscription cleanup, a restored database, the
       404/410 auto-delete), and without a heartbeat the fingerprint would
       keep insisting the server already knows, leaving the device silently
       unregistered until its schedule happened to change. */
    const fp    = notifications.map(n => `${n.id}:${n.fireAt}`).sort().join('|');
    const subId = sub.endpoint.slice(-32);
    const fpKey = `push_fp_${subId}`;
    const RESYNC_AFTER_MS = 6 * 60 * 60 * 1000;

    let last = null;
    try { last = JSON.parse(localStorage.getItem(fpKey) || 'null'); } catch {}
    if (last?.fp === fp && Date.now() - (last.at || 0) < RESYNC_AFTER_MS) return;

    const r = await fetch('/api/push', {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${Sync.getToken()}`,
      },
      body: JSON.stringify({ id: subId, subscription: sub.toJSON(), schedule: notifications }),
    });

    /* fetch only rejects on network failure — a 401/500 resolves normally.
       Recording the fingerprint regardless would convince this device the
       server had a schedule it never actually accepted, and it would not try
       again until the schedule changed. */
    if (r.ok) localStorage.setItem(fpKey, JSON.stringify({ fp, at: Date.now() }));
  } catch(e) { /* no-op — background push is best-effort */ }
}

/* Unsubscribe this device from Web Push */
async function removePushSubscription() {
  try {
    const reg = await navigator.serviceWorker?.ready;
    const sub = await reg?.pushManager?.getSubscription();
    if (!sub) return;
    const id = sub.endpoint.slice(-32);
    await sub.unsubscribe();
    if (Sync.configured()) {
      await fetch('/api/push', {
        method:  'DELETE',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${Sync.getToken()}` },
        body: JSON.stringify({ id }),
      });
    }
  } catch(e) {}
}

/* ── Reconnecting background push ─────────────────────────────────
   Push dies quietly. The browser keeps handing back a healthy-looking
   subscription object long after the row behind it is gone — cleaned up
   as stale, dropped on a 404/410, lost with a restored database — and
   from inside the app "working" and "dead for three weeks" look
   identical, because both are an absence of notifications.

   So the only honest check is a round trip: ask the browser what it has,
   ask the server what IT has, and show where the chain breaks. And the
   only reliable repair is to stop trying to work out which half is at
   fault and rebuild both ends from scratch. ── */

const pushLocalId = async () => {
  try {
    const reg = await navigator.serviceWorker?.ready;
    const sub = await reg?.pushManager?.getSubscription();
    return sub ? { id: sub.endpoint.slice(-32), sub } : null;
  } catch { return null; }
};

/* The server's own view of this device. null means the question could
   not be asked (offline, no sync) — deliberately distinct from
   { registered: false }, which is a real and actionable answer. */
async function pushServerStatus(id) {
  if (!Sync.configured() || !id) return null;
  try {
    const r = await fetch(`/api/push?id=${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${Sync.getToken()}` },
    });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

/* Tear the subscription down and build a new one, then re-register
   today's plan against it. Deliberately unconditional: this is what you
   press when it has stopped working and you don't know why, so it must
   not depend on correctly guessing which part broke. */
async function reconnectPush(state) {
  if (!('serviceWorker' in navigator)) return { ok: false, reason: 'unsupported' };
  if (!notifEnabled()) return { ok: false, reason: 'permission' };
  if (!Sync.configured()) return { ok: false, reason: 'sync' };

  try {
    const reg = await navigator.serviceWorker.ready;
    if (!reg?.pushManager) return { ok: false, reason: 'unsupported' };

    /* Drop the old registration at both ends before making a new one —
       a device that reconnects repeatedly would otherwise leave a trail
       of dead rows, each one getting retried every cron tick. */
    const old = await reg.pushManager.getSubscription();
    if (old) {
      const oldId = old.endpoint.slice(-32);
      try { await old.unsubscribe(); } catch {}
      try {
        await fetch('/api/push', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${Sync.getToken()}` },
          body: JSON.stringify({ id: oldId }),
        });
      } catch {}
    }

    /* The POST below is made directly rather than through
       syncPushSchedule, so the fingerprint cache cannot suppress it —
       which is the point: this is the press that has to go out. Clearing
       the keys is housekeeping, not the mechanism. They are keyed by
       subscription id and the old one has just been retired, so without
       this they would accumulate one dead entry per reconnect. */
    try {
      Object.keys(localStorage)
        .filter(k => k.startsWith('push_fp_'))
        .forEach(k => localStorage.removeItem(k));
    } catch {}

    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlB64ToUint8Array(VAPID_PUBLIC_KEY),
    });

    Sync.mirrorTokenToSW(Sync.getToken());

    const id = sub.endpoint.slice(-32);
    const r = await fetch('/api/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${Sync.getToken()}` },
      body: JSON.stringify({ id, subscription: sub.toJSON(), schedule: buildPlan(state) }),
    });
    if (!r.ok) return { ok: false, reason: 'server', status: r.status };

    /* Read it back rather than trusting the 200 — the whole point of the
       exercise is not believing either end on its own. */
    return { ok: true, id, server: await pushServerStatus(id) };
  } catch (e) {
    return { ok: false, reason: 'subscribe', detail: String(e?.message || e).slice(0, 120) };
  }
}

/* In PWA standalone mode new Notification() is blocked — always go through
   the service worker.

   Two routes to it, because `controller` is not always there. It is null on
   the very first load after registration, and again whenever the browser has
   evicted and restarted the worker — which Android does routinely. Posting
   to a null controller silently dropped the notification, so the Pomodoro
   chime and, far more damagingly, the "send a test notification" button did
   nothing at all on exactly the platform whose notifications were already
   under suspicion. A registration can show a notification without
   controlling the page, so fall back to it rather than giving up.

   Returns whether anything was actually shown — the test button reports it. */
async function showNotificationViaSW(title, body, tag) {
  const t = tag || 'commanddeck';
  const ctrl = navigator.serviceWorker?.controller;
  if (ctrl) {
    ctrl.postMessage({ type: 'SHOW_NOTIFICATION', title, body: body || '', tag: t });
    return true;
  }
  try {
    const reg = await navigator.serviceWorker?.ready;
    if (!reg?.showNotification) return false;
    /* Same options as the worker's own swNotify — one look, whichever
       route the notification took. */
    await reg.showNotification(title, {
      body: body || '', icon: '/icons/icon-192.png', badge: '/icons/icon-192.png',
      tag: t, renotify: true, vibrate: [200, 100, 200],
    });
    return true;
  } catch { return false; }
}

/* Timezone helpers — a mirror of the Cron Worker's, so a notification computed
   here and the same notification computed server-side land on the identical
   instant. Using the device's local clock instead (as this used to) makes an
   iPad set to another zone disagree with the server by whole hours, and then
   whichever wrote last wins. */
const DEFAULT_TZ = 'Europe/London';

function tzOffsetMs(date, tz) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(dtf.formatToParts(date).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - date.getTime();
}

function zonedPartsNow(tz) {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' });
  const p = Object.fromEntries(dtf.formatToParts(new Date()).map(x => [x.type, x.value]));
  const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { y: +p.year, mo: +p.month, d: +p.day, dow: WD[p.weekday] };
}

/* "HH:MM on y-mo-d in tz" → UTC epoch ms */
function zonedHmToUtcMs(y, mo, d, hh, mm, tz) {
  const guess = Date.UTC(y, mo - 1, d, hh, mm, 0);
  return guess - tzOffsetMs(new Date(guess), tz);
}

/* Today's whole notification plan. Split out from scheduleNotifications so
   a reconnect can rebuild and re-post it without depending on something
   else happening to call it first. */
function buildPlan(state) {
  const tz = state.ui?.timezone || DEFAULT_TZ;
  const { y, mo, d: dayOfMonth, dow } = zonedPartsNow(tz);
  const atHm   = (hh, mm) => zonedHmToUtcMs(y, mo, dayOfMonth, hh, mm, tz);
  const atMins = (mins)   => atHm(Math.floor(mins / 60), mins % 60);

  const now = Date.now();
  const notifications = [];

  const push = (id, title, body, fireAt) => {
    if (fireAt > now) notifications.push({ id, title, body, fireAt });
  };

  const salahAlerts = state.ui?.salahAlerts === true;

  /* Salah (prayer) times — today's cached timetable, with the user's
     per-prayer offsets applied (the cache stores the API's raw times).
     Opt-in: see SEED().ui.salahAlerts. */
  try {
    const todaySalah = salahAlerts ? JSON.parse(localStorage.getItem('madinah_today_salah') || 'null') : null;
    if (todaySalah) {
      const offsets = salahOffsets(state.ui);
      Object.entries(SALAH_NAMES).forEach(([key, names]) => {
        const mins = salahMinutes(todaySalah[key], offsets[key]);
        if (mins == null) return;
        push(`salah-${key}-10`, `${names.en} in 10 min`, `${names.ar} · Prayer time approaching`,  atMins(mins - 10));
        push(`salah-${key}-3`,  `${names.en} in 3 min`,  `${names.ar} · Prepare for prayer`,       atMins(mins - 3));
        push(`salah-${key}`,     names.en,               `${names.ar} · Time to pray`,              atMins(mins));
      });

      /* Impermissible prayer times — notify at the start of each forbidden window.
         Three windows exist in Islamic law: sunrise, solar noon (zawal), post-Asr. */
      const sunriseMins = salahMinutes(todaySalah['Sunrise'], 0);
      if (sunriseMins != null)
        push('forbidden-sunrise', 'Impermissible to Pray',
          'Prayer is forbidden while the sun is rising — wait ~20 min after sunrise', atMins(sunriseMins));

      /* Zawal fires ~5 min before Dhuhr — that is when the sun is at its zenith */
      const dhuhrMins = salahMinutes(todaySalah['Dhuhr'], offsets['Dhuhr'] || 0);
      if (dhuhrMins != null)
        push('forbidden-zawal', 'Impermissible to Pray',
          'Sun at its zenith (zawal) — brief forbidden window before Dhuhr begins', atMins(dhuhrMins - 5));

      const asrMins = salahMinutes(todaySalah['Asr'], offsets['Asr'] || 0);
      if (asrMins != null)
        push('forbidden-asr', 'Impermissible to Pray',
          'No voluntary prayers from Asr until Maghrib — pray Asr now if not yet done', atMins(asrMins));
    }
  } catch(e) {}

  /* Calendar blocks — 3 notifications each, for the ones that ask for them
     (`alerts: true`, set per item in whichever editor made the block; see
     BlockAlertToggle). A block standing in for a habit or a task is skipped
     once that habit or task is ticked: the alerts exist to get it done, and
     buzzing about something already done is how people learn to ignore the
     buzzing. */
  const doneToday = state.logs?.[todayKey()] || {};
  /* The day in the user's timezone, matching `dow` — a task block names
     the date it falls on, and the device's own clock may be elsewhere. */
  const zonedKey = `${y}-${String(mo).padStart(2,'0')}-${String(dayOfMonth).padStart(2,'0')}`;
  resolveBlocks(state).forEach(b => {
    if (b.alerts !== true) return;
    if (!blockOnDay(b, zonedKey, dow)) return;
    if (blockDone(b, doneToday)) return;
    /* In distress only the distress agenda alerts; outside it, never. */
    if (offAgenda(state, b, zonedKey)) return;
    const s = atMins(b.start);
    /* end <= start means the block crosses midnight — anchor the end to the next day */
    const e = atMins(b.end) + (b.end <= b.start ? 24 * 60 * 60000 : 0);
    push(`b-${b.id}-15`,  'Starting in 15 min', b.title, s - 15 * 60000);
    push(`b-${b.id}-5`,   'Starting in 5 min',  b.title, s -  5 * 60000);
    push(`b-${b.id}-end`, 'Ending in 5 min',    b.title, e -  5 * 60000);
  });

  /* Habit reminders — the fallback for a habit with no slot in the day.
     A habit whose slot alerts is already covered by the three alerts above,
     and firing both would mean four notifications for one habit. A slot that
     doesn't alert covers nothing, so the habit's own reminder has to stand —
     otherwise it would get no alert at all. */
  const scheduled = new Set(resolveBlocks(state)
    .filter(b => b.alerts === true && b.habitId && b.every.includes(dow)).map(b => b.habitId));
  /* On holiday the habits are paused, so nothing nags about them. */
  const habitsPaused = holidayOn(state, zonedKey);
  (state.habits || []).forEach(h => {
    if (habitsPaused || !h.reminder || !h.days.includes(dow) || doneToday[h.id]) return;
    if (habitResting(state, h, zonedKey)) return;   // in distress: only essentials remind
    if (scheduled.has(h.id)) return;
    const [hr, mn] = h.reminder.split(':').map(Number);
    push(`h-${h.id}`, 'Habit reminder', h.name, atHm(hr, mn));
  });

  /* Task reminders. Suppressed only when the task's calendar slot alerts AND
     is on the same day the reminder would fire — that day already carries
     the three block alerts, and four notifications for one task is how you
     teach someone to swipe them away. A reminder set for a different day is
     a different intention and stands, and so is one whose slot is silent. */
  const taskSlotDate = new Map(resolveBlocks(state)
    .filter(b => b.alerts === true && b.taskId && b.date).map(b => [b.taskId, b.date]));
  (state.tasks || []).forEach(t => {
    if (!t.reminder || t.done) return;
    if (taskSlotDate.get(t.id) === String(t.reminder).slice(0, 10)) return;
    push(`t-${t.id}`, 'Task reminder', t.title, new Date(t.reminder).getTime());
  });

  /* Goal reminders — quarterly, then yearly, then lifetime, each a couple
     minutes apart so they land as separate notifications in that order.
     Fires up to twice a day: once in the morning, once in the evening. */
  const gr = state.ui?.goalsReminder;
  if (gr) {
    const active = (state.goals || []).filter(g => g.status !== 'completed');
    const qKey = `${y}-Q${Math.ceil(mo / 3)}`;
    const titles = (arr) => arr.map(g => g.title).join(' · ');

    const quarterly = active.filter(g => g.horizon === 'quarter' && g.quarter === qKey);
    const yearly    = active.filter(g => g.horizon === '1year');
    const lifetime  = active.filter(g => g.horizon === 'lifetime');

    const fireGoalReminders = (idPrefix, time) => {
      if (!time) return;
      const [gh, gm] = time.split(':').map(Number);
      const base = atHm(gh, gm);
      if (quarterly.length) push(`${idPrefix}-quarter`,  `This quarter's goals (${qKey})`, titles(quarterly), base);
      if (yearly.length)    push(`${idPrefix}-year`,     "This year's goals",              titles(yearly),    base + 2 * 60000);
      if (lifetime.length)  push(`${idPrefix}-lifetime`, 'Your lifetime mission',          titles(lifetime),  base + 4 * 60000);
    };

    if (gr.on)        fireGoalReminders('goals-am', gr.time);
    if (gr.eveningOn) fireGoalReminders('goals-pm', gr.eveningTime);
  }

  /* "You're fasting tomorrow" — sent the evening before, because a fast
     you find out about at breakfast is a fast that doesn't happen. Suhur
     gets planned the night before or not at all, so this deliberately
     fires today about tomorrow rather than on the morning itself.

     It names the fast, so it can be acted on without opening the app:
     Arafah and an ordinary white day are not the same decision. */
  const fr = { ...FAST_REMINDER_DEFAULTS, ...(state.ui?.fastReminder || {}) };
  if (fr.on && fr.time) {
    const tomorrow = fastingInfo(addDaysKey(zonedKey, 1), state);
    if (tomorrow.fasting) {
      const [fh, fm] = String(fr.time).split(':').map(Number);
      const body = [tomorrow.reasons.join(' · '), fmtHijri(tomorrow.hijri)].filter(Boolean).join(' — ');
      push('fast-eve', 'Fasting tomorrow', body, atHm(fh, fm));
    }
  }

  return notifications;
}

function scheduleNotifications(state) {
  if (!notifEnabled() || !state?.ui?.notif) return;
  const notifications = buildPlan(state);

  /* Server sync FIRST, and unconditionally. `controller` is null on the very
     first load after registration, and whenever iOS or Android has evicted the
     service worker — precisely the cases where background push is the only
     thing that will fire. This call used to sit behind an early
     `if (!navigator.serviceWorker?.controller) return`, so on those loads the
     server was never told anything and the device went quiet. */
  syncPushSchedule(notifications);

  /* In-page timers are a best-effort nicety for while the app is open: the
     service worker is killed within ~30s of going idle, so setTimeout inside
     it is not the real delivery mechanism. Push is. */
  navigator.serviceWorker?.controller?.postMessage({ type: 'SCHEDULE_NOTIFICATIONS', notifications });
}

/* "12m", "2h05m" — for the upcoming-notifications list in Admin → Alerts.
   Same convention as functions/api/parse.js's fmtMins, so a duration reads
   the same wherever it shows up in the app. */
function untilLabel(ms) {
  const mins = Math.max(0, Math.round(ms / 60_000));
  if (mins < 1)  return '<1m';
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
}

/* Synthesised adhan tone — plays when the page is open at prayer time */
function playAdhan() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    /* A short rising call pattern loosely based on common adhan melodic contour */
    const seq = [
      { f: 293.66, t: 0.00, d: 0.55 },  // D4
      { f: 440.00, t: 0.65, d: 0.65 },  // A4
      { f: 587.33, t: 1.40, d: 0.90 },  // D5
      { f: 440.00, t: 2.40, d: 0.55 },  // A4
      { f: 392.00, t: 3.05, d: 0.45 },  // G4
      { f: 349.23, t: 3.60, d: 0.80 },  // F4
    ];
    seq.forEach(({ f, t, d }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain); gain.connect(ctx.destination);
      osc.type = 'sine';
      osc.frequency.value = f;
      gain.gain.setValueAtTime(0, ctx.currentTime + t);
      gain.gain.linearRampToValueAtTime(0.3, ctx.currentTime + t + 0.05);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + d);
      osc.start(ctx.currentTime + t);
      osc.stop(ctx.currentTime + t + d + 0.05);
    });
    setTimeout(() => { try { ctx.close(); } catch(e) {} }, 5000);
  } catch(e) {}
}

/* ------------------------------------------------------------------
   APP
------------------------------------------------------------------- */
/* ------------------------------------------------------------------
   POMODORO ENGINE
   ------------------------------------------------------------------
   The timer used to live inside the Focus view, which meant switching
   to any other tab in the app unmounted it and threw the session away.
   It is mounted at the app root now; the Focus view is only a face for
   it. See TimerStore above for why the countdown is a deadline rather
   than a number that gets decremented.
------------------------------------------------------------------- */

/* What a session is aimed at. A pomodoro pointed at nothing is just a
   countdown — pointed at a pillar or a habit it becomes evidence about
   where the hours actually went, which is the only reason to log them.
   { kind: 'free'|'task'|'pillar'|'habit', id, pillarId, label, color } */
const targetLabel = (t) => t && t.kind && t.kind !== 'free' ? (t.label || '') : '';

function usePomodoro(state, setState) {
  const cfg = useMemo(() => {
    const raw = state?.pomodoro || SEED().pomodoro;
    return { ...raw, longAfter: Math.max(1, Number(raw.longAfter) || 4) };
  }, [state?.pomodoro]);

  const [session, setSession] = useState(() => TimerStore.read() || IDLE_SESSION);
  useEffect(() => { TimerStore.write(session); }, [session]);

  /* One AudioContext, opened on the click that starts the timer. A
     context created later — inside a completion firing in a hidden tab
     — is born suspended by the autoplay policy and never makes a
     sound, which is exactly the case that needs to be audible. */
  const audioRef = useRef(null);
  const primeAudio = () => {
    try {
      if (!audioRef.current) audioRef.current = new (window.AudioContext || window.webkitAudioContext)();
      if (audioRef.current.state === 'suspended') audioRef.current.resume();
    } catch (e) {}
  };
  const beep = () => {
    try {
      primeAudio();
      const ctx = audioRef.current;
      if (!ctx) return;
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.connect(gain); gain.connect(ctx.destination);
      osc.frequency.value = 880; osc.type = 'sine';
      gain.gain.setValueAtTime(0.3, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.8);
      osc.start(); osc.stop(ctx.currentTime + 0.8);
    } catch (e) {}
  };

  /* Latest values for handlers that outlive the render that made them:
     interval callbacks and window listeners both fire long after. */
  const live = useRef({});
  live.current = { session, cfg, state, setState };

  /* End the current phase. `atMs` is when it actually ended — for a
     natural completion that is the deadline, which may be well before
     we noticed if the device was asleep. */
  const finish = useCallback((atMs, workedMs) => {
    const { session: s, cfg: c, state: st, setState: set } = live.current;
    if (!st) return;
    /* Stop the clock in the ref as well as in React state: another
       interval tick can arrive before the re-render lands, and it must
       not settle the same deadline twice. */
    live.current.session = { ...s, running: false, endsAt: null, leftMs: null };

    const isWork = PHASES[s.phase].id === 'work';
    beep();
    if (notifEnabled() && st.ui?.notif) {
      showNotificationViaSW(
        isWork ? 'Focus session complete' : `${PHASES[s.phase].label} over — back to work`,
        targetLabel(s.target),
        'pomodoro',
      );
    }

    if (isWork) {
      const mins = Math.round(workedMs / 60_000);
      /* Skipping out after two minutes should not bank a full session —
         log what was actually sat through, and nothing at all below a
         minute. */
      if (mins >= 1) {
        const t = s.target || {};
        const dKey = fmtKey(new Date(atMs));
        set(prev => {
          const withLog = {
            ...prev,
            pomodoroLogs: [...(prev.pomodoroLogs || []), {
              id: `p-${atMs}`,
              date: dKey,
              /* taskId/taskTitle predate pillar and habit targets and are
                 what every stored log already
                 read, so they keep their exact old meaning rather than
                 being folded into something generic. */
              taskId:     t.kind === 'task'  ? t.id : null,
              taskTitle:  t.kind === 'task'  ? (t.label || null) : null,
              targetKind: t.kind || 'free',
              pillarId:   t.pillarId || null,
              habitId:    t.kind === 'habit' ? t.id : null,
              label:      t.label || null,
              mins,
              completedAt: atMs,
            }],
          };
          /* A session aimed at a habit or a task, not just a pillar, IS
             the thing — finishing it (or skipping out once satisfied,
             same threshold as the log above) is doing the work, so it
             ticks or completes itself off rather than waiting to be
             found and ticked by hand. Marked as of when the session
             actually ended, same instant as the log entry above, not
             whenever this callback happens to run — a completion noticed
             late (device asleep) still lands on the day it really
             finished. Both writes are idempotent completions, never a
             toggle, so this can't fight a box someone already unticked,
             or a task someone reopened, for some other reason before the
             timer caught up. */
          if (t.kind === 'habit') return routinePending(withLog, dKey, t.id) ? withLog : tickHabit(withLog, dKey, t.id, atMs);
          if (t.kind === 'task')  return completeTask(withLog, t.id, atMs);
          return withLog;
        });
      }
      const done = s.doneCount + 1;
      /* Not every session earns a break. A day made of one-off stretches —
         answer email for 20 minutes, then leave for the school run — is
         not the same shape as a stack of identical Pomodoros, and forcing
         a break onto the end of it just means someone dismisses it and
         starts the next thing anyway. `breakAfter` off skips straight back
         to a fresh Focus phase, same as a break finishing on its own. */
      setSession(cur => ({
        ...cur, doneCount: done, running: false, endsAt: null, leftMs: null,
        phase: (s.breakAfter && s.timerMode !== 'session') ? (done % c.longAfter === 0 ? 2 : 1) : 0,
      }));
    } else {
      setSession(cur => ({ ...cur, phase: 0, running: false, endsAt: null, leftMs: null }));
    }
  }, []);

  /* Has the deadline passed? Asked on a timer while the app is awake,
     and again the moment it wakes up. */
  const check = useCallback(() => {
    const { session: s, cfg: c } = live.current;
    if (!s.running || !Number.isFinite(s.endsAt)) return;
    if (Date.now() >= s.endsAt) finish(s.endsAt, effectiveMins(c, s) * 60_000);
  }, [finish]);
  const checkRef = useRef(check);
  checkRef.current = check;

  /* Deliberately does not repaint anything — the digits are drawn from
     the deadline by whoever is displaying them (see useCountdown), so
     this interval being throttled to once a minute in a hidden tab
     costs nothing but a slightly late completion. */
  useEffect(() => {
    if (!session.running) return;
    const id = setInterval(() => checkRef.current(), 500);
    return () => clearInterval(id);
  }, [session.running]);

  /* Coming back is the moment that matters. Whatever the browser did to
     our timers while we were hidden, the deadline is still the deadline. */
  useEffect(() => {
    const wake = () => checkRef.current();
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    window.addEventListener('pageshow', wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
      window.removeEventListener('pageshow', wake);
    };
  }, []);

  /* A session whose deadline passed while the app was closed outright
     is settled as soon as there is state to log it into. Belt to the
     braces above: `pageshow` and the interval both reach the same
     conclusion a moment later, but only if they win their respective
     races against React mounting. */
  const ready = !!state;
  useEffect(() => { if (ready) checkRef.current(); }, [ready]);

  /* Changing a duration resets an idle timer to the new length, but
     never yanks one that is mid-run. Keyed rather than dependency-
     triggered so a reload doesn't read as a change and wipe the
     remainder of a paused session. */
  const cfgKey = `${cfg.workMins}/${cfg.shortMins}/${cfg.longMins}/${cfg.sessionMins}`;
  const lastCfgKey = useRef(cfgKey);
  useEffect(() => {
    if (lastCfgKey.current === cfgKey) return;
    lastCfgKey.current = cfgKey;
    setSession(s => s.running ? s : { ...s, endsAt: null, leftMs: null });
  }, [cfgKey]);

  const start = () => {
    primeAudio();
    setSession(s => {
      if (s.running) return s;
      const left = Number.isFinite(s.leftMs) ? s.leftMs : effectiveMins(live.current.cfg, s) * 60_000;
      return { ...s, running: true, endsAt: Date.now() + left, leftMs: null };
    });
  };
  const pause = () => setSession(s => s.running
    ? { ...s, running: false, leftMs: Math.max(0, (s.endsAt || 0) - Date.now()), endsAt: null }
    : s);
  const reset      = () => setSession(s => ({ ...s, running: false, endsAt: null, leftMs: null }));
  const goToPhase  = (i) => setSession(s => ({ ...s, phase: i, running: false, endsAt: null, leftMs: null }));
  const setTarget     = (target) => setSession(s => ({ ...s, target: target || null }));
  const setBreakAfter = (on) => setSession(s => ({ ...s, breakAfter: !!on }));
  const setTimerMode  = (mode) => setSession(s => ({
    ...s,
    timerMode:  mode,
    breakAfter: mode !== 'session',
    /* If switching to single-session while on a break phase, snap back to work. */
    ...(mode === 'session' && s.phase !== 0
      ? { phase: 0, running: false, endsAt: null, leftMs: null }
      : {}),
  }));
  const skip = () => {
    const { session: s, cfg: c } = live.current;
    const totalMs = effectiveMins(c, s) * 60_000;
    const left = s.running
      ? Math.max(0, (s.endsAt || 0) - Date.now())
      : (Number.isFinite(s.leftMs) ? s.leftMs : totalMs);
    finish(Date.now(), totalMs - left);
  };

  return { session, cfg, start, pause, reset, skip, goToPhase, setTarget, setBreakAfter, setTimerMode };
}

/* How much is left, repainted where it is shown rather than at the
   root — a countdown in the header must not re-render the whole app
   once a second. */
function useCountdown(session, cfg) {
  const [, repaint] = useState(0);
  useEffect(() => {
    if (!session.running) return;
    const id = setInterval(() => repaint(n => n + 1), 250);
    return () => clearInterval(id);
  }, [session.running]);

  const totalMs = effectiveMins(cfg, session) * 60_000;
  const leftMs = session.running
    ? Math.max(0, (session.endsAt || 0) - Date.now())
    : (Number.isFinite(session.leftMs) ? session.leftMs : totalMs);
  return { secsLeft: Math.ceil(leftMs / 1000), totalSecs: Math.round(totalMs / 1000) };
}

const fmtClock = (s) => `${String(Math.floor(s / 60)).padStart(2,'0')}:${String(s % 60).padStart(2,'0')}`;

/* ------------------------------------------------------------------
   BINAURAL BEATS ENGINE
   ------------------------------------------------------------------
   Two sine tones, one per ear, a few hertz apart. The beat is the
   difference between them, and it exists only in the head of whoever is
   wearing headphones — through a speaker the two tones simply mix into a
   hum.

   Two things this has to do, and both decide where it lives.

   Keep playing in the background. It is a plain module, not a component
   and not app state: nothing React does — switching tabs, a remote pull
   merging over the state, a re-render — can unmount it. The Beats view
   and the header pill are only faces for it, the same arrangement as the
   Pomodoro engine above.

   Play underneath everything else. Web Audio sent straight to the
   speakers is what browsers treat as ambient sound: it mixes with music,
   recitation and video rather than taking the audio over, and on iOS it
   is the "ambient" audio session, the one that does not pause other apps.
   That is the default here. The cost is that a phone may silence it once
   the screen locks. 'lock' mode routes the same graph through a media
   element and registers lock-screen controls, which is what keeps audio
   alive with the screen off — but a media element is "playback" audio,
   and on a phone playback audio may pause whatever was playing in another
   app. It is a choice rather than a default because the two wishes
   genuinely pull against each other on a phone; on a desktop browser
   both modes mix with everything.

   The settings are device-local, like the timer session and the theme:
   a comfortable volume belongs to the headphones in front of you, and a
   slider drag is not worth a round-trip to D1.
------------------------------------------------------------------- */
const BEATS_KEY = 'madinah_beats_v1';

/* The conventional EEG bands — `max` is how any beat frequency gets
   named and coloured, preset or not. Descriptions here and on the presets
   say what each is commonly used for, not what it will do to you. */
const BEAT_BANDS = [
  { id: 'delta', name: 'Delta', range: '0.5–4 Hz', max: 4,        use: 'Sleep · deep rest',               color: '#a78bfa' },
  { id: 'theta', name: 'Theta', range: '4–8 Hz',   max: 8,        use: 'Meditation · dhikr · reflection', color: '#10b981' },
  { id: 'alpha', name: 'Alpha', range: '8–13 Hz',  max: 13,       use: 'Calm focus · reading',            color: '#22d3ee' },
  { id: 'beta',  name: 'Beta',  range: '13–30 Hz', max: 30,       use: 'Active work · problem-solving',   color: '#f59e0b' },
  { id: 'gamma', name: 'Gamma', range: '30–50 Hz', max: Infinity, use: 'Intense concentration',           color: '#ef4444' },
];
const beatBand = (hz) => BEAT_BANDS.find(b => hz < b.max) || BEAT_BANDS[BEAT_BANDS.length - 1];

/* Named spots within each band, three apiece. Anything in between is one
   slider drag away; these are the ones people usually reach for. */
const BEAT_PRESETS = [
  { hz: 1,   name: 'Deep sleep' },
  { hz: 2,   name: 'Sleep' },
  { hz: 3,   name: 'Restorative rest' },
  { hz: 4,   name: 'Deep meditation' },
  { hz: 6,   name: 'Meditation · dhikr' },
  { hz: 7.8, name: 'Schumann resonance' },
  { hz: 8,   name: 'Relaxed calm' },
  { hz: 10,  name: 'Calm focus' },
  { hz: 12,  name: 'Alert calm' },
  { hz: 14,  name: 'Calm alertness (SMR)' },
  { hz: 18,  name: 'Active work' },
  { hz: 25,  name: 'High energy' },
  { hz: 30,  name: 'Sharp focus' },
  { hz: 40,  name: 'Intense concentration' },
  { hz: 50,  name: 'Upper gamma' },
];
const beatPreset = (hz) => BEAT_PRESETS.find(p => p.hz === hz) || null;
const BEAT_MIN = 0.5, BEAT_MAX = 50;
const fmtHz = (hz) => `${Number.isInteger(hz) ? hz : hz.toFixed(1)} Hz`;

/* ── The bed: what plays underneath the tone ─────────────────────────
   Noise, nature and hums. There are no recordings: every sound is
   synthesised here, once, into a loop — so it works offline, costs
   nothing to download, and nobody's sample library is being shipped.
   (The setting is still called `noise` in storage; it predates the
   other two groups.)

   Three rules every sound follows.

   It loops without a seam. Nothing is cut at the end of the buffer:
   filters are run twice round the ring so the second lap starts from the
   state the first lap ended in, events near the end spill over into the
   start, slow movements complete a whole number of cycles per loop, and
   every steady pitch completes a whole number of cycles too.

   It has no rhythm of its own between 1 and 40 Hz. That is the range the
   beat lives in, and a fan flutter at 8 Hz would be a second, competing
   beat. Movement here is either slower than once a second (waves, gusts,
   breath) or irregular (drops, crackles, bubbles).

   Hums carry the same pitches in both ears and are tuned to the tone.
   Anything tonal that differed between the ears by more than a fraction
   of a hertz would make a binaural beat of its own (the Dream pad's
   chorus voices sit a few tenths of a hertz apart across the ears —
   width, far too slow to be heard as a beat; 8D drift moves one sound
   around the head rather than playing two). They are written in the
   tone's key, and no note of theirs ever sounds within 50 Hz of another
   note or of the tone — see the Hums section of renderBed. ── */
const BED_GROUPS = [
  { id: 'noise',  label: 'Noise'  },
  { id: 'nature', label: 'Nature' },
  { id: 'hum',    label: 'Hum'    },
];
const BED_SOUNDS = [
  { id: 'none',   group: 'noise',  label: 'None'  },
  { id: 'brown',  group: 'noise',  label: 'Brown', secs: 10, rate: 24000 },
  { id: 'pink',   group: 'noise',  label: 'Pink',  secs: 10, rate: 32000 },
  { id: 'white',  group: 'noise',  label: 'White', secs: 10 },
  { id: 'rain',   group: 'nature', label: 'Rain',   secs: 20, rate: 24000 },
  { id: 'ocean',  group: 'nature', label: 'Ocean',  secs: 36, rate: 16000 },
  { id: 'stream', group: 'nature', label: 'Stream', secs: 20, rate: 16000 },
  { id: 'wind',   group: 'nature', label: 'Wind',   secs: 30, rate: 16000 },
  { id: 'fire',   group: 'nature', label: 'Fire',   secs: 20, rate: 24000 },
  { id: 'night',  group: 'nature', label: 'Night crickets', secs: 24, rate: 16000 },
  { id: 'dreampad', group: 'hum', label: 'Dream pad', secs: 64, rate: 12000, tuned: true },
  { id: 'drift8d',  group: 'hum', label: '8D drift',  secs: 64, rate: 12000, tuned: true },
];
const bedSound = (id) => BED_SOUNDS.find(s => s.id === id) || BED_SOUNDS[0];

/* Render one bed loop: { left, right, sr, secs }. Pure — no AudioContext
   — so it can be tested.

   Rendered at the lowest rate the sound needs (`rate`), not the
   context's: a drone has nothing above a couple of kHz, and rendering it
   at 48 kHz would be three times the work for nothing. The buffer is
   created at that rate and Web Audio resamples it on playback. Only
   noise, which genuinely fills the spectrum, renders at full rate. */
function renderBed(id, ctxRate, carrier = 200) {
  const sound = bedSound(id);
  if (!sound.secs) return null;
  const sr = Math.min(ctxRate, sound.rate || ctxRate);
  const TAU = Math.PI * 2, rnd = Math.random;
  const secs = sound.secs, len = Math.round(sr * secs);
  /* Snap a frequency to a whole number of cycles per loop. */
  const q = (f) => Math.max(1, Math.round(f * secs)) / secs;
  /* One-pole low-pass coefficient for a cutoff. */
  const coef = (fc) => 1 - Math.exp(-TAU * Math.min(fc, sr * 0.45) / sr);
  const white = () => { const w = new Float32Array(len); for (let i = 0; i < len; i++) w[i] = rnd() * 2 - 1; return w; };
  /* Run a stateful per-sample step twice round the ring, keep lap two. */
  const ring = (step) => {
    const out = new Float32Array(len);
    for (let lap = 0; lap < 2; lap++) for (let i = 0; i < len; i++) out[i] = step(i);
    return out;
  };
  /* A slow control signal, evaluated every 64 samples and interpolated.
     fn takes loop position 0..1 and must itself be periodic. */
  const ctl = (fn) => {
    const n = Math.ceil(len / 64) + 1, a = new Float32Array(n);
    for (let j = 0; j < n; j++) a[j] = fn(((j * 64) % len) / len);
    return (i) => { const j = i >> 6, f = (i & 63) / 64; return a[j] + (a[j + 1] - a[j]) * f; };
  };
  /* Smooth random wander in 0..1 that closes on itself: a few sines with
     whole numbers of cycles per loop, random phases. */
  const wander = (cycles) => {
    const ph = cycles.map(() => rnd() * TAU), w = cycles.map(k => 1 / Math.sqrt(k));
    const norm = w.reduce((a, b) => a + b, 0);
    return (t) => 0.5 + 0.5 * cycles.reduce((s, k, m) => s + w[m] * Math.sin(TAU * k * t + ph[m]), 0) / norm;
  };
  /* Add a short event at `start`, wrapping past the end into the start. */
  const event = (out, start, n, fn) => { for (let k = 0; k < n; k++) out[(start + k) % len] += fn(k); };

  const noiseBrown = () => { const w = white(); let b = 0; return ring(i => (b = (b + 0.02 * w[i]) / 1.02)); };
  const noisePink = () => {
    const w = white(); let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    return ring(i => {
      const x = w[i];
      /* Paul Kellet's refined pink filter */
      b0 = 0.99886 * b0 + x * 0.0555179; b1 = 0.99332 * b1 + x * 0.0750759;
      b2 = 0.96900 * b2 + x * 0.1538520; b3 = 0.86650 * b3 + x * 0.3104856;
      b4 = 0.55000 * b4 + x * 0.5329522; b5 = -0.7616 * b5 - x * 0.0168980;
      const y = b0 + b1 + b2 + b3 + b4 + b5 + b6 + x * 0.5362; b6 = x * 0.115926;
      return y;
    });
  };
  const lowpass = (src, fc, poles = 1) => {
    const a = coef(fc); const st = new Float64Array(poles);
    return ring(i => { let x = src[i]; for (let p = 0; p < poles; p++) x = (st[p] += (x - st[p]) * a); return x; });
  };

  /* ── Nature ── one channel at a time, so the ears hear different
     drops, waves and crackles: width, not a mono recording. `shared`
     holds anything both channels must agree on. */
  const nature = {
    rain(ch, shared) {
      /* The hiss of a lot of distant rain: noise with the rumble and the
         top end taken off. */
      const w = white(); let lo = 0, y = 0;
      const aLo = coef(450), aHi = coef(6500);
      const out = ring(i => { lo += (w[i] - lo) * aLo; y += ((w[i] - lo) - y) * aHi; return y * 0.4; });
      /* Drops close by: tiny bright pings, mostly faint, a few not. */
      const drops = Math.round(secs * 50);
      for (let d = 0; d < drops; d++) {
        const f = 1500 + rnd() * 4500, tau = (0.0015 + rnd() * 0.005) * sr, amp = 0.04 + rnd() ** 3 * 0.55;
        const step = TAU * f / sr, decay = Math.exp(-1 / tau);
        let env = amp;
        event(out, (rnd() * len) | 0, Math.ceil(tau * 6), k => { const v = env * Math.sin(step * k); env *= decay; return v; });
      }
      return out;
    },
    ocean(ch, shared) {
      /* Waves arrive every 7–11 s; both ears hear the same sea, the far
         ear a moment later. Swell = raised-cosine rise, slow fall. */
      if (!shared.waves) {
        const n = 4;
        shared.waves = Array.from({ length: n }, (_, k) => ({
          at: (k + 0.15 + rnd() * 0.7) * secs / n,
          rise: 2.2 + rnd() * 1.4, fall: 3.5 + rnd() * 2.5, size: 0.7 + rnd() * 0.3,
        }));
      }
      const lag = ch ? 0.35 : 0;
      const envAt = (t => {
        const s = t * secs;
        let e = 0.16;
        for (const w of shared.waves) {
          const dt = (((s - w.at - lag) % secs) + secs) % secs;
          e += w.size * (dt < w.rise ? Math.sin(Math.PI / 2 * dt / w.rise) ** 2 : Math.exp(-(dt - w.rise) / w.fall));
        }
        return Math.min(1.2, e);
      });
      const env = ctl(envAt), cut = ctl(t => coef(220 + 1500 * envAt(t)));
      const w = white(); let y1 = 0, y2 = 0, h = 0;
      return ring(i => {
        const e = env(i), a = cut(i);
        y1 += (w[i] - y1) * a; y2 += (y1 - y2) * a;     // the body of the wave
        h += (w[i] - h) * 0.35;                         // the foam: a brighter wash on the crest
        return y2 * e * 3 + (w[i] - h) * e ** 3 * 0.05;
      });
    },
    stream(ch) {
      /* A shallow brook is mostly bubbles: tiny sine blips whose pitch
         rises as they burst, over a brighter running hiss. */
      const w = white(); let lo = 0, y = 0, flutter = 0.5;
      const aLo = coef(900), aHi = coef(4000), aFl = coef(5);
      const n2 = white();
      const out = ring(i => {
        lo += (w[i] - lo) * aLo; y += ((w[i] - lo) - y) * aHi;
        flutter += (0.5 + n2[i] * 0.5 - flutter) * aFl;   // irregular, not a rhythm
        return y * (0.25 + flutter * 0.5);
      });
      const bubbles = Math.round(secs * 70);
      for (let b = 0; b < bubbles; b++) {
        const f0 = 350 + rnd() ** 2 * 1400, n = Math.round((0.008 + rnd() * 0.025) * sr);
        const amp = 0.03 + rnd() ** 2 * 0.25;
        let ph = 0;
        event(out, (rnd() * len) | 0, n, k => {
          const p = k / n; ph += TAU * f0 * (1 + 0.9 * p) / sr;
          return amp * Math.sin(ph) * Math.sin(Math.PI * p) * (1 - p);
        });
      }
      return out;
    },
    wind(ch, shared) {
      /* Gusts: band-passed noise whose centre and level wander slowly.
         The gusts are shared so the ears hear one wind, not two. */
      shared.gust = shared.gust || wander([1, 2, 3, 5, 8]);
      shared.pitch = shared.pitch || wander([1, 3, 4, 7]);
      const pitchAt = (t) => shared.pitch((t + (ch ? 0.01 : 0)) % 1);
      const gust = ctl(shared.gust);
      const svf = ctl(t => {
        const fc = 160 + 750 * pitchAt(t) * (0.5 + shared.gust(t));
        return 2 * Math.sin(Math.PI * Math.min(fc, sr / 6) / sr);
      });
      const w = white(); let low = 0, band = 0, rum = 0;
      return ring(i => {
        const g = gust(i), f = svf(i), qd = 0.45;   // state-variable band-pass
        low += f * band; const high = w[i] - low - qd * band; band += f * high;
        rum += (w[i] - rum) * 0.004;
        return band * (0.2 + 0.8 * g ** 1.5) + rum * 2;
      });
    },
    fire(ch) {
      /* A low roar, then crackles: short clicks of noise, mostly tiny,
         sometimes in quick clusters, and the odd deeper pop. */
      const w = white(); let r1 = 0, r2 = 0;
      const a = coef(320);
      const out = ring(i => { r1 += (w[i] - r1) * a; r2 += (r1 - r2) * a; return r2 * 1.2; });
      const clusters = Math.round(secs * 9);
      for (let c = 0; c < clusters; c++) {
        const at = (rnd() * len) | 0, count = rnd() < 0.25 ? 3 + ((rnd() * 6) | 0) : 1;
        for (let k = 0; k < count; k++) {
          const n = Math.round((0.0004 + rnd() * 0.0025) * sr), amp = 0.03 + rnd() ** 4 * 0.45;
          let prev = 0;
          event(out, at + ((rnd() * 0.09 * sr) | 0), n, j => {
            const x = rnd() * 2 - 1, d = x - prev; prev = x;           // differentiated: a click, not a thud
            return amp * d * Math.exp(-4 * j / n);
          });
        }
      }
      const pops = Math.round(secs * 0.6);
      for (let p = 0; p < pops; p++) {
        const f = 110 + rnd() * 200, tau = 0.012 * sr, amp = 0.15 + rnd() * 0.2;
        event(out, (rnd() * len) | 0, Math.ceil(tau * 5), k => amp * Math.sin(TAU * f * k / sr) * Math.exp(-k / tau));
      }
      return out;
    },
    night(ch) {
      /* Still night air, and crickets: each one a few short tone pulses
         per chirp. Pulse spacing is jittered so no two chirps keep time
         — a cricket's ~30 Hz pulse rate would otherwise sit right in the
         gamma range. Each ear gets its own crickets. */
      const out = lowpass(noisePink(), 900).map(v => v * 0.5);
      const crickets = 2 + (rnd() < 0.5 ? 1 : 0);
      for (let c = 0; c < crickets; c++) {
        const f = 4100 + rnd() * 1100, chirps = Math.round(secs / (0.75 + rnd() * 0.5));
        const amp = (0.08 + rnd() * 0.12) * (c === 0 ? 1 : 0.5);
        for (let k = 0; k < chirps; k++) {
          let at = Math.round(((k + rnd() * 0.15) * secs / chirps) * sr);
          const pulses = 3 + ((rnd() * 2) | 0);
          for (let p = 0; p < pulses; p++) {
            const n = Math.round((0.011 + rnd() * 0.007) * sr), ph = rnd() * TAU;
            event(out, at, n, j => amp * Math.sin(Math.PI * j / n) * Math.sin(ph + TAU * f * j / sr));
            at += Math.round((0.019 + rnd() * 0.012) * sr);
          }
        }
      }
      return out;
    },
  };

  /* ── Hums ── two slow ambient pieces rather than held drones, modelled
     on BetterSleep's "Spa Dreamscape" and Endel's "8D Odyssey": a chord
     progression (a new chord every 8 s), a soft bass line under it and a
     melody over it, looping every 64 s — the progression twice, with a
     different melody each time round.

     They play under a binaural beat, so the music keeps three rules:

     No two notes sounding at once are closer than 50 Hz — chord, melody,
     bass, or the binaural tones themselves. Two notes N Hz apart flutter
     at N Hz, and 25 Hz apart is a 25 Hz flutter, right where the beat
     lives. So everything above the bass sits on B, the tone's pitch
     raised by octaves to 200–400 Hz, from 1.5·B up: high enough that the
     scale's smallest step (D over C, ¼·B) is 50 Hz or more, and at least
     half the tone's pitch above both tones. The bass is a pure sine (no
     overtones to collide) at half the tone's pitch or lower, one note at
     a time with a breath between.

     The scale is the major pentatonic in just intonation — no semitones,
     so no close pairs, and every overtone lands on an overtone — and the
     chord voicings are chosen so that at every change a note is either
     held or moves to somewhere 50 Hz clear of everything still sounding.

     Nothing changes faster than every 2 s: notes swell in over a third
     of a second, chords crossfade over 3 s. */
  let B = carrier;
  while (B < 200) B *= 2;
  const CHORD_SECS = 8, XF = 1.5;                   // chord length; half the crossfade
  /* Upper voices as multiples of B; bass as a multiple of the tone. */
  const CHORDS = {
    C:  { up: [1.5, 2, 2.5],       bass: 1 / 2  },   // G C E   over C
    Am: { up: [2, 2.5, 10 / 3],    bass: 5 / 12 },   // C E A   over A
    G:  { up: [1.5, 2.25, 10 / 3], bass: 3 / 8  },   // G D A   over G (sus2)
    Em: { up: [1.5, 2.25, 2.5],    bass: 5 / 16 },   // G D E   over E (m7, no fifth)
  };
  const MELODY = [2, 2.25, 2.5, 3, 10 / 3, 4];       // C D E G A C — the same scale, above the chords

  const T = 2048;
  /* One period of a soft sawtooth with everything above `cutoff` rolled
     away — the body of a pad. Cached per pitch. */
  const tables = new Map();
  const padTable = (f, cutoff) => {
    const key = `${f}/${cutoff}`;
    if (tables.has(key)) return tables.get(key);
    const t = new Float32Array(T + 1);
    for (let h = 1; h * f < Math.min(cutoff * 3, sr / 2.2); h++) {
      const a = (1 / h) / (1 + ((h * f) / cutoff) ** 4);
      for (let j = 0; j <= T; j++) t[j] += a * Math.sin(TAU * h * j / T);
    }
    tables.set(key, t);
    return t;
  };
  /* The same pitch always starts from the same phase, so a note held
     across a chord change crossfades into itself seamlessly. */
  const phaseOf = (f, voice) => ((f * 7.31 + voice * 0.37) % 1 + 1) % 1;
  /* Render `fn(i, k)` over a stretch of the ring that may wrap past the end. */
  const span = (startSec, durSec, fn) => {
    const s0 = Math.round(startSec * sr), n = Math.round(durSec * sr);
    for (let k = 0; k < n; k++) fn(((s0 + k) % len + len) % len, k, n);
  };

  /* Slow curves sampled every 64 samples into an array — read as
     arr[i >> 6] in the inner loops below, which run millions of times. */
  const curve = (fn) => {
    const n = Math.ceil(len / 64) + 1, a = new Float32Array(n);
    for (let j = 0; j < n; j++) a[j] = fn(((j * 64) % len) / len);
    return a;
  };
  /* A chord's upper voices for one 8 s slot, faded in and out over the
     crossfade either side so a held note's two halves sum to exactly one.
     The hot loop of the whole renderer, so written plainly: a running
     phase, no per-sample calls. */
  const XS = Math.round(2 * XF * sr);
  const fadeIn = new Float32Array(XS);
  for (let k = 0; k < XS; k++) fadeIn[k] = 0.5 - 0.5 * Math.cos(Math.PI * k / XS);
  const addChordNote = (L, R, f, amp, slot, { voices, lo, hi, bright, breath }) => {
    const dark = padTable(f, lo), lite = padTable(f, hi);
    const s0 = Math.round((slot * CHORD_SECS - XF) * sr), n = Math.round((CHORD_SECS + 2 * XF) * sr);
    voices.forEach(({ d, pan = 0, g = 1 }, v) => {
      const fu = f + d / secs, inc = fu / sr * T;
      const ang = (pan + 1) * Math.PI / 4, gL = (R ? Math.cos(ang) : 1) * amp * g, gR = Math.sin(ang) * amp * g;
      let i = ((s0 % len) + len) % len;
      let x = (((phaseOf(fu, v) + fu * i / sr) % 1) + 1) % 1 * T;
      for (let k = 0; k < n; k++) {
        const env = k < XS ? fadeIn[k] : k >= n - XS ? fadeIn[n - 1 - k] : 1;
        const j = x | 0, fr = x - j, b = bright[i >> 6];
        const dv = dark[j] + (dark[j + 1] - dark[j]) * fr, lv = lite[j] + (lite[j + 1] - lite[j]) * fr;
        const sm = (dv + (lv - dv) * b) * env * breath[i >> 6];
        L[i] += sm * gL;
        if (R) R[i] += sm * gR;
        x += inc; if (x >= T) x -= T;
        if (++i === len) i = 0;
      }
    });
  };
  /* The bass: a pure sine, one note per chord, breathing out before the
     next comes in so two bass notes never overlap. */
  const SIN = new Float32Array(T + 1);
  for (let j = 0; j <= T; j++) SIN[j] = Math.sin(TAU * j / T);
  const sinAt = (cycles) => { const x = (cycles - Math.floor(cycles)) * T, j = x | 0; return SIN[j] + (SIN[j + 1] - SIN[j]) * (x - j); };
  const addBass = (M, f, amp, slot) => {
    const att = 1.4, ph0 = phaseOf(f, 9);
    span(slot * CHORD_SECS, CHORD_SECS, (i, k, n) => {
      const u = k / sr, left = (n - k) / sr;
      const env = Math.min(1, u / att) ** 2 * Math.min(1, left / att) ** 2;
      M[i] += sinAt(ph0 + f * i / sr) * amp * env;
    });
  };
  /* A melody note: a soft swell, a slow fade while held, and a long tail
     after — sine plus a little of its octave and twelfth. */
  const addMelodyNote = (M, f, amp, startSec, durSec, { octave, twelfth }) => {
    const att = 0.35, tail = 1.6, ph0 = phaseOf(f, 5), fall = Math.exp(-3.5 / (tail * sr));
    let decay = 1;
    span(startSec, durSec + tail, (i, k) => {
      const u = k / sr;
      let env = u < att ? 0.5 - 0.5 * Math.cos(Math.PI * u / att) : 1;
      env *= 1 - 0.35 * Math.min(1, u / Math.max(durSec, 0.1));
      if (u > durSec) env *= (decay *= fall);
      const c = ph0 + f * i / sr;
      M[i] += (sinAt(c) + octave * sinAt(2 * c) + (twelfth ? twelfth * sinAt(3 * c) : 0)) * amp * env;
    });
  };
  /* Melody, written a chord at a time: a rhythm from `rhythms`, long notes
     landing on the chord, short ones free to pass between, moving mostly
     by step. Any note of the scale is safe against any chord — that is
     what the scale and the voicings were chosen for. */
  const writeMelody = (M, progression, rhythms, amp, timbre) => {
    let at = 2;                                        // index into MELODY
    for (let slot = 0; slot < progression.length; slot++) {
      const chord = CHORDS[progression[slot]];
      const chordIdx = MELODY.map((m, j) => chord.up.includes(m) ? j : -1).filter(j => j >= 0);
      const rhythm = rhythms[(rnd() * rhythms.length) | 0];
      for (const [start, dur] of rhythm) {
        let next;
        if (dur >= 4 && chordIdx.length) {
          next = chordIdx.reduce((best, j) => Math.abs(j - at) < Math.abs(best - at) ? j : best, chordIdx[0]);
          if (rnd() < 0.35) next = chordIdx[(rnd() * chordIdx.length) | 0];
        } else {
          next = Math.max(0, Math.min(MELODY.length - 1, at + [-2, -1, -1, 1, 1, 2][(rnd() * 6) | 0]));
        }
        at = next;
        addMelodyNote(M, q(MELODY[at] * B), amp, slot * CHORD_SECS + start, dur, timbre);
      }
    }
  };
  /* A note's own slow breath, the same wherever that pitch turns up. */
  const breaths = new Map();
  const breathOf = (f, depth) => {
    if (!breaths.has(f)) {
      const w = wander([2, 3, 5]);
      breaths.set(f, curve(t => 1 - depth * w(t)));
    }
    return breaths.get(f);
  };

  const pads = {
    /* Bright and open: C – Am – G – Em, chorus voices thrown wide, a
       bell-like melody in the middle of the field. */
    dreampad() {
      const L = new Float32Array(len), R = new Float32Array(len), M = new Float32Array(len);
      const bf = wander([1, 2, 3]);
      const bright = curve(t => 0.2 + 0.45 * bf(t));
      const progression = ['C', 'Am', 'G', 'Em', 'C', 'Am', 'G', 'Em'];
      progression.forEach((name, slot) => {
        const chord = CHORDS[name];
        chord.up.forEach((r, n) => {
          const f = q(r * B);
          addChordNote(L, R, f, [0.8, 0.7, 0.55][n], slot, {
            voices: [{ d: 0, g: 0.55 }, { d: 13, pan: -0.95 }, { d: -19, pan: 0.95 }],
            lo: 500, hi: 1500, bright, breath: breathOf(f, 0.3),
          });
        });
        addBass(M, q(chord.bass * carrier), 0.4, slot);
      });
      writeMelody(M, progression,
        [[[0, 2], [2, 2], [4, 4]], [[0, 4], [4, 2], [6, 2]], [[0, 2], [2, 6]], [[0, 4], [4, 4]], [[2, 2], [4, 4]]],
        0.42, { octave: 0.22, twelfth: 0.06 });
      for (let i = 0; i < len; i++) { L[i] += M[i]; R[i] += M[i]; }
      return { left: L, right: R };
    },
    /* Darker and slower: Am – Em – G – C, a breathier, sparser melody, and
       the whole piece circling the head the way "8D" audio does — one
       sound moved, louder in the near ear and reaching the far ear a
       fraction of a millisecond later, so it travels through the head
       rather than sliding side to side. One orbit every 2–3 s, wavering
       so it never quite repeats; still well under once a second. */
    drift8d() {
      const M = new Float32Array(len);
      const bf = wander([1, 2]);
      const bright = curve(t => 0.08 + 0.3 * bf(t));
      const progression = ['Am', 'Em', 'G', 'C', 'Am', 'Em', 'G', 'C'];
      progression.forEach((name, slot) => {
        const chord = CHORDS[name];
        chord.up.forEach((r, n) => {
          const f = q(r * B);
          addChordNote(M, null, f, [0.85, 0.7, 0.5][n], slot, {
            voices: [{ d: 0 }, { d: 11, g: 0.8 }, { d: -17, g: 0.8 }],
            lo: 380, hi: 950, bright, breath: breathOf(f, 0.4),
          });
        });
        addBass(M, q(chord.bass * carrier), 0.5, slot);
      });
      writeMelody(M, progression,
        [[[0, 4], [4, 4]], [[0, 8]], [[2, 6]], [[0, 6]], [[0, 4], [5, 3]]],
        0.36, { octave: 0.1, twelfth: 0 });

      const L = new Float32Array(len), R = new Float32Array(len);
      const wob = rnd() * TAU;
      const angle = (t) => TAU * 24 * t + 0.55 * Math.sin(TAU * 6 * t + wob);
      const az = ctl(t => Math.sin(angle(t)));          // -1 left … +1 right
      const front = ctl(t => Math.cos(angle(t)));
      const ITD = 0.00066 * sr;                         // the most a sound arrives late at the far ear
      const read = (pos) => {
        const p = ((pos % len) + len) % len, j = Math.floor(p), fr = p - j;
        return M[j] + (M[(j + 1) % len] - M[j]) * fr;
      };
      for (let i = 0; i < len; i++) {
        const x = az(i), p = 0.5 + 0.45 * x;
        const behind = 0.86 + 0.14 * front(i);          // a touch quieter passing behind
        L[i] = read(i - Math.max(0,  x) * ITD) * Math.cos(p * Math.PI / 2) * behind;
        R[i] = read(i - Math.max(0, -x) * ITD) * Math.sin(p * Math.PI / 2) * behind;
      }
      return { left: L, right: R };
    },
  };

  const shared = {};
  let left, right;
  if (id === 'brown' || id === 'pink' || id === 'white') {
    const gen = { brown: noiseBrown, pink: noisePink, white }[id];
    left = gen(); right = gen();
  } else if (nature[id]) {
    left = nature[id](0, shared); right = nature[id](1, shared);
  } else {
    ({ left, right } = pads[id]());
  }

  /* Much the same loudness for every sound. Levelled by RMS, then a soft
     limiter rounds off the peaks — scaling everything down to its
     loudest peak instead left a crackling fire or a breaking wave far
     quieter than steady noise. The gain is capped so a spiky sound is
     softened, not squashed. One gain for both ears, so a hum's two
     channels stay identical. */
  const level = (xs) => {
    let sum = 0, peak = 0, n = 0;
    for (const x of xs) for (let i = 0; i < x.length; i++) { const v = x[i]; sum += v * v; n++; if (Math.abs(v) > peak) peak = Math.abs(v); }
    return Math.min(0.15 / Math.sqrt(sum / n || 1), 1.2 / (peak || 1));
  };
  const k = level(left === right ? [left] : [left, right]);
  const shape = (x) => x.map(v => 0.6 * Math.tanh(v * k / 0.6));
  const L = shape(left);
  return { left: L, right: left === right ? L : shape(right), secs, sr };
}
const BEATS_STOP_AFTER = [0, 15, 30, 60, 90];

const beatsNum = (v, lo, hi, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};
/* Every way into the settings — localStorage, a slider, a preset — goes
   through here, so the engine never sees a value it can't play. */
const sanitiseBeats = (v = {}) => ({
  beat:      Math.round(beatsNum(v.beat, BEAT_MIN, BEAT_MAX, 10) * 10) / 10,
  carrier:   Math.round(beatsNum(v.carrier, 100, 400, 200)),
  volume:    Math.round(beatsNum(v.volume, 0, 100, 35)),
  /* The drone, voice, bowl and fan hums were retired for the two pads;
     a device that had one picked keeps a hum, the nearest thing left. */
  noise:     BED_SOUNDS.some(n => n.id === v.noise) || MUSIC_ID.test(String(v.noise)) ? v.noise
           : ['drone', 'voice', 'bowl', 'fan'].includes(v.noise) ? 'dreampad' : 'brown',
  noiseVol:  Math.round(beatsNum(v.noiseVol, 0, 100, 30)),
  mode:      v.mode === 'lock' ? 'lock' : 'mix',
  stopAfter: BEATS_STOP_AFTER.includes(Number(v.stopAfter)) ? Number(v.stopAfter) : 0,
});

/* ── Your music ─────────────────────────────────────────────────────
   Tracks you add yourself, played as the bed. Kept in IndexedDB on this
   device — audio is far too big for the synced state — and never sent
   anywhere. Selected in the bed as `music:<id>`.

   Played by streaming through a media element into the Beats graph
   (MediaElementSource), not decoded whole: a five-minute song decoded
   into memory is ~100 MB, which a phone will not thank you for. Going
   through the graph means the bed volume, the fade on stop and the
   lock-screen mode all apply to it like any other bed. */
const MUSIC_ID = /^music:[a-z0-9-]{4,40}$/;
/* Video files are welcome — their soundtrack is what plays — so the cap is
   sized for a phone video rather than a song. */
const MUSIC_MAX_BYTES = 250 * 1024 * 1024;
const MUSIC_EXT = /\.(mp3|m4a|m4b|mp4|m4v|mov|aac|wav|aif|aiff|caf|ogg|oga|opus|flac|webm|weba|3gp)$/i;
/* The picker's filter. `audio/*` alone is not enough: iPhone's Files app
   greys out plenty of MP3s under it, and the Photos picker (where screen
   recordings and videos live) only opens for video types. So: both
   families, and every extension spelled out. */
const MUSIC_ACCEPT = 'audio/*,video/*,.mp3,.m4a,.m4b,.mp4,.m4v,.mov,.aac,.wav,.aif,.aiff,.caf,.ogg,.oga,.opus,.flac,.webm,.weba,.3gp';
const isMusicFile = (f) => /^(audio|video)\//.test(f.type || '') || MUSIC_EXT.test(f.name || '');
/* Can this device actually play it? Some files pass every check above and
   still won't decode here (a .mov on desktop Chrome, FLAC on an older
   iPhone). Better to say so when it is added than to play silence. */
const canPlayMusic = (blob) => new Promise((resolve) => {
  const el = new Audio(), url = URL.createObjectURL(blob);
  let done = false;
  const finish = (ok) => {
    if (done) return; done = true;
    clearTimeout(timer); el.removeAttribute('src'); el.load(); URL.revokeObjectURL(url);
    resolve(ok);
  };
  const timer = setTimeout(() => finish(false), 10_000);
  el.preload = 'metadata';
  el.onloadedmetadata = () => finish(Number.isFinite(el.duration) ? el.duration > 0 : true);
  el.onerror = () => finish(false);
  el.src = url;
});
/* ── Your music: where things live ─────────────────────────────────
   The track's DETAILS (name, type, size, loop points, whether its audio
   has reached the server) are a synced collection, state.musicTracks,
   merged per item like everything else — so a loop cut on the phone is
   the loop on the laptop.

   The AUDIO is far too big for the synced state. It lives in R2
   (functions/api/music/[id].js) so other devices can fetch it, and in
   this device's IndexedDB so it plays offline:

   `tracks` holds the audio, written exactly once per track — when it is
   added here, or downloaded here — and never written again. Safari loses
   a Blob that has been read out of IndexedDB and put back (WebKit bug
   235687, "Blobs retrieved from IndexedDB and re-saved causes
   WebkitBlobResource error 1"); saving a loop by rewriting the record used
   to cost the track its audio on an iPhone.

   `meta` holds what only this device needs: the waveform peaks drawn by
   the loop editor. It also still carries the details of tracks added
   before music synced, which are moved into state.musicTracks the first
   time this device sees its state.

   The store is told about the state by the app (attach) and writes back
   through the app's setState, so its changes sync like any other edit. */
const MUSIC_ENDPOINT = '/api/music/';
const MUSIC_SYNC_MAX = 95 * 1024 * 1024;   // what the server will take — see functions/api/music/[id].js
const MUSIC_TYPES = { mp3: 'audio/mpeg', m4a: 'audio/mp4', m4b: 'audio/mp4', aac: 'audio/aac', mp4: 'video/mp4', m4v: 'video/mp4',
  mov: 'video/quicktime', wav: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', caf: 'audio/x-caf', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/ogg', flac: 'audio/flac', webm: 'audio/webm', weba: 'audio/webm', '3gp': 'video/3gpp' };
/* Phones often hand over a file with no type at all; the name will do. */
const musicType = (f) => (/^(audio|video)\//.test(f.type || '') ? f.type : MUSIC_TYPES[(f.name || '').split('.').pop().toLowerCase()] || 'audio/mpeg');

const MusicStore = (() => {
  const DB = 'madinah_music', TRACKS = 'tracks', META = 'meta';
  let dbp = null;
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB, 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains(TRACKS)) d.createObjectStore(TRACKS, { keyPath: 'id' });
      if (!d.objectStoreNames.contains(META)) d.createObjectStore(META, { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbp = null; rej(r.error); };
  }));
  const tx = async (stores, mode, fn) => {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction(stores, mode);
      const os = Object.fromEntries([].concat(stores).map(n => [n, t.objectStore(n)]));
      const out = fn(os);
      t.oncomplete = () => res(out?.result);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  };

  let synced = [], deleted = {}, setStateRef = null;
  let local = new Set();                 // ids whose audio is on this device
  const status = new Map();              // id → uploading | downloading | upload-failed | download-failed | too-big
  let noServer = false;                  // the server has no bucket bound (501)
  const subs = new Set();
  const changed = () => subs.forEach(fn => fn());

  const writeState = (fn) => setStateRef && setStateRef(s => (s ? fn(s) : s));
  const putItem = (item) => writeState(s => ({ ...s, musicTracks: [...(s.musicTracks || []).filter(x => x.id !== item.id), item] }));
  const patchItem = (id, patch) => writeState(s => ({
    ...s, musicTracks: (s.musicTracks || []).map(x => (x.id === id ? { ...x, ...patch, modifiedAt: Date.now() } : x)),
  }));
  const auth = () => ({ Authorization: `Bearer ${Sync.getToken()}` });
  const dropLocal = (id) => tx([TRACKS, META], 'readwrite', s => { s[TRACKS].delete(id); s[META].delete(id); }).catch(() => {});

  /* Upload anything this device holds that hasn't reached the server.
     One at a time; a failure waits for the next reconcile or for the
     device to come back online. */
  let pumping = false;
  /* Uploaded this session. `cloud: true` reaches `synced` only once the
     state update has gone round, and the next pump can run before that —
     without this it would see the same track as still to send and upload
     it again. */
  const sentUp = new Set();
  const pump = async () => {
    if (pumping || noServer || !Sync.configured()) return;
    const next = synced.find(t => !t.cloud && local.has(t.id) && !status.has(t.id) && !sentUp.has(t.id));
    if (!next) return;
    pumping = true;
    status.set(next.id, 'uploading'); changed();
    try {
      const rec = await tx(TRACKS, 'readonly', s => s[TRACKS].get(next.id));
      if (!rec?.blob) status.set(next.id, 'upload-failed');
      else if (rec.blob.size > MUSIC_SYNC_MAX) status.set(next.id, 'too-big');
      else {
        const r = await fetch(MUSIC_ENDPOINT + next.id, {
          method: 'PUT', headers: { ...auth(), 'Content-Type': next.type || 'audio/mpeg' }, body: rec.blob,
        });
        if (r.status === 501) { noServer = true; status.delete(next.id); }
        else if (r.status === 413) status.set(next.id, 'too-big');
        else if (!r.ok) status.set(next.id, 'upload-failed');
        else { sentUp.add(next.id); status.delete(next.id); patchItem(next.id, { cloud: true }); }
      }
    } catch { status.set(next.id, 'upload-failed'); }
    pumping = false;
    changed();
    setTimeout(pump, 0);
  };

  const reconcile = async () => {
    try { local = new Set(await tx(TRACKS, 'readonly', s => s[TRACKS].getAllKeys())); } catch { return; }
    /* Deleted on another device: let go of the audio here too. */
    for (const id of [...local]) {
      if (deleted[id] && !synced.some(t => t.id === id)) { local.delete(id); dropLocal(id); }
    }
    /* Added here before music synced: its details join the synced list. */
    const known = new Set(synced.map(t => t.id));
    const orphans = [...local].filter(id => !known.has(id) && !deleted[id]);
    if (orphans.length) {
      const metas = await tx(META, 'readonly', s => s[META].getAll()).catch(() => []);
      for (const id of orphans) {
        const m = (metas || []).find(x => x.id === id) || await tx(TRACKS, 'readonly', s => s[TRACKS].get(id)).catch(() => null);
        if (!m) continue;
        putItem({ id, name: m.name || 'Track', size: m.size || m.blob?.size || 0, type: m.type || m.blob?.type || 'audio/mpeg',
                  added: m.added || Date.now(), loop: m.loop || null, cloud: false, modifiedAt: Date.now() });
      }
    }
    changed();
    pump();
  };

  /* Bring the audio here from the server, once. */
  const download = async (t) => {
    status.set(t.id, 'downloading'); changed();
    try {
      const r = await fetch(MUSIC_ENDPOINT + t.id, { headers: auth() });
      if (!r.ok) throw new Error(`HTTP_${r.status}`);
      const blob = new Blob([await r.arrayBuffer()], { type: t.type || 'audio/mpeg' });
      await tx(TRACKS, 'readwrite', s => s[TRACKS].put({ id: t.id, blob, added: t.added }));
      local.add(t.id);
      status.delete(t.id);
      return blob;
    } catch {
      status.set(t.id, 'download-failed');
      return null;
    } finally { changed(); }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      for (const [id, st] of status) if (st.endsWith('-failed')) status.delete(id);
      changed(); pump();
    });
  }

  return {
    /* The app hands over each new state, and the setState to write with. */
    attach(list, del, setState) {
      setStateRef = setState;
      synced = list || [];
      deleted = del || {};
      reconcile();
    },
    /* The tracks, for the UI: details, plus where the audio is. */
    list() {
      return synced.map(t => ({
        id: t.id, name: t.name, size: t.size, type: t.type, added: t.added, loop: t.loop || null, cloud: !!t.cloud,
        local: local.has(t.id), status: status.get(t.id) || null,
      })).sort((a, b) => a.added - b.added);
    },
    /* Is a bucket missing on the server? Then tracks stay where they were added. */
    serverMissing: () => noServer && Sync.configured(),
    async add(file) {
      if (file.size > MUSIC_MAX_BYTES) throw new Error('TOO_BIG');
      const id = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      const name = file.name.replace(/\.[a-z0-9]{2,5}$/i, '').trim().slice(0, 40) || 'Track';
      const item = { id, name, size: file.size, type: musicType(file), added: Date.now(), loop: null, cloud: false, modifiedAt: Date.now() };
      /* The one write of this audio on this device. */
      await tx([TRACKS, META], 'readwrite', s => {
        s[TRACKS].put({ id, blob: file, added: item.added });
        s[META].put({ id, name, size: item.size, type: item.type, added: item.added });
      });
      local.add(id);
      synced = [...synced.filter(x => x.id !== id), item];
      putItem(item);
      changed();
      pump();
      return id;
    },
    async get(id) { return (await this.getRecord(id))?.blob || null; },
    /* Details and audio together, downloading the audio if this device
       doesn't have it yet. */
    async getRecord(id) {
      const t = synced.find(x => x.id === id);
      const [rec, m] = await Promise.all([
        tx(TRACKS, 'readonly', s => s[TRACKS].get(id)).catch(() => null),
        tx(META, 'readonly', s => s[META].get(id)).catch(() => null),
      ]);
      let blob = rec?.blob || null;
      if (!blob && t?.cloud && Sync.configured()) blob = await download(t);
      if (!blob) return null;
      return { ...(m || {}), ...(t || {}), peaks: m?.peaks || null, blob };
    },
    /* Change a track's details — never its audio. Loop and name sync;
       the waveform peaks stay on this device. */
    async update(id, patch) {
      const { blob, peaks, ...rest } = patch;
      if (peaks !== undefined) {
        const m = await tx(META, 'readonly', s => s[META].get(id)).catch(() => null);
        await tx(META, 'readwrite', s => s[META].put({ ...(m || {}), id, peaks })).catch(() => {});
      }
      if (Object.keys(rest).length) {
        synced = synced.map(x => (x.id === id ? { ...x, ...rest } : x));
        patchItem(id, rest);
      }
      changed();
    },
    async remove(id) {
      synced = synced.filter(x => x.id !== id);
      local.delete(id); status.delete(id);
      writeState(s => tomb({ ...s, musicTracks: (s.musicTracks || []).filter(x => x.id !== id) }, id));
      await dropLocal(id);
      if (Sync.configured()) fetch(MUSIC_ENDPOINT + id, { method: 'DELETE', headers: auth() }).catch(() => {});
      changed();
    },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
  };
})();
/* Cutting a loop out of a track. The section is copied out of the decoded
   track and its last `xfade` seconds are crossfaded into its first
   (equal power), so the jump from the end back to the start lands on the
   very sample that followed the end — no click, no gap, no bump. Played
   with an AudioBufferSourceNode, which loops sample-accurately; a media
   element can't loop a section, only a whole file. */
const MUSIC_LOOP_MAX = 180, MUSIC_LOOP_MIN = 1;
const sanitiseLoop = (l, dur) => {
  if (!l || typeof l !== 'object') return null;
  let start = Math.max(0, Number(l.start) || 0), end = Math.min(dur ?? Infinity, Number(l.end) || 0);
  if (!(end - start >= MUSIC_LOOP_MIN)) return null;
  if (end - start > MUSIC_LOOP_MAX) end = start + MUSIC_LOOP_MAX;
  const xfade = Math.max(0, Math.min(3, Number(l.xfade) || 0, (end - start) / 3));
  return { start: Math.round(start * 100) / 100, end: Math.round(end * 100) / 100, xfade: Math.round(xfade * 100) / 100 };
};
function buildLoopBuffer(ctx, src, loop) {
  const sr = src.sampleRate, a = Math.floor(loop.start * sr), b = Math.min(src.length, Math.floor(loop.end * sr));
  const X = Math.min(Math.floor(loop.xfade * sr), Math.floor((b - a) / 3)), n = b - a - X;
  const out = ctx.createBuffer(src.numberOfChannels, Math.max(1, n), sr);
  for (let ch = 0; ch < src.numberOfChannels; ch++) {
    const s = src.getChannelData(ch), o = out.getChannelData(ch);
    o.set(s.subarray(a, a + n));
    for (let i = 0; i < X; i++) {
      const t = (i / X) * Math.PI / 2;
      o[i] = s[a + i] * Math.sin(t) + s[a + n + i] * Math.cos(t);
    }
  }
  return out;
}
/* The waveform for the editor: the loudest sample in each of `n` slices. */
function trackPeaks(buf, n = 600) {
  const out = new Array(n).fill(0), per = Math.max(1, Math.floor(buf.length / n));
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const d = buf.getChannelData(ch);
    for (let k = 0; k < n; k++) {
      let m = 0;
      for (let i = k * per, e = Math.min(d.length, i + per); i < e; i += 4) { const v = Math.abs(d[i]); if (v > m) m = v; }
      if (m > out[k]) out[k] = m;
    }
  }
  const top = Math.max(...out) || 1;
  return out.map(v => Math.round((v / top) * 1000) / 1000);
}
/* decodeAudioData, promise-shaped on every browser (older Safari only
   takes callbacks). */
const decodeAudio = (ctx, ab) => new Promise((res, rej) => {
  const p = ctx.decodeAudioData(ab, res, rej);
  if (p && p.then) p.then(res, rej);
});

function useMusicTracks() {
  const [tracks, setTracks] = useState(() => MusicStore.list());
  useEffect(() => {
    const load = () => setTracks(MusicStore.list());
    load();
    return MusicStore.subscribe(load);
  }, []);
  return tracks;
}

const BeatsStore = {
  read() {
    try { return sanitiseBeats(JSON.parse(localStorage.getItem(BEATS_KEY) || '{}') || {}); }
    catch { return sanitiseBeats(); }
  },
  write(cfg) {
    try { localStorage.setItem(BEATS_KEY, JSON.stringify(cfg)); }
    catch (e) { console.warn('beats write failed', e); }
  },
};

const Beats = (() => {
  /* Squared, so the slider's travel feels even to the ear rather than all
     happening in the bottom fifth. Deliberately quiet at the defaults: this
     is meant to sit beneath whatever else is playing, not compete with it. */
  const toneGain  = (v) => (v / 100) ** 2 * 0.35;
  const noiseGain = (v) => (v / 100) ** 2 * 2;   // bed loops are levelled to ~0.15 RMS
  const FADE_IN = 2, FADE_OUT = 8;
  /* Ducked: how much of the beat is left while someone is talking over
     it (a Motivation video with its sound on). Low enough that the voice
     sits clearly on top, high enough that the beat never stops: the
     entrainment carries on underneath, as it would under music. */
  const DUCK_LEVEL = 0.3, DUCK_TIME = 0.35;
  let ducked = false;

  let cfg = BeatsStore.read();
  let ctx = null;
  let rig = null;        // the live graph while playing, null otherwise
  let endTimer = null;
  let status = { playing: false, suspended: false, endsAt: null, ducked: false };
  const subs = new Set();
  const snapshot = () => ({ ...status, cfg });
  const emit = (patch) => {
    if (patch) status = { ...status, ...patch };
    const s = snapshot();
    subs.forEach(fn => fn(s));
  };

  /* navigator.audioSession is Safari's (16.4+); elsewhere this is a
     no-op and the browser's own defaults already mix. 'auto' hands the
     page back to Safari's usual judgement once nothing is playing, so the
     Pomodoro chime and the adhan behave exactly as they did before. */
  const audioSession = (type) => {
    try { if (navigator.audioSession) navigator.audioSession.type = type; } catch {}
  };

  const ensureCtx = () => {
    if (ctx && ctx.state !== 'closed') return ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { ctx = new AC({ latencyHint: 'playback' }); } catch { ctx = new AC(); }
    /* iOS reports an interruption (a call, Siri, another app grabbing the
       audio) as 'interrupted'; everything else says 'suspended'. Either
       way the view offers a tap to resume rather than pretending. */
    ctx.onstatechange = () => emit({ suspended: !!rig && ctx.state !== 'running' });
    return ctx;
  };

  /* Rendered loops, kept for the few most recently used sounds: a 30 s
     stereo loop is ~11 MB, and nobody needs all fourteen in memory. A
     hum is keyed by the pitch it was tuned to. */
  const bedCache = new Map();
  const bedKey = (type) => `${type}@${ctx.sampleRate}${bedSound(type).tuned ? `@${cfg.carrier}` : ''}`;
  const bedBuffer = (type) => {
    const key = bedKey(type);
    if (bedCache.has(key)) {
      const hit = bedCache.get(key); bedCache.delete(key); bedCache.set(key, hit);
      return hit;
    }
    const r = renderBed(type, ctx.sampleRate, cfg.carrier);
    const buf = ctx.createBuffer(2, r.left.length, r.sr);
    buf.getChannelData(0).set(r.left);
    buf.getChannelData(1).set(r.right);
    bedCache.set(key, buf);
    while (bedCache.size > 3) bedCache.delete(bedCache.keys().next().value);
    return buf;
  };

  /* Swap the bed: the old one fades out as the new one fades in. */
  const setNoise = (r, type) => {
    const now = ctx.currentTime;
    r.pending = null;
    if (r.noise) {
      const { src, g } = r.noise;
      g.gain.setTargetAtTime(0, now, 0.12);
      try { src.stop(now + 0.8); } catch {}
      r.noise = null;
    }
    if (type === 'none') return;
    if (MUSIC_ID.test(type)) return playMusic(r, type);
    const src = ctx.createBufferSource();
    src.buffer = bedBuffer(type);
    src.loop = true;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, now);
    g.gain.setTargetAtTime(1, now, 0.15);
    src.connect(g); g.connect(r.noiseGain);
    src.start();
    r.noise = { src, g, type, key: bedKey(type) };
  };

  /* One of your own tracks as the bed: streamed through a media element,
     looped, faded in. Loading is async, so a quicker change of mind (or a
     stop) in the meantime wins. */
  const playMusic = (r, type) => {
    const token = {};
    r.pending = token;
    MusicStore.getRecord(type.slice(6)).then(async rec => {
      const blob = rec?.blob;
      if (!blob || rig !== r || r.pending !== token || r.noise) return;
      const loop = sanitiseLoop(rec.loop);
      if (loop) {
        /* A section: decode, cut, loop. The whole decoded track is dropped
           as soon as the section has been copied out of it. */
        const full = await decodeAudio(ctx, await blob.arrayBuffer());
        if (rig !== r || r.pending !== token || r.noise) return;
        const buf = buildLoopBuffer(ctx, full, loop);
        const src = ctx.createBufferSource(), g = ctx.createGain(), now = ctx.currentTime;
        src.buffer = buf; src.loop = true;
        g.gain.setValueAtTime(0, now);
        g.gain.setTargetAtTime(1, now, 0.3);
        src.connect(g); g.connect(r.noiseGain);
        src.start();
        r.noise = { src, g, type, key: bedKey(type), music: { kind: 'loop', length: buf.duration } };
        return;
      }
      const el = new Audio();
      el.loop = true;
      el.setAttribute('playsinline', '');
      el.src = URL.createObjectURL(blob);
      const node = ctx.createMediaElementSource(el), g = ctx.createGain(), now = ctx.currentTime;
      g.gain.setValueAtTime(0, now);
      g.gain.setTargetAtTime(1, now, 0.3);
      node.connect(g); g.connect(r.noiseGain);
      el.play().catch(() => {});
      const stop = (when) => setTimeout(() => {
        el.pause(); URL.revokeObjectURL(el.src); el.removeAttribute('src');
        try { node.disconnect(); } catch {}
      }, Math.max(0, ((when ?? ctx.currentTime) - ctx.currentTime) * 1000));
      r.noise = { src: { stop }, g, type, key: bedKey(type), el, music: { kind: 'stream' } };
    }).catch(() => {});
  };

  /* Rendering a loop takes a moment of main-thread work — up to a few
     hundred ms for a hum on a phone. Done just after the click rather
     than inside it, so the button shows its new state first; and a pitch
     drag retunes a hum once, when the drag pauses, not at every step. */
  let bedTimer = null;
  const queueBed = (delay = 0) => {
    clearTimeout(bedTimer);
    bedTimer = setTimeout(() => {
      if (!rig) return;
      if (cfg.noise === 'none' ? rig.noise : rig.noise?.key !== bedKey(cfg.noise)) setNoise(rig, cfg.noise);
    }, delay);
  };

  const mediaSession = (on) => {
    const ms = navigator.mediaSession;
    if (!ms) return;
    const handle = (action, fn) => { try { ms.setActionHandler(action, fn); } catch {} };
    if (on) {
      const band = beatBand(cfg.beat);
      try {
        ms.metadata = new MediaMetadata({
          title: `${beatPreset(cfg.beat)?.name || band.name} · ${fmtHz(cfg.beat)} binaural beat`,
          artist: 'Command Deck',
          album: 'Beats',
          artwork: [{ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
        });
      } catch {}
      handle('play',  () => api.start());
      handle('pause', () => api.stop());
      handle('stop',  () => api.stop());
      try { ms.playbackState = 'playing'; } catch {}
    } else {
      handle('play', null); handle('pause', null); handle('stop', null);
      try { ms.metadata = null; ms.playbackState = 'none'; } catch {}
    }
  };

  /* Where the sound leaves the graph — see the header for why there are
     two ways out. Called synchronously from the click that starts playback
     or changes the mode, because el.play() needs that click to count. */
  const route = (r) => {
    try { r.master.disconnect(); } catch {}
    if (r.el) { r.el.pause(); r.el.srcObject = null; r.el = null; }
    if (cfg.mode === 'lock' && ctx.createMediaStreamDestination) {
      r.stream = r.stream || ctx.createMediaStreamDestination();
      r.master.connect(r.stream);
      const el = new Audio();
      el.setAttribute('playsinline', '');
      el.srcObject = r.stream.stream;
      r.el = el;
      el.play().catch(() => {
        /* Refused — no user gesture within reach. Straight to the
           speakers beats a page that says "playing" and is silent. */
        if (rig !== r || r.el !== el) return;
        r.el = null;
        try { r.master.disconnect(); } catch {}
        r.master.connect(ctx.destination);
      });
      mediaSession(true);
    } else {
      r.master.connect(ctx.destination);
      mediaSession(false);
    }
  };

  /* The fade-in, and the sleep timer's fade-out. The fade-out is drawn on
     the audio clock, so it lands on time even while a backgrounded tab's
     timers are being throttled; the timeout only tidies up afterwards. */
  const arm = () => {
    clearTimeout(endTimer); endTimer = null;
    if (!rig) return;
    const g = rig.master.gain, now = ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(1, now + FADE_IN);
    if (cfg.stopAfter > 0) {
      const secs = cfg.stopAfter * 60;
      g.setValueAtTime(1, now + secs - FADE_OUT);
      g.linearRampToValueAtTime(0, now + secs);
      endTimer = setTimeout(() => api.stop(), secs * 1000);
      emit({ endsAt: Date.now() + secs * 1000 });
    } else {
      emit({ endsAt: null });
    }
  };

  const api = {
    get: snapshot,
    subscribe(fn) { subs.add(fn); fn(snapshot()); return () => subs.delete(fn); },

    start() {
      if (rig) return;
      const c = ensureCtx();
      if (!c) return;
      audioSession(cfg.mode === 'lock' ? 'playback' : 'ambient');
      const master = c.createGain();
      master.gain.value = 0;
      const tone = c.createGain();
      tone.gain.value = toneGain(cfg.volume);
      const merger = c.createChannelMerger(2);
      const L = c.createOscillator(), R = c.createOscillator();
      L.type = R.type = 'sine';
      L.frequency.value = cfg.carrier;
      R.frequency.value = cfg.carrier + cfg.beat;
      /* Hard left, hard right. Not a StereoPanner: the whole effect
         depends on neither ear hearing any of the other's tone. */
      L.connect(merger, 0, 0);
      R.connect(merger, 0, 1);
      merger.connect(tone);
      /* Tone and bed meet in the duck before the master. A gain of its
         own, so ducking never fights the fade-in or the sleep timer, which
         both draw on the master. */
      const duck = c.createGain();
      duck.gain.value = ducked ? DUCK_LEVEL : 1;
      duck.connect(master);
      tone.connect(duck);
      const ng = c.createGain();
      ng.gain.value = noiseGain(cfg.noiseVol);
      ng.connect(duck);

      rig = { master, tone, duck, L, R, noiseGain: ng, noise: null, el: null, stream: null };
      L.start(); R.start();
      setNoise(rig, cfg.noise);
      route(rig);
      emit({ playing: true, suspended: false });
      arm();
      c.resume()
        .then(() => emit({ suspended: !!rig && c.state !== 'running' }))
        .catch(() => emit({ suspended: !!rig }));
    },

    stop() {
      const r = rig;
      if (!r) return;
      rig = null;
      clearTimeout(endTimer); endTimer = null;
      clearTimeout(bedTimer);
      const g = r.master.gain, now = ctx.currentTime;
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(0, now + 0.4);
      emit({ playing: false, suspended: false, endsAt: null });
      mediaSession(false);
      setTimeout(() => {
        [r.L, r.R, r.noise?.src].forEach(n => { try { n && n.stop(); } catch {} });
        try { r.master.disconnect(); } catch {}
        if (r.el) { r.el.pause(); r.el.srcObject = null; }
        /* Unless play was pressed again during the fade */
        if (!rig) { audioSession('auto'); ctx.suspend().catch(() => {}); }
      }, 450);
    },

    toggle() { rig ? api.stop() : api.start(); },

    /* Lower the beat under a voice, or bring it back. Remembered while
       stopped, so a beat started mid-video starts ducked. */
    duck(on) {
      on = !!on;
      if (on === ducked) return;
      ducked = on;
      if (rig) {
        const g = rig.duck.gain, now = ctx.currentTime;
        g.cancelScheduledValues(now);
        g.setValueAtTime(g.value, now);
        g.setTargetAtTime(on ? DUCK_LEVEL : 1, now, DUCK_TIME / 3);
      }
      emit({ ducked: on });
    },

    /* Play the current bed again from scratch — after a track's loop has
       been re-cut, say. */
    refreshBed() { if (rig) setNoise(rig, cfg.noise); },

    /* After the system paused us (iOS interruption, a frozen tab). */
    resume() {
      if (!rig) return;
      ctx.resume().catch(() => {});
      if (rig.el) rig.el.play().catch(() => {});
    },

    set(patch) {
      const prev = cfg;
      cfg = sanitiseBeats({ ...cfg, ...patch });
      BeatsStore.write(cfg);
      if (rig) {
        const t = ctx.currentTime, k = 0.05;
        rig.L.frequency.setTargetAtTime(cfg.carrier, t, k);
        rig.R.frequency.setTargetAtTime(cfg.carrier + cfg.beat, t, k);
        rig.tone.gain.setTargetAtTime(toneGain(cfg.volume), t, k);
        rig.noiseGain.gain.setTargetAtTime(noiseGain(cfg.noiseVol), t, k);
        if (cfg.noise !== prev.noise) queueBed(0);
        else if (cfg.carrier !== prev.carrier && bedSound(cfg.noise).tuned) queueBed(400);
        if (cfg.mode !== prev.mode) {
          audioSession(cfg.mode === 'lock' ? 'playback' : 'ambient');
          route(rig);
        } else if (cfg.mode === 'lock' && cfg.beat !== prev.beat) {
          mediaSession(true);   // keep the lock-screen title honest
        }
        if (cfg.stopAfter !== prev.stopAfter) arm();
      }
      emit();
    },

    /* Read-only view of the live graph, for the tests and for anyone
       debugging "is it actually playing?" from the console. */
    inspect() {
      return {
        ctxState: ctx ? ctx.state : null,
        playing: !!rig,
        left:  rig ? rig.L.frequency.value : null,
        right: rig ? rig.R.frequency.value : null,
        noise: rig ? (rig.noise ? 'on' : 'off') : null,
        music: !rig?.noise?.music ? null
          : rig.noise.el ? { kind: 'stream', playing: !rig.noise.el.paused, time: rig.noise.el.currentTime }
          : { kind: 'loop', playing: ctx.state === 'running', length: rig.noise.music.length },
        bed:   rig?.noise ? rig.noise.key : null,
        ducked,
        duckGain: rig ? rig.duck.gain.value : null,
        output: rig ? (rig.el ? 'media-element' : 'speakers') : null,
      };
    },

    /* Coming back from the background: a sleep timer that should have
       fired while timers were frozen has fired, and a context the browser
       suspended behind our back is asked to carry on. */
    wake() {
      if (!rig) return;
      if (status.endsAt && Date.now() >= status.endsAt) return api.stop();
      if (ctx.state !== 'running') api.resume();
    },
  };

  document.addEventListener('visibilitychange', () => api.wake());
  window.addEventListener('pageshow', () => api.wake());
  window.addEventListener('focus', () => api.wake());
  return api;
})();

function useBeats() {
  const [s, setS] = useState(Beats.get);
  useEffect(() => Beats.subscribe(setS), []);
  return s;
}

function App() {
  const [state, setState] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [syncStatus, setSyncStatus] = useState('idle'); /* idle | saving | synced | offline | unauth | local */
  const [setupOpen, setSetupOpen]   = useState(false);
  const [theme, setTheme] = useState(() => { try { return localStorage.getItem(THEME_KEY) || 'cafe'; } catch { return 'cafe'; } });
  const [background, setBackground] = useState(() => BackgroundPref.get());

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    const themeColors = { cafe: '#16100c', night: '#0a0a0b', cyberpunk: '#05000f', ghibli: '#060b08' };
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeColors[theme] || '#0a0a0b');
    try { localStorage.setItem(THEME_KEY, theme); } catch {}
  }, [theme]);

  useEffect(() => { applyBackground(background); }, [background]);
  const changeBg = pref => { BackgroundPref.set(pref); setBackground(pref); };

  const [glass, setGlass] = useState(readGlass);
  useEffect(() => {
    document.documentElement.style.setProperty('--glass-level', glass / 100);
    try { localStorage.setItem(GLASS_KEY, String(glass)); } catch {}
  }, [glass]);

  /* Respect ?view= param from manifest shortcuts */
  const urlView = new URLSearchParams(location.search).get('view');
  const startView = VALID_VIEWS.includes(urlView) ? normaliseView(urlView) : null;

  /* Merge helper so we never lose new SEED keys when DB shape evolves */
  const hydrate = (data) => {
    let merged = {
      ...SEED(), ...data,
      ui:          { ...SEED().ui,       ...(data?.ui       || {}),
                     /* deep-merge so a new goalsReminder sub-field (e.g. the
                        evening reminder) gets its default even for a device
                        whose saved state predates it */
                     goalsReminder: { ...SEED().ui.goalsReminder, ...(data?.ui?.goalsReminder || {}) },
                     fastReminder:  { ...FAST_REMINDER_DEFAULTS,  ...(data?.ui?.fastReminder  || {}) },
                   },
      pomodoro:    { ...SEED().pomodoro, ...(data?.pomodoro || {}) },
      admin:       { ...SEED().admin,    ...(data?.admin    || {}),
                     pillars: { ...(data?.admin?.pillars || {}) },
                     quads:   { ...(data?.admin?.quads   || {}) },
                     fastingRules: { ...(data?.admin?.fastingRules || {}) },
                     hijriOffset:  clampHijriOffset(data?.admin?.hijriOffset),
                     fastingDays:  retireSeededFastingDays(data?.admin),
                     fastingDaysCleared: true,
                   },
      pomodoroLogs: data?.pomodoroLogs || [],
      goals: data?.goals || [],
      savedVideos: data?.savedVideos || [],
      musicTracks: data?.musicTracks || [],
      workoutLogs: data?.workoutLogs || [],
      people: (data?.people || []).map(p => ({ aliases: [], weight: 3, ...p })),
      lists: (data?.lists || SEED().lists).map(l => ({ keywords: [], ...l })),
      habits: (data?.habits || SEED().habits).map(h => ({ reminder: null, icon: null, ...h })),
      /* Tasks filed before the full parser snapshot existed carry only
         aiQuadrant. Lift it into `ai` so corrections read uniformly. */
      tasks:  (data?.tasks  || []).map(t => ({
        reminder: null, ...t,
        ai: t.ai || (t.aiQuadrant ? { quadrant: t.aiQuadrant } : null),
      })),
      blocks: data?.blocks || SEED().blocks,
      /* Expire tombstones the same way the server does, so a device that
         never syncs doesn't accumulate them forever. */
      deleted: Object.fromEntries(
        Object.entries(data?.deleted || {}).filter(([, at]) => Date.now() - at < TOMBSTONE_TTL_MS)
      ),
      logsOff: data?.logsOff || {},
    };
    if (!merged.admin.fardMerged) {
      merged = mergePrayerHabitsIntoFard(merged);
      merged.admin = { ...merged.admin, fardMerged: true };
    }
    /* Once: the Qur'an habit's prayer-anchored slot comes off the agenda —
       asked for, to be replaced by blocks booked by hand and linked by name
       (see habitByTitle). Flagged so an anchor set again later stays. */
    if (!merged.admin.quranAnchorDropped) {
      merged.habits = merged.habits.map(h => (h.salahAnchor && habitNameKey(h.name).includes('quran'))
        ? { ...h, salahAnchor: null, modifiedAt: Date.now() } : h);
      merged.admin = { ...merged.admin, quranAnchorDropped: true };
    }
    merged = reconcileFardLogs(merged);
    /* Re-apply this device's own view/selectedDate — never trust whatever
       (if anything) came from SEED defaults or a remote/merged payload. */
    const localUi = UiLocal.read();
    if (localUi) {
      merged.ui = {
        ...merged.ui,
        view:         localUi.view         ?? merged.ui.view,
        selectedDate: localUi.selectedDate ?? merged.ui.selectedDate,
      };
    }
    if (startView) merged.ui = { ...merged.ui, view: startView };
    merged.ui.view = normaliseView(merged.ui.view);
    return merged;
  };

  /* If landing directly on the Today tab, never show a stale persisted date.
     Initial load only — see keepLocalUi for why a mid-session sync must not
     use this. */
  const landToday = (s) => s.ui.view === 'today' ? { ...s, ui: { ...s.ui, selectedDate: todayKey() } } : s;

  /* Apply a remote/merged payload without disturbing which tab or day this
     device is currently looking at. A sync round-trip fires ~800 ms after any
     edit — including the date arrows themselves — so forcing today's date here
     made stepping back to a previous day impossible. Reads the live state
     rather than UiLocal so it can't race the localStorage mirror effect. */
  const keepLocalUi = (prev, incoming) => prev
    ? { ...incoming, ui: { ...incoming.ui, view: prev.ui.view, selectedDate: prev.ui.selectedDate } }
    : incoming;

  /* Initial load */
  useEffect(() => { (async () => {
    const cache = Cache.read();
    /* Back-fill the SW's copy of the token on every launch — it needs it to
       re-register a rotated push subscription while the app is closed, and a
       device connected before this existed would otherwise never have one. */
    if (Sync.configured()) Sync.mirrorTokenToSW(Sync.getToken());

    if (!Sync.configured()) {
      const base = cache && cache.habits ? hydrate(cache) : SEED();
      const initial = startView ? { ...base, ui: { ...base.ui, view: startView } } : base;
      setState(landToday(initial));
      setSyncStatus('local');
      setLoaded(true);
      return;
    }

    try {
      const { data: remote } = await Sync.load();
      const remoteEmpty   = !remote?.habits || remote.habits.length === 0;
      const cacheHasData  = cache && cache.habits && cache.habits.length > 0;

      if (remoteEmpty && cacheHasData) {
        /* First-time sync: push local up so we don't lose it */
        const result = await Sync.save(cache);
        setState(landToday(hydrate(result?.data || cache)));
      } else if (remoteEmpty) {
        const seed = SEED();
        await Sync.save(seed);
        setState(landToday(seed));
      } else if (cacheHasData && Cache.isDirty()) {
        /* This device was closed holding edits the server never acknowledged
           (offline, or killed mid-save). Push them so they merge with what
           arrived meanwhile — taking the remote copy here would silently
           discard everything done since the last successful save. */
        const result = await Sync.save(cache);
        setState(landToday(hydrate(result?.data || cache)));
      } else {
        setState(landToday(hydrate(remote)));
      }
      Cache.setDirty(false);
      setSyncStatus('synced');
      lastPulledAt.current = Date.now();
    } catch (e) {
      if (e.message === 'UNAUTHORIZED') {
        Sync.setToken(null);
        setState(landToday(cache && cache.habits ? hydrate(cache) : SEED()));
        setSyncStatus('unauth');
        setSetupOpen(true);
      } else {
        setState(landToday(cache && cache.habits ? hydrate(cache) : SEED()));
        setSyncStatus('offline');
      }
    }
    setLoaded(true);
  })(); }, []);

  /* Fire milestone notifications (22 / 44 / 66 days) when logs change */
  useEffect(() => {
    if (!state) return;
    checkHabitMilestones(state);
  }, [state?.habits, state?.logs]);

  /* Schedule notifications whenever state is ready or changes */
  useEffect(() => {
    if (!state) return;
    scheduleNotifications(state);
    /* Reschedule when SW gains control (first install) */
    const onCtrl = () => scheduleNotifications(state);
    navigator.serviceWorker?.addEventListener('controllerchange', onCtrl);
    /* Reschedule whenever the page becomes visible (Android/iPad kill SWs in background) */
    const onVisible = () => { if (document.visibilityState === 'visible') scheduleNotifications(state); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      navigator.serviceWorker?.removeEventListener('controllerchange', onCtrl);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [state]);

  /* If the calendar day rolls over while the Today tab stays open, advance
     selectedDate on its own instead of showing yesterday indefinitely.
     Triggers on the rollover itself, not on "selectedDate isn't today" —
     otherwise it would drag the user back within 60 s of deliberately
     stepping to a previous day. Only advances someone who was sitting on
     the day that just ended. */
  const lastTodayRef = useRef(todayKey());
  useEffect(() => {
    const iv = setInterval(() => {
      const t = todayKey();
      const dayThatEnded = lastTodayRef.current;
      if (t === dayThatEnded) return;
      lastTodayRef.current = t;
      setState(s => {
        if (!s || s.ui.view !== 'today') return s;
        return s.ui.selectedDate === dayThatEnded ? { ...s, ui: { ...s.ui, selectedDate: t } } : s;
      });
    }, 60_000);
    return () => clearInterval(iv);
  }, []);

  /* Back to today on coming back to the app. An installed app on a phone
     is never really closed: it sits in the background for days, and opens
     on whatever day it was left showing — a stray tap on the week strip
     the night before, and the morning opens on tomorrow, with no "now"
     line, because now isn't on it. After a real absence (RETURN_TODAY_MS)
     the Today tab comes back to the real today, the way a calendar app
     does; a quick look away keeps the day you chose. */
  useEffect(() => {
    const RETURN_TODAY_MS = 15 * 60_000;
    let hiddenAt = document.visibilityState === 'hidden' ? Date.now() : null;
    const back = () => {
      const away = hiddenAt != null && Date.now() - hiddenAt >= RETURN_TODAY_MS;
      hiddenAt = null;
      if (!away) return;
      const t = todayKey();
      lastTodayRef.current = t;
      setState(s => (!s || s.ui.view !== 'today' || s.ui.selectedDate === t) ? s
        : { ...s, ui: { ...s.ui, selectedDate: t } });
    };
    const onVis = () => {
      if (document.visibilityState === 'hidden') hiddenAt = Date.now();
      else back();
    };
    const onHide = () => { hiddenAt = Date.now(); };
    const onShow = (e) => { if (e.persisted) back(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', onShow);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('pageshow', onShow);
    };
  }, []);

  /* Mirror the device-local view/selectedDate so hydrate() can re-apply them
     after any remote pull or merge — see UiLocal above. */
  useEffect(() => {
    if (!state) return;
    UiLocal.write(state.ui.view, state.ui.selectedDate);
  }, [state?.ui?.view, state?.ui?.selectedDate]);

  /* Play adhan when SW signals prayer time and page is open.
     The local SW timer and a live Web Push can both fire for the same salah
     event — de-dupe by tag so the tone doesn't play twice. */
  const lastAdhanRef = useRef({ tag: null, at: 0 });
  useEffect(() => {
    const onMsg = (e) => {
      if (e.data?.type !== 'PLAY_ADHAN') return;
      const tag = e.data.tag || null;
      const now = Date.now();
      const last = lastAdhanRef.current;
      if (tag && last.tag === tag && now - last.at < 5 * 60_000) return;
      lastAdhanRef.current = { tag, at: now };
      playAdhan();
    };
    navigator.serviceWorker?.addEventListener('message', onMsg);
    return () => navigator.serviceWorker?.removeEventListener('message', onMsg);
  }, []);

  /* ── Sync engine ──────────────────────────────────────────────────
     Every edit is written to localStorage synchronously and pushed to D1 on
     a short debounce. Two rules keep several devices honest:

       1. Nothing overwrites unsynced local work. While this device is dirty,
          a refresh pushes (and the server merges) instead of pulling — and
          a response that arrives after a newer local edit is discarded
          rather than applied over it.
       2. A failed push is retried with backoff and on reconnect, and the
          dirty flag outlives the tab, so edits made offline survive the app
          being closed instead of being replaced on next launch.
     ─────────────────────────────────────────────────────────────────── */
  const STALE_MS       = 60_000;
  const SAVE_DEBOUNCE  = 800;
  const MAX_BACKOFF_MS = 60_000;

  const skipFirst    = useRef(true);
  const saveTimer    = useRef(null);
  const retryTimer   = useRef(null);
  const retries      = useRef(0);
  const inFlight     = useRef(false);
  const lastPulledAt = useRef(0);
  const stateRef     = useRef(null);
  const revRef       = useRef(0);      /* bumped on every local edit */
  const fromRemote   = useRef(false);  /* next state change came from the server */
  const pushRef      = useRef(null);
  const pullRef      = useRef(null);
  useEffect(() => { stateRef.current = state; }, [state]);

  const scheduleRetry = () => {
    if (!Cache.isDirty()) return;
    const n = Math.min(retries.current + 1, 6);
    retries.current = n;
    clearTimeout(retryTimer.current);
    retryTimer.current = setTimeout(() => pushRef.current?.(), Math.min(MAX_BACKOFF_MS, 1000 * 2 ** n));
  };

  /* Flush local state to the server and adopt the merged result. */
  const pushNow = async () => {
    if (!Sync.configured() || !stateRef.current) return;
    if (inFlight.current) {           // let the in-flight request land first
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => pushRef.current?.(), 300);
      return;
    }
    clearTimeout(saveTimer.current);  saveTimer.current  = null;
    clearTimeout(retryTimer.current); retryTimer.current = null;

    const snapshot = stateRef.current;
    const rev = revRef.current;
    inFlight.current = true;
    setSyncStatus('saving');
    try {
      const result = await Sync.save(snapshot);
      retries.current = 0;
      /* If anything was edited while this was in flight, the response is
         already stale — applying it would undo the newer edit, and calling
         ourselves clean would strand it. The pending debounce re-pushes. */
      if (revRef.current !== rev) return;

      Cache.setDirty(false);
      lastPulledAt.current = Date.now();
      setSyncStatus('synced');
      /* The server merges in concurrent edits from other devices and returns
         the result, so adopting it is how this device converges. rev is
         unchanged, so snapshot is still what's on screen. */
      if (result?.data) {
        const merged = keepLocalUi(snapshot, hydrate(result.data));
        if (JSON.stringify(merged) !== JSON.stringify(snapshot)) {
          fromRemote.current = true;
          setState(merged);
        }
      }
    } catch (e) {
      if (e.message === 'UNAUTHORIZED') { Sync.setToken(null); setSyncStatus('unauth'); setSetupOpen(true); }
      else if (e.message === 'TOO_LARGE') { setSyncStatus('toobig'); }
      else { setSyncStatus('offline'); scheduleRetry(); }
    } finally {
      inFlight.current = false;
    }
  };

  /* Take the server's copy. Defers to a push whenever this device is dirty. */
  const pull = async () => {
    if (!Sync.configured() || inFlight.current) return;
    if (Cache.isDirty()) return pushRef.current?.();
    try {
      const res = await Sync.load();
      lastPulledAt.current = Date.now();
      setSyncStatus('synced');
      if (res.notModified || !res.data || res.data.error) return;
      /* A payload with no habits key at all is a blank row — never written,
         or wiped server-side. Adopting it would clear this device, so push
         what we have instead. (An intentionally empty list is `[]`, which
         does get adopted.) */
      if (!res.data.habits) return pushRef.current?.();
      /* Not dirty and nothing in flight, so state can't be racing us. */
      const prev = stateRef.current;
      const merged = keepLocalUi(prev, hydrate(res.data));
      if (JSON.stringify(merged) !== JSON.stringify(prev)) {
        fromRemote.current = true;
        setState(merged);
      }
    } catch (e) {
      if (e.message === 'UNAUTHORIZED') { Sync.setToken(null); setSyncStatus('unauth'); setSetupOpen(true); }
      else setSyncStatus('offline');
    }
  };

  useEffect(() => { pushRef.current = pushNow; pullRef.current = pull; });

  /* Persist on change: localStorage immediately, API debounced */
  const lastSyncable = useRef(null);
  useEffect(() => {
    if (!state) return;
    const syncable = JSON.stringify(Sync.body(state));
    const unchanged = syncable === lastSyncable.current;
    lastSyncable.current = syncable;

    if (skipFirst.current) { skipFirst.current = false; return; }
    Cache.write(state);
    /* A change we just adopted from the server needs caching but not sending
       straight back — and must not mark this device dirty. */
    if (fromRemote.current) { fromRemote.current = false; return; }
    if (!Sync.configured()) return;
    /* Switching tab or stepping the date changes only per-device UI state,
       which never leaves this device — don't spend a write on it. */
    if (unchanged) return;
    revRef.current++;
    Cache.setDirty(true);
    setSyncStatus('saving');
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => pushRef.current?.(), SAVE_DEBOUNCE);
  }, [state]);

  /* Refresh on wake, on reconnect, and on a slow poll while visible, so
     another device's changes show up without a manual refresh. The poll is
     answered with a 304 whenever nothing changed. */
  useEffect(() => {
    if (!Sync.configured()) return;
    const wake = () => {
      if (Cache.isDirty()) { pushRef.current?.(); return; }
      if (Date.now() - lastPulledAt.current >= STALE_MS) pullRef.current?.();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') wake();
      else if (Cache.isDirty()) pushRef.current?.(); // getting backgrounded — flush now
    };
    const onPageShow = (e) => { if (e.persisted) wake(); };
    const onOnline   = () => { retries.current = 0; wake(); };
    const poll = setInterval(() => {
      if (document.visibilityState === 'visible') wake();
    }, STALE_MS);

    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
    return () => {
      clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  /* Above the loading gate on purpose: hooks cannot be conditional, and
     more to the point a session that ended while the app was shut needs
     settling on the way in, not once someone visits the Focus tab. */
  const pomo = usePomodoro(state, setState);

  /* Your music's store follows the synced list of tracks, and writes back
     through setState so its changes sync like any other edit. */
  useEffect(() => {
    if (state) MusicStore.attach(state.musicTracks || [], state.deleted || {}, setState);
  }, [state?.musicTracks, state?.deleted]);

  if (!loaded || !state) {
    return <div className="min-h-screen flex items-center justify-center text-bone-400 font-display italic">Loading the command deck…</div>;
  }

  const setView = (v) => setState(s => {
    const view = normaliseView(v);
    return { ...s, ui: { ...s.ui, view, selectedDate: view === 'today' ? todayKey() : s.ui.selectedDate } };
  });
  const setDate = (k)    => setState(s => ({ ...s, ui: { ...s.ui, selectedDate: k }}));

  const connectWithToken = async (token) => {
    Sync.setToken(token);
    Sync.etag = null;
    setSyncStatus('saving');
    try {
      const { data: remote } = await Sync.load();
      const remoteEmpty = !remote?.habits || remote.habits.length === 0;
      if (remoteEmpty) { await Sync.save(state); }
      else { setState(landToday(hydrate(remote))); }
      Cache.setDirty(false);
      setSyncStatus('synced');
      setSetupOpen(false);
      lastPulledAt.current = Date.now();
    } catch (e) {
      if (e.message === 'UNAUTHORIZED') {
        Sync.setToken(null);
        setSyncStatus('unauth');
        alert('That token was rejected. Check the SYNC_TOKEN environment variable in your Cloudflare Pages settings (case-sensitive, no whitespace).');
      } else {
        setSyncStatus('offline');
        alert('Could not reach the sync endpoint: ' + e.message + '\\nMake sure /api/state is deployed and D1 is bound as "DB".');
      }
    }
  };

  const disconnect = () => {
    if (!confirm('Stop syncing on this device? Local data stays put.')) return;
    Sync.setToken(null);
    Sync.etag = null;
    /* Nothing left to flush to — a stale dirty flag would make the next
       connect push this device's copy over whatever is there. */
    Cache.setDirty(false);
    setSyncStatus('local');
  };

  /* Manual refresh — same rules as the automatic one: send unsynced work
     first, otherwise take the server's copy. Deliberately goes through the
     engine so it can't drift from it. */
  const syncNow = () => {
    if (!Sync.configured()) return;
    retries.current = 0;
    return Cache.isDirty() ? pushRef.current?.() : pullRef.current?.();
  };

  const cafeOn = theme === 'cafe';
  const hero = cafeOn ? CAFE_HEROES[state.ui.view] : null;
  const app = (
    <div className="min-h-screen">
      <Header state={state} setState={setState} setView={setView} setDate={setDate}
        syncStatus={syncStatus} onConfigureSync={()=>setSetupOpen(true)} onSyncNow={syncNow} pomo={pomo} />
      <main className="max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8 pb-24">
        {hero && (
          <CafeHero eyebrow={<GreetingEyebrow state={state} setState={setState}/>}
            title={hero.title} actions={<AmbienceButton/>}/>
        )}
        {state.ui.view === 'today'  && <TodayView state={state} setState={setState} pomo={pomo} setView={setView} />}
        {state.ui.view === 'habits' && <HabitsView state={state} setState={setState} />}
        {(state.ui.view === 'tasks' || state.ui.view === 'matrix') && (
          <TaskModeSwitch mode={state.ui.view} setView={setView}/>
        )}
        {state.ui.view === 'tasks'  && <TasksView state={state} setState={setState} />}
        {state.ui.view === 'matrix' && <MatrixView state={state} setState={setState} />}
        {state.ui.view === 'admin'  && <AdminView state={state} setState={setState} hydrate={hydrate}
            theme={theme} setTheme={setTheme} background={background} changeBg={changeBg}
            glass={glass} setGlass={setGlass}
            syncStatus={syncStatus} onConfigureSync={()=>setSetupOpen(true)} onDisconnect={disconnect}/>}
        {state.ui.view === 'focus'  && <PomodoroView state={state} setState={setState} pomo={pomo}/>}
        {state.ui.view === 'beats'  && <BeatsView/>}
        {state.ui.view === 'goals'  && <GoalsView state={state} setState={setState}/>}
        {state.ui.view === 'shorts' && <ShortsView state={state} setState={setState} onExit={() => setView('today')}/>}
      </main>
      {state.ui.view !== 'shorts' && (
        <QuickCaptureFab state={state} setState={setState}
          raised={!cafeOn && background?.source === 'unsplash' && !!background?.attribution?.name}/>
      )}
      {setupOpen && <TokenSetupModal current={Sync.getToken()} onClose={()=>setSetupOpen(false)} onSubmit={connectWithToken}/>}
      <UpdateBanner/>
      {!cafeOn && background?.source === 'unsplash' && background?.attribution && <UnsplashCredit attribution={background.attribution}/>}
    </div>
  );
  /* The café paints its scene behind the whole app; every other theme
     keeps the background photo, if one is set. */
  return cafeOn ? <CafeFrame section={state.ui.view}>{app}</CafeFrame> : app;
}

/* ------------------------------------------------------------------
   QUICK CAPTURE  ─ the + button, on every screen
   ------------------------------------------------------------------
   Today has no capture box of its own; this is how a task goes in, one
   tap from anywhere: a sheet with the same capture box (smart filing included)
   and the date/list picker. It stays open after Add, for filing several
   in a row, and counts what went in. It opens at the TOP of the screen:
   the iOS keyboard comes up over the bottom half, and covered a bottom
   sheet entirely.

   The keyboard: iOS raises it only for a focus made inside the tap
   itself, and the sheet's input doesn't exist until after the tap. So
   the tap focuses an invisible stand-in input first, which brings the
   keyboard up, and the sheet's input takes the focus over once it
   mounts — the keyboard stays.
------------------------------------------------------------------- */
function QuickCaptureFab({ state, setState, raised }) {
  const [open, setOpen] = useState(false);
  const [added, setAdded] = useState([]);
  const proxy = useRef(null);
  const onToday = state.ui.view === 'today';
  const openSheet = () => { proxy.current?.focus(); setAdded([]); setOpen(true); };
  return (
    <>
      <input ref={proxy} aria-hidden="true" tabIndex={-1}
        style={{ position: 'fixed', top: 0, left: 0, width: 1, height: 1, opacity: 0, fontSize: 16, pointerEvents: 'none' }}/>
      {!open && (
        <button onClick={openSheet} aria-label="Add a task" data-testid="quick-capture-fab"
          className="btn-primary fixed z-40 rounded-full flex items-center justify-center shadow-lg"
          style={{ width: 56, height: 56, padding: 0, right: 'calc(16px + env(safe-area-inset-right, 0px))',
                   bottom: `calc(${raised ? 52 : 20}px + env(safe-area-inset-bottom, 0px))` }}>
          <I.plus className="w-6 h-6"/>
        </button>
      )}
      {open && (
        <Modal title="New task" top onClose={() => setOpen(false)}>
          <div data-testid="quick-capture-sheet">
            <QuickAddTask state={state} setState={setState} showPicker autoFocus
              defaultDate={onToday ? state.ui.selectedDate : ''}
              onAdded={(t) => setAdded(a => [...a, t])}/>
            {added.length > 0 && (
              <div className="text-xs text-bone-400" data-testid="quick-capture-added">
                <span className="font-mono tracking-wider">ADDED · {added.length}</span>
                <span className="ml-2 text-bone-300">{added[added.length - 1]}</span>
              </div>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}

/* ------------------------------------------------------------------
   UPDATE BANNER  ─ "A new version is ready · Reload"
   ------------------------------------------------------------------
   Shown once a new deploy has taken over in the background (see boot.js).
   Never reloads by itself — you pick the moment. The Focus timer survives
   a reload (it is a deadline, not a countdown); Beats stop and need
   pressing again.
------------------------------------------------------------------- */
function UpdateBanner() {
  const [ready, setReady] = useState(() => !!window._cdUpdateReady);
  useEffect(() => {
    const on = () => setReady(true);
    window.addEventListener('cd-update-ready', on);
    return () => window.removeEventListener('cd-update-ready', on);
  }, []);
  if (!ready) return null;
  return (
    <div className="glass-sheet update-banner" role="status" data-testid="update-banner">
      <span className="flex-1 min-w-0">A new version of Command Deck is ready.</span>
      <button type="button" className="btn-primary text-xs !py-1.5 !px-3.5"
        onClick={() => window.location.replace(`/?refresh=${Date.now()}`)}>Reload</button>
      <button type="button" className="icon-btn sm" aria-label="Later" onClick={() => setReady(false)}>
        <I.x className="w-3.5 h-3.5"/>
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------
   INSTALL BANNER  ─ Android install prompt (Chrome + Firefox)
------------------------------------------------------------------- */
function InstallBanner() {
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
  const isAndroid = /Android/i.test(navigator.userAgent);
  const isFirefox = /Firefox/i.test(navigator.userAgent);

  const [dismissed, setDismissed] = useState(() => localStorage.getItem('cdInstallDismissed') === '1');
  const [prompt, setPrompt] = useState(window._installPrompt || null);

  useEffect(() => {
    const onReady = () => setPrompt(window._installPrompt);
    const onDone  = () => setPrompt(null);
    window.addEventListener('installpromptready', onReady);
    window.addEventListener('appinstalled_done', onDone);
    return () => {
      window.removeEventListener('installpromptready', onReady);
      window.removeEventListener('appinstalled_done', onDone);
    };
  }, []);

  if (isStandalone || dismissed || !isAndroid) return null;

  const dismiss = () => {
    localStorage.setItem('cdInstallDismissed', '1');
    setDismissed(true);
  };

  const install = async () => {
    prompt.prompt();
    const { outcome } = await prompt.userChoice;
    if (outcome === 'accepted') dismiss();
  };

  const menuHint = isFirefox ? 'Tap ⋮ → Install' : 'Tap ⋮ → Add to Home Screen';

  return (
    <div className="border-t border-ink-700 px-4 sm:px-6 lg:px-8 py-2 flex items-center justify-between gap-3 bg-ink-900/60">
      <div className="flex items-center gap-2.5 min-w-0">
        <img src="/command-deck-icon.svg" alt="" className="w-7 h-7 rounded-lg flex-shrink-0"/>
        <div className="min-w-0">
          <div className="text-xs font-semibold text-bone-100 leading-tight">Add to Home Screen</div>
          <div className="text-[10px] text-bone-400 font-mono tracking-wide">
            {prompt ? 'Install Command Deck for offline access' : menuHint}
          </div>
        </div>
      </div>
      <div className="flex items-center gap-2 flex-shrink-0">
        <button onClick={dismiss}
          className="text-[10px] font-mono tracking-wider text-bone-400 hover:text-bone-100 px-2 py-1">
          NOT NOW
        </button>
        {prompt && (
          <button onClick={install}
            className="btn-primary text-xs font-bold tracking-wide !py-1.5 !px-4">
            INSTALL
          </button>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------
   HEADER  ─ date, view tabs, quick add
------------------------------------------------------------------- */
/* Proof the timer is still going while you are on another tab. Its own
   component so the once-a-second repaint stays here and doesn't drag
   the whole header — streak, habits and all — around with it. */
function TimerPill({ pomo, onClick, active }) {
  const { session, cfg } = pomo;
  const { secsLeft } = useCountdown(session, cfg);
  if (!session.running || active) return null;
  const phase = PHASES[session.phase];
  return (
    <button onClick={onClick} data-testid="timer-pill" title={`${phase.label} — ${fmtClock(secsLeft)} left`}
      className="btn flex items-center gap-1.5 px-3 h-8 rounded-full border font-mono text-xs tracking-wider shrink-0"
      style={{ borderColor: `${phase.color}55`, background: `${phase.color}18`, color: phase.color }}>
      <span className="w-1.5 h-1.5 rounded-full animate-pulse" style={{ background: phase.color }}/>
      {fmtClock(secsLeft)}
      <span className="hidden md:inline opacity-70">{targetLabel(session.target) || phase.label}</span>
    </button>
  );
}

/* Proof the beats are still playing under whatever tab you are on, and a
   way to stop them from there without going back to Beats. `compact` is
   the phone row, where every pixel the pill takes comes out of the
   section picker beside it. */
function BeatsPill({ onOpen, active, compact }) {
  const { playing, cfg } = useBeats();
  if (!playing || active) return null;
  const band = beatBand(cfg.beat);
  return (
    <span data-testid="beats-pill"
      className="flex items-center h-8 rounded-full border font-mono text-xs tracking-wider shrink-0 overflow-hidden"
      style={{ borderColor: `${band.color}55`, background: `${band.color}18`, color: band.color }}>
      <button onClick={onOpen} title={`${band.name} binaural beat playing — open Beats`}
        className="flex items-center gap-1.5 pl-3 pr-1.5 h-full">
        <I.headphones className="w-3.5 h-3.5"/>{!compact && fmtHz(cfg.beat)}
        {!compact && <span className="hidden md:inline opacity-70">{band.name}</span>}
      </button>
      <button onClick={() => Beats.stop()} aria-label="Stop binaural beats" title="Stop"
        className="h-full pl-1 pr-2.5 opacity-70 hover:opacity-100">
        <I.x className="w-3 h-3"/>
      </button>
    </span>
  );
}

/* A day counts towards the streak at 74% of scheduled habits done, not
   100% — with a lot of habits on the same day, one slip shouldn't wipe out
   the whole day's effort. */
const STREAK_THRESHOLD = 0.74;

/* Tiered grace, shared by the day streak and every habit's own streak.
   A miss is forgiven while the run has allowance left: 1 grace at s≥1,
   2 at s≥3, 3 at s≥6 — floor(s/3)+1 — so a longer run earns more slack.
   A forgiven miss neither adds to the run nor breaks it; a miss with
   nothing left resets it, graces and all. There's nothing to click —
   it's applied as the run is counted, and GraceBadge shows what it did.
   `days` is chronological, each { k, out } with out 'hit' | 'miss' |
   'skip' (nothing scheduled, or a day not over yet). */
const graceAllowance = (s) => s >= 1 ? Math.floor(s / 3) + 1 : 0;

/* Holiday mode — admin.holidays: [{ start, end }] as date keys, end null
   while the holiday is still on. Every streak is paused across one: a
   missed day (or a habit's missed session) inside it is 'skip', not
   'miss', so it neither breaks a run nor spends a grace. A day you did
   hit still counts — paused, not frozen. Lives in admin so it syncs
   whole-value like the other low-edit settings. */
const holidayOn = (state, k) => (state.admin?.holidays || []).some(h => h.start <= k && (!h.end || k <= h.end));
const openHoliday = (state) => (state.admin?.holidays || []).find(h => !h.end) || null;

/* In-distress mode — for when a lot is going on: burnout, illness, a hard
   week. admin.distress: [{ start, end }] exactly like holidays. While it's
   on, only your essentials (admin.essentials, a list of habit ids) are
   asked of you: they are what Today, the Habits page, the day's % and the
   streaks count, and the only habits that remind you. The rest are
   resting — still there to tick if you manage one, but a missed one is
   'skip', not 'miss', so nothing breaks. Until you pick your own,
   essentials are suggested from the names below: prayer, adhkar, Qur'an,
   a walk, a journal, a workout — the few things that keep you standing. */
const ESSENTIAL_HINTS = [/fard|salah|salat|prayer/, /adhkar|azkar|dhikr/, /quran/, /walk/, /journal|reflect/,
  /callisthenic|calisthenic|kettlebell|workout|gym|lift|strength/];
const distressOn = (state, k) => (state.admin?.distress || []).some(h => h.start <= k && (!h.end || k <= h.end));
const openDistress = (state) => (state.admin?.distress || []).find(h => !h.end) || null;
const suggestedEssentials = (habits) =>
  sortHabits(habits || []).filter(h => ESSENTIAL_HINTS.some(re => re.test(habitNameKey(h.name)))).map(h => h.id);
const essentialIds = (state) => new Set(Array.isArray(state.admin?.essentials)
  ? state.admin.essentials : suggestedEssentials(state.habits));
/* Is this habit resting on day k? Only ever on a distress day. */
const habitResting = (state, h, k) => distressOn(state, k) && !essentialIds(state).has(h.id);
/* The habits asked of you on day k: scheduled that weekday, and not resting. */
const habitsDueOn = (state, k, dow = parseKey(k).getDay()) => {
  const day = (state.habits || []).filter(h => (h.days || []).includes(dow));
  if (!distressOn(state, k)) return day;
  const ess = essentialIds(state);
  return day.filter(h => ess.has(h.id));
};
/* The agenda in distress is a clean slate: everything you'd normally have
   on it comes off — blocks, habit slots, prayer-anchored habits, booked
   tasks — and what you add while it's on is marked mode: 'distress' and
   shows only during distress, never on an ordinary day. Your normal
   agenda is untouched underneath and returns when you end it. Prayer
   times aren't blocks and stay. */
const offAgenda = (state, b, k) =>
  distressOn(state, k) ? b?.mode !== 'distress' : b?.mode === 'distress';
const DISTRESS_DEPS = (state) => [state.admin?.distress, state.admin?.essentials];
function graceRun(days) {
  let streak = 0, forgiven = [];
  for (const { k, out } of days) {
    if (out === 'hit') streak++;
    else if (out !== 'miss') continue;
    else if (forgiven.length < graceAllowance(streak)) forgiven.push(k);
    else { streak = 0; forgiven = []; }
  }
  return { streak, forgiven, allowance: graceAllowance(streak) };
}

/* Graces used out of the run's allowance, with the forgiven days and the
   next tier in the tooltip. `always` shows it at 0 used too — the header
   wants that; a habit row only speaks up once a grace has been spent. */
function GraceBadge({ run, always, className = '' }) {
  const used = run.forgiven.length;
  if (!run.streak || (!used && !always)) return null;
  const fmt = (k) => parseKey(k).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const title = [
    used ? `Forgiven: ${run.forgiven.map(fmt).join(', ')}.` : 'No misses forgiven in this run.',
    `${run.streak} days earns ${run.allowance} grace${run.allowance === 1 ? '' : 's'}; the next comes at ${run.allowance * 3}.`,
  ].join(' ');
  return (
    <span data-testid="streak-grace" title={title} aria-label={`${used} of ${run.allowance} graces used. ${title}`}
      className={`font-mono flex items-center gap-0.5 ${used ? 'text-strategy' : 'text-bone-400'} ${className}`}>
      <I.shield className="w-3 h-3"/>{used}/{run.allowance}
    </span>
  );
}

function Header({ state, setState, setView, setDate, syncStatus, onConfigureSync, onSyncNow, pomo }) {
  const today = new Date();
  const sel = parseKey(state.ui.selectedDate || todayKey());
  const dayName = DAY_NAMES[sel.getDay()];
  /* The selected day in the Hijri calendar, and whether it is a fast —
     Ramadan, a white day, Ashura, Arafah, or a weekday chosen by hand.
     `forbidden` is the other half of knowing the Islamic date: the two
     Eids and the days of Tashriq are days you must NOT fast, and they
     say so here rather than quietly showing nothing. */
  const fast = fastingInfo(state.ui.selectedDate || todayKey(), state);

  /* compute a "today's pillar completion" summary */
  const dayKey = state.ui.selectedDate;
  const dayHabits = habitsDueOn(state, dayKey, sel.getDay());
  const log = state.logs[dayKey] || {};
  const pct = dayHabits.length ? Math.round(dayHabits.filter(h => log[h.id]).length / dayHabits.length * 100) : 0;

  /* current streak — consecutive days back from selected where enough habits
     were done. The bar is STREAK_THRESHOLD, not 100%: with a lot of habits
     scheduled on the same day, missing one shouldn't erase the whole day's
     effort. Per-habit streaks (habitStreak) count one habit at a time,
     where "done" has no percentage to miss; both forgive misses through
     graceRun.
     Walked forwards in time, so the allowance comes from the streak built
     *before* a miss — walking backwards sized it from the days after it,
     and a long streak with two recent misses collapsed to 1. Today (and
     anything later) isn't over yet, so falling short there is pending, not
     a miss; a day with nothing scheduled is neutral. */
  const run = useMemo(() => {
    const selKey = fmtKey(sel), today = todayKey();
    const logged = Object.keys(state.logs).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k) && k <= selKey).sort();
    if (!logged.length) return graceRun([]);
    const earliest = addDays(sel, -366);
    let cursor = parseKey(logged[0]);
    if (cursor < earliest) cursor = earliest;
    const days = [];
    for (; fmtKey(cursor) <= selKey; cursor = addDays(cursor, 1)) {
      const k = fmtKey(cursor);
      const h = habitsDueOn(state, k, cursor.getDay());
      const l = state.logs[k] || {};
      const hit = h.length && h.filter(x => l[x.id]).length / h.length >= STREAK_THRESHOLD;
      days.push({ k, out: hit ? 'hit' : (!h.length || k >= today || holidayOn(state, k)) ? 'skip' : 'miss' });
    }
    return graceRun(days);
  }, [state.logs, state.habits, state.ui.selectedDate, state.admin?.holidays, state.admin?.distress, state.admin?.essentials]);
  const holidayToday = holidayOn(state, todayKey());
  const distressToday = !holidayToday && distressOn(state, todayKey());
  const streak = run.streak;

  /* Publish the header's real height so anything else that wants to
     stick below it lands in the right place. Measured rather than
     assumed: this bar is two rows on a phone, one plus an install
     banner on Android, and grows when the sync badge wraps. */
  const hdrRef = useRef(null);
  useEffect(() => {
    const el = hdrRef.current;
    if (!el) return;
    const publish = () => document.documentElement.style.setProperty('--header-h', `${el.offsetHeight}px`);
    publish();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* Slide the nav's lens under the current tab. Measured from the real
     button rather than computed from an index, since the tabs are
     content-width and the selected one is semibold, which is wider. The
     nav is display:none on a phone, so its first real size arrives via
     the observer, not the layout effect. */
  const navRef = useRef(null);
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const place = () => {
      const on = nav.querySelector('button[aria-pressed="true"]');
      if (!on || !on.offsetWidth) return;
      nav.style.setProperty('--lens-x', `${on.offsetLeft}px`);
      nav.style.setProperty('--lens-w', `${on.offsetWidth}px`);
      /* Between a phone and a wide laptop the tabs outgrow the bar, so it
         scrolls inside itself rather than pushing the page sideways — and
         the current tab is kept in view. scrollLeft, not scrollIntoView,
         so nothing outside the strip ever moves. */
      const l = on.offsetLeft, r = l + on.offsetWidth;
      if (l < nav.scrollLeft) nav.scrollLeft = l - 8;
      else if (r > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = r - nav.clientWidth + 8;
      if (!nav.hasAttribute('data-ready')) requestAnimationFrame(() => nav.setAttribute('data-ready', ''));
    };
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(place);
    ro.observe(nav);
    return () => ro.disconnect();
  }, [state.ui.view]);

  /* Tasks and the Matrix are one tab: two ways of looking at the same
     list, switched at the top of the page (TaskModeSwitch). */
  const navView = state.ui.view === 'matrix' ? 'tasks' : state.ui.view;
  const tabs = [
    { id:'today',  label:'Today',    icon:I.clock },
    { id:'habits', label:'Habits',   icon:I.flame },
    { id:'tasks',  label:'Tasks',    icon:I.list  },
    { id:'admin',  label:'Admin',    icon:I.sliders },
    { id:'focus',  label:'Focus',    icon:I.timer  },
    { id:'beats',  label:'Beats',    icon:I.headphones },
    { id:'goals',  label:'Goals',    icon:I.target },
    { id:'shorts', label:'Motivation', icon:I.play },
  ];

  return (
    <header ref={hdrRef} className="glass-bar sticky top-0 z-30"
      style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}>
      <div className="max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between gap-4 py-4">
          <div className="flex items-center gap-3 min-w-0">
            <img src="command-deck-icon.svg" alt="Command Deck" className="w-9 h-9 rounded-xl" />
            <div className="min-w-0">
              <div className="font-display text-xl sm:text-2xl leading-none truncate">
                <span className="text-bone-100">Command Deck</span>
                <span className="text-bone-400 italic font-normal"> · {dayName}</span>
              </div>
              <div className="text-xs text-bone-400 font-mono tracking-wider mt-1.5 flex items-center gap-2 flex-wrap">
                <span>{sel.getDate()} {MONTHS[sel.getMonth()]} {sel.getFullYear()}</span>
                {fast.hijri && (
                  <span data-testid="hijri-date" title={fmtHijri(fast.hijri)} className="text-deen/80">
                    {fmtHijriShort(fast.hijri)}
                  </span>
                )}
                {fast.fasting && (
                  <span data-testid="fasting-badge" title={`Fasting — ${fast.reasons.join(' · ')}`}
                    className="px-1.5 py-0.5 rounded-md bg-deen/15 text-deen border border-deen/30">
                    FASTING · {fast.reasons[0]}
                  </span>
                )}
                {fast.forbidden && (
                  <span data-testid="no-fasting-badge" title={`Fasting is not allowed on ${fast.forbidden}`}
                    className="px-1.5 py-0.5 rounded-md bg-ink-800 text-bone-300 border border-ink-700">
                    {fast.forbidden}
                  </span>
                )}
                {sameDay(sel, today) && <span className="px-1.5 py-0.5 rounded-md bg-strategy/15 text-strategy border border-strategy/30">TODAY</span>}
              </div>
            </div>
          </div>

          <div className="hidden sm:flex items-center gap-3">
            {pomo && <TimerPill pomo={pomo} active={state.ui.view === 'focus'} onClick={()=>setView('focus')}/>}
            <BeatsPill active={state.ui.view === 'beats'} onOpen={()=>setView('beats')}/>
            <SyncBadge status={syncStatus} onClick={onConfigureSync}/>
            {syncStatus !== 'local' && (
              <button onClick={onSyncNow} title="Sync now" aria-label="Sync now"
                className={`icon-btn ${syncStatus === 'saving' ? 'animate-spin pointer-events-none' : ''}`}>
                <I.refresh className="w-4 h-4"/>
              </button>
            )}
            <div className="h-10 w-px bg-ink-700"/>
            <div className="text-right">
              <div className="text-[10px] text-bone-400 font-mono tracking-widest">DAY STREAK</div>
              <div className="font-display text-2xl text-strategy flex items-center gap-1.5 leading-none mt-1 justify-end">
                <I.flame className="w-5 h-5"/> {streak}
              </div>
              {holidayToday
                ? <div data-testid="holiday-on" className="font-mono text-[9px] text-strategy flex items-center gap-0.5 justify-end mt-1"><I.moon className="w-3 h-3"/>PAUSED · HOLIDAY</div>
                : distressToday
                ? <div data-testid="distress-on" className="font-mono text-[9px] text-deen flex items-center gap-0.5 justify-end mt-1"><I.shield className="w-3 h-3"/>ESSENTIALS ONLY</div>
                : <GraceBadge run={run} always className="text-[9px] justify-end mt-1"/>}
            </div>
            <div className="h-10 w-px bg-ink-700"/>
            <div className="text-right">
              <div className="text-[10px] text-bone-400 font-mono tracking-widest">{dayName.toUpperCase()} COMPLETION</div>
              <div className="font-display text-2xl text-bone-100 leading-none mt-1">{pct}<span className="text-base text-bone-400">%</span></div>
            </div>
          </div>
        </div>

        {/* Tabs + date picker */}
        <div className="flex items-center gap-2 pb-3">
          <div className="flex-1 min-w-0">
            {/* Mobile: dropdown select */}
            <select value={navView} onChange={e => setView(e.target.value)} aria-label="Section"
              className="sel-glass sm:hidden w-full border border-transparent rounded-full px-4 py-2.5 text-sm text-bone-100 font-mono tracking-wider appearance-none cursor-pointer">
              {tabs.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
            {/* sm+: one recessed track with the current section as a lens of
                glass sliding along it, rather than seven separate buttons —
                a segmented control reads as "pick one of these". The lens is
                a span, not a button: the tabs are found by their text. */}
            <nav ref={navRef} className="glass-nav hidden sm:inline-flex items-center gap-1 p-1 rounded-full max-w-full overflow-x-auto no-scrollbar">
              <span className="lens" aria-hidden="true"/>
              {tabs.map(t => {
                const Icon = t.icon;
                const active = navView === t.id;
                return (
                  <button key={t.id} onClick={()=>setView(t.id)} aria-pressed={active}
                    className={`btn relative px-3.5 py-1.5 rounded-full flex items-center gap-2 text-sm whitespace-nowrap ${active ? 'text-bone-100 font-semibold' : 'text-bone-300'}`}>
                    <Icon className="w-4 h-4"/>{t.label}
                  </button>
                );
              })}
            </nav>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="sm:hidden flex items-center gap-1">
              {pomo && <TimerPill pomo={pomo} active={state.ui.view === 'focus'} onClick={()=>setView('focus')}/>}
              <SyncBadge status={syncStatus} onClick={onConfigureSync}/>
              {syncStatus !== 'local' && (
                <button onClick={onSyncNow} title="Sync now" aria-label="Sync now"
                  className={`icon-btn sm ${syncStatus === 'saving' ? 'animate-spin pointer-events-none' : ''}`}>
                  <I.refresh className="w-3.5 h-3.5"/>
                </button>
              )}
            </span>
            {/* Prev · Today · Next as one capsule cluster: the two arrows
                are round targets and TODAY is the pill between them. */}
            <button onClick={()=>setDate(fmtKey(addDays(sel,-1)))} aria-label="Previous day"
              className="icon-btn">‹</button>
            <button onClick={()=>setDate(todayKey())}
              className="btn px-3.5 h-[34px] rounded-full bg-fill text-xs font-mono tracking-wider text-bone-300 hover:text-bone-100">TODAY</button>
            <button onClick={()=>setDate(fmtKey(addDays(sel,1)))} aria-label="Next day"
              className="icon-btn">›</button>
          </div>
        </div>

        {/* Mobile stats strip — hidden on sm+ where the header row already shows these */}
        <div className="sm:hidden flex items-center gap-4 pb-3">
          <div className="flex items-center gap-1.5">
            <I.flame className="w-4 h-4 text-strategy"/>
            <span className="font-display text-xl text-strategy leading-none">{streak}</span>
            <span className="font-mono text-[10px] tracking-widest text-bone-400 uppercase">streak</span>
            {holidayToday
              ? <span className="font-mono text-[10px] text-strategy flex items-center gap-0.5 ml-1"><I.moon className="w-3 h-3"/>PAUSED</span>
              : distressToday
              ? <span data-testid="distress-on-m" className="font-mono text-[10px] text-deen flex items-center gap-0.5 ml-1"><I.shield className="w-3 h-3"/>ESSENTIALS</span>
              : <GraceBadge run={run} always className="text-[10px] ml-1"/>}
          </div>
          <div className="w-px h-5 bg-ink-700"/>
          <div className="flex items-center gap-1.5">
            <span className="font-display text-xl text-bone-100 leading-none">{pct}<span className="text-sm text-bone-400">%</span></span>
            <span className="font-mono text-[10px] tracking-widest text-bone-400 uppercase">{dayName} done</span>
          </div>
          {/* Here rather than in the row above, which is already full on a
              phone — a pill there comes straight out of the section picker. */}
          <span className="ml-auto"><BeatsPill compact active={state.ui.view === 'beats'} onOpen={()=>setView('beats')}/></span>
        </div>
      </div>
      <InstallBanner />
    </header>
  );
}

/* ------------------------------------------------------------------
   TODAY VIEW  ─ Structured-style calendar + tasks + habits
   ------------------------------------------------------------------
   The calendar zooms: one day (the original timeline), one week, or one
   month. All three read the same blocks and the same logs off the same
   selected date — the scope only decides how much of the calendar is
   drawn around it, so stepping out to the week and tapping a day lands
   you exactly where the day view would have been.

   Week and month go full width and push tasks and habits below them;
   seven columns squeezed into half a screen is not a week you can read.
------------------------------------------------------------------- */

/* ------------------------------------------------------------------
   CAFÉ TODAY  ─ Folio's top row: stat cards · the "Up next" chalkboard
   · the focus timer. Only while the café is on; the calendar, tasks and
   habits carry on below it exactly as before.
------------------------------------------------------------------- */
const fmtFocus = (mins) => mins >= 60 ? `${Math.floor(mins / 60)}h${mins % 60 ? ` ${mins % 60}m` : ''}` : `${mins}m`;
const CAFE_PLAY  = <svg viewBox="0 0 24 24" width="1.05em" height="1.05em" fill="currentColor" stroke="currentColor" strokeWidth="2.6" strokeLinejoin="round" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>;
const CAFE_PAUSE = <svg viewBox="0 0 24 24" width="1.05em" height="1.05em" fill="currentColor" aria-hidden="true"><rect x="6" y="4.5" width="4" height="15" rx="1.6"/><rect x="14" y="4.5" width="4" height="15" rx="1.6"/></svg>;

/* What's left today, in one card: the next few things on the calendar,
   then the tasks — overdue, then today's. It replaced both the café's
   chalkboard and Today's separate Tasks column; tasks are added with the
   + button. */
function UpNext({ state, setState, setView, dKey, tasks, overdue }) {
  const sel = parseKey(dKey), dow = sel.getDay();
  const isToday = dKey === todayKey();
  const now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes();
  /* What is still to come today — a block that has finished is history. */
  const blocks = isToday
    ? resolveBlocks(state).filter(b => blockOnDay(b, dKey, dow) && !offAgenda(state, b, dKey) && b.end > nowMin && !b.done)
        .sort((a, b) => a.start - b.start).slice(0, 3)
    : [];
  const label = 'text-[10px] font-mono tracking-widest mb-1.5';
  return (
    <section className="card p-4 sm:p-5" data-testid="up-next">
      <div className="flex items-baseline justify-between gap-2 mb-3">
        <h2 className="font-display text-xl sm:text-2xl text-bone-100 leading-tight">
          {isToday ? 'Up next' : `${DAY_NAMES[dow]} ${sel.getDate()} ${MONTHS[sel.getMonth()]}`}
        </h2>
        <button type="button" onClick={() => setView('tasks')} className="btn text-xs text-bone-400 hover:text-bone-100 shrink-0">All tasks →</button>
      </div>
      {blocks.length > 0 && (
        <div className="mb-4 space-y-1.5" data-testid="up-next-blocks">
          {blocks.map(b => (
            <div key={`${b.id}-${b.start}`} className="flex items-center gap-2.5 text-sm">
              <span className="w-2 h-2 rounded-full shrink-0" style={{ background: pillarByIdFromState(b.pillar, state)?.color || '#d4a373' }}/>
              <span className="flex-1 min-w-0 truncate text-bone-100">{b.title}</span>
              <span className={`shrink-0 text-xs font-mono ${b.start <= nowMin ? 'text-deen' : 'text-bone-400'}`}>
                {b.start <= nowMin ? 'Now' : toHM(b.start)}
              </span>
            </div>
          ))}
        </div>
      )}
      {overdue.length > 0 && (
        <div className="mb-3">
          <div className={`${label} text-combat`}>OVERDUE · {overdue.length}</div>
          {overdue.map(t => <TaskRow key={t.id} t={t} state={state} setState={setState} compact dayKey={dKey}/>)}
        </div>
      )}
      <div className={`${label} text-bone-400`}>{isToday ? 'TODAY' : 'THIS DAY'} · {tasks.length}</div>
      {tasks.length === 0
        ? <div className="text-sm text-bone-400 italic py-1">Inbox zero. Add the next move.</div>
        : tasks.map(t => <TaskRow key={t.id} t={t} state={state} setState={setState} dayKey={dKey}/>)}
    </section>
  );
}

/* The Pomodoro, as one row on Today. Drives the same engine as the Focus
   tab — starting it here is starting it there. */
function FocusStrip({ state, pomo, setView }) {
  const { session, cfg, start, pause } = pomo;
  const { secsLeft } = useCountdown(session, cfg);
  const phase = PHASES[session.phase];
  const today = todayKey();
  const focused = (state.pomodoroLogs || []).filter(l => l.date === today).reduce((a, l) => a + (Number(l.mins) || 0), 0);
  return (
    <div className="card h-full px-4 py-3 lg:p-5 flex items-center gap-3 flex-wrap lg:flex-col lg:flex-nowrap lg:items-stretch lg:justify-between" data-testid="cafe-timer">
      <div className="flex items-center gap-3 min-w-[9rem] flex-1 lg:flex-none">
      <I.timer className="w-4 h-4 text-strategy shrink-0"/>
      <div className="min-w-0 flex-1">
        <div className="font-display text-[16px] font-semibold text-bone-100 leading-tight whitespace-nowrap">Focus timer</div>
        <div className="text-xs text-bone-400 truncate">
          {targetLabel(session.target) || (focused ? `${fmtFocus(focused)} focused today` : 'No focus time yet today')}
        </div>
      </div>
      </div>
      {/* Big in the tall card beside Up next; one line on a phone. */}
      <span className="font-mono text-2xl lg:text-6xl lg:text-center lg:py-3 font-semibold leading-none text-bone-100 shrink-0">{fmtClock(secsLeft)}</span>
      {/* A line of their own on a phone, where they don't fit beside the clock. */}
      <div className="flex gap-2 w-full sm:w-auto lg:w-full lg:justify-center">
        <button type="button" onClick={session.running ? pause : start}
          className="btn-primary text-sm flex items-center justify-center gap-2 flex-1 sm:flex-none">
          {session.running ? <>{CAFE_PAUSE} Pause</> : <>{CAFE_PLAY} Start {Math.round(effectiveMins(cfg, session))}m {phase.id === 'work' ? 'focus' : 'break'}</>}
        </button>
        <button type="button" onClick={() => setView('focus')} className="btn-ghost text-sm">Open</button>
      </div>
    </div>
  );
}

function TodayView({ state, setState, pomo, setView }) {
  const sel = parseKey(state.ui.selectedDate);
  const dow = sel.getDay();
  const dKey = state.ui.selectedDate;

  const [scope, setScopeState] = useState(readTodayScope);
  const setScope = (s) => { setScopeState(s); writeTodayScope(s); };
  const setDate  = (k) => setState(s => ({ ...s, ui: { ...s.ui, selectedDate: k } }));
  /* Tapping a day anywhere in the week or month grid means "show me this
     day" — select it AND zoom in, rather than leaving you to find the
     scope switch yourself. */
  /* Tapping a day in the week or month grid opens the agenda, not the
     hour grid — "show me this day" means what is on it, and the agenda
     answers that in a screen where the grid needs scrolling. */
  const openDay  = (k) => { setDate(k); setScope('agenda'); };

  const habitsToday = sortHabits(habitsDueOn(state, dKey, dow));
  /* In distress: what's scheduled but resting, out of the way but reachable. */
  const restingToday = distressOn(state, dKey)
    ? sortHabits(state.habits).filter(h => h.days.includes(dow) && habitResting(state, h, dKey)) : [];
  const log = state.logs[dKey] || {};
  /* A tick stores when it happened and an un-tick is recorded in logsOff,
     rather than a tick being bare presence in logs — see toggleHabitLog.
     Values stay truthy either way, so every read site is just
     `log[habitId]` as before. */
  const toggleHabit = (id) => setState(s => toggleHabitLog(s, dKey, id));

  /* Tasks due today or undated and not done — plus anything booked into
     this day's calendar, whatever it is due. Having decided to do it
     today, you should not have to go and find it in another list; and an
     overdue task you have booked in belongs under today rather than
     appearing twice. */
  const bookedToday = useMemo(
    () => new Set((state.blocks || []).filter(b => b?.taskId && b.date === dKey).map(b => b.taskId)),
    [state.blocks, dKey]);
  const tasksToday = state.tasks.filter(t => !t.done && (!t.due || t.due === dKey || bookedToday.has(t.id)));
  const overdue    = state.tasks.filter(t => !t.done && t.due && t.due < dKey && !bookedToday.has(t.id));

  const wide = scope === 'week' || scope === 'month';

  return (
    <div className="pt-6 fadeUp space-y-4">
      <div className="grid gap-4 lg:grid-cols-3">
        <div className={pomo ? 'lg:col-span-2' : 'lg:col-span-3'}>
          <UpNext state={state} setState={setState} setView={setView} dKey={dKey} tasks={tasksToday} overdue={overdue}/>
        </div>
        {pomo && <FocusStrip state={state} pomo={pomo} setView={setView}/>}
      </div>
      {/* Calendar — day, week or month */}
      <section className="pt-2">
        <div className="flex items-start justify-between gap-3 flex-wrap mb-3">
          <SectionHeading title="Schedule" className=""/>
          <div className="flex items-center gap-2 flex-wrap">
            {scope === 'week' && (
              <PeriodNav label={weekLabel(sel)}
                onPrev={()=>setDate(fmtKey(addDays(sel, -7)))}
                onNext={()=>setDate(fmtKey(addDays(sel,  7)))}
                onToday={()=>setDate(todayKey())}/>
            )}
            {scope === 'month' && (
              <PeriodNav label={monthLabel(sel)}
                onPrev={()=>setDate(fmtKey(addMonths(sel, -1)))}
                onNext={()=>setDate(fmtKey(addMonths(sel,  1)))}
                onToday={()=>setDate(todayKey())}/>
            )}
            <ScopeSwitch scope={scope} setScope={setScope}/>
          </div>
        </div>
        {holidayOn(state, dKey) && (
          <div data-testid="holiday-banner" className="card-soft p-3 mb-3 flex items-center gap-2 text-sm text-bone-300">
            <I.moon className="w-4 h-4 text-strategy shrink-0"/>
            <span className="flex-1">On holiday — streaks are paused. Tick anything you do; nothing missed counts against you.</span>
            {openHoliday(state) && dKey === todayKey() && (
              <button onClick={() => setState(endHoliday)}
                className="btn shrink-0 px-2.5 py-1 rounded-lg text-xs font-mono border border-ink-700 hover:bg-ink-800">END</button>
            )}
          </div>
        )}
        {distressOn(state, dKey) && <DistressBanner state={state} setState={setState} dKey={dKey} resting={restingToday.length}/>}
        {/* The week is always in reach on the one-day scopes — on week
            and month the grid itself already is the date picker. */}
        {!wide && <WeekStrip state={state} sel={sel} setDate={setDate}/>}
        {scope === 'agenda' && <>
          <HabitChips habits={habitsToday} log={log} toggle={toggleHabit} state={state} dow={dow}
            onOpenRoutine={setView ? (id) => { habitToOpen = id; setView('habits'); } : null}/>
          <AgendaTimeline state={state} setState={setState} dow={dow} dKey={dKey} sel={sel}/>
        </>}
        {scope === 'day'   && <Timeline state={state} setState={setState} dow={dow} dKey={dKey} sel={sel}/>}
        {scope === 'week'  && <WeekCalendar state={state} setState={setState} sel={sel} setDate={setDate} onOpenDay={openDay}/>}
        {scope === 'month' && <MonthCalendar state={state} sel={sel} onOpenDay={openDay}/>}
      </section>


    </div>
  );
}

function SectionHeading({ kicker, title, sub, className = 'mb-3' }) {
  return (
    <div className={`section-heading ${className}`}>
      <h2 className="font-display text-xl sm:text-2xl text-bone-100 leading-tight">{title}</h2>
      {sub && <div className="text-xs text-bone-400 mt-0.5">{sub}</div>}
    </div>
  );
}

/* The Tasks tab: the list, or the same tasks sorted into the Eisenhower
   matrix. Each keeps its own view id (so ?view=matrix and a synced view
   still land in the right place); the nav shows them as one. */
function TaskModeSwitch({ mode, setView }) {
  return (
    <div className="pt-5 -mb-2 flex">
      <div role="group" aria-label="Tasks view" data-testid="task-mode-switch" className="seg">
        {[['tasks', 'List'], ['matrix', 'Matrix']].map(([id, label]) => (
          <button key={id} onClick={()=>setView(id)} data-testid={`task-mode-${id}`} aria-pressed={mode === id}
            className="font-mono tracking-wider uppercase text-[11px]">
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

/* Day / Week / Month. */
function ScopeSwitch({ scope, setScope }) {
  return (
    <div role="group" aria-label="Calendar scope" data-testid="scope-switch" className="seg">
      {TODAY_SCOPES.map(s => (
        <button key={s} onClick={()=>setScope(s)} data-testid={`scope-${s}`} aria-pressed={scope === s}
          className="font-mono tracking-wider uppercase text-[11px]">
          {s}
        </button>
      ))}
    </div>
  );
}

/* Step a whole period at a time. The header's own arrows move one day,
   which is the wrong unit once you are looking at a month. */
function PeriodNav({ label, onPrev, onNext, onToday }) {
  return (
    <div className="flex items-center gap-1.5">
      <button onClick={onPrev} aria-label="Previous period" data-testid="period-prev"
        className="btn w-7 h-7 rounded-lg border border-ink-700 hover:bg-ink-800 flex items-center justify-center text-bone-300">‹</button>
      <div data-testid="period-label" className="font-mono text-[11px] tracking-wider text-bone-300 px-1 whitespace-nowrap">{label}</div>
      <button onClick={onNext} aria-label="Next period" data-testid="period-next"
        className="btn w-7 h-7 rounded-lg border border-ink-700 hover:bg-ink-800 flex items-center justify-center text-bone-300">›</button>
      <button onClick={onToday} data-testid="period-today"
        className="btn px-2 h-7 rounded-lg border border-ink-700 hover:bg-ink-800 text-[10px] font-mono tracking-wider text-bone-300">TODAY</button>
    </div>
  );
}

function EmptyHint({ text }) {
  return <div className="card-soft p-4 text-sm text-bone-400 italic text-center">{text}</div>;
}

/* ------------------------------------------------------------------
   WEEK STRIP  ─ the seven days, always in reach
   ------------------------------------------------------------------
   The header's ‹ › arrows move a day at a time and tell you nothing
   about the days either side. This is the whole week at a glance, with
   how much of each day's habits got done under the date, so "which day
   did I drop it" is answerable without visiting seven days.
------------------------------------------------------------------- */
function WeekStrip({ state, sel, setDate }) {
  const days = useMemo(() => weekDays(sel), [fmtKey(startOfWeek(sel))]);
  const now = new Date();

  return (
    <div className="card-soft p-1.5 mb-3 flex" data-testid="week-strip">
      {days.map(d => {
        const k = fmtKey(d);
        const isSel   = sameDay(d, sel);
        const isToday = sameDay(d, now);
        const hs  = habitsDueOn(state, k, d.getDay());   // essentials only on a distress day
        const log = state.logs[k] || {};
        const pct = hs.length ? hs.filter(h => log[h.id]).length / hs.length : null;
        return (
          <button key={k} onClick={() => setDate(k)}
            data-testid="week-strip-day" data-date={k} aria-current={isSel ? 'date' : undefined}
            aria-label={`${DAY_NAMES[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`}
            className="btn flex-1 min-w-0 flex flex-col items-center gap-1 py-1.5 rounded-lg hover:bg-ink-800/50">
            <span className="font-mono text-[9px] tracking-widest text-bone-400">{DAY_SHORT[d.getDay()].toUpperCase()}</span>
            <span className={`w-8 h-8 rounded-full flex items-center justify-center font-display text-base leading-none
              ${isSel ? 'bg-strategy text-ink-950 font-semibold' : isToday ? 'text-strategy' : 'text-bone-100'}`}>
              {d.getDate()}
            </span>
            <span className="h-1 w-6 rounded-full bg-ink-700 overflow-hidden"
              title={pct == null ? 'No habits scheduled' : `${Math.round(pct*100)}% of habits done`}>
              {pct != null && <span className="block h-full rounded-full" style={{ width: `${pct*100}%`, background: '#10b981' }}/>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------
   HABIT CHIPS  ─ the day's habits as one tappable row
   ------------------------------------------------------------------
   Today's one place to tick a habit; the Habits tab has the detail
   (streaks, routines). Deliberately the same write (`toggle`) as the
   Habits tab and the timeline block, so a habit ticked here is ticked
   everywhere.
------------------------------------------------------------------- */
function HabitChips({ habits, log, toggle, state, dow, onOpenRoutine }) {
  if (!habits.length) return null;
  const sorted = [...habits].sort((a, b) => (log[a.id] ? 1 : 0) - (log[b.id] ? 1 : 0));
  return (
    <div className="flex gap-2 overflow-x-auto no-scrollbar pb-1 mb-3" data-testid="habit-chips">
      {sorted.map(h => {
        const p  = pillarByIdFromState(h.pillar, state);
        const on = !!log[h.id];
        /* A habit with a routine today opens it on the Habits tab: its
           steps are the thing to tick, and the last of them ticks it. */
        const routine = onOpenRoutine && routinesOn(h, dow).length > 0;
        return (
          <button key={h.id} onClick={() => routine ? onOpenRoutine(h.id) : toggle(h.id)}
            data-testid="habit-chip" aria-pressed={on} data-routine={routine ? '1' : undefined}
            aria-label={routine ? `Open ${h.name} routine` : `${on ? 'Untick' : 'Tick'} ${h.name}`}
            className="btn shrink-0 flex flex-col items-center gap-1.5" style={{ width: 72 }}>
            <span className="relative w-12 h-12 rounded-full flex items-center justify-center border-2 transition-all"
              style={on
                ? { background: p.color, borderColor: p.color }
                : { background: `${p.color}14`, borderColor: `${p.color}55` }}>
              {on
                ? <I.check className="w-5 h-5" style={{ color: '#0a0a0b' }}/>
                : h.icon
                  ? <span className="text-xl leading-none">{h.icon}</span>
                  : <I.flame className="w-5 h-5" style={{ color: p.color }}/>}
              {routine && !on && (
                <span aria-hidden="true" className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full flex items-center justify-center border"
                  style={{ background: 'var(--s12)', borderColor: `${p.color}88`, color: p.color }}>
                  <I.list className="w-3 h-3"/>
                </span>
              )}
            </span>
            {/* Two lines, then ellipsis — "Sunnah Rawatib" should not
                become "Sunnah…" for want of one more line. */}
            <span className={`text-[10px] leading-tight text-center ${on ? 'text-bone-100' : 'text-bone-400'}`}
              style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
              {h.name}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------
   AGENDA  ─ the day as a list
   ------------------------------------------------------------------
   Same blocks, same salah, same ticks as the hour grid below — this is
   a second drawing of one day's data, not a second copy of it. What it
   changes is that empty time stops taking up room: the gaps between
   things are stated ("3h 5m free") rather than scrolled through, which
   is what makes a whole day fit on a phone screen.
------------------------------------------------------------------- */
const agendaGlyph = (b) => b.isSalah ? null : (b.habitId || b.linkHabitId) ? I.flame : b.taskId ? I.list : I.clock;

function AgendaTimeline({ state, setState, dow, dKey, sel }) {
  const blocks = useMemo(
    () => resolveBlocks(state).filter(b => blockOnDay(b, dKey, dow) && !offAgenda(state, b, dKey)),
    [state.blocks, state.habits, state.tasks, dKey, dow, ...DISTRESS_DEPS(state)]);
  const log = state.logs[dKey] || {};

  const salah = useDaySalah(state, setState, dKey);
  const salahBlocks = salah.salahBlocks;
  const anchorBlocks = useMemo(() => habitAnchorBlocksFrom(state.habits, salah.timings, salah.offsets).filter(a => !offAgenda(state, a, dKey)),
    [state.habits, salah.timings, salah.offsets, dKey, ...DISTRESS_DEPS(state)]);

  const toggleRow = (b) => {
    const hid = b.habitId || b.linkHabitId;
    if (hid && routinePending(state, dKey, hid)) return openHabitRoutine(setState, hid);
    setState(s => toggleBlockDone(s, dKey, b));
  };

  const [nowMin, setNowMin] = useState(() => { const n = new Date(); return n.getHours()*60 + n.getMinutes(); });
  useEffect(() => {
    const t = setInterval(() => { const n = new Date(); setNowMin(n.getHours()*60 + n.getMinutes()); }, 30000);
    return () => clearInterval(t);
  }, []);

  const isToday = sameDay(sel, new Date());
  const rows = useMemo(
    () => agendaRows([...blocks, ...salahBlocks, ...dropLinkedAnchors(anchorBlocks, blocks)], isToday ? nowMin : null),
    [blocks, salahBlocks, anchorBlocks, isToday, nowMin]);

  const [editing, setEditing] = useState(null);
  const [adding,  setAdding]  = useState(null);

  /* Land on the current moment, same as the hour grid does — see
     scrollToNow for why the overflow is also an inline style. */
  const scrollerRef = useRef(null);
  const nowRef = useRef(null);
  useLayoutEffect(() => {
    const el = scrollerRef.current, marker = nowRef.current;
    if (!el || !marker) return;
    el.scrollTop = Math.max(0, marker.offsetTop - el.clientHeight * NOW_SCROLL_FRACTION);
  }, [dKey]);


  return (
    <div className="card overflow-hidden" data-testid="agenda">
      <SalahStrip salah={salah}/>
      {/* On a wide screen the day's list has the room for a panel beside
          it: what's on now, what's next, how much of the day is free. */}
      <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_320px]">
      <div ref={scrollerRef} className="scrollbar min-w-0" style={{ maxHeight: '72vh', overflowY: 'auto' }}>
        {/* Emptiness is about whether anything is BOOKED, not whether
            there are rows — on today there is always at least the now
            marker, and a day showing only a red line is not a day that
            has told you anything. */}
        {!rows.some(r => r.kind === 'block') ? (
          <div className="p-6 text-center">
            <div className="text-sm text-bone-400 italic">
              {distressOn(state, dKey) ? 'A clean slate. Add only your essentials, only when you need them.' : 'Nothing blocked in for this day.'}
            </div>
            <button onClick={()=>setAdding({ start: 9*60, end: 10*60 })} data-testid="agenda-add-empty"
              className="btn mt-3 px-3 py-2 rounded-lg border border-ink-700 text-bone-300 text-sm hover:bg-ink-800">
              {distressOn(state, dKey) ? 'Add an essential' : 'Block out some time'}
            </button>
          </div>
        ) : (
          <div className="p-3">
            {rows.map((r, i) => {
              const last = i === rows.length - 1;

              if (r.kind === 'now') return (
                <div key={r.id} ref={nowRef} data-testid="agenda-now" className="flex items-center gap-3 py-1">
                  <div className="w-10 shrink-0 text-right font-mono text-[10px] font-semibold" style={{ color: '#ef4444' }}>
                    {toHM(r.start)}
                  </div>
                  <div className="w-11 flex justify-center shrink-0">
                    <span className="w-2.5 h-2.5 rounded-full" style={{ background: '#ef4444', boxShadow: '0 0 0 4px rgba(239,68,68,.18)' }}/>
                  </div>
                  <div className="flex-1 h-px" style={{ background: 'linear-gradient(90deg, #ef4444, rgba(239,68,68,0))' }}/>
                </div>
              );

              if (r.kind === 'gap') return (
                <div key={r.id} data-testid="agenda-gap" className="flex items-stretch gap-3">
                  <div className="w-10 shrink-0"/>
                  <div className="w-11 flex justify-center shrink-0">
                    <span className="w-px" style={{ borderLeft: '1px dashed #2a2a31' }}/>
                  </div>
                  <div className="flex-1 min-w-0 py-2 flex items-center gap-1.5 font-mono text-[11px] text-bone-400">
                    <I.clock className="w-3.5 h-3.5 shrink-0"/>
                    {durLabel(r.end - r.start)} free
                  </div>
                </div>
              );

              const b = r.block;
              const p = b.isSalah ? { color: '#10b981', name: 'Salah' } : blockAccent(b, state);
              const Glyph = agendaGlyph(b);
              const emoji = (b.habitId || b.linkHabitId) ? habitIcon(state, b.habitId || b.linkHabitId) : null;
              const isDone = blockDone(b, log);
              /* Every row ticks. A prayer, a task, a habit and a plain
                 block are all just "a thing on the day" once you are
                 stood in front of them — see toggleBlockDone. */
              const inset = Math.min(r.depth || 0, 2) * 16;
              const dur = b.end > b.start ? b.end - b.start : (1440 - b.start) + b.end;
              const hasChildren = r.inside > 0;
              // Skip 'now'/'gap' rows — they must not break the last-child test
              let nextBlockRow = null;
              for (let k = i + 1; k < rows.length; k++) {
                if (rows[k].kind === 'block') { nextBlockRow = rows[k]; break; }
              }
              const isLastInGroup = r.depth > 0 && (!nextBlockRow || nextBlockRow.depth < r.depth);

              // When this is the last nested child, build the ancestor parent's duration bar
              let parentBar = null;
              if (isLastInGroup) {
                for (let j = i - 1; j >= 0; j--) {
                  if (rows[j].kind === 'block' && (rows[j].depth || 0) < r.depth) {
                    const pb = rows[j].block;
                    const pDur = pb.end > pb.start ? pb.end - pb.start : (1440 - pb.start) + pb.end;
                    const pP = pb.isSalah ? { color: '#10b981' } : blockAccent(pb, state);
                    const pDone = blockDone(pb, log);
                    const pInset = Math.min(rows[j].depth || 0, 2) * 16;
                    parentBar = (
                      <div key={`dur-${rows[j].id}`} className="flex gap-3 pb-2"
                        style={rows[j].depth ? { marginLeft: pInset, paddingLeft: 8 } : undefined}>
                        <div className="w-10 shrink-0"/>
                        <div className="w-11 shrink-0"/>
                        <div className="flex-1 min-w-0 pt-1 flex items-center gap-2">
                          <div className="h-1 rounded-full shrink-0" style={{ width: Math.max(8, Math.min(200, pDur * 56 / 60)), background: pDone ? `${pP.color}33` : `${pP.color}66` }}/>
                          <span className="text-[9px] font-mono uppercase tracking-wider truncate" style={{ color: `${pP.color}99` }}>{pb.title}</span>
                        </div>
                      </div>
                    );
                    break;
                  }
                }
              }

              return (
                <React.Fragment key={r.id}>
                <div data-testid="agenda-row" data-done={isDone ? '1' : undefined}
                  data-block={b.id} data-depth={r.depth || 0} className="flex items-stretch gap-3"
                  style={r.depth ? { marginLeft: inset, paddingLeft: 8, borderLeft: '1px solid #2a2a31' } : undefined}>
                  <div className="w-10 shrink-0 text-right font-mono text-[10px] text-bone-400 pt-3.5">{toHM(b.start)}</div>

                  {/* Bubble, and the line joining it to whatever is next */}
                  <div className="w-11 shrink-0 flex flex-col items-center">
                    <span className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0"
                      style={{ background: isDone ? `${p.color}33` : p.color }}>
                      {emoji
                        ? <span className="text-xl leading-none">{emoji}</span>
                        : Glyph
                          ? <Glyph className="w-5 h-5" style={{ color: isDone ? p.color : '#0a0a0b' }}/>
                          : <span className="text-lg leading-none" style={{ color: isDone ? p.color : '#0a0a0b' }}>☽</span>}
                    </span>
                    {!last && <span className="flex-1 w-px my-1" style={{ background: '#2a2a31' }}/>}
                  </div>

                  <button onClick={()=>{ if (!b.isSalah) setEditing(b); }}
                    disabled={b.isSalah}
                    className={`flex-1 min-w-0 text-left pb-3 pt-2.5 ${b.isSalah ? 'cursor-default' : ''}`}>
                    <div className="font-mono text-[10px] text-bone-400 flex items-center gap-1.5 flex-wrap">
                      <span>{toHM(b.start)}–{toHM(b.end)}</span>
                      <span className="text-bone-400/70">({durLabel(b.end > b.start ? b.end - b.start : (1440 - b.start) + b.end)})</span>
                      {b.habitId && <I.refresh className="w-3 h-3 shrink-0" title="Repeats"/>}
                      {/* What this block has swallowed. Worth saying on
                          the row itself: an eight-hour block reads as
                          eight clear hours otherwise, when three of the
                          things in it are already spoken for. */}
                      {r.inside > 0 && (
                        <span data-testid="agenda-inside" className="px-1.5 py-px rounded border shrink-0"
                          style={{ color: p.color, borderColor: `${p.color}55` }}>
                          {r.inside} inside
                        </span>
                      )}
                    </div>
                    <div className={`text-[15px] font-semibold leading-snug truncate ${isDone ? 'text-bone-400 line-through' : 'text-bone-100'}`}>
                      {b.title}
                    </div>
                    <div className="text-[10px] font-mono tracking-wider uppercase mt-0.5" style={{ color: p.color }}>
                      {b.isSalah ? b.subtitle : b.habitId ? `${p.name} · habit` : b.linkHabitId ? <span data-testid="agenda-linked">{p.name} · linked habit</span> : b.taskId ? `${p.name} · task` : p.name}
                    </div>
                    {/* Duration bar — only for blocks with no nested children */}
                    {!hasChildren && (
                      <div className="mt-1.5 h-1 rounded-full" style={{ width: Math.max(8, Math.min(200, dur * 56 / 60)), background: isDone ? `${p.color}33` : `${p.color}66` }}/>
                    )}
                  </button>

                  <button onClick={()=>toggleRow(b)} data-testid="agenda-tick"
                    aria-label={`${isDone ? 'Untick' : 'Tick'} ${b.title}`}
                    className="btn shrink-0 self-start pt-3.5 pr-1">
                    <span className="w-6 h-6 rounded-full border-2 flex items-center justify-center transition-all"
                      style={isDone
                        ? { background: p.color, borderColor: p.color }
                        : { borderColor: '#2a2a31' }}>
                      {isDone && <I.check className="w-3.5 h-3.5" style={{ color: '#0a0a0b' }}/>}
                    </span>
                  </button>
                </div>
                {parentBar}
                </React.Fragment>
              );
            })}

            <div className="flex gap-3 pt-1">
              <div className="w-10 shrink-0"/>
              <button onClick={()=>setAdding({ start: 9*60, end: 10*60 })} data-testid="agenda-add"
                className="btn flex-1 flex items-center gap-2 px-2 py-2 rounded-lg border border-dashed border-ink-600 text-bone-400 hover:bg-ink-800/50 text-sm">
                <I.plus className="w-4 h-4"/> {distressOn(state, dKey) ? 'Add an essential' : 'Block out some time'}
              </button>
            </div>
          </div>
        )}
      </div>
      <DayPanel rows={rows} isToday={isToday} nowMin={nowMin} log={log} state={state} sel={sel}/>
      </div>

      {(editing || adding) && (
        <BlockModal
          block={editing} adding={adding} state={state}
          onClose={()=>{ setEditing(null); setAdding(null); }}
          onSave={(b)=>{ setState(s => upsertBlock(s, b)); setEditing(null); setAdding(null); }}
          onDelete={(id)=>{ setState(s => removeBlock(s, id)); setEditing(null); }}
          currentDow={dow} dKey={dKey}
          dayExtras={[...salahBlocks, ...dropLinkedAnchors(anchorBlocks, resolveBlocks(state).filter(b => blockOnDay(b, dKey, dow)))]}
        />
      )}
    </div>
  );
}

/* Beside the agenda, on a wide screen: the day boiled down. Today, that's
   what's on now and how long it has left, what's next, the next prayer,
   and what's left of the day; any other day, how full it is. */
function DayPanel({ rows, isToday, nowMin, log, state, sel }) {
  const all = rows.filter(r => r.kind === 'block').map(r => r.block);
  const endOf = (b) => b.end > b.start ? b.end : b.end + 1440;
  const plain = all.filter(b => !b.isSalah);
  const byStart = (a, b) => a.start - b.start;
  const now = isToday ? plain.filter(b => b.start <= nowMin && nowMin < endOf(b)).sort((a, b) => b.start - a.start)[0] : null;
  const next = isToday ? plain.filter(b => b.start > nowMin).sort(byStart)[0] : null;
  const prayer = isToday ? all.filter(b => b.isSalah && b.start > nowMin).sort(byStart)[0] : null;
  /* Booked and free time between the start of the day (or now) and its end. */
  const from = isToday ? Math.max(nowMin, DAY_START_MIN) : DAY_START_MIN, to = DAY_END_MIN;
  const spans = plain.map(b => [Math.max(b.start, from), Math.min(endOf(b), to)]).filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  let booked = 0, reach = from;
  for (const [s, e] of spans) { if (e > reach) { booked += e - Math.max(s, reach); reach = e; } }
  const free = Math.max(0, to - from - booked);
  const done = plain.filter(b => blockDone(b, log)).length;
  const inMins = (m) => m <= 0 ? 'now' : `in ${durLabel(m)}`;
  const label = 'text-[10px] font-mono tracking-widest text-bone-400 mb-1';
  const accent = (b) => b.isSalah ? '#10b981' : blockAccent(b, state).color;
  return (
    <aside className="hidden lg:flex flex-col gap-5 p-5 border-l border-ink-700" data-testid="day-panel">
      {isToday ? <>
        <div data-testid="day-panel-now">
          <div className={label}>NOW</div>
          {now ? <>
            <div className="font-display text-lg text-bone-100 leading-tight truncate">{now.title}</div>
            <div className="text-xs text-bone-400 mt-0.5">{durLabel(endOf(now) - nowMin)} left · until {toHM(now.end)}</div>
            <div className="mt-2 h-1.5 rounded-full bg-ink-700 overflow-hidden">
              <div className="h-full rounded-full" style={{ width: `${Math.round((nowMin - now.start) / (endOf(now) - now.start) * 100)}%`, background: accent(now) }}/>
            </div>
          </> : (
            <div className="font-display text-lg text-bone-100 leading-tight">
              {next ? `Free until ${toHM(next.start)}` : 'Free for the rest of the day'}
            </div>
          )}
        </div>
        {next && (
          <div data-testid="day-panel-next">
            <div className={label}>NEXT</div>
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full shrink-0" style={{ background: accent(next) }}/>
              <span className="text-sm text-bone-100 truncate">{next.title}</span>
            </div>
            <div className="text-xs text-bone-400 mt-0.5">{toHM(next.start)} · {inMins(next.start - nowMin)}</div>
          </div>
        )}
        {prayer && (
          <div data-testid="day-panel-prayer">
            <div className={label}>NEXT PRAYER</div>
            <div className="text-sm text-bone-100">{prayer.title} <span className="text-bone-400">· {toHM(prayer.start)}</span></div>
            <div className="text-xs text-bone-400 mt-0.5">{inMins(prayer.start - nowMin)}</div>
          </div>
        )}
      </> : (
        <div>
          <div className={label}>{DAY_NAMES[sel.getDay()].toUpperCase()}</div>
          <div className="font-display text-lg text-bone-100 leading-tight">
            {plain.length ? `${plain.length} ${plain.length === 1 ? 'thing' : 'things'} planned` : 'Nothing planned'}
          </div>
          {plain.length > 0 && (
            <div className="text-xs text-bone-400 mt-0.5">{toHM([...plain].sort(byStart)[0].start)} – {toHM(Math.max(...plain.map(endOf)) % 1440)}</div>
          )}
        </div>
      )}
      <div data-testid="day-panel-time">
        <div className={label}>{isToday ? 'REST OF THE DAY' : 'THE DAY'} · {toHM(from)}–{toHM(to)}</div>
        <div className="flex h-2 rounded-full overflow-hidden bg-ink-700">
          <div style={{ width: `${to > from ? booked / (to - from) * 100 : 0}%`, background: '#d4a373' }}/>
        </div>
        <div className="flex justify-between text-xs text-bone-400 mt-1">
          <span>{durLabel(booked) || '0m'} booked</span><span>{durLabel(free) || '0m'} free</span>
        </div>
      </div>
      {plain.length > 0 && (
        <div data-testid="day-panel-done">
          <div className={label}>DONE</div>
          <div className="flex items-baseline gap-2">
            <span className="font-display text-2xl text-bone-100">{done}<span className="text-bone-400 text-base"> / {plain.length}</span></span>
            <span className="text-xs text-bone-400">on the calendar</span>
          </div>
        </div>
      )}
    </aside>
  );
}

/* The day's prayer times, wired to state. One call per view: every view
   that shows salah needs both the blocks (to draw) and the strip's
   controls (to fix a missing location), and useSalahTimes called twice
   in one view fetches the same month twice. */
function useDaySalah(state, setState, dKey) {
  const offsets = useMemo(() => salahOffsets(state.ui), [state.ui.salahOffsets]);
  const onConfirmed = useCallback(
    loc => setState(s => ({ ...s, ui: { ...s.ui, salahLoc: loc } })), [setState]);
  return useSalahTimes(dKey, state.ui.salahMethod ?? 3, state.ui.salahSchool ?? 0,
                       state.ui.salahLoc ?? null, offsets, onConfirmed);
}

/* ------------------------------------------------------------------
   SALAH STRIP  ─ today's prayer times, and the controls behind them
   ------------------------------------------------------------------
   Lifted out of the hour grid so it can sit above whichever drawing of
   the day is on screen. It is not a feature of the grid: it owns the
   location prompt, the retry and the manual-coordinate fallback, and a
   device that has never set a location has no other route to any of
   them. Left inside the grid, defaulting the Today tab to the agenda
   would have quietly hidden the only way to load prayer times at all.
------------------------------------------------------------------- */
function SalahStrip({ salah }) {
  const [showManual, setShowManual] = useState(false);
  const [manualLat,  setManualLat]  = useState('');
  const [manualLon,  setManualLon]  = useState('');

  /* Handed the hook's result rather than calling it — see useDaySalah.
     A view needs both these controls and the blocks themselves, and
     useSalahTimes called twice in one view fetches the month twice. */
  const { salahBlocks, location, status: salahStatus, resyncLocation, setManualLocation, retry: retrySalah } = salah;
  const salahBusy   = salahStatus.state === 'loading' || salahStatus.state === 'locating';
  const salahFailed = salahStatus.state === 'error';

  return (
    <div className="border-b border-ink-700">
      <div className="flex items-center justify-between gap-2 px-3 py-2 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <span className="text-[10px] font-mono tracking-widest text-deen shrink-0">SALAH</span>
          {salahBusy && (
            <span className="text-[10px] font-mono text-bone-400 animate-pulse">
              {salahStatus.state === 'locating' ? 'locating…' : 'fetching…'}
            </span>
          )}
          {salahFailed && !showManual && (
            <span className="text-[10px] font-mono text-combat">{salahStatus.message || 'Salah times unavailable'}</span>
          )}
          {!salahBusy && !salahFailed && salahBlocks.length === 0 && !location && (
            <span className="text-[10px] font-mono text-bone-400">— tap to load prayer times</span>
          )}
          {salahBlocks.map(s => (
            <span key={s.id} className="text-[10px] font-mono text-bone-300 whitespace-nowrap">
              {s.title} <span className="text-deen">{toHM(s.start)}</span>
            </span>
          ))}
          {/* Say plainly whether these times are confirmed, and how old they
              are — "fetching…" that silently stopped told you nothing. */}
          {!salahBusy && salahBlocks.length > 0 && (
            <span className={`text-[10px] font-mono whitespace-nowrap ${salahStatus.state === 'stale' ? 'text-strategy' : 'text-bone-500'}`}
                  title={salahStatus.at ? new Date(salahStatus.at).toLocaleString() : ''}>
              {salahStatus.state === 'stale' ? `· offline · ${agoLabel(salahStatus.at)}` : `· updated ${agoLabel(salahStatus.at)}`}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {(salahFailed || salahStatus.state === 'stale') && (
            <button onClick={retrySalah}
              className="btn flex items-center gap-1 px-2 py-1 rounded-md border border-bone-600/40 text-bone-400 text-[10px] font-mono tracking-wider hover:bg-ink-700">
              RETRY
            </button>
          )}
          {salahFailed && (
            <button onClick={() => setShowManual(v => !v)}
              className="btn flex items-center gap-1 px-2 py-1 rounded-md border border-bone-600/40 text-bone-400 text-[10px] font-mono tracking-wider hover:bg-ink-700">
              MANUAL
            </button>
          )}
          <button onClick={() => { setShowManual(false); resyncLocation(); }}
            className="btn flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-deen/40 text-deen text-[10px] font-mono tracking-wider hover:bg-deen/10">
            <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <circle cx="12" cy="12" r="3"/>
              <line x1="12" y1="2" x2="12" y2="6"/><line x1="12" y1="18" x2="12" y2="22"/>
              <line x1="2" y1="12" x2="6" y2="12"/><line x1="18" y1="12" x2="22" y2="12"/>
            </svg>
            {location ? 'RESYNC' : 'GET LOCATION'}
          </button>
        </div>
      </div>
      {showManual && (
        <div className="flex items-center gap-2 px-3 pb-2">
          <span className="text-[10px] font-mono text-bone-500 shrink-0">lat</span>
          <input type="number" step="0.0001" placeholder="51.5074" value={manualLat}
            onChange={e => setManualLat(e.target.value)}
            className="w-24 bg-ink-700 border border-ink-600 rounded px-2 py-1 text-[11px] font-mono text-bone-100 focus:outline-none focus:border-deen/60" />
          <span className="text-[10px] font-mono text-bone-500 shrink-0">lon</span>
          <input type="number" step="0.0001" placeholder="-0.1278" value={manualLon}
            onChange={e => setManualLon(e.target.value)}
            className="w-24 bg-ink-700 border border-ink-600 rounded px-2 py-1 text-[11px] font-mono text-bone-100 focus:outline-none focus:border-deen/60" />
          <button
            onClick={async () => {
              if (!manualLat || !manualLon) return;
              /* Stay open on failure — closing the editor on a coordinate
                 that produced no times leaves nothing to correct. */
              if (await setManualLocation(manualLat, manualLon)) setShowManual(false);
            }}
            className="btn px-2.5 py-1 rounded-md bg-deen/20 border border-deen/50 text-deen text-[10px] font-mono tracking-wider hover:bg-deen/30">
            SET
          </button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------
   TIMELINE  (proportional hour grid)
------------------------------------------------------------------- */
function Timeline({ state, setState, dow, dKey, sel }) {
  const startHour = 0, endHour = 24;
  const hours = endHour - startHour;

  const blocks = useMemo(() => resolveBlocks(state).filter(b => blockOnDay(b, dKey, dow) && !offAgenda(state, b, dKey)),
    [state.blocks, state.habits, state.tasks, dKey, dow, ...DISTRESS_DEPS(state)]);
  const log = state.logs[dKey] || {};

  /* Ticking a block off from the grid. Same write the agenda and the
     checklist use, so a thing ticked in one place is ticked in all of
     them — see toggleBlockDone, and toggleHabitLog under it for why an
     un-tick has to be recorded rather than just absent. */
  const toggleRow = (b) => {
    const hid = b.habitId || b.linkHabitId;
    if (hid && routinePending(state, dKey, hid)) return openHabitRoutine(setState, hid);
    setState(s => toggleBlockDone(s, dKey, b));
  };
  const [editing, setEditing] = useState(null);
  const [adding,  setAdding]  = useState(null);
  const salah = useDaySalah(state, setState, dKey);
  const salahBlocks = salah.salahBlocks;
  const anchorBlocks = useMemo(() => habitAnchorBlocksFrom(state.habits, salah.timings, salah.offsets).filter(a => !offAgenda(state, a, dKey)),
    [state.habits, salah.timings, salah.offsets, dKey, ...DISTRESS_DEPS(state)]);

  const layouts = useMemo(() => layoutBlocks([...blocks, ...salahBlocks, ...dropLinkedAnchors(anchorBlocks, blocks)]), [blocks, salahBlocks, anchorBlocks]);

  const [nowMin, setNowMin] = useState(() => { const n = new Date(); return n.getHours()*60 + n.getMinutes(); });
  useEffect(() => {
    const t = setInterval(() => { const n = new Date(); setNowMin(n.getHours()*60 + n.getMinutes()); }, 30000);
    return () => clearInterval(t);
  }, []);

  const isToday = sameDay(sel, new Date());
  const nowTop  = ((nowMin - startHour*60) / 60) * HOUR_PX;
  const showNow = isToday && nowMin >= startHour*60 && nowMin <= endHour*60;

  /* Land on "now" the moment today's timeline is what's on screen, rather
     than leaving it to be found by scrolling — the whole point of a
     24-hour view is that most of it is never where you need to be
     looking. Keyed on dKey, not on nowMin: this must fire once when
     today becomes the selected day (including landing back on it after
     browsing elsewhere), and never again on its own — nowMin ticks every
     30s while the app is open, and re-scrolling on every tick would drag
     the view out from under anyone who had deliberately scrolled away to
     read something else. useLayoutEffect so the jump happens before the
     browser paints, not as a visible scroll after the timeline first
     appears at the top. */
  const scrollerRef = useRef(null);
  useLayoutEffect(() => {
    if (isToday) scrollToNow(scrollerRef.current, nowTop);
  }, [dKey]);

  const blockTop = (b) => ((b.start - startHour*60) / 60) * HOUR_PX;
  /* blockHt itself is shared with layoutBlocks's overlap check (top of
     file) — same MIN_BLOCK_PX floor, so a short block's column and its
     drawn height never disagree. */

  return (
    <div className="card relative overflow-hidden">

      <SalahStrip salah={salah}/>

      <div ref={scrollerRef} data-testid="timeline-scroll" className="relative scrollbar overflow-y-auto" style={{ maxHeight: '72vh', overflowY: 'auto' }}>
        <div className="relative" style={{ height: hours * HOUR_PX + 24 }}>

          {/* Hour lines + click targets */}
          {Array.from({length: hours}).map((_,i) => {
            const h = startHour + i;
            return (
              <div key={i} className="absolute left-0 right-0 flex items-start" style={{ top: i*HOUR_PX }}>
                <div className="w-14 pr-2 text-right font-mono text-[10px] text-bone-400 tracking-wider pt-0.5">
                  {String(h%24).padStart(2,'0')}:00
                </div>
                <button onClick={()=>setAdding({ start: h*60, end: h*60+60 })}
                  className="flex-1 h-14 border-t border-ink-700 hover:bg-ink-800/40 transition-colors"
                  aria-label={`Add block at ${h}:00`}/>
              </div>
            );
          })}

          {/* Now indicator */}
          {showNow && <>
            <div className="now-dot" style={{ top: nowTop }}/>
            <div className="now-line" style={{ top: nowTop }}/>
          </>}

          {/* Block container — pointer-events:none so hour-click buttons remain hittable */}
          <div className="absolute" style={{ left: 56, right: 12, top: 0, bottom: 0, pointerEvents: 'none' }}>

            {/* Regular time blocks — a cross-midnight block renders as two
                segments (one per segmentsOf()) so it visually splits across
                the top/bottom of the grid instead of one wrongly-sized box */}
            {blocks.map(b => {
              const p = blockAccent(b, state);
              const { col=0, numCols=1 } = layouts[b.id] || {};
              const pct = 100 / numCols;
              /* A block IS the thing itself — so it ticks from here
                 rather than making you go and find the checklist or the
                 list, and a plain "Wake up" ticks the same way a habit
                 does even though nothing else in the app knows about it. */
              const done = blockDone(b, log);
              return segmentsOf(b).map((seg, i) => (
                <div key={`${b.id}-${i}`}
                  data-testid={b.habitId ? 'habit-block' : b.taskId ? 'task-block' : 'time-block'}
                  className="absolute rounded-lg overflow-hidden flex items-stretch"
                  style={{
                    top: blockTop(seg), height: blockHt(seg),
                    left: `${col * pct}%`, width: `calc(${pct}% - 3px)`,
                    background: `linear-gradient(90deg, ${p.color}1a 0%, #131317 60%)`,
                    border: `1px solid ${p.color}55`,
                    borderLeft: `3px solid ${p.color}`,
                    opacity: done ? 0.55 : 1,
                    pointerEvents: 'auto',
                  }}>
                  <button onClick={()=>toggleRow(b)}
                    aria-label={`${done ? 'Untick' : 'Tick'} ${b.title}`}
                    className="btn shrink-0 pl-2 pr-1 flex items-start pt-1.5">
                    <div className={`tick ${done?'on':''}`} style={done ? { background: p.color, borderColor: p.color } : {}}>
                      {done && <I.check className="w-3 h-3" style={{color:'#0a0a0b'}}/>}
                    </div>
                  </button>
                  <button onClick={()=>setEditing(b)}
                    className="btn flex-1 min-w-0 text-left px-2.5 py-1.5">
                    <div className="flex items-center justify-between gap-1">
                      <div className={`font-medium truncate text-xs sm:text-sm ${done ? 'text-bone-400 line-through' : 'text-bone-100'}`}>{b.title}</div>
                      <div className="font-mono text-[9px] text-bone-400 whitespace-nowrap shrink-0">{toHM(b.start)}–{toHM(b.end)}</div>
                    </div>
                    <div className="text-[9px] font-mono tracking-wider uppercase mt-0.5" style={{ color: p.color }}>
                      {b.habitId ? `${p.name} · habit` : b.linkHabitId ? `${p.name} · linked habit` : b.taskId ? `${p.name} · task` : p.name}
                    </div>
                  </button>
                </div>
              ));
            })}

            {/* Salah blocks — non-interactive overlay */}
            {salahBlocks.map(b => {
              const { col=0, numCols=1 } = layouts[b.id] || {};
              const pct = 100 / numCols;
              return (
                <div key={b.id}
                  className="absolute px-2 py-1 rounded-md overflow-hidden"
                  style={{
                    top: blockTop(b), height: blockHt(b),
                    left: `${col * pct}%`, width: `calc(${pct}% - 3px)`,
                    background: 'rgba(16,185,129,0.10)',
                    border: '1px solid rgba(16,185,129,0.45)',
                    borderLeft: '3px solid #10b981',
                  }}>
                  <div className="flex items-center gap-1">
                    <span className="text-deen text-[10px] leading-none shrink-0">☽</span>
                    <span className="font-semibold text-deen text-xs truncate">{b.title}</span>
                    <span className="font-mono text-[9px] text-bone-400 ml-auto whitespace-nowrap shrink-0">{toHM(b.start)}</span>
                  </div>
                  <div className="text-[9px] font-mono text-deen/50" style={{direction:'rtl'}}>{b.subtitle}</div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {(editing || adding) && (
        <BlockModal
          block={editing}
          adding={adding}
          state={state}
          onClose={()=>{ setEditing(null); setAdding(null); }}
          onSave={(b)=>{ setState(s => upsertBlock(s, b)); setEditing(null); setAdding(null); }}
          onDelete={(id)=>{ setState(s => removeBlock(s, id)); setEditing(null); }}
          currentDow={dow} dKey={dKey}
          dayExtras={[...salahBlocks, ...dropLinkedAnchors(anchorBlocks, resolveBlocks(state).filter(b => blockOnDay(b, dKey, dow)))]}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------
   WEEK CALENDAR  ─ the day grid, seven columns wide
   ------------------------------------------------------------------
   Built on the day timeline's geometry rather than a second set of
   numbers: HOUR_PX, blockHt, segmentsOf and layoutBlocks are all the
   same ones the day view uses, so a 09:00 block sits at the same height
   and overlapping blocks fan into the same columns in both. Only the
   horizontal axis is new.

   No horizontal scrolling. On a phone the columns get narrow and the
   titles truncate, which is the honest trade — a week at a glance is
   about shape and density, and the day is one tap away for the detail.
------------------------------------------------------------------- */
const WEEK_GUTTER_PX = 38;   // hour labels down the left

function WeekCalendar({ state, setState, sel, setDate, onOpenDay }) {
  const weekId = fmtKey(startOfWeek(sel));
  const days    = useMemo(() => weekDays(sel), [weekId]);
  const dayKeys = useMemo(() => days.map(fmtKey), [days]);

  const resolved = useMemo(() => resolveBlocks(state), [state.blocks, state.habits, state.tasks]);
  const offsets  = useMemo(() => salahOffsets(state.ui), [state.ui.salahOffsets]);
  const salahLoc = state.ui?.salahLoc ?? readSalahLoc();
  const salahByDay = useSalahWeek(dayKeys, state.ui?.salahMethod ?? 3, state.ui?.salahSchool ?? 0, salahLoc, offsets);

  /* One column of the grid, laid out independently — two blocks on
     different days never collide, so overlap is resolved per day. */
  const columns = useMemo(() => days.map((d, i) => {
    const k = dayKeys[i];
    const blocks = resolved.filter(b => blockOnDay(b, k, d.getDay()) && !offAgenda(state, b, k));
    const salah  = salahByDay[k] || [];
    const habits = habitsDueOn(state, k, d.getDay());
    const log    = state.logs[k] || {};
    return {
      d, k, blocks, salah, log,
      layouts: layoutBlocks([...blocks, ...salah]),
      pct: habits.length ? Math.round(habits.filter(h => log[h.id]).length / habits.length * 100) : null,
    };
  }), [days, dayKeys, resolved, salahByDay, state.habits, state.logs, ...DISTRESS_DEPS(state)]);

  const [editing, setEditing] = useState(null);
  const [adding,  setAdding]  = useState(null);

  const [nowMin, setNowMin] = useState(() => { const n = new Date(); return n.getHours()*60 + n.getMinutes(); });
  useEffect(() => {
    const t = setInterval(() => { const n = new Date(); setNowMin(n.getHours()*60 + n.getMinutes()); }, 30000);
    return () => clearInterval(t);
  }, []);

  const hours = 24;
  const now = new Date();
  const blockTop = (b) => (b.start / 60) * HOUR_PX;

  /* Same landing-on-now behaviour as the day timeline, and the same
     reasons for how it's keyed — see Timeline's own comment. Here it's
     `weekId` rather than `dKey`: switching which DAY is selected inside
     an already-open week (clicking another header) must not re-trigger
     it, only paging to a different week (or opening the scope onto the
     week that contains today) should. Only fires when today is actually
     one of the seven columns on screen — a week with no "now" line has
     nothing to scroll to. */
  const scrollerRef = useRef(null);
  useLayoutEffect(() => {
    if (days.some(d => sameDay(d, now))) scrollToNow(scrollerRef.current, (nowMin/60)*HOUR_PX);
  }, [weekId]);

  return (
    <div className="card overflow-hidden" data-testid="week-calendar">

      {/* Day headers — the date, and how much of that day's habits are done */}
      <div className="flex border-b border-ink-700">
        <div className="shrink-0" style={{ width: WEEK_GUTTER_PX }}/>
        {columns.map(({ d, k, pct }) => {
          const isToday = sameDay(d, now);
          const isSel   = sameDay(d, sel);
          return (
            <button key={k} onClick={()=>onOpenDay(k)} data-testid="week-day-header"
              aria-label={`Open ${DAY_NAMES[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`}
              className={`btn flex-1 min-w-0 px-0.5 py-1.5 border-l border-ink-700 ${isSel ? 'bg-ink-800/70' : 'hover:bg-ink-800/40'}`}>
              <div className="font-mono text-[9px] tracking-widest text-bone-400">{DAY_SHORT[d.getDay()].toUpperCase()}</div>
              <div className={`font-display text-base leading-none mt-0.5 ${isToday ? 'text-strategy' : 'text-bone-100'}`}>{d.getDate()}</div>
              <div className="h-1 mt-1 mx-1 rounded-full bg-ink-700 overflow-hidden" title={pct == null ? 'No habits scheduled' : `${pct}% of habits done`}>
                {pct != null && <div className="h-full rounded-full" style={{ width: `${pct}%`, background: '#10b981' }}/>}
              </div>
            </button>
          );
        })}
      </div>

      <div ref={scrollerRef} data-testid="week-scroll" className="relative scrollbar overflow-y-auto" style={{ maxHeight: '68vh', overflowY: 'auto' }}>
        <div className="relative" style={{ height: hours * HOUR_PX + 24 }}>

          {/* Hour lines, labelled once down the gutter */}
          {Array.from({length: hours}).map((_,h) => (
            <div key={h} className="absolute left-0 right-0 border-t border-ink-700" style={{ top: h*HOUR_PX }}>
              <span className="absolute left-1 top-0.5 font-mono text-[9px] text-bone-400 tracking-wider">{String(h).padStart(2,'0')}</span>
            </div>
          ))}

          <div className="absolute flex" style={{ left: WEEK_GUTTER_PX, right: 0, top: 0, bottom: 0 }}>
            {columns.map(({ d, k, blocks, salah, log, layouts }) => (
              <div key={k} className="relative flex-1 min-w-0 border-l border-ink-700">

                {/* Click an hour to drop a block on THAT day — the modal
                    opens pre-set to this column's weekday, not the
                    selected one. */}
                {Array.from({length: hours}).map((_,h) => (
                  <button key={h} onClick={()=>setAdding({ start: h*60, end: h*60+60, dow: d.getDay() })}
                    aria-label={`Add block on ${DAY_SHORT[d.getDay()]} at ${String(h).padStart(2,'0')}:00`}
                    className="absolute left-0 right-0 hover:bg-ink-800/40 transition-colors"
                    style={{ top: h*HOUR_PX, height: HOUR_PX }}/>
                ))}

                {/* Now line, on today's column only */}
                {sameDay(d, now) && (
                  <div className="absolute left-0 right-0 pointer-events-none"
                    style={{ top: (nowMin/60)*HOUR_PX, height: 2, background: '#ef4444', zIndex: 5 }}/>
                )}

                {blocks.map(b => {
                  const p = blockAccent(b, state);
                  const { col=0, numCols=1 } = layouts[b.id] || {};
                  const pct = 100 / numCols;
                  const done = blockDone(b, log);
                  return segmentsOf(b).map((seg, i) => (
                    <button key={`${b.id}-${i}`}
                      data-testid={b.habitId ? 'week-habit-block' : b.taskId ? 'week-task-block' : 'week-time-block'}
                      onClick={()=>{ setDate(k); setEditing(b); }}
                      title={`${b.title} · ${toHM(b.start)}–${toHM(b.end)}`}
                      className="btn absolute rounded-md overflow-hidden text-left px-1 py-0.5"
                      style={{
                        top: blockTop(seg), height: blockHt(seg),
                        left: `calc(${col * pct}% + 1px)`, width: `calc(${pct}% - 3px)`,
                        background: `linear-gradient(90deg, ${p.color}22 0%, #131317 70%)`,
                        border: `1px solid ${p.color}55`,
                        borderLeft: `3px solid ${p.color}`,
                        opacity: done ? 0.5 : 1,
                      }}>
                      <div className={`text-[10px] leading-tight truncate ${done ? 'text-bone-400 line-through' : 'text-bone-100'}`}>{b.title}</div>
                      <div className="font-mono text-[8px] text-bone-400 truncate">{toHM(b.start)}</div>
                    </button>
                  ));
                })}

                {/* Salah — an overlay, as in the day view. pointer-events
                    off so the hour targets underneath stay clickable. */}
                {salah.map(b => {
                  const { col=0, numCols=1 } = layouts[b.id] || {};
                  const pct = 100 / numCols;
                  return (
                    <div key={b.id} data-testid="week-salah-block"
                      className="absolute rounded-md overflow-hidden px-1 pointer-events-none"
                      style={{
                        top: blockTop(b), height: blockHt(b),
                        left: `calc(${col * pct}% + 1px)`, width: `calc(${pct}% - 3px)`,
                        background: 'rgba(16,185,129,0.10)',
                        border: '1px solid rgba(16,185,129,0.45)',
                        borderLeft: '3px solid #10b981',
                      }}>
                      <div className="text-[9px] leading-tight text-deen truncate">{b.title}</div>
                      <div className="font-mono text-[8px] text-deen/60 truncate">{toHM(b.start)}</div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      {(editing || adding) && (
        <BlockModal
          block={editing}
          adding={adding}
          state={state}
          onClose={()=>{ setEditing(null); setAdding(null); }}
          onSave={(b)=>{ setState(s => upsertBlock(s, b)); setEditing(null); setAdding(null); }}
          onDelete={(id)=>{ setState(s => removeBlock(s, id)); setEditing(null); }}
          currentDow={adding?.dow ?? sel.getDay()}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------
   MONTH CALENDAR  ─ the shape of a month, not its detail
   ------------------------------------------------------------------
   Deliberately not a scaled-down timeline. At month scale the useful
   questions are "what recurs on this day", "did the habits get done"
   and "what's due" — so each cell answers those three and hands off to
   the day view for anything finer.
------------------------------------------------------------------- */
function MonthCalendar({ state, sel, onOpenDay }) {
  const monthId = `${sel.getFullYear()}-${sel.getMonth()}`;
  const cells = useMemo(() => monthGridDays(sel), [monthId]);
  const resolved = useMemo(() => resolveBlocks(state), [state.blocks, state.habits, state.tasks]);
  const now = new Date();

  return (
    <div className="card overflow-hidden" data-testid="month-calendar">
      <div className="grid grid-cols-7 border-b border-ink-700">
        {WEEK_DOWS.map((dw, i) => (
          <div key={dw} className={`px-1 py-1.5 text-center font-mono text-[9px] tracking-widest text-bone-400 ${i ? 'border-l border-ink-700' : ''}`}>
            {DAY_SHORT[dw].toUpperCase()}
          </div>
        ))}
      </div>

      <div className="grid grid-cols-7">
        {cells.map((d, i) => {
          const k = fmtKey(d);
          const dow = d.getDay();
          const inMonth = d.getMonth() === sel.getMonth();
          const blocks  = resolved.filter(b => blockOnDay(b, k, dow) && !offAgenda(state, b, k)).sort((a,b) => a.start - b.start);
          const habits  = habitsDueOn(state, k, dow);
          const log     = state.logs[k] || {};
          const doneN   = habits.filter(h => log[h.id]).length;
          const dueN    = state.tasks.filter(t => !t.done && t.due === k).length;
          const isToday = sameDay(d, now);
          const isSel   = sameDay(d, sel);
          return (
            <button key={k} onClick={()=>onOpenDay(k)} data-testid="month-day" data-date={k}
              data-habits={habits.length ? `${doneN}/${habits.length}` : undefined}
              aria-label={`Open ${DAY_NAMES[dow]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`}
              className={`btn relative text-left p-1.5 flex flex-col gap-1 min-h-[78px] sm:min-h-[104px] border-t border-ink-700 ${i % 7 ? 'border-l' : ''} ${inMonth ? '' : 'opacity-40'} ${isSel ? 'bg-ink-800/70' : 'hover:bg-ink-800/40'}`}>

              <div className="flex items-center justify-between gap-1">
                <span className={`font-mono text-[11px] leading-none ${isToday ? 'px-1.5 py-1 rounded-md bg-strategy/20 text-strategy border border-strategy/40' : 'text-bone-300'}`}>
                  {d.getDate()}
                </span>
                {dueN > 0 && (
                  <span data-testid="month-due" title={`${dueN} task${dueN === 1 ? '' : 's'} due`}
                    className="font-mono text-[9px] leading-none px-1 py-0.5 rounded bg-ink-700 text-bone-300">{dueN}</span>
                )}
              </div>

              {/* Names where there is room for them, colour alone where
                  there isn't — a phone gives each cell about 50px. */}
              {blocks.length > 0 && <>
                <div className="hidden sm:flex flex-col gap-0.5 min-w-0">
                  {blocks.slice(0,3).map(b => {
                    const p = blockAccent(b, state);
                    return (
                      <div key={b.id} className="flex items-center gap-1 min-w-0" title={`${b.title} · ${toHM(b.start)}–${toHM(b.end)}`}>
                        <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: p.color }}/>
                        <span className="text-[10px] leading-tight text-bone-300 truncate">{b.title}</span>
                      </div>
                    );
                  })}
                  {blocks.length > 3 && <div className="font-mono text-[9px] text-bone-400">+{blocks.length - 3}</div>}
                </div>
                <div className="flex sm:hidden flex-wrap gap-0.5">
                  {blocks.slice(0,8).map(b => (
                    <span key={b.id} className="w-1.5 h-1.5 rounded-full" style={{ background: blockAccent(b, state).color }}/>
                  ))}
                </div>
              </>}

              {habits.length > 0 && (
                <div className="mt-auto flex items-center gap-1" title={`${doneN} of ${habits.length} habits done`}>
                  <div className="flex-1 h-1 rounded-full bg-ink-700 overflow-hidden">
                    <div className="h-full rounded-full" style={{ width: `${Math.round(doneN / habits.length * 100)}%`, background: '#10b981' }}/>
                  </div>
                  <span className="hidden sm:block font-mono text-[8px] text-bone-400">{doneN}/{habits.length}</span>
                </div>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------
   BLOCK MODAL
------------------------------------------------------------------- */
/* One calendar item's own alert switch. Calendar alerts used to be a single
   global setting, which meant either the whole day buzzed or none of it did;
   what you actually want is "tell me before THIS one". The flag lives on the
   block record (`alerts`) so it follows the item wherever it is edited from
   and syncs with it. `compact` is the inline version for the pickers, which
   have no room for the sentence under it. */
function BlockAlertToggle({ on, onChange, notifOn = true, compact = false }) {
  if (compact) {
    return (
      <button type="button" onClick={() => onChange(!on)} aria-pressed={on} data-testid="block-alerts"
        title="Alert 15 and 5 minutes before, and 5 before the end"
        className={`btn px-2 py-1 rounded text-[10px] font-mono tracking-wider border ${on ? 'border-strategy/60 bg-strategy/10 text-strategy' : 'border-ink-700 text-bone-400'}`}>
        ALERT {on ? 'ON' : 'OFF'}
      </button>
    );
  }
  return (
    <div>
      <button type="button" onClick={() => onChange(!on)} aria-pressed={on} data-testid="block-alerts"
        className="btn flex items-center gap-2.5 text-left">
        <span className="tick" style={on ? { background: '#f59e0b', borderColor: '#f59e0b' } : {}}>
          {on && <I.check className="w-3 h-3" style={{ color: '#0a0a0b' }}/>}
        </span>
        <span className="text-sm text-bone-100">Alert me</span>
      </button>
      <div className="text-[10px] text-bone-400/80 mt-1.5 leading-snug">
        15 min before · 5 min before · 5 min before the end — and nothing once you've ticked it off.
      </div>
      {on && !notifOn && (
        <div className="text-[10px] text-strategy mt-1 leading-snug">
          Notifications are off — turn them on in Admin → Alerts for this to reach you.
        </div>
      )}
    </div>
  );
}

/* Start, then how long — a tap on 45 min or 2h — with the end worked out
   and still there to set by hand. Moving the start keeps the length.
   Underneath, whatever the end now runs into, with a one-tap fix. */
function BlockTimeFields({ start, end, setStart, setEnd, clashes }) {
  const S = fromHM(start), len = blockLen(S, fromHM(end));
  const moveStart = (v) => { setStart(v); if (v) setEnd(toHM((fromHM(v) + len) % 1440)); };
  const lasts = (m) => setEnd(toHM((S + m) % 1440));
  const dayList = (ds) => ds.length >= 7 ? 'every day'
    : WEEK_DOWS.filter(d => ds.includes(d)).map(d => DAY_SHORT[d]).join(', ');
  const inputCls = 'w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 font-mono';
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Start">
          <input type="time" value={start} onChange={e=>moveStart(e.target.value)} aria-label="Start" className={inputCls}/>
        </Field>
        <Field label={`End${len ? ` · ${durLabel(len)}` : ''}`}>
          <input type="time" value={end} onChange={e=>setEnd(e.target.value)} aria-label="End" className={inputCls}/>
        </Field>
      </div>
      <Field label="Lasts">
        <div className="flex gap-1.5 flex-wrap" data-testid="block-durations">
          {BLOCK_DURATIONS.map(m => (
            <button key={m} type="button" onClick={()=>lasts(m)} aria-pressed={len === m}
              className={`btn px-2.5 py-1.5 rounded-md text-xs font-mono ${len === m ? 'bg-strategy text-ink-950 font-semibold' : 'border border-ink-700 text-bone-400'}`}>
              {m < 60 ? `${m}m` : durLabel(m).replace(' ', '')}
            </button>
          ))}
        </div>
      </Field>
      {clashes?.list.length > 0 && (
        <div data-testid="block-clash" className="rounded-lg border border-combat/40 bg-combat/10 px-3 py-2 text-xs text-bone-200 space-y-1">
          {clashes.list.map(c => (
            <div key={c.block.id}>
              <span className="text-combat font-semibold">{c.kind === 'next' ? 'Runs into' : 'Overlaps'}</span>{' '}
              {c.block.title} <span className="font-mono text-bone-400">({toHM(c.block.start)}–{toHM(c.block.end)})</span>
              <span className="text-bone-400"> · {dayList(c.dows)}</span>
            </div>
          ))}
          {clashes.fixEnd != null && (
            <button type="button" data-testid="block-clash-fix" onClick={()=>setEnd(toHM(clashes.fixEnd))}
              className="btn mt-1 px-2.5 py-1 rounded-md border border-combat/40 text-combat text-[11px] font-mono">
              End at {toHM(clashes.fixEnd)} · {BLOCK_GAP} min before
            </button>
          )}
        </div>
      )}
    </>
  );
}

function BlockModal({ block, adding, state, onClose, onSave, onDelete, currentDow, dKey, dayExtras }) {
  const isNew = !block;
  const [title, setTitle] = useState(block?.title || '');
  const [pillar, setPillar] = useState(block?.pillar || 'tech');
  const [start, setStart] = useState(toHM(block?.start ?? adding?.start ?? 540));
  const [end,   setEnd]   = useState(toHM(block?.end   ?? adding?.end   ?? 600));
  const [days,  setDays]  = useState(block?.every || [currentDow]);
  const [date,  setDate]  = useState(block?.date || '');
  const [alerts, setAlerts] = useState(block?.alerts === true);
  const [error, setError] = useState('');

  const toggleDay = (d) => setDays(ds => ds.includes(d) ? ds.filter(x=>x!==d) : [...ds, d].sort());

  /* A habit's slot. Its name, pillar and days belong to the habit, not to
     the block — editing them here would either be ignored or silently
     fork the two. Only the time is the block's own. */
  const habit = block?.habitId ? (state.habits || []).find(h => h.id === block.habitId) : null;
  /* A task's slot. Same arrangement, plus the date — a task happens on a
     day rather than every Tuesday, so moving it to another day is a thing
     you do here. */
  const task = block?.taskId ? (state.tasks || []).find(t => t.id === block.taskId) : null;

  /* On a distress day the agenda is its own: what you add here is for
     that period only, and only your essentials can go on it. */
  const distressBlock = block ? block.mode === 'distress'
    : !block && distressOn(state, dKey || state.ui.selectedDate || todayKey());
  const essentialHabits = sortHabits((state.habits || []).filter(h => essentialIds(state).has(h.id)));
  const [essentialId, setEssentialId] = useState(() => habitByTitle(state.habits, block?.title)?.id || null);

  /* What the times as they stand run into. A habit's own prayer anchor
     isn't a clash: a block booked under its name replaces it. */
  const ownHabitId = block?.habitId || habitByTitle(state.habits, title)?.id || null;
  const clashes = useMemo(() => {
    if (!/^\d\d:\d\d$/.test(start) || !/^\d\d:\d\d$/.test(end) || start === end) return null;
    return blockClashes({
      start: fromHM(start), end: fromHM(end),
      dows: habit ? habit.days : days, date: task ? date : null,
      selfId: block?.id, blocks: resolveBlocks(state).filter(b => (b.mode === 'distress') === !!distressBlock),
      dayExtras: (dayExtras || []).filter(x => !ownHabitId || x.habitId !== ownHabitId),
      dKey, viewDow: dKey ? parseKey(dKey).getDay() : currentDow,
    });
  }, [start, end, days, date, title, state.blocks, state.habits, state.tasks, dayExtras, dKey, distressBlock]);


  const save = () => {
    const startM = fromHM(start), endM = fromHM(end);
    if (endM === startM) { setError("Start and end can't be the same time."); return; }
    if (habit) {
      /* From the parts the block actually owns, like the task branch below —
         spreading the resolved block writes the habit's name, pillar and days
         onto it, which is the stale twin this arrangement exists to prevent. */
      onSave({ id: block.id, habitId: block.habitId, start: startM, end: endM, alerts, modifiedAt: Date.now() });
      return;
    }
    if (task) {
      if (!date) { setError('Pick a day for this task.'); return; }
      /* Written from the parts the block actually owns, not by spreading
         the resolved one — the title and list on `block` were read off
         the task and writing them back is how a stale twin is born. */
      onSave({ id: block.id, taskId: block.taskId, date, start: startM, end: endM, alerts, modifiedAt: Date.now() });
      return;
    }
    if (distressBlock) {
      /* Only an essential can go on the distress agenda — named after it,
         so it's linked: ticking either ticks both. */
      const h = essentialHabits.find(x => x.id === essentialId);
      if (!h) { setError('Pick one of your essentials.'); return; }
      onSave({
        id: block?.id || `b-${Date.now()}`, mode: 'distress',
        title: h.name, pillar: h.pillar,
        start: startM, end: endM,
        every: days.length ? days : [0,1,2,3,4,5,6],
        alerts, modifiedAt: Date.now(),
      });
      return;
    }
    if (!title.trim()) { setError('Give this block a title.'); return; }
    onSave({
      id: block?.id || `b-${Date.now()}`,
      title: title.trim(), pillar,
      start: startM, end: endM,
      every: days.length ? days : [0,1,2,3,4,5,6],
      alerts,
      modifiedAt: Date.now(),
    });
  };

  if (habit) {
    const p = pillarByIdFromState(habit.pillar, state);
    return (
      <Modal onClose={onClose} title="Habit on the calendar">
        <div className="card-soft p-3 flex items-center gap-2.5">
          <div className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: p.color }}/>
          <div className="flex-1 min-w-0">
            <div className="text-sm text-bone-100 truncate">{habit.name}</div>
            <div className="text-[10px] font-mono tracking-wider text-bone-400 mt-0.5">
              {p.name.toUpperCase()} · {WEEK_DOWS.filter(d => (habit.days || []).includes(d)).map(d => DAY_SHORT[d].toUpperCase()).join(' ')}
            </div>
          </div>
        </div>
        <p className="text-[11px] text-bone-400">
          The name, pillar and days come from the habit itself — edit those in Habits.
          Here you only set when it sits in the day.
        </p>
        <BlockTimeFields start={start} end={end} setStart={setStart} setEnd={setEnd} clashes={clashes}/>
        <Field label="Notifications">
          <BlockAlertToggle on={alerts} onChange={setAlerts} notifOn={!!state.ui?.notif}/>
        </Field>
        {error && <div className="text-xs text-combat">{error}</div>}
        <div className="flex justify-between gap-2 pt-2">
          <button onClick={()=>onDelete(block.id)}
            className="btn px-3 py-2 rounded-lg text-combat border border-combat/30 hover:bg-combat/10 text-sm">
            Take off calendar
          </button>
          <div className="flex-1"/>
          <button onClick={onClose} className="btn-ghost text-sm">Cancel</button>
          <button onClick={save} className="btn px-4 py-2 rounded-lg bg-bone-100 text-ink-950 font-semibold text-sm">Save block</button>
        </div>
      </Modal>
    );
  }

  if (task) {
    const list = (state.lists || []).find(l => l.id === task.listId);
    return (
      <Modal onClose={onClose} title="Task on the calendar">
        <div className="card-soft p-3 flex items-center gap-2.5">
          <div className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: list?.color || '#9a9788' }}/>
          <div className="flex-1 min-w-0">
            <div className={`text-sm truncate ${task.done ? 'text-bone-400 line-through' : 'text-bone-100'}`}>{task.title}</div>
            <div className="text-[10px] font-mono tracking-wider text-bone-400 mt-0.5">
              {(list?.name || 'Inbox').toUpperCase()}{task.due ? ` · DUE ${task.due}` : ''}
            </div>
          </div>
        </div>
        <p className="text-[11px] text-bone-400">
          The title and list come from the task itself — edit those in Tasks.
          Here you only set when you are going to do it.
        </p>
        <Field label="Day">
          <input type="date" value={date} onChange={e=>setDate(e.target.value)} aria-label="Day"
            className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 font-mono"/>
        </Field>
        <BlockTimeFields start={start} end={end} setStart={setStart} setEnd={setEnd} clashes={clashes}/>
        <Field label="Notifications">
          <BlockAlertToggle on={alerts} onChange={setAlerts} notifOn={!!state.ui?.notif}/>
        </Field>
        {error && <div className="text-xs text-combat">{error}</div>}
        <div className="flex justify-between gap-2 pt-2">
          <button onClick={()=>onDelete(block.id)}
            className="btn px-3 py-2 rounded-lg text-combat border border-combat/30 hover:bg-combat/10 text-sm">
            Take off calendar
          </button>
          <div className="flex-1"/>
          <button onClick={onClose} className="btn-ghost text-sm">Cancel</button>
          <button onClick={save} className="btn px-4 py-2 rounded-lg bg-bone-100 text-ink-950 font-semibold text-sm">Save block</button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal onClose={onClose} title={distressBlock ? (isNew ? 'Add an essential' : 'Edit essential') : isNew ? 'New time block' : 'Edit block'}>
      {distressBlock ? (
        <Field label="Which essential">
          <div className="flex flex-wrap gap-1.5" data-testid="distress-essential-pick">
            {essentialHabits.map(h => (
              <button key={h.id} onClick={() => setEssentialId(h.id)} aria-pressed={essentialId === h.id}
                className={`btn px-2.5 py-1.5 rounded-lg text-xs ${essentialId === h.id ? 'bg-deen/20 text-deen border border-deen/40 font-semibold' : 'border border-ink-700 text-bone-300'}`}>
                {h.name}
              </button>
            ))}
          </div>
          <div className="mt-1.5 text-[11px] text-bone-400">
            Just for while distress mode is on. Your usual agenda comes back when you end it.
          </div>
        </Field>
      ) : (<>
      <Field label="Title">
        <input value={title} onChange={e=>setTitle(e.target.value)} autoFocus list="block-habit-names"
          className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100"
          placeholder="Deep work · Asbab al-Nuzul · etc."/>
        {/* Your habits' names, offered as you type: a block named after one
            is linked to it (see habitByTitle). */}
        <datalist id="block-habit-names">
          {sortHabits(state.habits || []).map(h => <option key={h.id} value={h.name}/>)}
        </datalist>
        {(() => {
          const h = habitByTitle(state.habits, title);
          return h && (
            <div data-testid="block-linked-hint" className="mt-1.5 text-[11px] text-deen flex items-center gap-1.5">
              <I.flame className="w-3.5 h-3.5 shrink-0"/>
              <span>Linked to your habit “{h.name}”: ticking either ticks both.</span>
            </div>
          );
        })()}
      </Field>
      <Field label="Pillar">
        <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
          {resolvePillars(state).map(p => (
            <button key={p.id} onClick={()=>setPillar(p.id)}
              className={`btn px-2 py-2 rounded-lg text-xs font-medium ${pillar===p.id ? `glow-${p.tw}` : 'border border-ink-700'}`}
              style={pillar===p.id ? { background: `${p.color}22`, color: p.color } : { color:'#9a9788' }}>
              {p.name}
            </button>
          ))}
        </div>
      </Field>
      </>)}
      <BlockTimeFields start={start} end={end} setStart={setStart} setEnd={setEnd} clashes={clashes}/>
      <Field label="Repeat on">
        <div className="flex gap-1.5 flex-wrap" data-testid="block-days">
          {WEEK_DOWS.map(i => { const d = DAY_SHORT[i]; return (
            <button key={d} onClick={()=>toggleDay(i)} aria-pressed={days.includes(i)}
              className={`btn px-2.5 py-1.5 rounded-md text-xs font-mono tracking-wider ${days.includes(i) ? 'bg-strategy text-ink-950 font-semibold' : 'border border-ink-700 text-bone-400'}`}>
              {d.toUpperCase()}
            </button>
          ); })}
        </div>
      </Field>
      <Field label="Notifications">
        <BlockAlertToggle on={alerts} onChange={setAlerts} notifOn={!!state.ui?.notif}/>
      </Field>
      {error && <div className="text-xs text-combat">{error}</div>}
      <div className="flex justify-between gap-2 pt-2">
        {!isNew && <button onClick={()=>onDelete(block.id)} className="btn-ghost !text-combat hover:!bg-combat/10 text-sm flex items-center gap-1.5"><I.trash className="w-4 h-4"/>Delete</button>}
        <div className="flex-1"/>
        <button onClick={onClose} className="btn-ghost text-sm">Cancel</button>
        <button onClick={save} className="btn px-4 py-2 rounded-lg bg-bone-100 text-ink-950 font-semibold text-sm">Save block</button>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------
   QUICK ADD TASK
------------------------------------------------------------------- */
/* Tasks the parser filed, trimmed to the fields a correction is visible
   in and capped at the most recent handful. Sent to /api/suggest — the
   rule for what counts as a correction stays server-side in learn.js
   rather than being duplicated here. */
const FILED_TASKS_SENT = 40;
function filedTasksFor(state) {
  return (state.tasks || [])
    .filter(t => t.ai || t.aiQuadrant)
    .sort((a, b) => (b.modifiedAt || 0) - (a.modifiedAt || 0))
    .slice(0, FILED_TASKS_SENT)
    .map(({ id, title, due, listId, personId, quadrant, ai, aiQuadrant, modifiedAt }) =>
      ({ id, title, due, listId, personId, quadrant, ai, aiQuadrant, modifiedAt }));
}

/* Mostly one text box: the date, list and quadrant are read out of what
   you type (see functions/api/parse.js). `showPicker` adds a date and
   list control for the Tasks view, where you are deliberately filing
   rather than dumping — anything set by hand there is treated as stated
   intent and the parser will not overwrite it.

   Everything remains editable afterwards: tap the task to edit it, or
   drag it in the Matrix. Those edits are also how the system learns —
   see functions/api/learn.js. */
function QuickAddTask({ state, setState, defaultDate, defaultQuadrant='plan', defaultListId, showPicker=false, autoFocus=false, onAdded }) {
  const [title, setTitle] = useState('');
  const inputRef = useRef(null);
  /* Opened from the + button: straight into typing. (iOS only raises the
     keyboard for a focus inside a tap — see QuickCaptureFab.) */
  useEffect(() => { if (autoFocus) { inputRef.current?.focus(); if (showPicker) setOpen(true); } }, [autoFocus]);
  const [parsing, setParsing] = useState(false);
  const [filed, setFiled]     = useState(null); // last parse result, for the receipt

  const [open, setOpen]     = useState(false);
  const [due, setDue]       = useState(defaultDate || '');
  const [listId, setListId] = useState(defaultListId || 'l-inbox');
  /* Which fields the user set by hand this capture. Per-field rather
     than a single flag: setting a date should not also cost you person
     detection and quadrant assignment. */
  const [touched, setTouched] = useState({});
  const resetFields = () => { setDue(defaultDate || ''); setListId(defaultListId || 'l-inbox'); setTouched({}); };

  /* Ask the server to file a task that already exists locally. The
     insert below never waits on this: capture stays instant, works
     offline — the parse is rules only (no model), an enhancement layer
     that patches the task a moment later. */
  const smartFile = async (id, text, before, held) => {
    setParsing(true);
    const now = new Date();
    const r = await Sync.parse(text, {
      today: todayKey(),
      people: state.people || [],
      lists: state.lists || [],
      /* What the calendar has left, so "can this be done now?" is a
         question with an answer. See capacitySnapshot. */
      days: capacitySnapshot(state, todayKey(), now.getHours() * 60 + now.getMinutes()),
    });
    setParsing(false);
    if (!r || r.error) return;
    /* The parser's full output, kept beside what the task ends up as.
       Any later divergence — a re-filed quadrant, a moved list, a
       rewritten title — is a correction, and corrections are the only
       training signal this app has. See functions/api/learn.js.

       Fields the user set by hand are left out entirely rather than
       recorded and then overridden: they pre-empted the parser rather
       than disagreeing with it, and learn.js correctly treats a field
       the parser never claimed as no disagreement at all. */
    const ai = { raw: text, title: r.title || null, quadrant: r.quadrant || null, personId: r.personId || null, at: Date.now() };
    if (!held?.due)    ai.due    = r.due    || null;
    if (!held?.listId) ai.listId = r.listId || null;

    setState(s => ({
      ...s,
      tasks: s.tasks.map(t => t.id === id ? {
        ...t,
        title:    r.title || t.title,
        quadrant: r.quadrant || t.quadrant,
        personId: r.personId || null,
        /* Stated beats inferred: a value typed into the picker stands. */
        due:    held?.due    ? t.due    : (r.due    || t.due),
        listId: held?.listId ? t.listId : (r.listId || t.listId),
        ai,
        modifiedAt: Date.now(),
      } : t),
    }));
    setFiled({ id, before, ...r, held });
  };

  /* Put the task back exactly as it was captured. Clearing `ai` too:
     an undo is a rejection of the whole filing, not a correction to
     learn a rule from. */
  const undo = () => {
    if (!filed) return;
    setState(s => ({ ...s, tasks: s.tasks.map(t => t.id === filed.id ? { ...t, ...filed.before, personId: null, ai: null, aiQuadrant: null, modifiedAt: Date.now() } : t) }));
    setFiled(null);
  };

  const submit = () => {
    const text = title.trim();
    if (!text) return;
    const id = `t-${Date.now()}`;
    /* Contextual defaults still apply where nothing was typed in — a
       capture made from a given day or list means something. Anything
       set in the picker is stated intent and outranks both. */
    const before = {
      title: text,
      due: (showPicker ? due : defaultDate) || null,
      quadrant: defaultQuadrant,
      listId: (showPicker ? listId : defaultListId) || 'l-inbox',
    };
    const held = showPicker ? touched : {};
    setState(s => ({
      ...s,
      tasks: [{ id, notes:'', ...before, done:false, created: Date.now(), modifiedAt: Date.now() }, ...s.tasks],
    }));
    /* The picker stays open — if you opened it once you are probably
       filing several, and re-opening it needs a blur and refocus the
       keyboard never gives you. Values reset so nothing leaks into the
       next capture. */
    setTitle(''); setFiled(null); resetFields();
    onAdded?.(before.title);
    if (Sync.configured()) smartFile(id, text, before, held);
  };

  const filedQuad = filed && resolveQuads(state).find(q => q.id === filed.quadrant);
  const filedList = filed && state.lists.find(l => l.id === filed.listId);

  return (
    <div className="card-soft capture mb-3 overflow-hidden">
      <div className="flex items-center gap-2 p-2.5">
        <I.plus className="w-4 h-4 text-bone-400 ml-1.5"/>
        <input ref={inputRef} value={title} onChange={e=>setTitle(e.target.value)} enterKeyHint="done"
          onKeyDown={e=>{ if (e.key==='Enter') submit(); if (e.key==='Escape') setOpen(false); }}
          onFocus={()=>showPicker && setOpen(true)}
          placeholder="Capture a task… e.g. dave needs the deck by friday"
          className="flex-1 bg-transparent text-sm text-bone-100 placeholder:text-bone-400/70"/>
        {parsing && <span data-testid="parse-status" className="text-[10px] font-mono tracking-wider text-bone-400">FILING…</span>}
        {title && <button onClick={submit} className="btn-primary text-xs !py-1.5 !px-4">Add</button>}
      </div>

      {/* Optional overrides, for when you are filing rather than dumping.
          Left empty the parser decides; set by hand it does not argue. */}
      {showPicker && open && (
        <div data-testid="capture-picker" className="border-t border-ink-700 p-2.5 fadeUp">
          <div className="flex gap-2 items-center text-xs flex-wrap">
            <input type="date" value={due} aria-label="Due date"
              onChange={e=>{ setDue(e.target.value); setTouched(t => ({ ...t, due: true })); }}
              className="min-w-[130px] bg-ink-800 border border-ink-700 rounded px-2 py-1 text-bone-100 font-mono"/>
            <select value={listId} aria-label="List"
              onChange={e=>{ setListId(e.target.value); setTouched(t => ({ ...t, listId: true })); }}
              className="flex-1 min-w-[110px] bg-ink-800 border border-ink-700 rounded px-2 py-1 text-bone-100">
              {state.lists.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
            {(touched.due || touched.listId) && (
              <button onClick={resetFields}
                className="btn px-2 py-1 rounded text-[10px] font-mono tracking-wider border border-ink-700 text-bone-400 hover:bg-ink-800">
                LET IT DECIDE
              </button>
            )}
          </div>
        </div>
      )}

      {/* Receipt — what it decided and why, so a filing you disagree
          with is visible immediately rather than discovered later. */}
      {filed && (
        <div data-testid="parse-receipt" className="border-t border-ink-700 px-3 py-2 flex items-start gap-2 fadeUp">
          <div className="flex-1 min-w-0">
            <div className="text-xs text-bone-100 truncate">
              <span className="font-semibold">{filedQuad?.title || filed.quadrant}</span>
              {filedList && <span style={{ color: filedList.color }}> · {filedList.name}</span>}
              {filed.personName && <span className="text-bone-400"> · {filed.personName}</span>}
              {filed.due && <span className="text-bone-400 font-mono"> · {filed.due}</span>}
            </div>
            <div className="text-[10px] text-bone-400/80 truncate">{(filed.why || []).join(' · ')}</div>
          </div>
          <button onClick={undo} className="btn px-2 py-1 rounded text-[10px] font-mono tracking-wider border border-ink-700 text-bone-400 hover:bg-ink-800 shrink-0">UNDO</button>
          <button onClick={()=>setFiled(null)} className="btn text-bone-400 hover:text-bone-100 shrink-0" aria-label="Dismiss"><I.x className="w-3.5 h-3.5"/></button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------
   TASK ROW
------------------------------------------------------------------- */
/* `subtasks` turns on the checklist dropdown. Only Tasks and the Matrix
   ask for it — Today's rows stay a single line. */
function TaskRow({ t, state, setState, compact, draggable, onDragStart, dayKey, subtasks: withSubtasks, card }) {
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const subs = t.subtasks || [];
  const subsDone = subs.filter(x => x.done).length;
  /* Whether this row's time picker is open. Rows sit in narrow columns —
     one open at a time, as with the habit checklist. */
  const [scheduling, setScheduling] = useState(false);
  const list = state.lists.find(l => l.id === t.listId);
  const q = resolveQuads(state).find(x => x.id === t.quadrant);
  const person = t.personId ? (state.people || []).find(p => p.id === t.personId) : null;
  const slot = slotForTask(state, t.id);

  const toggle = () => setState(s => toggleTaskDone(s, t.id));
  const remove = () => setState(s => deleteTask(s, t.id));

  return (
    <>
      <div
        draggable={draggable}
        onDragStart={(e)=>onDragStart && onDragStart(e, t)}
        data-testid="task-row"
        style={card ? { '--spine': list?.color || '#a8642f' } : undefined}
        className={card
          /* The café's library card: the list's colour as a book spine, the
             due date as a stamp. */
          ? `group card cafe-taskcard flex items-start gap-2.5 ${t.done ? 'done' : ''}`
          : `group flex items-start gap-2.5 px-2.5 py-2 rounded-lg hover:bg-ink-800/60 transition-colors ${t.done?'opacity-50':''}`}>
        {card && <span className="cafe-spine" style={{ background: list?.color || '#a8642f' }}/>}
        <button onClick={toggle} className={`tick mt-0.5 ${t.done?'on':''}`} aria-label="toggle">
          {t.done && <I.check className="w-3 h-3"/>}
        </button>
        <div className="flex-1 min-w-0">
          <div className={`text-sm leading-snug ${t.done ? 'line-through text-bone-400' : 'text-bone-100'} cursor-pointer`}
               onClick={()=>setEditing(true)}>
            {t.title}
          </div>
          {/* When it is booked in. The day comes too whenever it isn't the
              day you are already looking at — "14:00" on a row you are
              reading on Tuesday has to say which day it means. */}
          {slot && (
            <div className="font-mono text-[9px] text-bone-400 mt-0.5">
              {slot.date && slot.date !== dayKey ? `${slot.date} · ` : ''}{toHM(slot.start)}–{toHM(slot.end)}
            </div>
          )}
          {!compact && (
            <div className="flex items-center gap-2 mt-1 text-[10px] font-mono tracking-wider text-bone-400 flex-wrap">
              {t.due && <span className={t.due < todayKey() && !t.done ? 'text-combat' : ''}>{t.due}</span>}
              {q && <span className="px-1.5 rounded-sm border border-ink-700">{q.title.toUpperCase()}</span>}
              {person && <span className="text-character">@{person.name}</span>}
              {list && <span className={card ? undefined : 'ink-on-paper'} style={card ? undefined : { color: list.color }}>· {list.name}</span>}
            </div>
          )}
        </div>
        {card && cafeDueStamp(t.due, t.done) && (
          <span className="cafe-stamp shrink-0 mt-1" data-testid="due-stamp" style={{ color: cafeDueStamp(t.due, t.done).color }}>
            {cafeDueStamp(t.due, t.done).text}
          </span>
        )}
        {withSubtasks && (
          <button onClick={()=>setExpanded(v => !v)} data-testid="subtask-toggle"
            aria-expanded={expanded} aria-label={`Subtasks of ${t.title}`}
            title={expanded ? 'Hide subtasks' : 'Show subtasks'}
            className={`btn shrink-0 h-6 px-1.5 rounded flex items-center gap-1 mt-0.5 font-mono text-[10px] text-bone-400 ${subs.length || expanded ? '' : 'opacity-45 hover:opacity-100'}`}>
            {subs.length > 0 && <span className={subsDone === subs.length ? 'text-deen' : ''}>{subsDone}/{subs.length}</span>}
            <I.chev className={`w-3.5 h-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`}/>
          </button>
        )}
        {/* Booking a to-do into the day, from wherever you are reading it. */}
        <button onClick={()=>setScheduling(v => !v)}
          aria-label={slot ? `Reschedule ${t.title}` : `Add ${t.title} to the calendar`}
          title={slot ? 'Change the time' : 'Put it on the calendar'}
          className={`btn shrink-0 w-6 h-6 rounded flex items-center justify-center mt-0.5 ${slot ? '' : 'opacity-45 hover:opacity-100'}`}
          style={{ color: slot ? (list?.color || '#c9c6b8') : '#9a9788' }}>
          <I.clock className="w-3.5 h-3.5"/>
        </button>
        <button onClick={remove} aria-label={`Delete ${t.title}`}
          className="sm:opacity-0 group-hover:opacity-100 text-bone-400 hover:text-combat transition-opacity shrink-0">
          <I.x className="w-4 h-4"/>
        </button>
      </div>
      {withSubtasks && expanded && (
        <SubtaskList t={t} subs={subs} setState={setState}/>
      )}
      {scheduling && (
        <TaskSlotPicker task={t} slot={slot} defaultDate={dayKey}
          onClose={()=>setScheduling(false)}
          onSave={(next)=>{ setState(s => saveTaskWithSlot(s, t, next)); setScheduling(false); }}/>
      )}
      {editing && <TaskEditModal t={t} state={state} setState={setState} onClose={()=>setEditing(false)}/>}
    </>
  );
}

/* The dropdown under a task row: tick, delete, and add on Enter. */
function SubtaskList({ t, subs, setState }) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const title = draft.trim();
    if (!title) return;
    setState(s => addSubtask(s, t.id, title));
    setDraft('');
  };
  return (
    <div data-testid="subtask-list" className="ml-9 mr-2 mb-1.5 pl-2 border-l border-ink-700 space-y-0.5">
      {subs.map(st => (
        <div key={st.id} data-testid="subtask-row" className="flex items-center gap-2 py-0.5">
          <button onClick={()=>setState(s => toggleSubtask(s, t.id, st.id))}
            className={`tick ${st.done ? 'on' : ''}`} aria-label={`Toggle ${st.title}`}>
            {st.done && <I.check className="w-3 h-3"/>}
          </button>
          <span className={`flex-1 min-w-0 text-xs leading-snug ${st.done ? 'line-through text-bone-400' : 'text-bone-200'}`}>{st.title}</span>
          <button onClick={()=>setState(s => removeSubtask(s, t.id, st.id))} aria-label={`Delete ${st.title}`}
            className="opacity-50 hover:opacity-100 text-bone-400 hover:text-combat transition-opacity shrink-0">
            <I.x className="w-3.5 h-3.5"/>
          </button>
        </div>
      ))}
      <div className="flex items-center gap-2 py-0.5">
        <I.plus className="w-3.5 h-3.5 text-bone-400 shrink-0"/>
        <input value={draft} onChange={e=>setDraft(e.target.value)}
          onKeyDown={e=>{ if (e.key === 'Enter') add(); }}
          placeholder="Add subtask…" aria-label={`Add subtask to ${t.title}`}
          className="flex-1 min-w-0 bg-transparent text-xs text-bone-100 placeholder:text-bone-400/70 outline-none py-1"/>
      </div>
    </div>
  );
}

const TASK_SLOT_MINS = [5, 10, 15, 30, 45, 60, 90, 120];

/* Inline day-time-and-length picker, for booking a to-do into the day
   without leaving the list you are looking at. The task editor does the
   same thing alongside everything else about the task. Mirrors
   HabitSlotPicker, with a date — a task happens once. */
function TaskSlotPicker({ task, slot, defaultDate, onClose, onSave }) {
  const [on,  setOn]  = useState(slot?.date || task.due || defaultDate || todayKey());
  const [at,  setAt]  = useState(slot ? toHM(slot.start) : '09:00');
  const [len, setLen] = useState(slot ? Math.max(5, slot.end - slot.start) : 30);
  const [alerts, setAlerts] = useState(slot?.alerts === true);

  return (
    <div data-testid="task-slot-picker" className="mt-1 mb-1.5 mx-1.5 p-2 rounded-lg border border-ink-700 bg-ink-800/50 fadeUp">
      <div className="flex items-center gap-1.5 flex-wrap">
        <input type="date" value={on} aria-label={`Day for ${task.title}`}
          onChange={e=>setOn(e.target.value)}
          className="bg-ink-800 border border-ink-700 rounded px-2 py-1 text-xs text-bone-100 font-mono min-w-0"/>
        <input type="time" value={at} aria-label={`Time for ${task.title}`}
          onChange={e=>setAt(e.target.value)}
          className="bg-ink-800 border border-ink-700 rounded px-2 py-1 text-xs text-bone-100 font-mono min-w-0"/>
        <select value={len} aria-label={`Length for ${task.title}`} onChange={e=>setLen(Number(e.target.value))}
          className="bg-ink-800 border border-ink-700 rounded px-1.5 py-1 text-xs text-bone-100">
          {TASK_SLOT_MINS.map(m => <option key={m} value={m}>{m}m</option>)}
          {!TASK_SLOT_MINS.includes(len) && <option value={len}>{len}m</option>}
        </select>
        <button disabled={!on}
          onClick={()=>onSave({ date: on, start: fromHM(at), end: (fromHM(at) + len) % 1440, alerts })}
          className={`btn px-2 py-1 rounded text-[10px] font-mono tracking-wider bg-strategy text-ink-950 font-semibold ${on ? '' : 'opacity-40'}`}>
          {slot ? 'MOVE' : 'ADD'}
        </button>
        <BlockAlertToggle compact on={alerts} onChange={setAlerts}/>
        {slot && (
          <button onClick={()=>onSave(null)}
            className="btn px-2 py-1 rounded text-[10px] font-mono tracking-wider border border-ink-700 text-bone-400 hover:text-combat">
            OFF
          </button>
        )}
        <button onClick={onClose} aria-label="Close" className="btn text-bone-400 hover:text-bone-100 ml-auto shrink-0">
          <I.x className="w-3 h-3"/>
        </button>
      </div>
      <div className="text-[9px] text-bone-400/70 mt-1.5 leading-snug">
        Sits on that day's timeline. Alert: 15 and 5 minutes before, and 5 before the end.
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------
   TASK EDIT MODAL
------------------------------------------------------------------- */
function TaskEditModal({ t, state, setState, onClose }) {
  const [title, setTitle] = useState(t.title);
  const [notes, setNotes] = useState(t.notes || '');
  const [due,   setDue]   = useState(t.due || '');
  const [quadrant, setQuadrant] = useState(t.quadrant || 'plan');
  const [listId, setListId] = useState(t.listId || 'l-inbox');
  const [reminder, setReminder] = useState(t.reminder || '');

  /* The task's slot on the calendar, if it has one. Held as a day, a time
     and a length rather than start/end minutes because that is how you
     think about it: "Thursday, 14:00, an hour". */
  const existingSlot = slotForTask(state, t.id);
  const [slotOn,  setSlotOn]  = useState(existingSlot?.date || t.due || todayKey());
  const [slotAt,  setSlotAt]  = useState(existingSlot ? toHM(existingSlot.start) : '');
  const [slotFor, setSlotFor] = useState(existingSlot ? Math.max(5, existingSlot.end - existingSlot.start) : 30);
  const [slotAlerts, setSlotAlerts] = useState(existingSlot?.alerts === true);

  const save = () => {
    setState(s => {
      /* Read the task back out of state rather than trusting the copy
         this modal opened with — a sync may have landed since. */
      const cur = s.tasks.find(x => x.id === t.id) || t;
      const next = { ...cur, title: title.trim(), notes, due: due||null, quadrant, listId, reminder: reminder||null, modifiedAt: Date.now() };
      const start = slotAt ? fromHM(slotAt) : null;
      /* REMOVE — clearing the time — is the way off the calendar. An
         emptied date field falls back rather than silently unbooking it. */
      const day = slotOn || cur.due || todayKey();
      /* The slot travels with the save so the task and its block can never
         be written apart. null means "not on the calendar". */
      return saveTaskWithSlot(s, next,
        start === null ? null : { date: day, start, end: (start + slotFor) % 1440, alerts: slotAlerts });
    });
    onClose();
  };
  return (
    <Modal onClose={onClose} title="Edit task">
      <Field label="Title">
        <input autoFocus value={title} onChange={e=>setTitle(e.target.value)} aria-label="Task title"
          className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100"/>
      </Field>
      <Field label="Notes">
        <textarea rows={3} value={notes} onChange={e=>setNotes(e.target.value)}
          className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 text-sm scrollbar"/>
      </Field>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Field label="Due">
          <input type="date" value={due} onChange={e=>setDue(e.target.value)}
            className="w-full bg-ink-800 border border-ink-700 rounded-lg px-2 py-2 text-bone-100 font-mono text-sm"/>
        </Field>
        <Field label="Quadrant">
          <select value={quadrant} onChange={e=>setQuadrant(e.target.value)}
            className="w-full bg-ink-800 border border-ink-700 rounded-lg px-2 py-2 text-bone-100 text-sm">
            {resolveQuads(state).map(q => <option key={q.id} value={q.id}>{q.title}</option>)}
          </select>
        </Field>
        <Field label="List">
          <select value={listId} onChange={e=>setListId(e.target.value)}
            className="w-full bg-ink-800 border border-ink-700 rounded-lg px-2 py-2 text-bone-100 text-sm">
            {state.lists.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </Field>
      </div>
      {/* A task with a slot in the day is a block on the timeline, and can
          carry the block alerts — 15 and 5 minutes before, 5 before the end
          — in place of a reminder of its own. Per item: see BlockAlertToggle. */}
      <Field label="On the calendar (optional)">
        <div className="flex items-center gap-2 flex-wrap">
          <input type="date" value={slotOn} aria-label="Calendar day"
            onChange={e=>setSlotOn(e.target.value)}
            className="bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 font-mono text-sm min-w-0"/>
          <input type="time" value={slotAt} aria-label="Calendar time"
            onChange={e=>setSlotAt(e.target.value)}
            className="bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 font-mono text-sm min-w-0"/>
          {slotAt && (
            <select value={slotFor} aria-label="Length" onChange={e=>setSlotFor(Number(e.target.value))}
              className="bg-ink-800 border border-ink-700 rounded-lg px-2 py-2 text-bone-100 text-sm">
              {TASK_SLOT_MINS.map(m => <option key={m} value={m}>{m} min</option>)}
              {!TASK_SLOT_MINS.includes(slotFor) && <option value={slotFor}>{slotFor} min</option>}
            </select>
          )}
          {slotAt
            ? <button onClick={()=>setSlotAt('')} className="text-[10px] font-mono tracking-wider text-bone-400 hover:text-combat shrink-0">REMOVE</button>
            : <span className="text-[10px] font-mono text-bone-400">Not on the calendar</span>}
        </div>
        <div className="text-[10px] text-bone-400/80 mt-1.5">
          {slotAt
            ? 'Sits on that day alongside blocks, habits and prayer times.'
            : 'When are you actually going to do it? Give it a time and it shows up on your day.'}
        </div>
        {slotAt && (
          <div className="mt-2.5">
            <BlockAlertToggle on={slotAlerts} onChange={setSlotAlerts} notifOn={!!state.ui?.notif}/>
          </div>
        )}
      </Field>
      <Field label="Remind me (optional)">
        <div className="flex items-center gap-2">
          <input type="datetime-local" value={reminder} onChange={e=>setReminder(e.target.value)}
            className="flex-1 bg-ink-800 border border-ink-700 rounded-lg px-2 py-2 text-bone-100 font-mono text-sm"/>
          {reminder && <button onClick={()=>setReminder('')} className="text-[10px] font-mono tracking-wider text-bone-400 hover:text-combat flex-shrink-0">CLEAR</button>}
        </div>
      </Field>
      <div className="flex justify-end gap-2 pt-2">
        <button onClick={onClose} className="btn-ghost text-sm">Cancel</button>
        <button onClick={save} className="btn-primary !bg-bone-100 !text-ink-950 text-sm">Save</button>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------
   HABIT CHECKLIST (Today view)
------------------------------------------------------------------- */
/* Inline time-and-length picker, for putting a habit on the day without
   leaving the list you are looking at. The full editor in Habits does the
   same thing alongside everything else about the habit. */
/* A habit's routine for the selected day, under the habit: one line that
   says which routine is due now and how far through it you are, which
   opens into its steps. When a habit has more than one routine that day
   (skincare, morning and evening) the others are a tap away. */
function RoutineFor({ h, state, setState, dKey, color, defaultOpen = false, open: openProp, onOpen }) {
  const list = routinesOn(h, parseKey(dKey).getDay());
  const cur  = currentRoutine(list, dKey);
  const [openSelf, setOpenSelf] = useState(defaultOpen);
  const open = openProp ?? openSelf;
  const setOpen = onOpen || setOpenSelf;
  const [pick, setPick]     = useState(null);
  if (!cur) return null;
  const v = list.find(x => x.id === pick) || cur;
  const log = state.logs?.[dKey] || {};
  const done = routineDone(log, h, v);
  const isToday = dKey === todayKey();
  return (
    <div data-testid="routine" data-habit={h.id} className="mt-1">
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
        data-testid="routine-toggle"
        className="btn w-full flex items-center gap-1.5 text-left text-xs text-bone-300 py-1 px-1.5 rounded hover:bg-ink-800/60">
        <I.chev className={`w-3 h-3 shrink-0 transition-transform ${open ? '' : '-rotate-90'}`}/>
        <span className="truncate" data-testid="routine-name">{routineName(v)}</span>
        {v.label?.trim() && v.part && v.part !== 'any' && (
          <span className="text-bone-400 shrink-0">· {routinePartLabel(v.part)}</span>
        )}
        <span className="ml-auto font-mono text-[10px] shrink-0" data-testid="routine-progress"
          style={{ color: done === v.steps.length ? color : undefined }}>{done}/{v.steps.length}</span>
      </button>
      {open && (
        <div className="mt-1 ml-1.5 pl-3 border-l" style={{ borderColor: `${color}55` }}>
          {list.length > 1 && (
            <div className="flex gap-1.5 flex-wrap mb-1.5" role="group" aria-label={`${h.name} routines`}>
              {list.map(x => (
                <button key={x.id} type="button" onClick={() => setPick(x.id)} aria-pressed={x.id === v.id}
                  data-testid="routine-pick"
                  className="btn px-2 py-0.5 rounded-full text-[11px] border"
                  style={x.id === v.id ? { borderColor: color, color } : { borderColor: 'var(--s3)', color: '#9a9788' }}>
                  {routineName(x)}{routineDone(log, h, x) === x.steps.length ? ' ✓' : isToday && x.id === cur.id ? ' · now' : ''}
                </button>
              ))}
            </div>
          )}
          <ul className="space-y-0.5">
            {v.steps.map(st => (
              <li key={st.id}><RoutineStep h={h} st={st} state={state} setState={setState} dKey={dKey} color={color}/></li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/* One step of a routine. A plain step is a tick; a workout step (see
   parseStep) is a row per set or round: reps and weight to log, or a
   countdown to run, and the step ticks itself when every one is done. */
function RoutineStep({ h, st, state, setState, dKey, color }) {
  const { name, plan } = useMemo(() => parseStep(st.text), [st.text]);
  const on = !!(state.logs?.[dKey] || {})[stepLogId(h.id, st.id)];
  if (!plan) return (
    <button type="button" data-testid="routine-step" aria-pressed={on}
      aria-label={`${on ? 'Untick' : 'Tick'} ${st.text}`}
      onClick={() => setState(s => toggleRoutineStep(s, dKey, h, st.id))}
      className="btn w-full flex items-start gap-2 text-left py-1 px-1 rounded hover:bg-ink-800/60">
      <span className="mt-0.5 w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0"
        style={on ? { background: color, borderColor: color } : { borderColor: 'var(--s4)' }}>
        {on && <I.check className="w-2.5 h-2.5" style={{ color: '#0a0a0b' }}/>}
      </span>
      <span className={`text-[13px] leading-snug ${on ? 'line-through text-bone-400' : 'text-bone-100'}`}>{st.text}</span>
    </button>
  );
  const log  = (state.workoutLogs || []).find(w => w.id === workoutLogId(dKey, h.id, st.id));
  const last = lastWorkout(state, h.id, st.id, dKey);
  const done = Array.from({ length: plan.sets }, (_, i) => !!log?.sets?.[i]?.done).filter(Boolean).length;
  const lastText = last && last.sets.filter(x => x.done).map(x =>
    plan.kind === 'timed' ? (x.weight ? `${x.weight}${plan.unit}` : '✓') : `${x.weight ? `${x.weight}×` : ''}${x.reps ?? '–'}`).join(' · ');
  return (
    <div className="py-1.5 px-1" data-testid="workout-step" data-step={st.id} data-done={on ? '1' : '0'}>
      <div className="flex items-baseline gap-2">
        <span className={`text-[13px] font-medium leading-snug flex-1 min-w-0 ${on ? 'text-bone-400 line-through' : 'text-bone-100'}`}>{name}</span>
        <span className="font-mono text-[10px] shrink-0" style={{ color: on ? color : undefined }} data-testid="workout-progress">
          {done}/{plan.sets}
        </span>
      </div>
      <div className="text-[11px] text-bone-400 leading-snug">
        <span data-testid="workout-plan">{planSummary(plan)}</span>
        {lastText && <span data-testid="workout-last"> · last {DAY_SHORT[parseKey(last.date).getDay()]}: {lastText}</span>}
      </div>
      {plan.kind === 'emom' && (
        <EmomClock every={plan.every} rounds={plan.sets} label={name} color={color}
          onRound={(i) => setState(s => {
            /* The minute is up: that round is done, at what's in its row. */
            const cur = (s.workoutLogs || []).find(w => w.id === workoutLogId(dKey, h.id, st.id))?.sets?.[i];
            if (cur?.done) return s;
            return logWorkoutSet(s, dKey, h.id, st.id, i, { done: true, reps: cur?.reps ?? plan.reps ?? null,
              weight: cur?.weight ?? plan.weight ?? last?.sets?.[i]?.weight ?? null }, plan.sets);
          })}/>
      )}
      <div className="mt-1 space-y-1">
        {Array.from({ length: plan.sets }, (_, i) => (
          <WorkoutSet key={i} i={i} name={name} plan={plan} saved={log?.sets?.[i]} prev={last?.sets?.[i]} color={color}
            onSave={(patch) => setState(s => logWorkoutSet(s, dKey, h.id, st.id, i, patch, plan.sets))}/>
        ))}
      </div>
    </div>
  );
}

/* One set or round: what you did, and the tick. Values are drafts until
   the tick, which records them; a done set can still be corrected. */
function WorkoutSet({ i, name, plan, saved, prev, color, onSave }) {
  const weighted = plan.weight != null || prev?.weight != null || saved?.weight != null || plan.kind !== 'timed';
  const [reps, setReps] = useState(() => String(saved?.reps ?? plan.reps ?? ''));
  const [weight, setWeight] = useState(() => String(saved?.weight ?? plan.weight ?? prev?.weight ?? ''));
  const done = !!saved?.done;
  const repsRef = useRef(null), timeUsed = useRef(0);
  const num = (v) => v.trim() === '' || isNaN(Number(v)) ? null : Number(v);
  const values = () => ({ ...(plan.kind !== 'timed' ? { reps: num(reps) } : {}), ...(weighted ? { weight: num(weight) } : {}),
    /* An AMRAP keeps how long it ran, when the clock was used. */
    ...(plan.kind === 'amrap' && timeUsed.current ? { secs: timeUsed.current } : {}) });
  /* What you type is kept as you leave the box — for a done set, a
     correction; for one still to do, what it will be ticked at (an EMOM's
     minute ticks its round by itself). */
  const commit = () => {
    const v = values();
    if (Object.keys(v).some(k => (saved?.[k] ?? null) !== v[k])) onSave(v);
  };
  const label = plan.kind === 'timed' || (plan.kind === 'emom' && plan.every !== 60) ? `Round ${i + 1}`
              : plan.kind === 'emom' ? `Min ${i + 1}` : `Set ${i + 1}`;
  const aria = `${name} ${label.toLowerCase()}`;
  const clock = plan.kind === 'timed' || plan.kind === 'amrap';
  const box = 'bg-ink-800 border border-ink-700 rounded px-1.5 py-0.5 text-xs text-bone-100 font-mono text-center';
  return (
    <div className="flex items-center gap-1.5" data-testid="workout-set" data-done={done ? '1' : '0'}>
      <span className="text-[11px] text-bone-400 w-11 shrink-0">{label}</span>
      {(plan.kind === 'timed' || plan.kind === 'amrap') && (
        <RoundTimer secs={plan.secs} label={aria} color={color} onTime={(n) => { timeUsed.current = n; }}
          onFinish={plan.kind === 'timed' ? (!done ? () => onSave({ done: true, ...values() }) : null)
                                          : () => repsRef.current?.focus()}/>
      )}
      {plan.kind !== 'timed' && (
        <input ref={repsRef} value={reps} onChange={e => setReps(e.target.value)} onBlur={commit} inputMode="numeric"
          aria-label={`${aria} reps`} placeholder={plan.kind === 'amrap' ? 'max' : 'reps'} className={`${box} w-11 min-w-0`}/>
      )}
      {weighted && <>
        {plan.kind !== 'timed' && <span className="text-[10px] text-bone-400">×</span>}
        <input value={weight} onChange={e => setWeight(e.target.value)} onBlur={commit} inputMode="decimal"
          aria-label={`${aria} weight`} placeholder={clock ? plan.unit : '–'} className={`${box} w-12 min-w-0`}/>
        {/* With a clock in the row there's no room for the unit beside the box; it's in the box. */}
        {!clock && <span className="text-[10px] text-bone-400">{plan.unit}</span>}
      </>}
      <button type="button" aria-pressed={done} aria-label={`${done ? 'Undo' : 'Done'}: ${aria}`}
        onClick={() => onSave(done ? { done: false } : { done: true, ...values() })}
        className="btn ml-auto w-6 h-6 rounded-full border flex items-center justify-center shrink-0"
        style={done ? { background: color, borderColor: color, color: '#0a0a0b' } : { borderColor: 'var(--s4)', color: 'var(--s4)' }}>
        <I.check className="w-3 h-3"/>
      </button>
    </div>
  );
}

/* An EMOM's one clock: it runs the whole block, chimes on every minute
   (or every two, for E2MOM), and each minute that ends ticks its round. */
function EmomClock({ every, rounds, label, color, onRound }) {
  const total = every * rounds;
  const [run, setRun] = useState({ since: null, banked: 0 });
  const [, tick] = useState(0);
  const reported = useRef(0);
  const used = Math.min(total, run.banked + (run.since ? Math.floor((Date.now() - run.since) / 1000) : 0));
  const finished = used >= total;
  useEffect(() => {
    if (!run.since) return;
    const id = setInterval(() => tick(n => n + 1), 250);
    return () => clearInterval(id);
  }, [run.since]);
  useEffect(() => {
    const ended = Math.min(rounds, Math.floor(used / every));
    if (ended <= reported.current) return;
    for (let i = reported.current; i < ended; i++) onRound(i);
    reported.current = ended;
    ToneCue.play(ended >= rounds ? 'done' : 'top');
    try { navigator.vibrate?.(200); } catch {}
    if (ended >= rounds) setRun({ since: null, banked: total });
  });
  const toggle = () => {
    ToneCue.unlock();
    if (run.since) return setRun({ since: null, banked: used });
    if (finished) reported.current = 0;
    setRun({ since: Date.now(), banked: finished ? 0 : used });
  };
  const round = Math.min(rounds, Math.floor(used / every) + 1);
  const state = run.since ? 'Pause' : used === 0 ? 'Start' : finished ? 'Restart' : 'Resume';
  return (
    <button type="button" onClick={toggle} data-testid="emom-clock" data-running={run.since ? '1' : '0'}
      aria-label={`${state} EMOM: ${label}`}
      className="btn mt-1 w-full px-3 py-1.5 rounded-lg border text-xs font-mono flex items-center gap-2"
      style={run.since ? { borderColor: color, color } : { borderColor: 'var(--s4)' }}>
      {run.since ? CAFE_PAUSE : CAFE_PLAY}
      <span data-testid="emom-status">
        {finished ? 'Done' : used === 0 ? `Start · ${fmtDur(total)}` : `${every === 60 ? 'Min' : 'Round'} ${round} of ${rounds}`}
      </span>
      {!finished && used > 0 && <span className="ml-auto" data-testid="emom-left">{fmtMMSS(every - (used % every))}</span>}
    </button>
  );
}

/* The clock on a timed round or an AMRAP set. With `secs` it counts down
   and chimes at zero (a round, or an AMRAP's time cap); without, it is a
   stopwatch, for an AMRAP with no cap. Runs against the clock, not a
   counter, so a backgrounded tab loses no time. `onTime` hears the
   seconds used, for the set's record. */
function RoundTimer({ secs, label, color, onFinish, onTime }) {
  const down = secs > 0;
  const [run, setRun] = useState({ since: null, banked: 0 });
  const [, tick] = useState(0);
  const finished = useRef(false);
  const used = Math.min(down ? secs : Infinity, run.banked + (run.since ? Math.floor((Date.now() - run.since) / 1000) : 0));
  const shown = down ? secs - used : used;
  useEffect(() => {
    if (!run.since) return;
    const id = setInterval(() => tick(n => n + 1), 250);
    return () => clearInterval(id);
  }, [run.since]);
  useEffect(() => { onTime?.(used); }, [used]);
  useEffect(() => {
    if (down && run.since && used >= secs && !finished.current) {
      finished.current = true;
      setRun({ since: null, banked: secs });
      ToneCue.play('done');
      try { navigator.vibrate?.([200, 100, 200]); } catch {}
      onFinish?.();
    }
  });
  const toggle = () => {
    ToneCue.unlock();
    if (run.since) return setRun({ since: null, banked: used });
    finished.current = false;
    setRun({ since: Date.now(), banked: down && used >= secs ? 0 : used });
  };
  const state = run.since ? 'Pause' : used === 0 ? 'Start' : down && used >= secs ? 'Restart' : 'Resume';
  return (
    <button type="button" onClick={toggle} data-testid="round-timer" data-running={run.since ? '1' : '0'}
      aria-label={`${state} ${down ? 'timer' : 'stopwatch'}: ${label}`}
      className="btn px-2 py-0.5 rounded-full border text-xs font-mono flex items-center gap-1"
      style={run.since ? { borderColor: color, color } : { borderColor: 'var(--s4)' }}>
      {run.since ? CAFE_PAUSE : CAFE_PLAY}<span data-testid="round-timer-left">{fmtMMSS(shown)}</span>
    </button>
  );
}

/* Editing a habit's routines: a card per routine — what it's called,
   when it's for (part of the day and which days), and its steps, one per
   line, so a list copied out of your notes pastes straight in. */
/* One step per line; bullets, numbers and checkboxes copied from notes go. */
const stepLines = (text) => text.split('\n').map(x => x.replace(/^\s*(?:[-*•]|\d+[.)]\s|\[[ xX]?\])\s*/, '').trim()).filter(Boolean);
const newRoutineId = () => `r-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const routineToDraft = (v) => ({ id: v.id, label: v.label || '', part: v.part || 'any', days: v.days || [],
  text: (v.steps || []).map(st => st.text).join('\n'), steps: v.steps || [] });
function routineFromDraft(d) {
  /* A step keeps its id while its text is unchanged, so editing one step
     doesn't untick the others you've done today. */
  const pool = [...d.steps];
  const nameOf = (x) => parseStep(x).name.toLowerCase();
  const steps = stepLines(d.text)
    .map((text, i) => {
      /* Same text, or failing that the same exercise — "Bench press 4x8
         @60kg" moved to 62.5kg is still the bench press, and keeps its
         history for "last time". */
      let k = pool.findIndex(st => st.text === text);
      if (k < 0) k = pool.findIndex(st => nameOf(st.text) === nameOf(text));
      const id = k >= 0 ? pool.splice(k, 1)[0].id : `s-${Date.now().toString(36)}${i}${Math.random().toString(36).slice(2, 5)}`;
      return { id, text };
    });
  return { id: d.id, label: d.label.trim(), part: d.part, days: d.days, steps };
}

function RoutineEditor({ drafts, setDrafts, habitDays }) {
  const set = (id, patch) => setDrafts(ds => ds.map(d => d.id === id ? { ...d, ...patch } : d));
  const add = () => setDrafts(ds => [...ds, { id: newRoutineId(), label: '', part: 'any', days: [], text: '', steps: [] }]);
  return (
    <div className="space-y-2.5" data-testid="routine-editor">
      {drafts.map((d, i) => (
        <div key={d.id} className="p-2.5 rounded-lg border border-ink-700 bg-ink-900/40" data-testid="routine-draft">
          <div className="flex gap-2 items-center">
            <input value={d.label} onChange={e => set(d.id, { label: e.target.value })}
              aria-label={`Routine ${i + 1} name`} placeholder="Name, e.g. Push day or Retinol night"
              className="flex-1 min-w-0 bg-ink-800 border border-ink-700 rounded-lg px-2.5 py-1.5 text-sm text-bone-100"/>
            <select value={d.part} onChange={e => set(d.id, { part: e.target.value })} aria-label={`Routine ${i + 1} time of day`}
              className="bg-ink-800 border border-ink-700 rounded-lg px-2 py-1.5 text-sm text-bone-100">
              {ROUTINE_PARTS.map(x => <option key={x.id} value={x.id}>{x.label}</option>)}
            </select>
            <button type="button" onClick={() => setDrafts(ds => ds.filter(x => x.id !== d.id))}
              aria-label={`Remove routine ${i + 1}`} className="btn text-bone-400 hover:text-combat shrink-0">
              <I.trash className="w-4 h-4"/>
            </button>
          </div>
          <div className="flex gap-1 flex-wrap mt-2" role="group" aria-label={`Routine ${i + 1} days`}>
            {WEEK_DOWS.filter(w => habitDays.includes(w)).map(w => {
              const on = !d.days.length || d.days.includes(w);
              return (
                <button key={w} type="button" aria-pressed={on}
                  onClick={() => {
                    const cur = d.days.length ? d.days : habitDays;
                    const next = on ? cur.filter(x => x !== w) : [...cur, w].sort();
                    if (!next.length) return;
                    set(d.id, { days: next.length === habitDays.length ? [] : next });
                  }}
                  className={`btn px-2 py-1 rounded-md text-[11px] font-mono ${on ? 'bg-strategy text-ink-950 font-semibold' : 'border border-ink-700 text-bone-400'}`}>
                  {DAY_SHORT[w]}
                </button>
              );
            })}
          </div>
          <textarea value={d.text} onChange={e => set(d.id, { text: e.target.value })} rows={Math.min(8, Math.max(3, d.text.split('\n').length + 1))}
            aria-label={`Routine ${i + 1} steps`} placeholder={'One step per line — paste it from your notes\nCleanser\nVitamin C serum\nSPF 50'}
            className="mt-2 w-full bg-ink-800 border border-ink-700 rounded-lg px-2.5 py-2 text-sm text-bone-100 leading-relaxed"/>
          {stepLines(d.text).some(x => parseStep(x).plan) && (
            <ul className="mt-1.5 space-y-0.5 text-[11px] text-bone-400" data-testid="routine-preview">
              {stepLines(d.text).map((x, k) => { const { name, plan } = parseStep(x); return plan && (
                <li key={k}><span className="text-bone-300">{name}</span> — {planSummary(plan)}</li>
              ); })}
            </ul>
          )}
        </div>
      ))}
      <button type="button" onClick={add} data-testid="routine-add"
        className="btn-ghost text-sm flex items-center gap-1.5"><I.plus className="w-4 h-4"/>{drafts.length ? 'Add another routine' : 'Add a routine'}</button>
      {drafts.length > 0 && (
        <div className="text-[11px] text-bone-400 leading-snug">
          Different routine on different days or times? Add one for each. The habit shows the one due now.
          For workouts, write it as you would in your notes: <span className="font-mono">Squat 5x5 @100kg</span>,{' '}
          <span className="font-mono">Plank 3 x 1min</span>, <span className="font-mono">Pull-ups AMRAP x3</span>,{' '}
          <span className="font-mono">AMRAP 10 min: burpees</span>, <span className="font-mono">Burpees AMRAP 3 x 5min</span>,{' '}
          <span className="font-mono">EMOM 10 min: 5 pull-ups</span>, <span className="font-mono">E2MOM 12 min: 3 cleans @60kg</span>.
          An AMRAP with no time gets a stopwatch.
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------
   HABITS  ─ the day's habits, as a list you can tick
   ------------------------------------------------------------------
   This tab used to be a wall of read-only pillar cards: five columns of
   heatmaps you could look at but not touch, so the only place in the
   whole app you could actually tick a habit off was Today. Ticking
   lives here too now — the same write, toggleHabitLog, that the
   checklist and the timeline use — which turns this into somewhere you
   can stand while doing the day rather than somewhere you visit to add
   a habit and then leave.

   It reads the selected date the header and Today already share, so a
   day chosen in one place is still the day in the other, and the week
   strip moves both.
------------------------------------------------------------------- */
const HABIT_WINDOW_DAYS = 30;

/* The `n` days ending on `end`, each marked with whether this habit was
   scheduled that day and whether it got done. */
function habitWindow(state, h, end, n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = addDays(end, -i);
    const k = fmtKey(d);
    out.push({ k, scheduled: h.days.includes(d.getDay()), done: !!(state.logs[k] || {})[h.id] });
  }
  return out;
}

/* Scheduled days done in a run ending on `end`, with missed sessions
   forgiven by the same tiered grace as the day streak (graceRun).
   Unscheduled days are stepped over rather than breaking the run — a
   Monday-only habit has a streak of three after three Mondays, not a
   streak of one. Looks back at most a year, walked forwards so the
   allowance comes from the run built before a miss.

   The end day being scheduled but not yet ticked doesn't zero the run:
   at nine in the morning a three-day streak is still three days, and
   ticking today turns it into four. Reporting 0 until the moment you
   tick would mean every streak in the app reads zero for most of the
   day it is describing. */
function habitStreakRun(state, h, end) {
  const endKey = fmtKey(end), today = todayKey();
  const days = [];
  for (let i = 365; i >= 0; i--) {
    const d = addDays(end, -i), k = fmtKey(d);
    const out = !h.days.includes(d.getDay()) ? 'skip'
      : (state.logs[k] || {})[h.id] ? 'hit'
      : (k === endKey || k >= today || holidayOn(state, k) || habitResting(state, h, k)) ? 'skip' : 'miss';
    days.push({ k, out });
  }
  return graceRun(days);
}
const habitStreak = (state, h, end) => habitStreakRun(state, h, end).streak;

const MILESTONE_STORE_KEY = 'madinah_habit_milestones_v1';
const HABIT_MILESTONES = [22, 44, 66];
const MILESTONE_MSG = [
  (n, s) => ({ title: `${n} — foundation built`,  body: `${s} sessions straight. You've built it — consider adding a day or extending the session.` }),
  (n, s) => ({ title: `${n} — halfway locked`,     body: `${s} sessions in a row. Halfway to automatic. Push it further.` }),
  (n, s) => ({ title: `${n} — locked in.`,         body: `${s} sessions. This one belongs to you now.` }),
];

/* Scales the 22/44/66 milestones so non-daily habits reach each level after
   the same calendar duration as a daily habit would — a 3×/week habit hits
   level 1 after ~3 weeks (10 sessions) instead of needing 22 sessions (7 weeks). */
function habitMilestoneThresholds(h) {
  const n = (h.days || []).length;
  if (n === 0 || n === 7) return HABIT_MILESTONES;
  return HABIT_MILESTONES.map(m => Math.max(1, Math.ceil(m * n / 7)));
}

/* A milestone is news on the day it is reached, not forever after.

   Which milestones have been announced is remembered per device, in
   localStorage — and that goes whenever the app's storage does (a
   reinstall, iOS clearing it), which is exactly when the sync token has to
   be entered again. The habits then came back from the server with
   months-long streaks, every milestone looked "never announced", and they
   all fired at once.

   So the record is no longer what decides. A milestone is announced only
   if the streak has just reached it — it was still short of it two days
   ago (two, so a late-night tick noticed the next morning still counts).
   One reached longer ago than that is history: marked as seen, silently. */
function checkHabitMilestones(state) {
  if (!notifEnabled()) return;
  const today = new Date(todayKey()), before = addDays(today, -2);
  let store;
  try { store = JSON.parse(localStorage.getItem(MILESTONE_STORE_KEY) || '{}'); }
  catch { store = {}; }
  let changed = false;
  for (const h of (state.habits || [])) {
    const thresholds = habitMilestoneThresholds(h);
    /* Store key uses the original 22/44/66 index so existing milestones
       are not re-fired when a habit's schedule changes. */
    const pending = thresholds.map((t, i) => ({ t, i, key: `${h.id}-${HABIT_MILESTONES[i]}` })).filter(x => !store[x.key]);
    if (!pending.length) continue;
    const streak = habitStreak(state, h, today);
    if (streak < pending[0].t) continue;
    const then = habitStreak(state, h, before);
    for (const { t, i, key } of pending) {
      if (streak < t) continue;
      if (then < t) {
        const m = MILESTONE_MSG[i](h.name, streak);
        showNotificationViaSW(m.title, m.body, `habit-ms-${key}`);
      }
      store[key] = Date.now();
      changed = true;
    }
  }
  if (changed) try { localStorage.setItem(MILESTONE_STORE_KEY, JSON.stringify(store)); } catch {}
}

/* Which pillar you're looking at. Filtering rather than sectioning: the
   five stacked pillar cards meant the Character habit you wanted was
   four scroll-lengths under the Deen ones, on the tab whose whole job
   is getting to a habit quickly. */
function PillarFilter({ pillars, value, onChange }) {
  const opts = [{ id: 'all', name: 'All', color: '#c8c4b4' }, ...pillars];
  return (
    <div className="flex gap-1.5 overflow-x-auto no-scrollbar pb-1 mb-3" data-testid="pillar-filter">
      {opts.map(p => {
        const on = value === p.id;
        return (
          <button key={p.id} onClick={()=>onChange(p.id)}
            data-testid="pillar-chip" data-pillar={p.id} aria-pressed={on}
            className="pill shrink-0"
            style={on ? { background: p.color, color: '#0a0a0b', boxShadow: 'var(--shadow-1)' } : undefined}>
            {p.name}
          </button>
        );
      })}
    </div>
  );
}

/* ── Habit Traction — calendar / contribution view ───────────────
   Four scopes:
   · WEEK    7 large day tiles per habit row
   · MONTH   30 compact cells per row
   · QUARTER 13-column × 7-row contribution grid per habit
   · YEAR    52-column × 7-row contribution grid per habit         */
function HabitTraction({ state, sel, pillarFilter }) {
  const [scope, setScope] = useState('month');
  const containerRef = useRef(null);
  const [cw, setCw] = useState(0);

  /* Local anchor date — starts at the global selected date, then navigates
     independently so the user can page through periods without moving the
     global day picker. */
  const [anchor, setAnchor] = useState(() => sel);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setCw(Math.floor(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const anchorKey = fmtKey(anchor);

  /* Each scope shows the exact calendar period containing `anchor`:
     week = Mon–Sun, month = 1st–last, quarter = fixed Q1/Q2/Q3/Q4,
     year = Jan 1 – Dec 31. No rolling windows. */
  const dates = useMemo(() => {
    let start, end;
    if (scope === 'week') {
      const dow = anchor.getDay();
      start = addDays(anchor, -(dow === 0 ? 6 : dow - 1)); // Monday
      end   = addDays(start, 6);                            // Sunday
    } else if (scope === 'month') {
      start = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
      end   = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
    } else if (scope === 'quarter') {
      const q = Math.floor(anchor.getMonth() / 3);          // 0=Q1 … 3=Q4
      start = new Date(anchor.getFullYear(), q * 3, 1);
      end   = new Date(anchor.getFullYear(), (q + 1) * 3, 0);
    } else {                                                 // year
      start = new Date(anchor.getFullYear(), 0, 1);
      end   = new Date(anchor.getFullYear(), 11, 31);
    }
    const result = [];
    let cur = new Date(start);
    const endStr = fmtKey(end);
    while (fmtKey(cur) <= endStr) { result.push(new Date(cur)); cur = addDays(cur, 1); }
    return result;
  }, [scope, anchorKey]);

  /* Step one period forward (+1) or backward (-1). */
  const navigate = (dir) => setAnchor(a => {
    if (scope === 'week')    return addDays(a, dir * 7);
    if (scope === 'month')   return new Date(a.getFullYear(), a.getMonth() + dir, 1);
    if (scope === 'quarter') return new Date(a.getFullYear(), a.getMonth() + dir * 3, 1);
    return new Date(a.getFullYear() + dir, a.getMonth(), 1);   // year
  });

  const periodLabel = useMemo(() => {
    if (!dates.length) return '';
    const fmt = d => `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}`;
    if (scope === 'week') {
      const s = dates[0], e = dates[dates.length - 1];
      return `${fmt(s)} – ${fmt(e)} ${e.getFullYear()}`;
    }
    if (scope === 'month') return `${MONTHS[anchor.getMonth()]} ${anchor.getFullYear()}`;
    if (scope === 'quarter') {
      const q = Math.floor(anchor.getMonth() / 3) + 1;
      return `Q${q} ${anchor.getFullYear()}`;
    }
    return `${anchor.getFullYear()}`;
  }, [scope, anchorKey, dates]);

  const habits = sortHabits(state.habits || [])
    .filter(h => pillarFilter === 'all' || h.pillar === pillarFilter);

  const useGrid = scope === 'quarter' || scope === 'year';

  const weeks = useMemo(() => {
    if (!useGrid) return null;
    const first = dates[0], last = dates[dates.length - 1];
    const firstK = fmtKey(first), lastK = fmtKey(last);
    const dow0 = first.getDay();
    const start = addDays(first, -(dow0 === 0 ? 6 : dow0 - 1));
    const cols = [];
    let cur = new Date(start);
    while (fmtKey(cur) <= lastK) {
      cols.push(Array.from({ length: 7 }, (_, d) => {
        const date = addDays(cur, d), k = fmtKey(date);
        return { date, k, inRange: k >= firstK && k <= lastK };
      }));
      cur = addDays(cur, 7);
    }
    return cols;
  }, [scope, anchorKey]);

  const monthCols = useMemo(() => {
    if (!weeks) return null;
    return weeks.map((wk, i) => {
      const d = wk.find(c => c.inRange)?.date;
      if (!d) return null;
      return (i === 0 || d.getDate() <= 7) ? MONTHS[d.getMonth()].slice(0, 3).toUpperCase() : null;
    });
  }, [weeks]);

  /* On narrow screens the horizontal contribution graph would require scrolling.
     Flip QUARTER/YEAR to vertical: weeks become rows, days become 7 fixed columns. */
  const verticalGrid = useGrid && cw > 0 && cw < 500;

  const NW   = 108;
  const WD_W = useGrid && !verticalGrid ? 16 : 0;
  const nCols = useGrid ? (weeks?.length ?? 0) : dates.length;
  const GAP  = scope === 'week' ? 5 : 2;

  const CELL = useMemo(() => {
    if (verticalGrid) {
      const avail = cw - 6 * 2;
      const raw   = Math.floor(avail / 7);
      const mins  = { quarter: 16, year: 10 };
      const maxs  = { quarter: 30, year: 16 };
      return Math.max(mins[scope] || 10, Math.min(maxs[scope] || 30, raw));
    }
    const fallback = { week: 40, month: 12, quarter: 12, year: 9 }[scope];
    if (!cw || !nCols) return fallback;
    const avail = cw - NW - GAP - WD_W - (nCols - 1) * GAP;
    const raw   = Math.floor(avail / nCols);
    const mins  = { week: 28, month: 10, quarter: 12, year: 8  };
    const maxs  = { week: 72, month: 22, quarter: 28, year: 14 };
    return Math.max(mins[scope], Math.min(maxs[scope], raw));
  }, [cw, scope, nCols, verticalGrid]);

  const WD     = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
  const WD_LBL = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  const pctFor = (h) => {
    const sched = dates.filter(d => h.days.includes(d.getDay()));
    if (!sched.length) return null;
    const done = sched.filter(d => !!(state.logs?.[fmtKey(d)]?.[h.id])).length;
    return Math.round(done / sched.length * 100);
  };

  const Legend = () => (
    <div className="flex gap-5 mt-5">
      {[['Done', '#10b981'], ['Missed', '#10b98128'], ['Off day', 'var(--s2)']].map(([l, c]) => (
        <div key={l} className="flex items-center gap-1.5">
          <div style={{ width: 10, height: 10, borderRadius: 2, background: c, flexShrink: 0 }}/>
          <span className="font-mono text-[10px] font-medium text-bone-300">{l}</span>
        </div>
      ))}
    </div>
  );

  return (
    <div ref={containerRef}>
      {/* Scope tabs + period navigation */}
      <div className="flex items-center gap-3 mb-5 flex-wrap">
        <div className="seg overflow-x-auto no-scrollbar shrink-0">
          {['week', 'month', 'quarter', 'year'].map(s => (
            <button key={s} onClick={() => setScope(s)} aria-pressed={scope === s}
              className="font-mono tracking-wider text-xs whitespace-nowrap">
              {s.toUpperCase()}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1 min-w-0">
          <button onClick={() => navigate(-1)} aria-label="Previous period"
            className="btn w-6 h-6 flex items-center justify-center rounded text-bone-300 hover:text-bone-100 hover:bg-ink-700 shrink-0">‹</button>
          <span className="font-mono text-xs text-bone-200 whitespace-nowrap px-1">{periodLabel}</span>
          <button onClick={() => navigate(1)} aria-label="Next period"
            className="btn w-6 h-6 flex items-center justify-center rounded text-bone-300 hover:text-bone-100 hover:bg-ink-700 shrink-0">›</button>
          {anchorKey !== fmtKey(sel) && (
            <button onClick={() => setAnchor(sel)} aria-label="Back to today"
              className="btn text-[10px] font-mono tracking-wider text-bone-400 hover:text-bone-100 ml-1 shrink-0">TODAY</button>
          )}
        </div>
      </div>

      {habits.length === 0 ? <EmptyHint text="No habits here yet."/> : verticalGrid ? (

        /* ── Vertical grid (mobile QUARTER / YEAR) ─────────────────────
           Weeks are rows; Mon–Sun are the 7 fixed columns.
           No horizontal scroll — everything fits and reads top-to-bottom. */
        <div>
          <div className="flex mb-2" style={{ gap: 2 }}>
            {WD_LBL.map((l, i) => (
              <div key={i} style={{ width: CELL, flexShrink: 0 }}
                className="font-mono text-[9px] font-semibold text-bone-300 text-center">{l}</div>
            ))}
          </div>

          {habits.map(h => {
            const p = pillarByIdFromState(h.pillar, state);
            const pct = pctFor(h);
            const rowGap = scope === 'year' ? 1 : 2;
            return (
              <div key={h.id} className="mb-6">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="text-sm font-semibold text-bone-100 truncate" title={h.name}>{h.name}</span>
                  {pct !== null && <span className="font-mono text-[9px] text-bone-300 shrink-0">{pct}%</span>}
                </div>
                {weeks.map((wk, wi) => (
                  <div key={wi} className="flex items-center" style={{ gap: 2, marginBottom: rowGap }}>
                    {wk.map(({ date, k, inRange }, di) => {
                      const scheduled = inRange && h.days.includes(date.getDay());
                      const done      = inRange && !!(state.logs?.[k]?.[h.id]);
                      return (
                        <div key={di}
                          title={inRange ? `${k} · ${!h.days.includes(date.getDay()) ? 'off day' : done ? 'done' : 'missed'}` : ''}
                          style={{
                            width: CELL, height: CELL, borderRadius: 2, flexShrink: 0,
                            background: !inRange     ? 'transparent'
                              : !scheduled           ? 'var(--s2)'
                              : done                 ? p.color
                                                     : `${p.color}28`,
                          }}/>
                      );
                    })}
                    {monthCols[wi] && (
                      <span className="font-mono text-[9px] font-semibold text-bone-200 ml-2 whitespace-nowrap">{monthCols[wi]}</span>
                    )}
                  </div>
                ))}
              </div>
            );
          })}
          <Legend/>
        </div>

      ) : (

        /* ── Horizontal grid / linear layout (desktop + WEEK/MONTH) ─── */
        <div className={useGrid && CELL <= 8 ? 'overflow-x-auto pb-2' : ''}>

          {/* Column headers */}
          <div className="flex items-end mb-2" style={{ gap: GAP }}>
            <div style={{ width: NW + (useGrid ? WD_W + GAP : 0), flexShrink: 0 }}/>

            {scope === 'week' && dates.map(d => {
              const isToday = fmtKey(d) === fmtKey(new Date());
              return (
                <div key={fmtKey(d)} style={{ width: CELL, flexShrink: 0 }}
                  className={`font-mono text-[11px] font-semibold text-center leading-snug ${isToday ? 'text-amber-400' : 'text-bone-200'}`}>
                  {DAY_SHORT[d.getDay()].slice(0, 3)}<br/>{d.getDate()}
                </div>
              );
            })}

            {scope === 'month' && dates.map((d, i) => (
              <div key={i} style={{ width: CELL, flexShrink: 0 }}
                className="font-mono text-[9px] font-medium text-bone-300 text-center overflow-visible whitespace-nowrap">
                {d.getDate() === 1
                  ? <span className="text-bone-100 font-semibold">{MONTHS[d.getMonth()].slice(0, 3).toUpperCase()}</span>
                  : d.getDate() % 7 === 1 ? String(d.getDate()) : null}
              </div>
            ))}

            {useGrid && weeks.map((_, i) => (
              <div key={i} style={{ width: CELL, flexShrink: 0 }}
                className="font-mono text-[9px] font-semibold text-bone-200 leading-none overflow-visible whitespace-nowrap">
                {monthCols[i] || ''}
              </div>
            ))}
          </div>

          {/* Habit rows */}
          {habits.map(h => {
            const p = pillarByIdFromState(h.pillar, state);
            const pct = pctFor(h);
            return (
              <div key={h.id} className="flex items-start mb-2" style={{ gap: GAP }}>
                <div style={{ width: NW, flexShrink: 0 }} className="pr-2">
                  <div className="text-xs font-semibold text-bone-100 truncate leading-none" title={h.name}>{h.name}</div>
                  {pct !== null && <div className="font-mono text-[9px] text-bone-300 mt-1">{pct}%</div>}
                </div>

                {useGrid && (
                  <div className="flex flex-col shrink-0" style={{ width: WD_W, gap: 2 }}>
                    {WD.map((l, i) => (
                      <div key={i} style={{ height: CELL }}
                        className="font-mono text-[8px] font-medium text-bone-400 flex items-center">
                        {[0, 2, 4].includes(i) ? l : ''}
                      </div>
                    ))}
                  </div>
                )}

                {!useGrid && dates.map(date => {
                  const k = fmtKey(date);
                  const scheduled = h.days.includes(date.getDay());
                  const done = !!(state.logs?.[k]?.[h.id]);
                  return (
                    <div key={k}
                      title={`${k} · ${!scheduled ? 'off day' : done ? 'done' : 'missed'}`}
                      style={{
                        width: CELL, height: CELL,
                        flexShrink: 0,
                        borderRadius: scope === 'week' ? 8 : 3,
                        background: !scheduled ? 'var(--s2)' : done ? p.color : `${p.color}28`,
                        outline: k === fmtKey(new Date()) ? `1px solid ${p.color}70` : 'none',
                      }}/>
                  );
                })}

                {useGrid && weeks.map((wk, wi) => (
                  <div key={wi} className="flex flex-col shrink-0" style={{ gap: 2 }}>
                    {wk.map(({ date, k, inRange }, di) => {
                      const scheduled = inRange && h.days.includes(date.getDay());
                      const done = inRange && !!(state.logs?.[k]?.[h.id]);
                      return (
                        <div key={di}
                          title={inRange ? `${k} · ${!h.days.includes(date.getDay()) ? 'off day' : done ? 'done' : 'missed'}` : ''}
                          style={{
                            width: CELL, height: CELL, borderRadius: 2,
                            background: !inRange ? 'transparent'
                              : !scheduled ? 'var(--s2)'
                              : done ? p.color : `${p.color}28`,
                          }}/>
                      );
                    })}
                  </div>
                ))}

              </div>
            );
          })}

          <div className="flex gap-5 mt-5"
            style={{ paddingLeft: NW + GAP + (useGrid ? WD_W + GAP : 0) }}>
            {[['Done', '#10b981'], ['Missed', '#10b98128'], ['Off day', 'var(--s2)']].map(([l, c]) => (
              <div key={l} className="flex items-center gap-1.5">
                <div style={{ width: 10, height: 10, borderRadius: 2, background: c, flexShrink: 0 }}/>
                <span className="font-mono text-[10px] font-medium text-bone-300">{l}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function HabitsView({ state, setState }) {
  const [focusId] = useState(() => { const id = habitToOpen; habitToOpen = null; return id; });
  const [adding, setAdding]       = useState(false);
  const [editing, setEditing]     = useState(null);
  const [pillar, setPillar]       = useState('all');
  const [view, setView]           = useState('list');
  const [reordering, setReordering] = useState(false);
  const [localHabits, setLocalHabits] = useState(null);
  const [dragId, setDragId]       = useState(null);
  const [dragOverId, setDragOverId] = useState(null);

  const dKey = state.ui.selectedDate;
  const sel  = parseKey(dKey);
  const dow  = sel.getDay();
  const log  = state.logs[dKey] || {};

  const setDate = (k)  => setState(s => ({ ...s, ui: { ...s.ui, selectedDate: k } }));
  const toggle  = (id) => setState(s => toggleHabitLog(s, dKey, id));

  const pillars = resolvePillars(state);
  const inFilter = (h) => pillar === 'all' || h.pillar === pillar;

  const sorted = sortHabits(state.habits);

  /* Done sinks to the bottom, so what is left to do is what is under
     your thumb. Array sort is stable, so two undone habits keep the
     order they were placed in. */
  const due  = sorted.filter(h => inFilter(h) && h.days.includes(dow) && !habitResting(state, h, dKey))
                     .sort((a, b) => (log[a.id] ? 1 : 0) - (log[b.id] ? 1 : 0));
  /* In distress: scheduled today, but resting — tickable, not counted. */
  const resting = sorted.filter(h => inFilter(h) && h.days.includes(dow) && habitResting(state, h, dKey));
  const rest = sorted.filter(h => inFilter(h) && !h.days.includes(dow));

  const done = due.filter(h => log[h.id]).length;
  const pct  = due.length ? Math.round(done / due.length * 100) : 0;

  const enterReorder = () => { setLocalHabits([...sorted]); setReordering(true); };
  const exitReorder  = () => {
    if (localHabits) {
      const now = Date.now();
      /* Stamp every habit with its new position. modifiedAt is bumped so
         the server merge (which picks the newer item per id) keeps this
         device's sortOrder rather than restoring the old server order. */
      const ordered = localHabits.map((h, i) => ({ ...h, sortOrder: i, modifiedAt: now }));
      setState(s => ({ ...s, habits: ordered }));
    }
    setLocalHabits(null); setReordering(false); setDragId(null); setDragOverId(null);
  };

  const handleDrop = (toId) => {
    if (dragId && dragId !== toId) {
      setLocalHabits(prev => {
        const arr = [...prev];
        const fi = arr.findIndex(h => h.id === dragId);
        const ti = arr.findIndex(h => h.id === toId);
        if (fi === -1 || ti === -1) return prev;
        const [moved] = arr.splice(fi, 1);
        arr.splice(ti, 0, moved);
        return arr;
      });
    }
    setDragId(null);
    setDragOverId(null);
  };

  return (
    <div className="pt-6 fadeUp">
      <div className="flex items-start justify-between gap-3 mb-4 flex-wrap">
        <SectionHeading title={`${DAY_NAMES[dow]} ${sel.getDate()} ${MONTHS[sel.getMonth()]}`}
          sub={reordering ? 'Drag habits into your preferred order' : null}/>
        <div className="flex gap-2 shrink-0">
          {!reordering && (
            <button onClick={()=>setAdding(true)} className="btn-primary text-sm flex items-center gap-1.5"><I.plus className="w-4 h-4"/>New habit</button>
          )}
          {state.habits.length > 1 && (
            <button onClick={reordering ? exitReorder : enterReorder}
              className={`${reordering ? 'btn-primary' : 'btn-ghost'} text-sm flex items-center gap-1.5`}>
              <I.drag className="w-4 h-4"/>
              {reordering ? 'Done' : 'Reorder'}
            </button>
          )}
        </div>
      </div>

      {reordering ? (
        <>
          <PillarFilter pillars={pillars} value={pillar} onChange={setPillar}/>
          <div className="space-y-2" data-testid="habit-list"
            onDragEnd={() => { setDragId(null); setDragOverId(null); }}>
          {(localHabits || state.habits).filter(inFilter).map(h => (
            <HabitRow key={h.id} h={h} state={state} sel={sel} on={!!log[h.id]}
              reordering
              isDragging={dragId === h.id}
              isDragOver={dragOverId === h.id}
              onDragStart={() => setDragId(h.id)}
              onDragOver={(e) => { e.preventDefault(); setDragOverId(h.id); }}
              onDrop={() => handleDrop(h.id)}
              onEdit={()=>setEditing(h)}/>
          ))}
          </div>
        </>
      ) : (
        <>
          {/* LIST / TRACTION view toggle */}
          <div className="seg overflow-x-auto no-scrollbar mb-3">
            {[['list','LIST'],['traction','TRACTION']].map(([id,label]) => (
              <button key={id} onClick={() => setView(id)} aria-pressed={view === id}
                className="font-mono tracking-wider text-xs whitespace-nowrap">{label}</button>
            ))}
          </div>

          <WeekStrip state={state} sel={sel} setDate={setDate}/>
          <PillarFilter pillars={pillars} value={pillar} onChange={setPillar}/>

          {view === 'traction' ? (
            <HabitTraction state={state} sel={sel} pillarFilter={pillar}/>
          ) : (
            <>
              {due.length > 0 && (
                <div className="flex items-center gap-3 mb-3" data-testid="habits-progress">
                  <div className="flex-1 h-1.5 rounded-full bg-ink-700 overflow-hidden">
                    <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, background: '#10b981' }}/>
                  </div>
                  <div className="font-mono text-[10px] tracking-widest text-bone-400 shrink-0">{done} / {due.length} DONE</div>
                </div>
              )}

              <div className="space-y-2" data-testid="habit-list">
                {due.length === 0
                  ? <EmptyHint text={state.habits.some(inFilter)
                      ? `Nothing scheduled for ${DAY_NAMES[dow]}.`
                      : 'No habits here yet — add your first.'}/>
                  : due.map(h => (
                      <HabitRow key={h.id} h={h} state={state} setState={setState} sel={sel} on={!!log[h.id]} focus={focusId === h.id}
                        onToggle={()=>toggle(h.id)} onEdit={()=>setEditing(h)}
                        onTogglePrayer={p => toggle(fardSalahId(p))}/>
                    ))}
              </div>

              {distressOn(state, dKey) && (
                <div className="mt-3"><DistressBanner state={state} setState={setState} dKey={dKey} resting={resting.length}/></div>
              )}
              {resting.length > 0 && (
                <div className="mt-6 opacity-70" data-testid="habit-list-resting">
                  <div className="font-mono text-[10px] tracking-widest text-bone-400 mb-2">RESTING · NOT COUNTED TODAY</div>
                  <div className="space-y-2">
                    {resting.map(h => (
                      <HabitRow key={h.id} h={h} state={state} setState={setState} sel={sel} on={!!log[h.id]} focus={focusId === h.id}
                        onToggle={()=>toggle(h.id)} onEdit={()=>setEditing(h)}
                        onTogglePrayer={p => toggle(fardSalahId(p))}/>
                    ))}
                  </div>
                </div>
              )}

              {/* Habits that don't run today still belong on this page — it is
                  where you come to find and edit one, and a habit you can't see
                  is a habit you can't fix. They just don't get a tick. */}
              {rest.length > 0 && (
                <div className="mt-6" data-testid="habit-list-off">
                  <div className="font-mono text-[10px] tracking-widest text-bone-400 mb-2">
                    NOT ON {DAY_NAMES[dow].toUpperCase()}
                  </div>
                  <div className="space-y-2">
                    {rest.map(h => (
                      <HabitRow key={h.id} h={h} state={state} sel={sel} on={false} offDay
                        onEdit={()=>setEditing(h)}/>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}

      {(adding || editing) && (
        <HabitModal habit={editing} state={state} onClose={()=>{ setAdding(false); setEditing(null); }}
          onSave={(h, slot)=>{
            setState(s => saveHabitWithSlot(s, h, slot));
            setAdding(false); setEditing(null);
          }}
          onDelete={(id)=>{ setState(s=>deleteHabit(s, id)); setEditing(null); }}/>
      )}
    </div>
  );
}

/* One habit on the selected day. The row is a tile you recognise it by,
   the name, what it stands at for the day, and one big circle on the
   right that is the tick — deliberately the largest target in the row,
   with nothing next to it competing for the same thumb.

   `offDay` is a habit not scheduled on this day. It keeps its row so it
   stays findable and editable, but loses the tick: every completion
   figure in the app counts scheduled days only, so a tick there would
   be a control that changes nothing you can see. */
function HabitRow({ h, state, setState, sel, on, offDay, focus, onToggle, onEdit, onTogglePrayer,
                    reordering, isDragging, isDragOver, onDragStart, onDragOver, onDrop }) {
  const p    = pillarByIdFromState(h.pillar, state);
  const slot = slotForHabit(state, h.id);
  const selKey = fmtKey(sel);
  const rowRef = useRef(null);
  useEffect(() => { if (focus) rowRef.current?.scrollIntoView({ block: 'center' }); }, [focus]);
  const [routineOpen, setRoutineOpen] = useState(!!focus);
  /* Unfinished routine: the tick opens it instead — finishing it is the tick. */
  const pending = !offDay && routinePending(state, selKey, h.id);

  const days   = useMemo(() => habitWindow(state, h, sel, HABIT_WINDOW_DAYS), [state.logs, h.id, h.days, selKey]);
  const run    = useMemo(() => habitStreakRun(state, h, sel), [state.logs, h.id, h.days, selKey, state.admin?.holidays, state.admin?.distress, state.admin?.essentials]);
  const streak = run.streak;
  const [msLevel1, , msLocked] = habitMilestoneThresholds(h);
  const sched      = days.filter(d => d.scheduled);
  const completion = sched.length ? Math.round(sched.filter(d => d.done).length / sched.length * 100) : 0;

  const dayLabel = h.days.length === 7 ? 'DAILY'
    : h.days.length === 0 ? 'NO DAYS'
    : WEEK_DOWS.filter(d => h.days.includes(d)).map(d => DAY_SHORT[d].toUpperCase()).join(' · ');

  return (
    <div data-testid="habit-row" data-habit={h.id} data-done={on ? '1' : '0'} ref={rowRef}
      className={`card-soft p-3 transition-opacity ${offDay && !reordering ? 'opacity-55' : ''} ${isDragging ? 'opacity-40' : ''} ${reordering ? 'cursor-grab' : ''}`}
      draggable={reordering}
      onDragStart={reordering ? onDragStart : undefined}
      onDragOver={reordering ? onDragOver : undefined}
      onDrop={reordering ? onDrop : undefined}
      style={{
        /* The tint goes OVER the card's own surface, not instead of it —
           alone it is 8% colour over whatever is behind the card, which
           on the café's scene is a dark row under dark ink. */
        ...(on && !reordering ? { background: `linear-gradient(${p.color}14, ${p.color}14), var(--s12)`, borderColor: `${p.color}44` } : {}),
        ...(isDragOver ? { borderColor: p.color, background: `linear-gradient(${p.color}14, ${p.color}14), var(--s12)` } : {}),
      }}>

      <div className="flex items-center gap-3">
      {reordering && (
        <I.drag className="w-4 h-4 text-bone-500 shrink-0"/>
      )}

      {/* Stays the pillar's colour whether or not it's done — the tile
          says which habit this is, not how it's going. */}
      <div className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0 text-xl"
        style={{ background: `${p.color}1f`, color: p.color }}>
        {h.icon || <I.flame className="w-5 h-5"/>}
      </div>

      <div className="flex-1 min-w-0">
        <button onClick={onEdit} aria-label={`Edit ${h.name}`} className="btn w-full text-left">
          <div className="font-medium text-bone-100 leading-tight truncate">{h.name}</div>
          <div className="flex items-center gap-2 mt-1 flex-wrap">
            <span className="font-mono text-[10px] px-1.5 py-px rounded border"
              style={on ? { color: p.color, borderColor: `${p.color}66` } : { color: '#9a9788', borderColor: 'var(--s3)' }}>
              {offDay ? '—' : on ? '1/1' : '0/1'}
            </span>
            <span className="font-mono text-[10px] tracking-wider text-bone-400">{dayLabel}</span>
            {h.salahAnchor
              ? <span className="font-mono text-[10px] text-deen">⚓ {h.salahAnchor.startPrayer}</span>
              : slot && <span className="font-mono text-[10px] text-bone-400">{toHM(slot.start)}</span>}
          </div>
        </button>
      </div>

      {/* The thirty days behind this one, in the width the row has
          spare. Hidden on a phone, where that width belongs to the name
          and the tick. */}
      <div className="hidden sm:flex items-center gap-3 shrink-0">
        <div className="flex gap-[2px]" title={`${completion}% of scheduled days in the last ${HABIT_WINDOW_DAYS}`}>
          {days.map(d => (
            <div key={d.k} className="w-1.5 lg:w-2 h-4 rounded-[2px]"
              title={`${d.k}${d.done ? ' · done' : ''}`}
              style={d.done ? { background: p.color }
                   : d.scheduled ? { background: `${p.color}26` }
                   : { background: 'var(--s2)' }}/>
          ))}
        </div>
        <div className="font-mono text-[10px] text-bone-400 w-9 text-right" data-testid="habit-rate">{completion}%</div>
      </div>

      {streak > 0 && (
        <div className="flex items-center gap-1.5 shrink-0">
          <span className="font-mono text-xs flex items-center gap-0.5" data-testid="habit-streak"
            style={{ color: streak >= msLocked ? '#10b981' : streak >= msLevel1 - 1 ? '#f59e0b' : p.color }}
            title={streak >= msLocked ? `${streak} sessions — habit locked in` : streak >= msLevel1 - 1 ? `${streak} sessions — ready to level up` : `${streak} scheduled sessions in a row`}>
            <I.flame className="w-3.5 h-3.5"/>{streak}
          </span>
          <GraceBadge run={run} className="text-[10px]"/>
          {streak >= msLocked && (
            <span className="font-mono text-[9px] px-1.5 py-px rounded-full leading-tight"
              style={{ color: '#10b981', border: '1px solid #10b98140', background: '#10b98110' }}>
              LOCKED
            </span>
          )}
          {streak >= msLevel1 - 1 && streak < msLocked && (
            <span className="font-mono text-[9px] px-1.5 py-px rounded-full leading-tight"
              style={{ color: '#f59e0b', border: '1px solid #f59e0b40', background: '#f59e0b10' }}>
              ↑ LEVEL UP
            </span>
          )}
        </div>
      )}

      {!offDay && !reordering && (
        <button onClick={pending ? () => setRoutineOpen(true) : onToggle} data-testid="habit-row-tick" aria-pressed={on}
          aria-label={pending ? `Finish the ${h.name} routine to tick it` : `${on ? 'Untick' : 'Tick'} ${h.name}`}
          title={pending ? 'Finish the routine to tick this' : undefined}
          className="btn w-9 h-9 rounded-full border-2 flex items-center justify-center shrink-0"
          style={on ? { background: p.color, borderColor: p.color, color: '#0a0a0b' }
                    : { borderColor: 'var(--s4)', color: 'var(--s4)' }}>
          <I.check className="w-4 h-4"/>
        </button>
      )}
      </div>
      {setState && !offDay && !reordering && (
        <div className="pl-14"><RoutineFor h={h} state={state} setState={setState} dKey={selKey} color={p.color} open={routineOpen} onOpen={setRoutineOpen}/></div>
      )}
    </div>
  );
}

const HABIT_SLOT_MINS = [5, 10, 15, 20, 30, 45, 60, 90];

function HabitModal({ habit, state, onClose, onSave, onDelete }) {
  const isNew = !habit;
  const [name, setName] = useState(habit?.name || '');
  const [pillar, setPillar] = useState(habit?.pillar || 'deen');
  const [days, setDays] = useState(habit?.days || [0,1,2,3,4,5,6]);
  const [reminder, setReminder] = useState(habit?.reminder || '');
  const [icon, setIcon] = useState(habit?.icon || '');
  const [iconOpen, setIconOpen] = useState(false);
  const [error, setError] = useState('');
  const [routines, setRoutines] = useState(() => (habit?.routine || []).map(routineToDraft));
  const accent = pillarByIdFromState(pillar, state);

  /* The habit's slot on the calendar, if it has one. Held as a time and a
     length rather than start/end minutes because that is how you think
     about it: "Fajr, 06:00, twenty minutes". */
  const existingSlot = habit ? slotForHabit(state, habit.id) : null;
  const [slotAt,  setSlotAt]  = useState(existingSlot ? toHM(existingSlot.start) : '');
  const [slotFor, setSlotFor] = useState(existingSlot ? Math.max(5, existingSlot.end - existingSlot.start) : 30);
  const [slotAlerts, setSlotAlerts] = useState(existingSlot?.alerts === true);

  /* Prayer anchor — when set, the calendar slot is computed live from prayer
     times instead of a fixed clock time. Mutually exclusive with slotAt. */
  const [anchor, setAnchor] = useState(habit?.salahAnchor || null);
  const ANCHOR_PRAYERS = ['Fajr','Sunrise','Dhuhr','Asr','Maghrib','Isha'];
  const updateAnchor = (k, v) => setAnchor(a => ({ ...a, [k]: v }));

  const toggleDay = (d) => setDays(ds => ds.includes(d) ? ds.filter(x=>x!==d) : [...ds, d].sort());

  const save = () => {
    if (!name.trim()) { setError('Give this habit a name.'); return; }
    if (!days.length) { setError('Pick at least one day.'); return; }
    const id = habit?.id || `h-${Date.now()}`;
    const start = (!anchor && slotAt) ? fromHM(slotAt) : null;
    /* A routine for days the habit no longer runs on goes with them. */
    const routine = routines.map(routineFromDraft).filter(v => v.steps.length)
      .map(v => ({ ...v, kept: v.days.filter(d => days.includes(d)) }))
      .filter(v => !v.days.length || v.kept.length)
      .map(({ kept, ...v }) => ({ ...v, days: kept }));
    onSave(
      { id, name: name.trim(), pillar, days, created: habit?.created || Date.now(), reminder: reminder || null, icon: icon || null, salahAnchor: anchor || null, routine: routine.length ? routine : null, modifiedAt: Date.now(),
        /* Renaming Fard Prayers must not turn it back into an ordinary habit. */
        ...(habit?.fard ? { fard: true } : {}) },
      /* When using a prayer anchor the slot is computed dynamically — no
         static block needed. Otherwise pass the manual time as before. */
      anchor ? null : (start === null ? null : { start, end: (start + slotFor) % 1440, alerts: slotAlerts }),
    );
  };

  return (
    <Modal onClose={onClose} title={isNew ? 'New habit' : 'Edit habit'}>
      <Field label="Habit">
        <div className="flex items-center gap-2">
          {/* The tile, at the size it will actually appear — picking an
              icon against a 32px preview and meeting it at 44px is how
              you end up with one that reads as a smudge. */}
          <button onClick={()=>setIconOpen(o=>!o)} aria-label="Choose an icon" aria-expanded={iconOpen}
            className="btn w-11 h-11 shrink-0 rounded-xl flex items-center justify-center text-xl"
            style={{ background: `${accent.color}1f`, color: accent.color }}>
            {icon || <I.flame className="w-5 h-5"/>}
          </button>
          <input autoFocus value={name} onChange={e=>setName(e.target.value)}
            placeholder="Read 10 pages of Mukhtasar Sahih Muslim"
            className="flex-1 min-w-0 bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100"/>
        </div>
        {iconOpen && (
          <div className="mt-2 p-2 rounded-lg border border-ink-700 bg-ink-900/60" data-testid="icon-picker">
            <div className="grid grid-cols-8 sm:grid-cols-12 gap-1">
              {HABIT_ICONS.map(e => (
                <button key={e} onClick={()=>{ setIcon(e); setIconOpen(false); }} aria-label={`Icon ${e}`}
                  className={`btn h-9 rounded-md text-lg flex items-center justify-center ${icon===e ? 'bg-ink-700' : 'hover:bg-ink-800'}`}>
                  {e}
                </button>
              ))}
            </div>
            <button onClick={()=>{ setIcon(''); setIconOpen(false); }}
              className="mt-2 text-[10px] font-mono tracking-wider text-bone-400 hover:text-bone-100">NO ICON</button>
          </div>
        )}
      </Field>
      <Field label="Pillar">
        <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
          {resolvePillars(state).map(p => (
            <button key={p.id} onClick={()=>setPillar(p.id)}
              className={`btn px-2 py-2 rounded-lg text-xs font-medium ${pillar===p.id ? `glow-${p.tw}` : 'border border-ink-700'}`}
              style={pillar===p.id ? { background: `${p.color}22`, color: p.color } : { color:'#9a9788' }}>
              {p.name}
            </button>
          ))}
        </div>
      </Field>
      <Field label="Schedule">
        <div className="flex gap-1.5 flex-wrap">
          {WEEK_DOWS.map(i => { const d = DAY_SHORT[i]; return (
            <button key={d} onClick={()=>toggleDay(i)} aria-pressed={days.includes(i)}
              className={`btn px-3 py-1.5 rounded-md text-xs font-mono tracking-wider ${days.includes(i) ? 'bg-strategy text-ink-950 font-semibold' : 'border border-ink-700 text-bone-400'}`}>
              {d.toUpperCase()}
            </button>
          ); })}
        </div>
        <div className="flex gap-2 mt-2">
          <button onClick={()=>setDays([0,1,2,3,4,5,6])} className="text-[10px] font-mono tracking-wider text-bone-400 hover:text-bone-100">DAILY</button>
          <button onClick={()=>setDays([1,2,3,4,5])} className="text-[10px] font-mono tracking-wider text-bone-400 hover:text-bone-100">WEEKDAYS</button>
          <button onClick={()=>setDays([1,4])} className="text-[10px] font-mono tracking-wider text-deen hover:text-bone-100">MON/THU</button>
        </div>
      </Field>
      <Field label="Routine (optional)">
        <RoutineEditor drafts={routines} setDrafts={setRoutines} habitDays={days}/>
      </Field>
      {/* A habit with a slot in the day is a block on the timeline, and can
          carry the block alerts — 15 and 5 minutes before, 5 before the end
          — in place of a reminder time of its own. Per item: see
          BlockAlertToggle. */}
      <Field label="On the calendar (optional)">
        {/* Mode toggle */}
        <div className="flex gap-2 mb-2">
          <button onClick={()=>{ setAnchor(null); }}
            className={`btn px-3 py-1.5 rounded-md text-xs font-mono tracking-wider ${!anchor ? 'bg-strategy text-ink-950 font-semibold' : 'border border-ink-700 text-bone-400'}`}>
            FIXED TIME
          </button>
          <button onClick={()=>{ setAnchor(a => a || { startPrayer:'Fajr', endPrayer:'Sunrise', startOffset:5, endOffset:5 }); setSlotAt(''); }}
            className={`btn px-3 py-1.5 rounded-md text-xs font-mono tracking-wider ${anchor ? 'bg-deen text-ink-950 font-semibold' : 'border border-ink-700 text-bone-400'}`}>
            PRAYER ANCHOR
          </button>
        </div>

        {anchor ? (
          <div>
            <div className="grid grid-cols-2 gap-2 mb-2">
              <div>
                <div className="text-[10px] font-mono text-bone-400 mb-1">START AFTER</div>
                <select value={anchor.startPrayer || 'Fajr'} onChange={e=>updateAnchor('startPrayer', e.target.value)}
                  className="w-full bg-ink-800 border border-ink-700 rounded-lg px-2 py-2 text-bone-100 text-sm">
                  {ANCHOR_PRAYERS.map(p => <option key={p} value={p}>{p}</option>)}
                </select>
              </div>
              <div>
                <div className="text-[10px] font-mono text-bone-400 mb-1">END BEFORE</div>
                <select value={anchor.endPrayer || 'Sunrise'} onChange={e=>updateAnchor('endPrayer', e.target.value)}
                  className="w-full bg-ink-800 border border-ink-700 rounded-lg px-2 py-2 text-bone-100 text-sm">
                  {ANCHOR_PRAYERS.map(p => <option key={p} value={p}>{p}</option>)}
                </select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <div className="text-[10px] font-mono text-bone-400 mb-1">START OFFSET (min)</div>
                <input type="number" min={0} max={60} value={anchor.startOffset ?? 5}
                  onChange={e=>updateAnchor('startOffset', Math.max(0, Number(e.target.value)))}
                  className="w-full bg-ink-800 border border-ink-700 rounded-lg px-2 py-2 text-bone-100 font-mono text-sm"/>
              </div>
              <div>
                <div className="text-[10px] font-mono text-bone-400 mb-1">END OFFSET (min)</div>
                <input type="number" min={0} max={60} value={anchor.endOffset ?? 5}
                  onChange={e=>updateAnchor('endOffset', Math.max(0, Number(e.target.value)))}
                  className="w-full bg-ink-800 border border-ink-700 rounded-lg px-2 py-2 text-bone-100 font-mono text-sm"/>
              </div>
            </div>
            <div className="text-[10px] text-bone-400/80 mt-1.5">
              Appears {anchor.startOffset > 0 ? `${anchor.startOffset} min after` : 'at'} {anchor.startPrayer || 'Fajr'}, ends {anchor.endOffset > 0 ? `${anchor.endOffset} min before` : 'at'} {anchor.endPrayer || 'Sunrise'}. Shifts daily with prayer times.
            </div>
          </div>
        ) : (
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <input type="time" value={slotAt} aria-label="Calendar time"
                onChange={e=>setSlotAt(e.target.value)}
                className="bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 font-mono min-w-0"/>
              {slotAt && (
                <select value={slotFor} aria-label="Length" onChange={e=>setSlotFor(Number(e.target.value))}
                  className="bg-ink-800 border border-ink-700 rounded-lg px-2 py-2 text-bone-100 text-sm">
                  {HABIT_SLOT_MINS.map(m => <option key={m} value={m}>{m} min</option>)}
                  {!HABIT_SLOT_MINS.includes(slotFor) && <option value={slotFor}>{slotFor} min</option>}
                </select>
              )}
              {slotAt
                ? <button onClick={()=>setSlotAt('')} className="text-[10px] font-mono tracking-wider text-bone-400 hover:text-combat shrink-0">REMOVE</button>
                : <span className="text-[10px] font-mono text-bone-400">Not on the calendar</span>}
            </div>
            <div className="text-[10px] text-bone-400/80 mt-1.5">
              {slotAt
                ? 'Appears on the timeline every day this habit runs.'
                : 'Give it a time and it shows up on your day, alongside blocks and prayer times.'}
            </div>
            {slotAt && (
              <div className="mt-2.5">
                <BlockAlertToggle on={slotAlerts} onChange={setSlotAlerts} notifOn={!!state.ui?.notif}/>
              </div>
            )}
          </div>
        )}
      </Field>
      <Field label={slotAt && slotAlerts ? 'Daily reminder (covered by the calendar slot)' : 'Daily reminder (optional)'}>
        <div className="flex items-center gap-2 flex-wrap">
          <input type="time" value={reminder} aria-label="Daily reminder"
            onChange={e=>setReminder(e.target.value)}
            disabled={!!slotAt && slotAlerts}
            className={'bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 font-mono min-w-0 ' + (slotAt && slotAlerts ? 'opacity-40' : '')}/>
          {reminder && !(slotAt && slotAlerts) && <button onClick={()=>setReminder('')} className="text-[10px] font-mono tracking-wider text-bone-400 hover:text-combat shrink-0">CLEAR</button>}
          {!reminder && !(slotAt && slotAlerts) && <span className="text-[10px] font-mono text-bone-400">Off</span>}
          {slotAt && slotAlerts && <span className="text-[10px] font-mono text-bone-400">The block's alerts cover this</span>}
        </div>
      </Field>
      {error && <div className="text-xs text-combat">{error}</div>}
      <div className="flex justify-between gap-2 pt-2">
        {!isNew && <button onClick={()=>onDelete(habit.id)} className="btn-ghost !text-combat hover:!bg-combat/10 text-sm flex items-center gap-1.5"><I.trash className="w-4 h-4"/>Delete</button>}
        <div className="flex-1"/>
        <button onClick={onClose} className="btn-ghost text-sm">Cancel</button>
        <button onClick={save} className="btn-primary !bg-bone-100 !text-ink-950 text-sm">Save</button>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------
   TASKS VIEW  ─ TickTick style: lists + tasks
------------------------------------------------------------------- */
function TasksView({ state, setState }) {
  const cafe = React.useContext(CafeCtx);
  const [activeList, setActiveList] = useState('all');
  const [filter, setFilter] = useState('open'); /* open | done | all */
  const [newListName, setNewListName] = useState('');
  const [addingList, setAddingList] = useState(false);

  const filtered = state.tasks.filter(t => {
    if (activeList !== 'all' && t.listId !== activeList) return false;
    if (filter === 'open' && t.done) return false;
    if (filter === 'done' && !t.done) return false;
    return true;
  });

  const addList = () => {
    if (!newListName.trim()) return;
    const id = `l-${Date.now()}`;
    setState(s => ({ ...s, lists: [...s.lists, { id, name: newListName.trim(), color:'#c9c6b8', modifiedAt: Date.now() }] }));
    setActiveList(id); setNewListName(''); setAddingList(false);
  };

  const today = todayKey(), weekAgo = Date.now() - 7 * 86400000;
  const open = state.tasks.filter(t => !t.done);
  const cafeStats = [
    { n: open.length, label: 'Open' },
    { n: open.filter(t => t.due && t.due < today).length, label: 'Overdue' },
    { n: open.filter(t => t.due === today).length, label: 'Due today' },
    { n: state.tasks.filter(t => t.done && t.doneAt >= weekAgo).length, label: 'Done this week' },
  ];

  return (
    <div className="pt-6 fadeUp grid grid-cols-12 gap-4 lg:gap-6">
      {cafe && (
        <div className="cafe-wrap col-span-12">
          <div className="cafe-stats-row" data-testid="cafe-task-stats">
            {cafeStats.map(st => (
              <div key={st.label} className="card cafe-stat">
                <span className="font-display text-[22px] font-semibold leading-[1.1] text-bone-100">{st.n}</span>
                <span className="text-[10.5px] font-bold tracking-[.07em] uppercase text-bone-400">{st.label}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {/* lists sidebar */}
      <aside className="col-span-12 md:col-span-3">
        <SectionHeading title="Lists"/>
        <div className="card-soft p-2 space-y-0.5">
          <ListButton active={activeList==='all'} onClick={()=>setActiveList('all')} label="All tasks" count={state.tasks.length} color="#f4f3ee"/>
          {state.lists.map(l => (
            <ListButton key={l.id} active={activeList===l.id} onClick={()=>setActiveList(l.id)}
              label={l.name} color={l.color}
              count={state.tasks.filter(t=>t.listId===l.id).length}/>
          ))}
          {addingList ? (
            <div className="flex gap-1 p-1">
              <input autoFocus value={newListName} onChange={e=>setNewListName(e.target.value)}
                onKeyDown={e=>{ if(e.key==='Enter')addList(); if(e.key==='Escape')setAddingList(false); }}
                placeholder="List name…" className="flex-1 bg-ink-800 border border-ink-700 rounded px-2 py-1 text-xs text-bone-100"/>
              <button onClick={addList} className="px-2 rounded bg-strategy text-ink-950 text-xs font-semibold">Add</button>
            </div>
          ) : (
            <button onClick={()=>setAddingList(true)} className="w-full text-left px-2.5 py-1.5 text-xs text-bone-400 hover:text-bone-100 flex items-center gap-1.5"><I.plus className="w-3.5 h-3.5"/>New list</button>
          )}
        </div>
      </aside>

      {/* tasks */}
      <section className="col-span-12 md:col-span-9">
        <div className="flex items-end justify-between mb-3 gap-3 flex-wrap">
          <SectionHeading title={activeList==='all' ? 'All tasks' : (state.lists.find(l=>l.id===activeList)?.name || 'Tasks')} sub={`${filtered.length} item${filtered.length===1?'':'s'}`}/>
          <div className="seg" role="group" aria-label="Task filter">
            {['open','done','all'].map(f => (
              <button key={f} onClick={()=>setFilter(f)} aria-pressed={filter===f}>{f.toUpperCase()}</button>
            ))}
          </div>
        </div>
        {/* The one place with the pickers: Tasks is where you file
            deliberately. Today and the Matrix stay pure capture. */}
        <QuickAddTask state={state} setState={setState} showPicker
          defaultListId={activeList==='all'?'l-inbox':activeList}/>
        {cafe ? (
          <div className="space-y-2">
            {filtered.length === 0
              ? <EmptyHint text="Nothing here."/>
              : filtered.map(t => <TaskRow key={t.id} t={t} state={state} setState={setState} subtasks card/>) }
          </div>
        ) : (
          <div className="card p-2">
            {filtered.length === 0
              ? <EmptyHint text="Nothing here."/>
              : filtered.map(t => <TaskRow key={t.id} t={t} state={state} setState={setState} subtasks/>) }
          </div>
        )}
      </section>
    </div>
  );
}

function ListButton({ active, onClick, label, count, color }) {
  return (
    <button onClick={onClick} className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-sm transition-colors ${active ? 'bg-ink-700 text-bone-100' : 'text-bone-300 hover:bg-ink-800'}`}>
      <span className="w-2 h-2 rounded-full" style={{ background: color }}/>
      <span className="flex-1 text-left truncate">{label}</span>
      <span className="font-mono text-[10px] text-bone-400">{count}</span>
    </button>
  );
}

/* ------------------------------------------------------------------
   MATRIX VIEW  ─ Eisenhower (drag between quadrants)
------------------------------------------------------------------- */
function MatrixView({ state, setState }) {
  const [dragged, setDragged] = useState(null);
  const onDragStart = (e, t) => { setDragged(t.id); e.dataTransfer.effectAllowed = 'move'; };
  const onDropTo = (qid) => {
    if (!dragged) return;
    setState(s => ({ ...s, tasks: s.tasks.map(t => t.id === dragged ? { ...t, quadrant: qid, modifiedAt: Date.now() } : t) }));
    setDragged(null);
  };

  const open = state.tasks.filter(t => !t.done);

  return (
    <div className="pt-6 fadeUp">
      <div className="flex items-end justify-between mb-3 gap-3 flex-wrap">
        <SectionHeading title="Matrix" sub="Drag tasks between quadrants"/>
        <div className="text-xs text-bone-400 italic max-w-md">
          “What is important is seldom urgent and what is urgent is seldom important.” — D. Eisenhower
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {resolveQuads(state).map(q => {
          const items = open.filter(t => (t.quadrant || 'plan') === q.id);
          return (
            <div key={q.id}
              onDragOver={(e)=>{ e.preventDefault(); e.currentTarget.classList.add('drag-target'); }}
              onDragLeave={(e)=>e.currentTarget.classList.remove('drag-target')}
              onDrop={(e)=>{ e.preventDefault(); e.currentTarget.classList.remove('drag-target'); onDropTo(q.id); }}
              className={`card ${q.cls} p-4 min-h-[260px]`}>
              <div className="flex items-start justify-between mb-1">
                <div>
                  <div className="font-display text-2xl text-bone-100 leading-none">{q.title}</div>
                  <div className="text-[10px] font-mono tracking-widest text-bone-400 mt-1.5">{q.sub.toUpperCase()}</div>
                </div>
                <div className="font-mono text-xs text-bone-400">{items.length}</div>
              </div>
              <div className="text-xs text-bone-400 italic mb-3">{q.hint}</div>
              <QuickAddTask state={state} setState={setState} defaultQuadrant={q.id}/>
              <div>
                {items.length === 0
                  ? <div className="text-xs text-bone-400/60 italic px-2 py-3 text-center">— empty —</div>
                  : items.map(t => <TaskRow key={t.id} t={t} state={state} setState={setState} draggable onDragStart={onDragStart} subtasks/>) }
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------
   STATS VIEW
------------------------------------------------------------------- */
const STAT_RANGES = [
  { value: 7,   label: '7d' },
  { value: 30,  label: '30d' },
  { value: 60,  label: '60d' },
  { value: 120, label: '120d' },
  { value: 365, label: '1yr' },
  { value: 730, label: '2yr' },
];

/* One bar per day while that is still readable, one per week beyond it.
   Shared by both charts on this page rather than each rolling its own:
   they sit side by side under a single range selector, so a bar in one
   has to mean the same span of time as a bar in the other.

   Oldest bucket first, each carrying the date keys it covers — the
   callers differ in what they aggregate (a percentage, a count), not in
   how the window is cut up. */
const CHART_DAILY_MAX = 60;
function rangeBuckets(range, today = new Date()) {
  const out = [];
  if (range <= CHART_DAILY_MAX) {
    for (let i = range - 1; i >= 0; i--) {
      const k = fmtKey(addDays(today, -i));
      out.push({ k, days: [k] });
    }
    return out;
  }
  const weeks = Math.ceil(range / 7);
  for (let w = weeks - 1; w >= 0; w--) {
    const days = [];
    for (let d = 0; d < 7; d++) {
      const offset = w * 7 + d;
      /* The oldest week is a partial one whenever the range isn't a
         whole number of weeks — count only the days inside it. */
      if (offset >= range) continue;
      days.push(fmtKey(addDays(today, -offset)));
    }
    out.push({ k: fmtKey(addDays(today, -(w * 7))), days });
  }
  return out;
}

/* The numbers half of Admin. Reads state; changes nothing about it. */
function AdminOverview({ state, setState }) {
  const [statsRange, setStatsRange] = useState(30);

  /* Pillar performance over selected range */
  const pillarStats = useMemo(() => {
    const today = new Date();
    return resolvePillars(state).map(p => {
      const hs = state.habits.filter(h => h.pillar === p.id);
      let scheduled = 0, done = 0;
      for (let i = 0; i < statsRange; i++) {
        const d = addDays(today, -i); const k = fmtKey(d);
        const log = state.logs[k] || {};
        hs.forEach(h => { if (h.days.includes(d.getDay())) { scheduled++; if (log[h.id]) done++; } });
      }
      return { pillar: p, scheduled, done, pct: scheduled ? Math.round(done/scheduled*100) : 0 };
    });
  }, [state.logs, state.habits, statsRange]);

  /* Habit completion chart — the average of each bucket's days, ignoring
     days with nothing scheduled so a rest day can't read as a failure. */
  const habitHistory = useMemo(() => rangeBuckets(statsRange).map(b => {
    let sum = 0, count = 0;
    for (const k of b.days) {
      const hs = habitsDueOn(state, k);
      if (!hs.length) continue;
      const log = state.logs[k] || {};
      sum += hs.filter(h => log[h.id]).length / hs.length;
      count++;
    }
    return { k: b.k, pct: count ? sum / count : 0 };
  }), [state.logs, state.habits, statsRange, ...DISTRESS_DEPS(state)]);

  /* The shape behind the average. A mean on its own is the one number a
     habit chart cannot be read from — 77% is four perfect days and three
     terrible ones just as readily as seven mediocre ones, and only one
     of those is worth acting on. `good` is counted against the same bar
     the day streak uses (STREAK_THRESHOLD), so this card and the streak
     in the header can't tell different stories. */
  const habitTrend = useMemo(() => {
    const n = habitHistory.length;
    const mean = (xs) => xs.length ? xs.reduce((a, b) => a + b.pct, 0) / xs.length : 0;
    const half = Math.floor(n / 2);
    return {
      total: n,
      avg: Math.round(mean(habitHistory) * 100),
      good: habitHistory.filter(d => d.pct >= STREAK_THRESHOLD).length,
      /* Second half against first — "am I getting better at this", which
         no single average can answer. Needs two buckets a side to mean
         anything, so a 1-bucket range reports flat rather than noise. */
      delta: half >= 1 && n >= 4
        ? Math.round((mean(habitHistory.slice(half)) - mean(habitHistory.slice(0, half))) * 100)
        : 0,
    };
  }, [habitHistory]);

  /* Per-habit completion over selected range */
  const habitStats = useMemo(() => {
    const today = new Date();
    return state.habits.map(h => {
      let scheduled = 0, done = 0;
      for (let i = 0; i < statsRange; i++) {
        const d = addDays(today, -i);
        if (!h.days.includes(d.getDay())) continue;
        scheduled++;
        if ((state.logs[fmtKey(d)] || {})[h.id]) done++;
      }
      return { habit: h, scheduled, done, pct: scheduled ? Math.round(done / scheduled * 100) : 0 };
    }).filter(s => s.scheduled > 0).sort((a, b) => b.pct - a.pct);
  }, [state.logs, state.habits, statsRange]);

  /* ── Task throughput ────────────────────────────────────────────
     Scoped to the selected range, like every other card here. It used
     to report an all-time done/open pair over a fixed 14-day chart,
     which answered no question worth asking: a lifetime "done" total
     only ever goes up, and a bare "open" count can't tell a backlog
     built this week from one that has been rotting since spring.

     What replaces it is flow. How much closed in this window, how much
     opened against it, and therefore whether the pile is shrinking —
     plus how much of what's still open predates the window entirely,
     which is the specific thing a count on its own hides. ── */
  const flow = useMemo(() => rangeBuckets(statsRange).map(b => {
    const on = (pick) => state.tasks.filter(t => {
      const ms = pick(t);
      return Number.isFinite(ms) && b.days.includes(fmtKey(new Date(ms)));
    }).length;
    return { k: b.k, closed: on(t => t.done ? t.doneAt : NaN), opened: on(t => t.created) };
  }), [state.tasks, statsRange]);

  const throughput = useMemo(() => {
    const today = new Date();
    const todayK = fmtKey(today);
    /* Midnight local at the start of the window. Derived from the same
       date key the buckets use, so the totals and the bars can never
       disagree about which side of the boundary a task falls on. */
    const sinceMs = parseKey(fmtKey(addDays(today, -(statsRange - 1)))).getTime();
    const since = (ms) => Number.isFinite(ms) && ms >= sinceMs;

    const open   = state.tasks.filter(t => !t.done);
    const closed = state.tasks.filter(t => t.done && since(t.doneAt)).length;
    const opened = state.tasks.filter(t => since(t.created)).length;

    return {
      closed, opened,
      net: closed - opened,
      open: open.length,
      /* The "these are all from six months ago" pile, named. */
      carried: open.filter(t => Number.isFinite(t.created) && t.created < sinceMs).length,
      overdue: open.filter(t => t.due && t.due < todayK).length,
      perWeek: closed / Math.max(1, statsRange / 7),
    };
  }, [state.tasks, statsRange]);

  /* One decimal only where it says something — "4.3 a week" is a rate,
     "12.0" is just noise. */
  const fmtRate = (n) => n >= 10 ? String(Math.round(n)) : String(Math.round(n * 10) / 10);

  const rangeLabel = STAT_RANGES.find(r => r.value === statsRange)?.label ?? `${statsRange}d`;

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <SectionHeading title="The numbers don't lie" sub={`${rangeLabel} view`}/>
        <div className="seg overflow-x-auto no-scrollbar" role="group" aria-label="Stats range">
          {STAT_RANGES.map(r => (
            <button key={r.value} onClick={() => setStatsRange(r.value)}
              aria-pressed={statsRange === r.value}
              className="font-mono tracking-wider text-xs">
              {r.label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {pillarStats.map(({ pillar, scheduled, done, pct }) => (
          <div key={pillar.id} className="card p-4">
            <div className="flex items-center justify-between mb-2">
              <div className="font-display text-bone-100 text-lg">{pillar.name}</div>
              <div className="w-2 h-2 rounded-full" style={{ background: pillar.color }}/>
            </div>
            <div className="ink-on-paper font-display text-4xl leading-none" style={{ color: pillar.color }}>{pct}<span className="text-xl text-bone-400">%</span></div>
            <div className="mt-3 h-1.5 rounded-full bg-ink-700 overflow-hidden">
              <div className="h-full" style={{ width: `${pct}%`, background: pillar.color }}/>
            </div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="card p-5" data-testid="habit-completion">
          <div className="flex items-end justify-between mb-4">
            <div>
              <div className="text-[10px] font-mono tracking-widest text-strategy">{rangeLabel.toUpperCase()} · {statsRange > CHART_DAILY_MAX ? 'WEEKLY' : 'DAILY'}</div>
              <div className="font-display text-xl text-bone-100 mt-1">Habit completion</div>
            </div>
            <div className="text-right">
              <div className="font-mono text-xs text-bone-400">AVERAGE</div>
              <div data-testid="habit-avg" className="font-display text-2xl text-bone-100 leading-none">{habitTrend.avg}<span className="text-bone-400 text-lg">%</span></div>
            </div>
          </div>

          {/* Each slot needs a definite height of its own. Without it the
              bar's percentage height resolves against an indefinite
              parent and collapses to nothing — which is exactly what it
              did: a chart that had never drawn a single bar. */}
          <div className="flex items-end gap-px h-32">
            {habitHistory.map(d => (
              <div key={d.k} className="flex-1 min-w-0 h-full flex items-end"
                data-testid="habit-bar" data-pct={Math.round(d.pct*100)}
                title={`${d.k}: ${Math.round(d.pct*100)}%`}>
                <div className="w-full rounded-t-sm transition-all"
                  style={{ height: `${Math.max(2, d.pct*100)}%`,
                  background: d.pct >= .8 ? '#10b981' : d.pct >= .5 ? '#f59e0b' : '#3a3a44',
                  /* Today is the bar you can still do something about. */
                  outline: d.k === todayKey() ? '1px solid #f4f3ee' : 'none' }}/>
              </div>
            ))}
          </div>

          {/* Which bar is which. A start and end date alone can't tell
              you that the gap was a Sunday, and on a short range there is
              room to just say so. */}
          {habitHistory.length <= 14 ? (
            <div className="flex gap-px mt-2">
              {habitHistory.map(d => (
                <div key={d.k} className={`flex-1 min-w-0 text-center font-mono text-[10px] ${d.k === todayKey() ? 'text-bone-100' : 'text-bone-400'}`}>
                  {DAY_SHORT[parseKey(d.k).getDay()][0]}
                </div>
              ))}
            </div>
          ) : (
            <div className="flex justify-between mt-2 font-mono text-[10px] text-bone-400">
              <span>{habitHistory[0]?.k.slice(5)}</span>
              <span>{habitHistory[habitHistory.length-1]?.k.slice(5)}</span>
            </div>
          )}

          {/* An average hides its own shape: 77% is four perfect days and
              three bad ones just as easily as seven mediocre ones. This
              is the count that actually feeds the streak. */}
          <div data-testid="habit-trend" className="mt-3 pt-3 border-t border-ink-700 flex items-center justify-between gap-3 font-mono text-[11px]">
            <span className="text-bone-300">
              {habitTrend.good} of {habitTrend.total} {statsRange > CHART_DAILY_MAX ? 'weeks' : 'days'} above {Math.round(STREAK_THRESHOLD*100)}%
            </span>
            <span style={{ color: habitTrend.delta > 0 ? '#10b981' : habitTrend.delta < 0 ? '#f59e0b' : '#9a9788' }}>
              {habitTrend.delta > 0 ? `↑ ${habitTrend.delta} pts` : habitTrend.delta < 0 ? `↓ ${-habitTrend.delta} pts` : 'flat'}
              <span className="text-bone-400"> vs first half</span>
            </span>
          </div>
        </div>

        <div className="card p-5" data-testid="throughput">
          <div className="flex items-end justify-between mb-4">
            <div>
              <div className="text-[10px] font-mono tracking-widest text-strategy">{rangeLabel.toUpperCase()} · {statsRange > CHART_DAILY_MAX ? 'WEEKLY' : 'DAILY'}</div>
              <div className="font-display text-xl text-bone-100 mt-1">Throughput</div>
            </div>
            <div className="text-right">
              <div className="font-mono text-xs text-bone-400">CLOSED / WEEK</div>
              <div data-testid="throughput-rate" className="font-display text-2xl text-bone-100 leading-none">{fmtRate(throughput.perWeek)}</div>
            </div>
          </div>

          {/* Opened sits behind closed, both to the same scale — where the
              dim bar shows above the solid one, that bucket took on more
              than it finished. */}
          <div className="flex items-end gap-px h-32">
            {flow.map(d => {
              const max = Math.max(1, ...flow.map(x => Math.max(x.closed, x.opened)));
              const h = (v) => `${(v / max) * 100}%`;
              return (
                <div key={d.k} className="relative flex-1 min-w-0 h-full"
                  title={`${d.k}: ${d.closed} closed, ${d.opened} opened`}>
                  <div className="absolute bottom-0 inset-x-0 rounded-t-sm" style={{ height: h(d.opened), background: '#2a2a31' }}/>
                  <div className="absolute bottom-0 inset-x-0 rounded-t-sm transition-all" style={{ height: h(d.closed), background: '#22d3ee' }}/>
                </div>
              );
            })}
          </div>
          <div className="flex justify-between mt-2 font-mono text-[10px] text-bone-400">
            <span>{flow[0]?.k.slice(5)}</span>
            <span>{flow[flow.length-1]?.k.slice(5)}</span>
          </div>

          {/* Did the pile get smaller? The one thing a done/open pair
              could never answer. */}
          <div className="mt-3 pt-3 border-t border-ink-700 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3 font-mono text-[11px]">
              <span className="flex items-center gap-1.5 text-bone-300">
                <span className="w-2 h-2 rounded-sm shrink-0" style={{ background: '#22d3ee' }}/>
                {throughput.closed} closed
              </span>
              <span className="flex items-center gap-1.5 text-bone-300">
                <span className="w-2 h-2 rounded-sm shrink-0" style={{ background: '#2a2a31' }}/>
                {throughput.opened} opened
              </span>
            </div>
            <span data-testid="throughput-net" className="font-mono text-[11px]"
              style={{ color: throughput.net > 0 ? '#10b981' : throughput.net < 0 ? '#f59e0b' : '#9a9788' }}>
              {throughput.net > 0 ? `↓ ${throughput.net} off the pile` : throughput.net < 0 ? `↑ ${-throughput.net} onto the pile` : 'holding level'}
            </span>
          </div>

          <div data-testid="throughput-backlog" className="mt-2 text-[11px] text-bone-400">
            {throughput.open} still open
            {throughput.carried > 0 && <> · <span className="text-strategy">{throughput.carried} older than this window</span></>}
            {throughput.overdue > 0 && <> · <span className="text-combat">{throughput.overdue} overdue</span></>}
          </div>
        </div>
      </div>

      {/* Per-habit breakdown */}
      {habitStats.length > 0 && (
        <div className="card p-5">
          <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1">HABITS</div>
          <div className="font-display text-xl text-bone-100 mb-4">Per-habit completion</div>
          <div className="space-y-3">
            {habitStats.map(({ habit, scheduled, done, pct }) => {
              const pillar = resolvePillars(state).find(p => p.id === habit.pillar);
              return (
                <div key={habit.id} className="flex items-center gap-3">
                  <div className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: pillar?.color ?? '#9a9788' }}/>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-sm text-bone-200 truncate">{habit.name}</span>
                      <span className="font-mono text-xs text-bone-400 ml-3 flex-shrink-0">{pct}% <span className="text-bone-500">({done}/{scheduled})</span></span>
                    </div>
                    <div className="h-1 rounded-full bg-ink-700 overflow-hidden">
                      <div className="h-full rounded-full transition-all"
                        style={{ width: `${pct}%`, background: pct >= 80 ? '#10b981' : pct >= 50 ? '#f59e0b' : '#ef4444' }}/>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

    </div>
  );
}

/* ------------------------------------------------------------------
   ADMIN VIEW  ─ the numbers, and everything that configures them
   ------------------------------------------------------------------
   This was the Stats tab, and it had become a single column of eleven
   unrelated cards — the habit chart, then the theme picker, then prayer
   calculation, then the wipe-everything button. Scrolling was the only
   way to find anything and there was no way to tell where you were.

   Five sections, one on screen at a time. Nothing was removed; it is
   the same cards, grouped by what you came here to do. The old ?view=
   =stats link still lands here (see normaliseView).
------------------------------------------------------------------- */
const ADMIN_SECTIONS = [
  { id: 'overview', label: 'Overview',   kicker: 'Admin · 01', title: 'The numbers don\'t lie',  sub: 'Habits and tasks, by the numbers' },
  { id: 'setup',    label: 'Setup',      kicker: 'Admin · 02', title: 'How things get filed',     sub: 'Pillars, quadrants, people, lists, prayer times' },
  { id: 'alerts',   label: 'Alerts',     kicker: 'Admin · 03', title: 'What interrupts you',      sub: 'Notifications and reminders' },
  { id: 'look',     label: 'Appearance', kicker: 'Admin · 04', title: 'How it looks',             sub: 'Theme and background' },
  { id: 'system',   label: 'System',     kicker: 'Admin · 05', title: 'Under the bonnet',         sub: 'Sync, the app itself, your data' },
];

const ADMIN_TAB_KEY = 'madinah_admin_tab_v1';

function AdminView({ state, setState, hydrate, theme, setTheme, background, changeBg, glass, setGlass, syncStatus, onConfigureSync, onDisconnect }) {
  /* Device-local, like the view itself: coming back to Admin should
     land where you left it, and which panel you had open is not a
     setting worth syncing to the other devices. */
  const [tab, setTab] = useState(() => {
    try { return ADMIN_SECTIONS.some(s => s.id === localStorage.getItem(ADMIN_TAB_KEY)) ? localStorage.getItem(ADMIN_TAB_KEY) : 'overview'; }
    catch { return 'overview'; }
  });
  const go = (id) => { setTab(id); try { localStorage.setItem(ADMIN_TAB_KEY, id); } catch {} };
  const section = ADMIN_SECTIONS.find(s => s.id === tab) || ADMIN_SECTIONS[0];

  return (
    <div className="pt-6 fadeUp">
      {/* Sticky so the way out of a long panel is always on screen —
          the old page made you scroll back to the top to go anywhere. */}
      <div style={{ top: 'var(--header-h, 140px)' }}
        className="sticky z-20 py-2 mb-5 pointer-events-none">
        {/* A floating pill only as wide as its tabs, not a bar across the
            page. The wrapper ignores the pointer so the empty space either
            side of the pill doesn't swallow taps meant for what is under it. */}
        <div className="glass rounded-full inline-flex max-w-full pointer-events-auto">
          <nav data-testid="admin-nav" className="seg overflow-x-auto no-scrollbar min-w-0"
            style={{ background: 'none', border: 'none' }}>
            {ADMIN_SECTIONS.map(s => (
              <button key={s.id} onClick={() => go(s.id)}
                aria-current={tab === s.id ? 'page' : undefined}
                aria-pressed={tab === s.id}
                className="font-mono tracking-wider text-xs">
                {s.label}
              </button>
            ))}
          </nav>
        </div>
      </div>

      <div className="space-y-6">
        {tab === 'overview' && (
          <AdminOverview state={state} setState={setState}/>
        )}

        {tab === 'setup' && (
          <>
            <SectionHeading title={section.title} sub={section.sub}/>
            <HolidayCard state={state} setState={setState}/>
            <DistressCard state={state} setState={setState}/>
            <AdminCard state={state} setState={setState}/>
            <SalahCard state={state} setState={setState}/>
          </>
        )}

        {tab === 'alerts' && (
          <>
            <SectionHeading title={section.title} sub={section.sub}/>
            <NotificationsCard state={state} setState={setState}/>
            <GoalReminderCard state={state} setState={setState}/>
          </>
        )}

        {tab === 'look' && (
          <>
            <SectionHeading title={section.title} sub={section.sub}/>
            <ThemeCard theme={theme} setTheme={setTheme}/>
            {theme === 'cafe' && <CafeAmbienceCard/>}
            <GlassCard glass={glass} setGlass={setGlass}/>
            {/* In the café the scene is the background — see Ambience. */}
            {theme !== 'cafe' && <BackgroundCard background={background} changeBg={changeBg} theme={theme}/>}
          </>
        )}

        {tab === 'system' && (
          <>
            <SectionHeading title={section.title} sub={section.sub}/>
            <SyncCard status={syncStatus} onConfigure={onConfigureSync} onDisconnect={onDisconnect}/>
            <AppZone />
            <DangerZone state={state} setState={setState} hydrate={hydrate}/>
          </>
        )}
      </div>
    </div>
  );
}

function UnsplashCredit({ attribution }) {
  if (!attribution?.name) return null;
  const utm = 'utm_source=commanddeck&utm_medium=referral';
  return (
    <div className="glass" style={{ position:'fixed', bottom:'calc(10px + env(safe-area-inset-bottom, 0px))', right:'calc(12px + env(safe-area-inset-right, 0px))', zIndex:40, fontSize:11, padding:'5px 12px', borderRadius:999, color:'var(--f1)', fontFamily:'Manrope,sans-serif', pointerEvents:'auto' }}>
      Photo by{' '}
      {safeHttpUrl(attribution.profileUrl)
        ? <a href={`${safeHttpUrl(attribution.profileUrl)}?${utm}`} target="_blank" rel="noopener noreferrer" style={{ color:'inherit', fontWeight:700 }}>{attribution.name}</a>
        : <span style={{ fontWeight:700 }}>{attribution.name}</span>}
      {' '}on{' '}
      <a href={`https://unsplash.com/?${utm}`} target="_blank" rel="noopener noreferrer" style={{ color:'inherit', fontWeight:700 }}>Unsplash</a>
    </div>
  );
}

function BackgroundCard({ background, changeBg, theme }) {
  const [urlInput, setUrlInput]   = useState(background?.source === 'url' ? background.url : '');
  const [query, setQuery]         = useState('');
  const [results, setResults]     = useState([]);
  const [searching, setSearching] = useState(false);
  const [searchMsg, setSearchMsg] = useState(null);

  const presets    = BG_PRESETS[theme] || BG_PRESETS.night;
  const accentColor = THEMES.find(t => t.id === theme)?.accent || '#f59e0b';
  const activeUrl  = background?.url || null;

  const applyUrl = () => {
    const url = urlInput.trim();
    if (!url) return;
    if (!safeHttpUrl(url)) { setSearchMsg('Use an http(s) image link.'); return; }
    changeBg({ url, source: 'url', attribution: null });
  };

  const runSearch = async e => {
    e.preventDefault();
    if (!query.trim()) return;
    if (!Sync.configured()) { setSearchMsg('Set up sync first — the Unsplash proxy uses the same token.'); return; }
    setSearching(true); setSearchMsg(null);
    try {
      const r = await fetch(`/api/unsplash?q=${encodeURIComponent(query.trim())}`, {
        headers: { Authorization: `Bearer ${Sync.getToken()}` },
      });
      const data = await r.json();
      if (data.error === 'not_configured') { setSearchMsg('Add UNSPLASH_ACCESS_KEY to enable search — pasting a link still works.'); setResults([]); }
      else if (data.error) { setSearchMsg('Search failed — try again.'); setResults([]); }
      else { setResults(data.results || []); if (!data.results?.length) setSearchMsg('No results.'); }
    } catch { setSearchMsg('Search failed — check your connection.'); }
    setSearching(false);
  };

  const pickResult = r => {
    changeBg({ url: r.fullUrl, source: 'unsplash', attribution: r.photographer });
    if (r.downloadLocation && Sync.configured()) {
      fetch('/api/unsplash', {
        method: 'POST',
        headers: { Authorization: `Bearer ${Sync.getToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ downloadLocation: r.downloadLocation }),
      }).catch(() => {});
    }
  };

  return (
    <div className="card p-5">
      <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1">APPEARANCE</div>
      <div className="font-display text-xl text-bone-100 mb-5">Background</div>

      {/* Curated presets */}
      <div className="grid grid-cols-5 gap-2 mb-5">
        <button
          onClick={() => changeBg(null)}
          className="btn rounded-lg overflow-hidden flex items-center justify-center"
          style={{
            aspectRatio: '16/10',
            background: 'var(--s2)',
            border: `2px solid ${!activeUrl ? accentColor : 'var(--s4)'}`,
            boxShadow: !activeUrl ? `0 0 0 1px ${accentColor}33, 0 4px 16px -4px ${accentColor}55` : 'none',
          }}
        >
          <span style={{ fontSize: '8px', fontFamily: 'JetBrains Mono, monospace', color: 'var(--f2)', letterSpacing: '0.08em' }}>NONE</span>
        </button>
        {presets.map((p, i) => {
          const active = activeUrl === p.url;
          return (
            <button key={i}
              onClick={() => changeBg({ url: p.url, source: 'url', attribution: null })}
              className="btn rounded-lg overflow-hidden"
              style={{
                aspectRatio: '16/10', position: 'relative',
                backgroundImage: cssUrl(p.thumb), backgroundSize: 'cover', backgroundPosition: 'center',
                border: `2px solid ${active ? accentColor : 'transparent'}`,
                boxShadow: active ? `0 0 0 1px ${accentColor}33, 0 4px 16px -4px ${accentColor}55` : 'none',
              }}
            >
              {!active && <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.18)' }}/>}
              <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, padding: '3px 5px', background: 'rgba(0,0,0,0.65)', fontSize: '7px', fontFamily: 'JetBrains Mono, monospace', color: '#ddd', letterSpacing: '0.07em', lineHeight: 1.3 }}>{p.label}</div>
            </button>
          );
        })}
      </div>

      {/* Live preview */}
      {activeUrl && (
        <div className="rounded-lg overflow-hidden mb-5 border border-ink-700" style={{ height: 72, position: 'relative' }}>
          <div style={{ position: 'absolute', inset: 0, backgroundImage: cssUrl(activeUrl), backgroundSize: 'cover', backgroundPosition: 'center' }}/>
          <div style={{ position: 'absolute', inset: 0, background: 'color-mix(in srgb, var(--s0) 78%, transparent)' }}/>
          <div className="divider" style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 12px' }}>
            <span style={{ fontSize: 10, fontFamily: 'JetBrains Mono, monospace', color: 'var(--f1)', letterSpacing: '0.1em' }}>PREVIEW</span>
            <button onClick={() => changeBg(null)} style={{ fontSize: 10, fontFamily: 'JetBrains Mono, monospace', color: 'var(--f2)', letterSpacing: '0.08em', background: 'none', border: 'none', cursor: 'pointer' }}>REMOVE</button>
          </div>
        </div>
      )}

      <div className="divider mb-4"/>

      {/* Paste a link */}
      <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-2">PASTE A LINK</div>
      <div className="flex gap-2 mb-5">
        <input
          type="url"
          value={urlInput}
          onChange={e => setUrlInput(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') applyUrl(); }}
          placeholder="https://images.unsplash.com/… or a .gif link"
          className="flex-1 bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-xs text-bone-100 font-mono placeholder:text-bone-400 focus:outline-none"
          style={{ minWidth: 0 }}
        />
        <button
          onClick={applyUrl}
          disabled={!urlInput.trim()}
          className="btn px-3 py-2 rounded-lg text-xs font-mono font-semibold"
          style={{ background: urlInput.trim() ? accentColor : 'var(--s3)', color: urlInput.trim() ? 'var(--s0)' : 'var(--f2)', whiteSpace: 'nowrap', transition: 'all 160ms' }}
        >Apply</button>
      </div>

      {/* Unsplash search */}
      <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-2">SEARCH UNSPLASH</div>
      <form onSubmit={runSearch} className="flex gap-2 mb-3">
        <input
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="mosque, forest, night city…"
          className="flex-1 bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-xs text-bone-100 font-mono placeholder:text-bone-400 focus:outline-none"
          style={{ minWidth: 0 }}
        />
        <button
          type="submit"
          disabled={searching}
          className="btn px-3 py-2 rounded-lg text-xs font-mono font-semibold border border-ink-600 text-bone-300"
          style={{ whiteSpace: 'nowrap', background: 'var(--s2)' }}
        >{searching ? 'Searching…' : 'Search'}</button>
      </form>
      {searchMsg && <div className="text-xs text-bone-400 font-mono mb-3">{searchMsg}</div>}
      {results.length > 0 && (
        <div className="scrollbar mb-3" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(80px, 1fr))', gap: 8, maxHeight: 200, overflowY: 'auto' }}>
          {results.map(r => (
            <div key={r.id} onClick={() => pickResult(r)} title={r.photographer?.name}
              className="btn rounded-lg overflow-hidden border border-ink-700"
              style={{ cursor: 'pointer', aspectRatio: '1', backgroundImage: cssUrl(r.thumbUrl), backgroundSize: 'cover', backgroundPosition: 'center', transition: 'border-color 120ms' }}
              onMouseEnter={e => e.currentTarget.style.borderColor = accentColor}
              onMouseLeave={e => e.currentTarget.style.borderColor = 'var(--s3)'}
            />
          ))}
        </div>
      )}

      <p className="text-[10px] font-mono tracking-wider text-bone-400 mt-1">
        GIFs animate. Unsplash search needs a connected sync token + server-side API key. Device-local only.
      </p>
    </div>
  );
}

/* The café's scene and card style, from Admin as well as from any page's
   Ambience button. */
function CafeAmbienceCard() {
  const ctx = React.useContext(CafeCtx);
  const cafe = useCafe();
  const sc = CAFE_SCENES.find(x => cafe.scene?.type === 'preset' && x.id === cafe.scene.id);
  return (
    <div className="card p-5">
      <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1">STUDY CAFÉ</div>
      <div className="font-display text-xl text-bone-100 mb-2">Ambience</div>
      <p className="text-sm text-bone-400 mb-4">
        Scene: {sc ? sc.name : cafe.scene?.type === 'image' ? 'your photo' : 'none'} · Cards: {CAFE_CARD_STYLES.find(x => x.id === cafe.style)?.name}
        {Object.keys(cafe.scenes).length > 0 && ` · ${Object.keys(cafe.scenes).length} section${Object.keys(cafe.scenes).length === 1 ? '' : 's'} with their own scene`}
      </p>
      {ctx && <button type="button" onClick={ctx.openAmbience} className="btn-primary text-sm">Open Ambience</button>}
      <p className="text-[10px] font-mono tracking-wider text-bone-400 mt-4">
        The scene replaces the background photo while the café is on. Stored on this device only.
      </p>
    </div>
  );
}

function ThemeCard({ theme, setTheme }) {
  return (
    <div className="card p-5">
      <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1">APPEARANCE</div>
      <div className="font-display text-xl text-bone-100 mb-5">Theme</div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {THEMES.map(t => {
          const active = theme === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setTheme(t.id)}
              className="btn rounded-xl overflow-hidden text-left transition-all"
              style={{
                border: `2px solid ${active ? t.accent : 'transparent'}`,
                boxShadow: active ? `0 0 0 1px ${t.accent}33, 0 8px 24px -8px ${t.accent}44` : 'none',
                outline: 'none',
              }}
            >
              {/* Colour preview */}
              <div style={{ background: t.bg, padding: '10px 10px 8px' }}>
                <div style={{
                  background: t.card,
                  border: `1px solid ${t.border}`,
                  borderRadius: '6px',
                  padding: '7px 9px',
                  marginBottom: '7px',
                }}>
                  <div style={{ width: '65%', height: '4px', background: t.text, borderRadius: '2px', opacity: 0.75, marginBottom: '5px' }}/>
                  <div style={{ width: '45%', height: '3px', background: t.sub,  borderRadius: '2px', opacity: 0.6 }}/>
                </div>
                <div style={{
                  height: '3px',
                  background: t.accent,
                  borderRadius: '2px',
                  boxShadow: `0 0 8px ${t.accent}88`,
                }}/>
              </div>
              {/* Label */}
              <div style={{ background: t.card, padding: '8px 10px 9px', borderTop: `1px solid ${t.border}` }}>
                <div style={{ color: t.text, fontSize: '11px', fontWeight: 600, lineHeight: 1.3 }}>{t.name}</div>
                <div style={{ color: t.sub, fontSize: '9px', marginTop: '2px', fontFamily: 'JetBrains Mono, monospace', letterSpacing: '0.06em' }}>{t.desc}</div>
              </div>
            </button>
          );
        })}
      </div>
      <p className="text-[10px] font-mono tracking-wider text-bone-400 mt-4">
        Theme is stored on this device only — it won't sync across devices.
      </p>
    </div>
  );
}

/* iOS 27's Appearance setting, in the same place the theme is. The preview
   is a pane of the real material over a loud gradient, because glass over
   this app's near-black ground shows almost nothing — the slider would
   look like it does nothing until a photo is set. */
function GlassCard({ glass, setGlass }) {
  const reduced = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-transparency: reduce)').matches;
  const label = glass <= 15 ? 'Clear' : glass >= 85 ? 'Tinted' : `${glass}% tinted`;
  return (
    <div className="card p-5">
      <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1">APPEARANCE</div>
      <div className="font-display text-xl text-bone-100 mb-4">Liquid Glass</div>
      <div className="relative overflow-hidden rounded-xl h-24 mb-4"
        style={{ background: 'linear-gradient(120deg,#ff7a18,#a78bfa 55%,#22d3ee)' }}>
        <div className="absolute inset-0"
          style={{ background: 'radial-gradient(circle at 22% 30%, rgba(255,255,255,.6), transparent 34%), radial-gradient(circle at 82% 72%, rgba(16,185,129,.75), transparent 42%)' }}/>
        <div className="glass absolute left-4 right-4 bottom-3 h-9 rounded-full flex items-center justify-between px-4 text-xs font-mono tracking-wider text-bone-100">
          <span>Today · Habits</span><span className="text-bone-300">{label}</span>
        </div>
      </div>
      <input type="range" min="0" max="100" step="1" value={glass}
        onChange={e => setGlass(Number(e.target.value))}
        aria-label="Liquid Glass" aria-valuetext={label}
        className="glass-range" style={{ '--pct': `${glass}%` }}/>
      <div className="flex justify-between text-[10px] font-mono tracking-widest text-bone-400 mt-1">
        <span>CLEAR</span><span>TINTED</span>
      </div>
      <p className="text-[10px] font-mono tracking-wider text-bone-400 mt-4">
        {reduced
          ? 'Reduce Transparency is on for this device, so glass is drawn fully tinted whatever this is set to.'
          : 'Clear lets more of what is behind the header and sheets show through. Stored on this device only.'}
      </p>
    </div>
  );
}

function SalahCard({ state, setState }) {
  const method = state.ui.salahMethod ?? 3;
  const school = state.ui.salahSchool ?? 0;
  const offsets = salahOffsets(state.ui);
  const setMethod = (v) => setState(s => ({ ...s, ui: { ...s.ui, salahMethod: Number(v) } }));
  const setSchool = (v) => setState(s => ({ ...s, ui: { ...s.ui, salahSchool: Number(v) } }));
  const setOffset = (key, v) => setState(s => {
    const n = v === '' || v === '-' ? 0 : Number(v);
    if (!Number.isFinite(n)) return s;
    const clamped = Math.max(-SALAH_OFFSET_LIMIT, Math.min(SALAH_OFFSET_LIMIT, Math.round(n)));
    return { ...s, ui: { ...s.ui, salahOffsets: { ...salahOffsets(s.ui), [key]: clamped } } };
  });
  return (
    <div className="card p-5">
      <div className="text-[10px] font-mono tracking-widest text-bone-400">PRAYER TIMES</div>
      <div className="font-display text-xl text-bone-100 mt-1 mb-4">Salah calculation</div>
      <div className="space-y-4">
        <div>
          <div className="text-xs font-mono tracking-widest text-bone-400 mb-2">CALCULATION METHOD</div>
          <select
            value={method}
            onChange={e => setMethod(e.target.value)}
            className="w-full bg-ink-800 border border-ink-600 rounded-lg px-3 py-2 text-sm text-bone-100 focus:outline-none focus:border-deen/60"
          >
            {SALAH_METHODS.map(m => (
              <option key={m.id} value={m.id}>{m.label}</option>
            ))}
          </select>
        </div>
        <div>
          <div className="text-xs font-mono tracking-widest text-bone-400 mb-2">ASR JURISTIC METHOD</div>
          <div className="flex gap-2">
            <button
              onClick={() => setSchool(0)}
              className={`btn flex-1 py-2 rounded-lg border text-sm ${school === 0 ? 'bg-deen/20 border-deen/50 text-deen' : 'border-ink-700 text-bone-400 hover:bg-ink-800'}`}
            >Shafi / Standard</button>
            <button
              onClick={() => setSchool(1)}
              className={`btn flex-1 py-2 rounded-lg border text-sm ${school === 1 ? 'bg-deen/20 border-deen/50 text-deen' : 'border-ink-700 text-bone-400 hover:bg-ink-800'}`}
            >Hanafi</button>
          </div>
          <div className="text-xs text-bone-400 mt-2">Hanafi Asr begins when a shadow is twice the object's height; standard is once.</div>
        </div>
        <div>
          <div className="text-xs font-mono tracking-widest text-bone-400 mb-2">TIME ADJUSTMENT</div>
          <div className="grid grid-cols-5 gap-2">
            {Object.entries(SALAH_NAMES).map(([key, names]) => (
              <label key={key} className="flex flex-col gap-1">
                <span className="text-[10px] font-mono text-bone-400 text-center">{names.en}</span>
                <input
                  type="number" step="1" min={-SALAH_OFFSET_LIMIT} max={SALAH_OFFSET_LIMIT}
                  value={offsets[key]}
                  onChange={e => setOffset(key, e.target.value)}
                  aria-label={`${names.en} offset in minutes`}
                  className="w-full bg-ink-800 border border-ink-600 rounded-lg px-2 py-1.5 text-sm text-center text-bone-100 focus:outline-none focus:border-deen/60"
                />
              </label>
            ))}
          </div>
          <div className="text-xs text-bone-400 mt-2">
            Minutes to add or subtract, e.g. <span className="text-bone-300">+5</span> on Dhuhr to match your
            masjid's jama‘ah. Applies to the timeline and to notifications, on every device.
          </div>
        </div>
      </div>
    </div>
  );
}

/* How long a registration can go unconfirmed before it is more likely
   dead than quiet. The Cron Worker bumps updated_at on every successful
   send and gives up on a row entirely at 30 days, so anything past a
   week without a confirmed delivery is worth flagging before the
   cleanup silently removes it. */
const PUSH_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

function NotificationsCard({ state, setState }) {
  const supported = typeof Notification !== 'undefined';
  const [perm, setPerm]   = useState(supported ? Notification.permission : 'denied');
  const [check, setCheck] = useState(null);   // null = not looked yet
  const [busy, setBusy]   = useState(false);
  const [msg, setMsg]     = useState(null);
  const enabled = state.ui?.notif && perm === 'granted';
  const syncOk  = Sync.configured();

  /* Browser permission can change outside the app (site settings, or a fresh
     grant after reinstalling/re-syncing on this device) — re-read it whenever
     the tab regains focus so a returning user sees the current state instead
     of a stale "blocked" reading with no way to act on it. */
  useEffect(() => {
    if (!supported) return;
    const refresh = () => setPerm(Notification.permission);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [supported]);

  /* What's left to fire today, read straight off buildPlan — the exact
     function that hands the schedule to the service worker and, via
     syncPushSchedule, to the server. Not a second computation that could
     drift from what actually gets sent: if it's wrong here, it's wrong
     everywhere, and the fix is one function.

     Scoped to today because that's what the rest of the system means by
     "the plan" — the server rebuilds this same one-day window from
     scratch on every cron tick (see push-worker/index.js) rather than
     projecting forward, so there is no "tomorrow's plan" to read yet. */
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [enabled]);
  const upcoming = useMemo(() => {
    if (!enabled) return [];
    return buildPlan(state).filter(n => n.fireAt > now).sort((a, b) => a.fireAt - b.fireAt);
  }, [state, now, enabled]);

  /* Both ends of the chain, together. Either half on its own is
     misleading: the browser will happily report a subscription the push
     service abandoned weeks ago, and the server can be holding a row for
     a subscription this device has since replaced. */
  const diagnose = useCallback(async () => {
    const local = await pushLocalId();
    const server = local ? await pushServerStatus(local.id) : null;
    setCheck({
      local: !!local,
      keyOk: local ? subMatchesVapidKey(local.sub) : false,
      server,
      at: Date.now(),
    });
    return { local, server };
  }, []);

  useEffect(() => { if (enabled && syncOk) diagnose(); }, [enabled, syncOk, diagnose]);

  /* Repair without being asked, but only for the one case that is
     unambiguous and invisible: this device holds a live subscription and
     the server has no row for it. Nothing else is safe to assume. */
  const repaired = useRef(false);
  useEffect(() => {
    if (!enabled || !syncOk || repaired.current) return;
    if (!check || !check.local || check.server === null) return;
    if (check.server.registered) return;
    repaired.current = true;
    (async () => {
      const r = await reconnectPush(state);
      if (r.ok) { setMsg('Re-registered this device — the server had lost it.'); diagnose(); }
    })();
  }, [check, enabled, syncOk]);

  const toggle = async () => {
    if (enabled) {
      setState(s => ({ ...s, ui: { ...s.ui, notif: false } }));
      await removePushSubscription();
      setCheck(null); setMsg(null);
      return;
    }
    if (perm === 'denied') {
      /* Once blocked, browsers refuse to re-show the permission prompt — the
         only fix is the browser's own site settings. Re-read here in case it
         was just changed there, instead of leaving the user with a dead end. */
      setPerm(Notification.permission);
      return;
    }
    if (perm !== 'granted') {
      const result = await Notification.requestPermission();
      setPerm(result);
      if (result !== 'granted') return;
    }
    setState(s => ({ ...s, ui: { ...s.ui, notif: true } }));
    /* Push subscription will be created by syncPushSchedule on next scheduleNotifications call */
  };

  const reconnect = async () => {
    setBusy(true); setMsg(null);
    const r = await reconnectPush(state);
    if (r.ok) {
      const n = r.server?.scheduled;
      setMsg(Number.isFinite(n)
        ? `Reconnected. The server has this device and ${n} alert${n === 1 ? '' : 's'} planned for today.`
        : 'Reconnected — this device is registered again.');
    } else {
      setMsg({
        unsupported: 'This browser has no push support to reconnect to.',
        permission:  'Allow notifications first, then reconnect.',
        sync:        'Connect sync first — push registrations live in the same database.',
        server:      `The server refused the registration${r.status ? ` (HTTP ${r.status})` : ''}.`,
        subscribe:   `The browser refused a new subscription${r.detail ? ` — ${r.detail}` : '.'}`,
      }[r.reason] || 'Could not reconnect.');
    }
    await diagnose();
    setBusy(false);
  };

  const testLocal = async () => {
    /* Proves this device can DISPLAY a notification — the service worker
       is alive and permission is real. It deliberately does not claim to
       prove delivery: nothing left the device.

       The result is reported rather than assumed. Claiming "sent" when the
       call had in fact found no worker to send through is what sent people
       looking for an OS-level block that was never there. */
    const shown = await showNotificationViaSW('Command Deck', 'Notifications are working on this device.', 'test');
    setMsg(shown
      ? 'Sent a notification to this device. If nothing appeared, the block is in your OS or browser settings, not here.'
      : 'This device has no service worker to show a notification through. Reload the app and try again.');
  };

  const statusLine = !supported
    ? 'Not supported in this browser.'
    : perm === 'denied'
    ? "Blocked — enable in your browser's site settings, then tap Recheck."
    : enabled
    ? 'Active · the reminders you set, prayer-time alerts if you switch them on, and any calendar item you set to alert — even when the app is closed.'
    : 'Enable to get the reminders you set, even when the app is closed. Prayer-time and calendar alerts are off until you choose them.';

  const setAuto = (patch) => setState(s => ({ ...s, ui: { ...s.ui, ...patch } }));
  const autoAlerts = [
    { key: 'salahAlerts', testid: 'auto-alert-salah', label: 'Prayer times',
      hint: 'At each prayer, 10 and 3 minutes before, and when prayer becomes impermissible.' },
  ];
  /* Calendar items are not a switch here — each carries its own. Counted off
     the same resolved list the plan is built from, so it can't disagree. */
  const alertingItems = resolveBlocks(state).filter(b => b.alerts === true).length;

  const btnLabel = perm === 'denied' ? 'Recheck permission' : enabled ? 'Disable notifications' : 'Enable notifications';

  /* One line per link in the chain, so a break is locatable rather than
     just "notifications aren't working". */
  const rows = [];
  if (enabled) {
    rows.push({
      ok: check?.local && check?.keyOk,
      label: 'This device',
      detail: !check ? 'checking…'
        : !check.local ? 'no subscription — reconnect to create one'
        : !check.keyOk ? 'subscribed with an old key — reconnect to replace it'
        : 'subscribed',
    });
    const srv = check?.server;
    const staleBy = srv?.registered && srv.updatedAt ? Date.now() - srv.updatedAt : 0;
    rows.push({
      ok: !!srv?.registered && staleBy < PUSH_STALE_AFTER_MS,
      label: 'The server',
      detail: !syncOk ? 'sync not connected'
        : !check ? 'checking…'
        : srv === null ? "couldn't be reached"
        : !srv.registered ? "doesn't have this device"
        : staleBy >= PUSH_STALE_AFTER_MS ? `last confirmed ${agoLabel(srv.updatedAt)} — probably dead`
        : `holds ${srv.scheduled} alert${srv.scheduled === 1 ? '' : 's'} for today, last confirmed ${agoLabel(srv.updatedAt)}`,
    });
    /* What the server believes it has already pushed today. The one fact
       that separates "nothing was ever sent to this device" from "it was
       sent and the phone never showed it" — which are the same silence from
       the user's side, and completely different faults. Android in
       particular can accept a push and sit on it (Doze, or an OEM battery
       manager), and without this line that is indistinguishable from a
       registration that never worked. */
    if (srv?.registered) {
      rows.push({
        ok: true, label: 'Delivered',
        detail: srv.delivered > 0
          ? `${srv.delivered} of today's ${srv.scheduled} sent to this device so far`
          : "none sent yet today — nothing has come due since the plan was built",
      });
    }
    if (srv?.registered && srv.nextFireAt > 0) {
      rows.push({ ok: true, label: 'Next alert', detail: new Date(srv.nextFireAt).toLocaleString() });
    }
  }

  return (
    <div className="card p-5" data-testid="notifications-card">
      <div className="text-[10px] font-mono tracking-widest text-bone-400">BACKGROUND NOTIFICATIONS</div>
      <div className="font-display text-xl text-bone-100 mt-1 mb-1">Alerts & reminders</div>
      <div className="text-sm text-bone-400 mb-3">{statusLine}</div>

      {enabled && (
        <div data-testid="push-health" className="mb-3 rounded-lg border border-ink-700 divide-y divide-ink-700">
          {rows.map(r => (
            <div key={r.label} className="flex items-start gap-2 px-2.5 py-2">
              <span className={`text-xs leading-5 shrink-0 ${r.ok ? 'text-deen' : 'text-strategy'}`}>{r.ok ? '✓' : '!'}</span>
              <span className="text-[11px] font-mono tracking-wider text-bone-400 w-20 shrink-0 leading-5">{r.label.toUpperCase()}</span>
              <span className={`text-xs leading-5 flex-1 min-w-0 ${r.ok ? 'text-bone-300' : 'text-bone-100'}`}>{r.detail}</span>
            </div>
          ))}
        </div>
      )}

      {msg && <div data-testid="push-msg" className="text-xs text-bone-300 mb-3 px-2.5 py-2 rounded-lg border border-ink-700">{msg}</div>}

      <div className="flex flex-wrap gap-2">
        {supported && (
          <button onClick={toggle}
            className={`btn px-3 py-2 rounded-lg text-sm ${enabled ? 'border border-combat/40 text-combat hover:bg-combat/10' : 'border border-ink-700 hover:bg-ink-800 text-bone-300'}`}>
            {btnLabel}
          </button>
        )}
        {enabled && syncOk && (
          <button onClick={reconnect} disabled={busy} data-testid="push-reconnect"
            className="btn px-3 py-2 rounded-lg text-sm border border-strategy/40 text-strategy hover:bg-strategy/10 disabled:opacity-50">
            {busy ? 'Reconnecting…' : 'Reconnect'}
          </button>
        )}
        {enabled && (
          <button onClick={testLocal} data-testid="push-test"
            className="btn px-3 py-2 rounded-lg text-sm border border-ink-700 hover:bg-ink-800 text-bone-300">
            Test on this device
          </button>
        )}
      </div>

      {enabled && (
        <p className="text-[10px] text-bone-400/70 mt-3 leading-relaxed">
          Reconnect throws away this device's subscription and builds a new one. Do it when alerts
          have gone quiet — after reinstalling the app, clearing site data, or a long stretch with
          the app closed. It is safe to press at any time and costs nothing.
        </p>
      )}

      <div className="mt-3 pt-3 border-t border-ink-700" data-testid="auto-alerts">
        <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1.5">OPTIONAL ALERTS</div>
        <div className="rounded-lg border border-ink-700 divide-y divide-ink-700">
          {autoAlerts.map(a => {
            const on = state.ui?.[a.key] === true;
            return (
              <div key={a.key} className="flex items-center gap-3 px-2.5 py-2">
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-bone-100">{a.label}</div>
                  <div className="text-[10px] text-bone-400 leading-snug">{a.hint}</div>
                </div>
                <button onClick={() => setAuto({ [a.key]: !on })} disabled={!enabled}
                  data-testid={a.testid} aria-pressed={on} aria-label={`${a.label} alerts`}
                  className={`btn shrink-0 px-3 py-1.5 rounded-lg text-xs disabled:opacity-50 ${on ? 'border border-combat/40 text-combat hover:bg-combat/10' : 'border border-ink-700 hover:bg-ink-800 text-bone-300'}`}>
                  {on ? 'Turn off' : 'Turn on'}
                </button>
              </div>
            );
          })}
          <div className="px-2.5 py-2" data-testid="calendar-alerts-note">
            <div className="text-xs text-bone-100">Calendar items</div>
            <div className="text-[10px] text-bone-400 leading-snug">
              Set on each one — switch on <span className="text-bone-300">Alert me</span> when you add or edit a block,
              a habit's time or a task's time, and it alerts 15 and 5 minutes before and 5 before the end.{' '}
              <span data-testid="calendar-alerts-count" className="text-bone-300">
                {alertingItems === 0 ? 'None are set to alert.' : `${alertingItems} set to alert.`}
              </span>
            </div>
          </div>
        </div>
        <p className="text-[10px] text-bone-400/70 mt-1.5 leading-relaxed">
          Off by default. Habit, task, goal and fasting reminders you've set yourself are not affected.
          Applies on every device.
        </p>
      </div>

      {enabled && (
        <div className="mt-3 pt-3 border-t border-ink-700" data-testid="upcoming-notifications">
          <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1.5">
            UPCOMING TODAY{upcoming.length > 0 ? ` · ${upcoming.length}` : ''}
          </div>
          {upcoming.length === 0 ? (
            <div className="text-xs text-bone-400 italic px-2.5 py-2" data-testid="upcoming-empty">
              Nothing left to fire today.
            </div>
          ) : (
            <div className="rounded-lg border border-ink-700 divide-y divide-ink-700 max-h-64 overflow-y-auto scrollbar">
              {upcoming.map(n => (
                <div key={n.id} data-testid="upcoming-notif" data-id={n.id} data-fire-at={n.fireAt}
                  className="flex items-start gap-2.5 px-2.5 py-2">
                  <div className="w-14 shrink-0">
                    <div className="text-[10px] font-mono text-bone-300 leading-tight">
                      {new Date(n.fireAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </div>
                    <div className="text-[9px] font-mono text-bone-500 leading-tight mt-0.5">in {untilLabel(n.fireAt - now)}</div>
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-xs text-bone-100 truncate">{n.title}</div>
                    {n.body && <div className="text-[10px] text-bone-400 truncate">{n.body}</div>}
                  </div>
                </div>
              ))}
            </div>
          )}
          <p className="text-[10px] text-bone-400/70 mt-1.5 leading-relaxed">
            The same plan sent to this device and the server — what's here is what will actually
            fire, for the rest of today.
          </p>
        </div>
      )}

      <div className="mt-3 pt-3 border-t border-ink-700">
        <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1.5">TIMEZONE</div>
        <select value={state.ui?.timezone || 'Europe/London'}
          onChange={e => setState(s => ({ ...s, ui: { ...s.ui, timezone: e.target.value } }))}
          className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 text-sm">
          {TIMEZONE_OPTIONS.map(tz => <option key={tz} value={tz}>{tz}</option>)}
        </select>
        <div className="text-xs text-bone-400 mt-1.5">Used by background push to know when "today" starts where you are.</div>
      </div>
    </div>
  );
}

const GOAL_REMINDER_DEFAULTS = { on: true, time: '07:00', eveningOn: true, eveningTime: '18:00' };

/* Starting a holiday closes any open one first, so there is only ever one
   running. Ending it closes it on yesterday: today is back to normal, and
   it's pending until it's over anyway, so it can't cost you. A holiday
   that started today or hadn't started yet covers nothing and is simply
   dropped. The start can be back-dated for the day you forgot to switch
   it on. */
const startHoliday = (state, start) => ({
  ...state,
  admin: { ...state.admin, holidays: [
    ...(state.admin?.holidays || []).filter(h => h.end),
    { start },
  ] },
});
const endHoliday = (state) => {
  const today = todayKey(), yesterday = fmtKey(addDays(parseKey(today), -1));
  return {
    ...state,
    admin: { ...state.admin, holidays: (state.admin?.holidays || [])
      .filter(h => h.end || h.start < today)
      .map(h => h.end ? h : { ...h, end: yesterday }) },
  };
};

function HolidayCard({ state, setState }) {
  const open = openHoliday(state);
  const [from, setFrom] = useState(todayKey());
  const fmt = (k) => parseKey(k).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const past = (state.admin?.holidays || []).filter(h => h.end).slice(-3).reverse();

  return (
    <div className="card p-5" data-testid="holiday-card">
      <div className="text-[10px] font-mono tracking-widest text-bone-400">HOLIDAY MODE</div>
      <div className="font-display text-xl text-bone-100 mt-1 mb-1">Pause every streak</div>
      <div className="text-sm text-bone-400 mb-3">
        While it's on, days you miss don't break the day streak or any habit's streak, and don't
        use up grace. Anything you do tick still counts. Habit reminders are muted.
      </div>
      {open ? (
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-sm text-strategy flex items-center gap-1.5">
            <I.moon className="w-4 h-4"/>
            {open.start > todayKey() ? `Starts ${fmt(open.start)}` : `On holiday since ${fmt(open.start)}`}
          </span>
          <button onClick={() => setState(endHoliday)}
            className="btn px-3 py-2 rounded-lg text-sm border border-combat/40 text-combat hover:bg-combat/10">
            End holiday
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-bone-400 shrink-0">From</span>
          <input type="date" value={from} onChange={e => setFrom(e.target.value)} aria-label="Holiday start"
            className="bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 text-sm"/>
          <button onClick={() => from && setState(s => startHoliday(s, from))}
            className="btn px-3 py-2 rounded-lg text-sm border border-ink-700 hover:bg-ink-800 text-bone-300">
            Start holiday
          </button>
        </div>
      )}
      {past.length > 0 && (
        <div className="text-xs font-mono text-bone-500 mt-3">
          Last: {past.map(h => h.start === h.end ? fmt(h.start) : `${fmt(h.start)} – ${fmt(h.end)}`).join(' · ')}
        </div>
      )}
    </div>
  );
}

/* Same rules as holidays: one open at a time, ended on yesterday, a
   start can be back-dated. Starting it with no list of your own saves the
   suggested one, so a habit added mid-crisis doesn't quietly join it. */
const startDistress = (state, start) => ({
  ...state,
  admin: {
    ...state.admin,
    essentials: Array.isArray(state.admin?.essentials) ? state.admin.essentials : suggestedEssentials(state.habits),
    distress: [...(state.admin?.distress || []).filter(h => h.end), { start }],
  },
});
const endDistress = (state) => {
  const today = todayKey(), yesterday = fmtKey(addDays(parseKey(today), -1));
  return {
    ...state,
    admin: { ...state.admin, distress: (state.admin?.distress || [])
      .filter(h => h.end || h.start < today)
      .map(h => h.end ? h : { ...h, end: yesterday }) },
  };
};
const toggleEssential = (state, id) => {
  const cur = [...essentialIds(state)];
  return { ...state, admin: { ...state.admin, essentials: cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id] } };
};

function DistressBanner({ state, setState, dKey, resting }) {
  return (
    <div data-testid="distress-banner" className="card-soft p-3 mb-3 flex items-center gap-2 text-sm text-bone-300">
      <I.shield className="w-4 h-4 text-deen shrink-0"/>
      <span className="flex-1">
        Just the essentials. {resting ? `${resting} habit${resting === 1 ? ' is' : 's are'} resting — ` : ''}
        nothing missed counts against you. Look after yourself.
      </span>
      {openDistress(state) && dKey === todayKey() && (
        <button onClick={() => setState(endDistress)}
          className="btn shrink-0 px-2.5 py-1 rounded-lg text-xs font-mono border border-ink-700 hover:bg-ink-800">END</button>
      )}
    </div>
  );
}

function DistressCard({ state, setState }) {
  const open = openDistress(state);
  const [from, setFrom] = useState(todayKey());
  const ess = essentialIds(state);
  const custom = Array.isArray(state.admin?.essentials);
  const fmt = (k) => parseKey(k).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const habits = sortHabits(state.habits || []);

  return (
    <div className="card p-5" data-testid="distress-card">
      <div className="text-[10px] font-mono tracking-widest text-bone-400">IN-DISTRESS MODE</div>
      <div className="font-display text-xl text-bone-100 mt-1 mb-1">Just the essentials</div>
      <div className="text-sm text-bone-400 mb-3">
        For when a lot is going on. Only your essentials are asked of you: they're what Today shows,
        what counts towards the day and your streaks, and the only habits that remind you. The rest
        rest — tick one if you manage it, but missing it costs nothing.
      </div>
      {open ? (
        <div className="flex items-center gap-2 flex-wrap mb-4">
          <span className="text-sm text-deen flex items-center gap-1.5">
            <I.shield className="w-4 h-4"/>
            {open.start > todayKey() ? `Starts ${fmt(open.start)}` : `On since ${fmt(open.start)}`}
          </span>
          <button onClick={() => setState(endDistress)}
            className="btn px-3 py-2 rounded-lg text-sm border border-combat/40 text-combat hover:bg-combat/10">
            End distress mode
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-2 flex-wrap mb-4">
          <span className="text-xs text-bone-400 shrink-0">From</span>
          <input type="date" value={from} onChange={e => setFrom(e.target.value)} aria-label="Distress mode start"
            className="bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 text-sm"/>
          <button onClick={() => from && setState(s => startDistress(s, from))}
            className="btn px-3 py-2 rounded-lg text-sm border border-ink-700 hover:bg-ink-800 text-bone-300">
            Start distress mode
          </button>
        </div>
      )}
      <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-2">
        ESSENTIALS · {habits.filter(h => ess.has(h.id)).length}{custom ? '' : ' · SUGGESTED'}
      </div>
      <div className="flex flex-wrap gap-1.5" data-testid="essentials">
        {habits.map(h => (
          <button key={h.id} onClick={() => setState(s => toggleEssential(s, h.id))} aria-pressed={ess.has(h.id)}
            className={`btn px-2.5 py-1.5 rounded-lg text-xs ${ess.has(h.id) ? 'bg-deen/20 text-deen border border-deen/40 font-semibold' : 'border border-ink-700 text-bone-400'}`}>
            {h.name}
          </button>
        ))}
      </div>
      {custom && (
        <button onClick={() => setState(s => ({ ...s, admin: { ...s.admin, essentials: suggestedEssentials(s.habits) } }))}
          className="text-[10px] font-mono tracking-wider text-bone-400 hover:text-bone-100 mt-2">RESET TO SUGGESTED</button>
      )}
    </div>
  );
}

function GoalReminderCard({ state, setState }) {
  const gr = { ...GOAL_REMINDER_DEFAULTS, ...(state.ui?.goalsReminder || {}) };
  const notifOk = !!state.ui?.notif && typeof Notification !== 'undefined' && Notification.permission === 'granted';

  const setGr = (patch) => setState(s => ({
    ...s,
    ui: { ...s.ui, goalsReminder: { ...GOAL_REMINDER_DEFAULTS, ...s.ui?.goalsReminder, ...patch } },
  }));

  const active = (state.goals || []).filter(g => g.status !== 'completed');
  const y = new Date().getFullYear();
  const qKey = `${y}-Q${Math.ceil((new Date().getMonth() + 1) / 3)}`;
  const counts = {
    quarter:  active.filter(g => g.horizon === 'quarter' && g.quarter === qKey).length,
    year:     active.filter(g => g.horizon === '1year').length,
    lifetime: active.filter(g => g.horizon === 'lifetime').length,
  };

  return (
    <div className="card p-5">
      <div className="text-[10px] font-mono tracking-widest text-bone-400">GOAL REMINDERS</div>
      <div className="font-display text-xl text-bone-100 mt-1 mb-1">Morning & evening check-ins</div>
      <div className="text-sm text-bone-400 mb-3">
        {notifOk
          ? "Each check-in runs through this quarter's goals, then this year's, then your lifetime mission."
          : 'Enable notifications above first.'}
      </div>
      <div className="text-xs font-mono mb-3 px-2 py-1.5 rounded-md border border-ink-700 text-bone-500">
        {counts.quarter} quarterly · {counts.year} yearly · {counts.lifetime} lifetime goals set
      </div>
      <div className="flex items-center gap-2 mb-2">
        <span className="text-xs text-bone-400 w-16 shrink-0">Morning</span>
        <input type="time" value={gr.time} disabled={!notifOk}
          onChange={e => setGr({ time: e.target.value })}
          className="bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 text-sm disabled:opacity-50"/>
        <button onClick={() => setGr({ on: !gr.on })} disabled={!notifOk}
          className={`btn px-3 py-2 rounded-lg text-sm disabled:opacity-50 ${gr.on ? 'border border-combat/40 text-combat hover:bg-combat/10' : 'border border-ink-700 hover:bg-ink-800 text-bone-300'}`}>
          {gr.on ? 'Disable' : 'Enable'}
        </button>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-xs text-bone-400 w-16 shrink-0">Evening</span>
        <input type="time" value={gr.eveningTime} disabled={!notifOk}
          onChange={e => setGr({ eveningTime: e.target.value })}
          className="bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 text-sm disabled:opacity-50"/>
        <button onClick={() => setGr({ eveningOn: !gr.eveningOn })} disabled={!notifOk}
          className={`btn px-3 py-2 rounded-lg text-sm disabled:opacity-50 ${gr.eveningOn ? 'border border-combat/40 text-combat hover:bg-combat/10' : 'border border-ink-700 hover:bg-ink-800 text-bone-300'}`}>
          {gr.eveningOn ? 'Disable' : 'Enable'}
        </button>
      </div>
    </div>
  );
}

function SyncCard({ status, onConfigure, onDisconnect }) {
  const connected = status === 'synced' || status === 'saving' || status === 'offline' || status === 'toobig';
  const label = {
    idle:'…', local:'Local only',
    saving:'Saving to D1…',
    synced:'In sync with Cloudflare D1',
    offline:'Offline — changes are saved here and will sync when you reconnect',
    unauth:'Token rejected',
    toobig:'Too much data to sync — export a backup and trim old entries',
  }[status] || status;
  return (
    <div className="card p-5">
      <div className="text-[10px] font-mono tracking-widest text-bone-400">SYNC</div>
      <div className="font-display text-xl text-bone-100 mt-1 mb-1">Cloudflare D1</div>
      <div className="text-sm text-bone-400 mb-3">{label}</div>
      <div className="flex flex-wrap gap-2">
        <button onClick={onConfigure} className="btn px-3 py-2 rounded-lg border border-ink-700 hover:bg-ink-800 text-bone-300 text-sm">{connected || status === 'unauth' ? 'Change token' : 'Connect'}</button>
        {connected && <button onClick={onDisconnect} className="btn px-3 py-2 rounded-lg border border-combat/40 text-combat hover:bg-combat/10 text-sm">Disconnect on this device</button>}
      </div>
    </div>
  );
}

function AppZone() {
  const clearCache = async () => {
    if (!confirm('Clear the app cache and reload? The app will re-download on next load.')) return;
    try {
      const regs = await navigator.serviceWorker?.getRegistrations() || [];
      await Promise.all(regs.map(r => r.unregister()));
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    } catch(e) {}
    window.location.reload();
  };
  return (
    <div className="card p-5">
      <div className="text-[10px] font-mono tracking-widest text-bone-400">APP</div>
      <div className="font-display text-xl text-bone-100 mt-1 mb-1">Cache &amp; updates</div>
      <div className="text-sm text-bone-400 mb-3">If the app feels stale after an update, clear the cache and reload.</div>
      <button onClick={clearCache} className="btn px-3 py-2 rounded-lg border border-ink-700 hover:bg-ink-800 text-bone-300 text-sm">Clear cache &amp; reload</button>
    </div>
  );
}

/* ------------------------------------------------------------------
   PERSON ROW  — collapsed by default so a long people list stays
   scannable; expands to edit name, aliases (as chips — one person is
   often "wife" to the capture box and "Aisha" to everyone else) and
   the importance weight.
------------------------------------------------------------------- */
/* Deterministic hue from the id, so a person's colour is stable across
   sessions and devices without needing to store one. */
const personHue = (id) => {
  let h = 0;
  for (let i = 0; i < String(id).length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 360;
};

function PersonRow({ p, expanded, onToggle, onUpdate, onDelete, movedCount }) {
  const [aliasInput, setAliasInput] = useState('');
  const weight = p.weight ?? 3;
  const aliases = p.aliases || [];
  const hue = personHue(p.id);

  const addAlias = () => {
    const v = aliasInput.trim();
    if (!v) return setAliasInput('');
    if (aliases.some(a => a.toLowerCase() === v.toLowerCase())) return setAliasInput('');
    onUpdate({ aliases: [...aliases, v] });
    setAliasInput('');
  };
  const removeAlias = (a) => onUpdate({ aliases: aliases.filter(x => x !== a) });

  return (
    <div data-testid="person-row" className="rounded-lg border border-ink-700 overflow-hidden">
      <button onClick={onToggle} aria-expanded={expanded}
        className="w-full flex items-center gap-3 p-3 text-left hover:bg-ink-800/50 transition-colors">
        <div className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-semibold shrink-0"
          style={{ background: `hsl(${hue} 45% 20%)`, color: `hsl(${hue} 75% 78%)` }}>
          {(p.name || '?').trim().charAt(0).toUpperCase() || '?'}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-sm text-bone-100 truncate">{p.name || 'Unnamed'}</span>
            {movedCount > 0 && (
              <span title={`${movedCount} re-filed task${movedCount === 1 ? '' : 's'}`}
                className="w-1.5 h-1.5 rounded-full bg-combat shrink-0"/>
            )}
          </div>
          {aliases.length > 0 && (
            <div className="text-[10px] text-bone-400/80 truncate">
              also {aliases.slice(0, 3).join(', ')}{aliases.length > 3 ? ` +${aliases.length - 3}` : ''}
            </div>
          )}
        </div>
        <span className={`text-[10px] font-mono tracking-widest px-2 py-1 rounded shrink-0 ${weight >= 3 ? 'text-strategy border border-strategy/40' : 'text-bone-400 border border-ink-700'}`}>
          {weight}
        </span>
        <I.chev className={`w-3.5 h-3.5 text-bone-400 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`}/>
      </button>

      {expanded && (
        <div className="border-t border-ink-700 p-3 space-y-3 fadeUp">
          <div className="flex items-center gap-2">
            <input value={p.name} placeholder="Name" autoFocus={!p.name}
              onChange={e => onUpdate({ name: e.target.value })}
              className="flex-1 min-w-0 bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-sm text-bone-100 focus:outline-none focus:border-strategy/50"/>
            <button onClick={onDelete}
              className="btn px-2.5 py-2 rounded-lg border border-ink-700 text-bone-400 hover:text-combat text-xs shrink-0">✕</button>
          </div>

          <div>
            <div className="text-[10px] font-mono tracking-widest text-bone-500 mb-1.5">ALSO KNOWN AS</div>
            <div className="flex flex-wrap gap-1.5 mb-1.5">
              {aliases.map(a => (
                <span key={a} className="inline-flex items-center gap-1 bg-ink-800 border border-ink-700 rounded-full pl-2.5 pr-1 py-1 text-xs text-bone-200">
                  {a}
                  <button onClick={() => removeAlias(a)} aria-label={`Remove ${a}`}
                    className="btn w-4 h-4 rounded-full flex items-center justify-center text-bone-400 hover:text-combat hover:bg-ink-700">×</button>
                </span>
              ))}
              {aliases.length === 0 && <span className="text-xs text-bone-400/60 italic py-1">No other names yet</span>}
            </div>
            <input value={aliasInput} placeholder="wife, the boss, mum… — Enter to add"
              onChange={e => setAliasInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addAlias(); } }}
              onBlur={addAlias}
              className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-xs text-bone-300 focus:outline-none focus:border-strategy/50"/>
          </div>

          <div className="flex items-center gap-3">
            <input type="range" min="1" max="5" step="1" value={weight}
              onChange={e => onUpdate({ weight: Number(e.target.value) })}
              aria-label={`${p.name || 'person'} weight`} className="flex-1 accent-strategy"/>
            <span className="text-[10px] font-mono tracking-widest text-bone-400 w-28 text-right shrink-0">
              {weight} · {weight >= 3 ? 'IMPORTANT' : 'BACKGROUND'}
            </span>
          </div>

          {movedCount > 0 && (
            <div className="text-[10px] text-bone-400/80">
              You re-filed {movedCount} of their {movedCount === 1 ? 'task' : 'tasks'} —
              {weight >= 3 ? ' consider lowering' : ' consider raising'} this weight.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------
   LIST ROW  — name/colour plus the keywords that route a captured task
   here without it naming the list outright. Same chip pattern as a
   person's aliases: type a word, Enter (or comma) commits it.
------------------------------------------------------------------- */
function ListRow({ l, onUpdate, onDelete, deletable }) {
  const [kwInput, setKwInput] = useState('');
  const keywords = l.keywords || [];

  const addKeyword = () => {
    const v = kwInput.trim();
    if (!v) return setKwInput('');
    if (keywords.some(k => k.toLowerCase() === v.toLowerCase())) return setKwInput('');
    onUpdate({ keywords: [...keywords, v] });
    setKwInput('');
  };
  const removeKeyword = (k) => onUpdate({ keywords: keywords.filter(x => x !== k) });

  return (
    <div data-testid="list-row" className="p-3 rounded-lg border border-ink-700 space-y-2">
      <div className="flex items-center gap-2">
        <input type="color" value={l.color}
          onChange={e => onUpdate({ color: e.target.value })}
          className="w-8 h-8 rounded cursor-pointer border-0 bg-transparent p-0 shrink-0"/>
        <input value={l.name} placeholder="Name"
          onChange={e => onUpdate({ name: e.target.value })}
          className="flex-1 min-w-0 bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-sm text-bone-100 focus:outline-none focus:border-strategy/50"/>
        {deletable && (
          <button onClick={onDelete} aria-label={`Delete ${l.name || 'list'}`}
            className="btn w-8 h-8 flex items-center justify-center rounded-lg border border-combat/40 text-combat hover:bg-combat/10 shrink-0">
            <I.trash className="w-3.5 h-3.5"/>
          </button>
        )}
      </div>

      <div>
        <div className="text-[10px] font-mono tracking-widest text-bone-500 mb-1.5">CAPTURE KEYWORDS</div>
        <div className="flex flex-wrap gap-1.5 mb-1.5">
          {keywords.map(k => (
            <span key={k} className="inline-flex items-center gap-1 bg-ink-800 border border-ink-700 rounded-full pl-2.5 pr-1 py-1 text-xs text-bone-200">
              {k}
              <button onClick={() => removeKeyword(k)} aria-label={`Remove ${k}`}
                className="btn w-4 h-4 rounded-full flex items-center justify-center text-bone-400 hover:text-combat hover:bg-ink-700">×</button>
            </span>
          ))}
          {keywords.length === 0 && (
            <span className="text-xs text-bone-400/60 italic py-1">
              {l.id === 'l-inbox' ? "Inbox is the catch-all — nothing routes here on purpose" : 'None yet — only naming this list by name will match it'}
            </span>
          )}
        </div>
        <input value={kwInput} placeholder="meeting, invoice, client… — Enter to add"
          onChange={e => setKwInput(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addKeyword(); } }}
          onBlur={addKeyword}
          className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-xs text-bone-300 focus:outline-none focus:border-strategy/50"/>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------
   ADMIN CARD  — configure pillars, quadrants, lists, fasting days
------------------------------------------------------------------- */
function AdminCard({ state, setState }) {
  const [tab, setTab] = useState('pillars');
  const admin = state.admin || {};

  /* ── Pillar helpers ── */
  const setPillarProp = (id, key, val) =>
    setState(s => ({ ...s, admin: { ...s.admin, pillars: { ...s.admin.pillars, [id]: { ...(s.admin.pillars?.[id] || {}), [key]: val } } } }));
  const resetPillar = (id) =>
    /* null (not delete) so a server-side merge sees this as an explicit edit
       rather than "never touched" and doesn't resurrect the old override. */
    setState(s => ({ ...s, admin: { ...s.admin, pillars: { ...(s.admin.pillars || {}), [id]: null } } }));

  /* ── Quad helpers ── */
  const setQuadProp = (id, key, val) =>
    setState(s => ({ ...s, admin: { ...s.admin, quads: { ...s.admin.quads, [id]: { ...(s.admin.quads?.[id] || {}), [key]: val } } } }));
  const resetQuad = (id) =>
    /* null (not delete) so a server-side merge sees this as an explicit edit
       rather than "never touched" and doesn't resurrect the old override. */
    setState(s => ({ ...s, admin: { ...s.admin, quads: { ...(s.admin.quads || {}), [id]: null } } }));

  /* ── List helpers ── */
  const updateList = (id, patch) =>
    setState(s => ({ ...s, lists: s.lists.map(l => l.id === id ? { ...l, ...patch, modifiedAt: Date.now() } : l) }));
  const deleteList = (id) => {
    if (!confirm('Delete this list? Tasks will move to Inbox.')) return;
    setState(s => tomb({
      ...s,
      lists: s.lists.filter(l => l.id !== id),
      tasks: s.tasks.map(t => t.listId === id ? { ...t, listId: 'l-inbox', modifiedAt: Date.now() } : t),
    }, id));
  };
  const addList = () => {
    const name = prompt('List name:'); if (!name?.trim()) return;
    setState(s => ({ ...s, lists: [...s.lists, { id: `l-${Date.now()}`, name: name.trim(), color: '#9a9788', modifiedAt: Date.now() }] }));
  };

  /* ── People helpers ───────────────────────────────────────────
     A person's weight is the importance half of the Eisenhower grid:
     it decides whether their request lands in Do/Schedule or in
     Delegate/Eliminate. 3 is the neutral default applied when a task
     names nobody, so anyone below 3 is being actively demoted. The
     parser only ever spots WHO — this table decides how much they
     count. See functions/api/parse.js. ── */
  const people = state.people || [];
  const [peopleQuery, setPeopleQuery] = useState('');
  const [expandedPerson, setExpandedPerson] = useState(null);

  const updatePerson = (id, patch) =>
    setState(s => ({ ...s, people: (s.people || []).map(p => p.id === id ? { ...p, ...patch, modifiedAt: Date.now() } : p) }));
  const deletePerson = (id) => {
    if (!confirm('Remove this person? Tasks keep their quadrant.')) return;
    setState(s => tomb({ ...s, people: (s.people || []).filter(p => p.id !== id) }, id));
    if (expandedPerson === id) setExpandedPerson(null);
  };
  const addPerson = () => {
    const name = prompt('Name:'); if (!name?.trim()) return;
    const id = `pp-${Date.now()}`;
    setState(s => ({ ...s, people: [...(s.people || []), { id, name: name.trim(), aliases: [], weight: 3, modifiedAt: Date.now() }] }));
    setExpandedPerson(id); // open straight away — the next thing to do is add aliases
  };
  /* Heaviest weight first, so a list that has grown long still surfaces
     the people whose requests matter most without scrolling for them. */
  const visiblePeople = useMemo(() => {
    const q = peopleQuery.trim().toLowerCase();
    const found = !q ? people : people.filter(p =>
      p.name?.toLowerCase().includes(q) || (p.aliases || []).some(a => a.toLowerCase().includes(q)));
    return [...found].sort((a, b) => (b.weight ?? 3) - (a.weight ?? 3) || (a.name || '').localeCompare(b.name || ''));
  }, [people, peopleQuery]);
  /* How often you overruled the parser on this person's tasks. Re-filing
     is the only correction signal there is, and a run of them usually
     means the weight is wrong rather than the parse.
     `ai` is the current snapshot; `aiQuadrant` is what tasks filed
     before it existed still carry. */
  const refiles = (id) => (state.tasks || []).filter(t => {
    const was = t.ai?.quadrant ?? t.aiQuadrant;
    return t.personId === id && was && was !== t.quadrant;
  }).length;

  /* What the corrections add up to, fetched from /api/suggest so the
     rules stay shared with the parser rather than reimplemented here. */
  const [suggestions, setSuggestions] = useState(null);
  useEffect(() => {
    if (!Sync.configured()) return;
    let live = true;
    Sync.suggest({ filedTasks: filedTasksFor(state), lists: state.lists || [], people: state.people || [] })
      .then(r => { if (live) setSuggestions(r); });
    return () => { live = false; };
    /* Re-derived when the corrections themselves change, not on every
       keystroke in an unrelated field. */
  }, [tab, (state.tasks || []).length]);

  const applyKeyword = (s) => {
    setState(st => ({ ...st, lists: st.lists.map(l => l.id === s.listId
      ? { ...l, keywords: [...(l.keywords || []), s.keyword], modifiedAt: Date.now() } : l) }));
    setSuggestions(p => ({ ...p, keywords: p.keywords.filter(k => !(k.listId === s.listId && k.keyword === s.keyword)) }));
  };
  const dismissKeyword = (s) =>
    setSuggestions(p => ({ ...p, keywords: p.keywords.filter(k => !(k.listId === s.listId && k.keyword === s.keyword)) }));

  const applyWeight = (s) => {
    updatePerson(s.personId, { weight: s.to });
    setSuggestions(p => ({ ...p, weights: p.weights.filter(w => w.personId !== s.personId) }));
  };
  const dismissWeight = (s) =>
    setSuggestions(p => ({ ...p, weights: p.weights.filter(w => w.personId !== s.personId) }));

  /* ── Fasting ──────────────────────────────────────────────────
     The Hijri rules do the work; the weekday list is the manual
     override on top of them, and starts empty. */
  const fastingDays = admin.fastingDays ?? [];
  const rulesOn     = fastingRulesOn(admin);
  const hijriOffset = clampHijriOffset(admin.hijriOffset);
  const fastRem     = { ...FAST_REMINDER_DEFAULTS, ...(state.ui?.fastReminder || {}) };

  const toggleFasting = (d) =>
    setState(s => {
      const cur = s.admin?.fastingDays ?? [];
      const next = cur.includes(d) ? cur.filter(x => x !== d) : [...cur, d].sort();
      return { ...s, admin: { ...s.admin, fastingDays: next } };
    });
  const toggleRule = (id) =>
    setState(s => ({
      ...s,
      admin: { ...s.admin, fastingRules: { ...fastingRulesOn(s.admin), [id]: !fastingRulesOn(s.admin)[id] } },
    }));
  const setHijriOffset = (v) =>
    setState(s => ({ ...s, admin: { ...s.admin, hijriOffset: clampHijriOffset(v) } }));
  const setFastRem = (patch) =>
    setState(s => ({
      ...s,
      ui: { ...s.ui, fastReminder: { ...FAST_REMINDER_DEFAULTS, ...s.ui?.fastReminder, ...patch } },
    }));

  /* The next fasts on the calendar. A rule like "13th-15th of every
     month" is impossible to check by eye against a Gregorian date, so
     the settings show their own consequences a year out — that is also
     the fastest way to tell whether the Hijri adjustment below is set
     the way your local mosque has it. */
  const upcomingFasts = useMemo(() => {
    const out = [];
    for (let i = 0; i < 365 && out.length < 6; i++) {
      const key  = addDaysKey(todayKey(), i);
      const info = fastingInfo(key, state);
      if (info.fasting) out.push({ key, info, inDays: i });
    }
    return out;
  }, [admin.fastingRules, admin.fastingDays, admin.hijriOffset]);

  const TAB_CLS = (t) => `btn px-3 py-1.5 rounded-lg text-xs font-mono tracking-wider whitespace-nowrap ${tab === t ? 'bg-bone-100 text-ink-950 font-semibold' : 'border border-ink-700 text-bone-400 hover:bg-ink-800'}`;

  return (
    <div className="card p-5">
      <div className="text-[10px] font-mono tracking-widest text-bone-400">ADMIN</div>
      <div className="font-display text-xl text-bone-100 mt-1 mb-4">Configuration</div>

      {/* Tab bar */}
      <div className="flex gap-1.5 overflow-x-auto no-scrollbar mb-5">
        {[['pillars','Pillars'],['quads','Quadrants'],['people','People'],['lists','Task lists'],['fasting','Fasting']].map(([id,label]) => (
          <button key={id} onClick={()=>setTab(id)} className={TAB_CLS(id)}>{label}</button>
        ))}
      </div>

      {/* ── PILLARS ── */}
      {tab === 'pillars' && (
        <div className="space-y-3">
          <p className="text-xs text-bone-400">Rename pillars or change their colour. Resets to default if cleared.</p>
          {resolvePillars(state).map(p => {
            const hasOverride = !!(admin.pillars?.[p.id]);
            return (
              <div key={p.id} className="flex items-center gap-3">
                <input type="color" value={p.color}
                  onChange={e => setPillarProp(p.id, 'color', e.target.value)}
                  className="w-8 h-8 rounded cursor-pointer border-0 bg-transparent p-0"/>
                <input value={p.name}
                  onChange={e => setPillarProp(p.id, 'name', e.target.value)}
                  className="flex-1 bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-sm text-bone-100 focus:outline-none focus:border-strategy/50"/>
                {hasOverride && (
                  <button onClick={() => resetPillar(p.id)} title="Reset to default"
                    className="btn px-2.5 py-2 rounded-lg border border-ink-700 text-bone-400 hover:text-combat text-xs">↺</button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ── QUADRANTS ── */}
      {tab === 'quads' && (
        <div className="space-y-4">
          <p className="text-xs text-bone-400">Rename the Eisenhower quadrant labels and hints.</p>
          {resolveQuads(state).map(q => {
            const hasOverride = !!(admin.quads?.[q.id]);
            return (
              <div key={q.id} className="p-3 rounded-lg border border-ink-700 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-mono tracking-widest text-bone-500">{q.id.toUpperCase()}</span>
                  {hasOverride && (
                    <button onClick={() => resetQuad(q.id)} title="Reset to default"
                      className="btn px-2 py-1 rounded border border-ink-700 text-bone-400 hover:text-combat text-xs">↺ reset</button>
                  )}
                </div>
                <input value={q.title} placeholder="Title"
                  onChange={e => setQuadProp(q.id, 'title', e.target.value)}
                  className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-sm text-bone-100 focus:outline-none focus:border-strategy/50"/>
                <input value={q.sub} placeholder="Sub-label"
                  onChange={e => setQuadProp(q.id, 'sub', e.target.value)}
                  className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-xs text-bone-300 focus:outline-none focus:border-strategy/50"/>
                <input value={q.hint} placeholder="Hint text"
                  onChange={e => setQuadProp(q.id, 'hint', e.target.value)}
                  className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-xs text-bone-300 focus:outline-none focus:border-strategy/50"/>
              </div>
            );
          })}
        </div>
      )}

      {/* ── PEOPLE ── */}
      {tab === 'people' && (
        <div className="space-y-3">
          <p className="text-xs text-bone-400">
            Who a task concerns decides how <em>important</em> it is; the due date decides how <em>urgent</em>.
            Capture names someone and the weight below files the task. 3 is neutral —
            above it lands in <strong>Do</strong> or <strong>Schedule</strong>, below it in <strong>Delegate</strong> or <strong>Eliminate</strong>.
          </p>

          {people.length === 0 && (
            <p className="text-xs text-bone-400/70 italic py-2">
              Nobody yet. Add the people whose requests should outrank the rest.
            </p>
          )}

          {/* Learned from re-filing: you keep pulling this person's tasks
              across the importance line, so the weight is wrong. */}
          {suggestions?.weights?.map(s => (
            <div key={s.personId} data-testid="weight-suggestion"
              className="p-3 rounded-lg border border-strategy/40 bg-strategy/5 flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <div className="text-sm text-bone-100">
                  Move {s.name} to weight {s.to}?
                </div>
                <div className="text-[10px] text-bone-400">
                  You re-filed {s.moves} of their tasks {s.direction === 'up' ? 'as more important' : 'as less important'} than {s.from} produced.
                </div>
              </div>
              <button onClick={() => applyWeight(s)}
                className="btn px-2.5 py-1.5 rounded text-[10px] font-mono tracking-wider bg-strategy text-ink-950 font-semibold shrink-0">APPLY</button>
              <button onClick={() => dismissWeight(s)} aria-label={`Dismiss ${s.name} suggestion`}
                className="btn text-bone-400 hover:text-bone-100 shrink-0"><I.x className="w-3.5 h-3.5"/></button>
            </div>
          ))}

          {/* Search only earns its keep once scrolling does — a couple of
              people don't need it, a couple of dozen do. */}
          {people.length > 5 && (
            <input value={peopleQuery} onChange={e => setPeopleQuery(e.target.value)}
              placeholder="Search people…"
              className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-sm text-bone-100 focus:outline-none focus:border-strategy/50"/>
          )}

          {people.length > 0 && visiblePeople.length === 0 && (
            <p className="text-xs text-bone-400/70 italic py-2">No one matches "{peopleQuery}".</p>
          )}

          <div className="space-y-2">
            {visiblePeople.map(p => (
              <PersonRow key={p.id} p={p}
                expanded={expandedPerson === p.id}
                onToggle={() => setExpandedPerson(id => id === p.id ? null : p.id)}
                onUpdate={patch => updatePerson(p.id, patch)}
                onDelete={() => deletePerson(p.id)}
                movedCount={refiles(p.id)}/>
            ))}
          </div>

          <button onClick={addPerson}
            className="btn w-full py-2 rounded-lg border border-dashed border-ink-700 text-bone-400 hover:text-bone-100 hover:border-bone-400 text-xs">
            + Add person
          </button>
        </div>
      )}

      {/* ── LISTS ── */}
      {tab === 'lists' && (
        <div className="space-y-2">
          <p className="text-xs text-bone-400 mb-3">
            Rename, recolour or delete task lists. Deleting moves tasks to Inbox.
            Keywords route a captured task here without it naming the list outright —
            "meeting" on Work catches "book the client meeting" too.
          </p>

          {/* Learned from moving tasks between lists: this word keeps
              turning up in titles you re-file here. */}
          {suggestions?.keywords?.map(s => {
            const list = state.lists.find(l => l.id === s.listId);
            return (
              <div key={`${s.listId}-${s.keyword}`} data-testid="keyword-suggestion"
                className="p-3 rounded-lg border border-strategy/40 bg-strategy/5 flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-bone-100">
                    Route "{s.keyword}" to {list?.name || 'that list'}?
                  </div>
                  <div className="text-[10px] text-bone-400 truncate">
                    You moved {s.count} tasks with that word here — e.g. {s.titles.slice(0, 2).join('; ')}
                  </div>
                </div>
                <button onClick={() => applyKeyword(s)}
                  className="btn px-2.5 py-1.5 rounded text-[10px] font-mono tracking-wider bg-strategy text-ink-950 font-semibold shrink-0">ADD</button>
                <button onClick={() => dismissKeyword(s)} aria-label={`Dismiss ${s.keyword} suggestion`}
                  className="btn text-bone-400 hover:text-bone-100 shrink-0"><I.x className="w-3.5 h-3.5"/></button>
              </div>
            );
          })}

          {state.lists.map(l => (
            <ListRow key={l.id} l={l}
              onUpdate={patch => updateList(l.id, patch)}
              onDelete={() => deleteList(l.id)}
              deletable={l.id !== 'l-inbox'}/>
          ))}
          <button onClick={addList}
            className="btn mt-2 px-3 py-2 rounded-lg border border-ink-700 hover:bg-ink-800 text-bone-300 text-sm flex items-center gap-1.5">
            <I.plus className="w-4 h-4"/>New list
          </button>
        </div>
      )}

      {/* ── FASTING ── */}
      {tab === 'fasting' && (
        <div className="space-y-6">
          <div>
            <div className="text-xs font-mono tracking-widest text-bone-400 mb-1">FROM THE HIJRI CALENDAR</div>
            <p className="text-xs text-bone-400 mb-3">
              These move with the Islamic year, so the app works them out from the Hijri date rather than the weekday.
            </p>
            <div className="space-y-1.5">
              {FASTING_RULES.map(r => (
                <button key={r.id} onClick={() => toggleRule(r.id)} data-testid={`fast-rule-${r.id}`}
                  className={`btn w-full flex items-center gap-3 px-3 py-2.5 rounded-lg border text-left ${rulesOn[r.id] ? 'bg-deen/10 border-deen/40' : 'border-ink-700 hover:bg-ink-800'}`}>
                  <span className={`w-4 h-4 rounded shrink-0 border flex items-center justify-center ${rulesOn[r.id] ? 'bg-deen border-deen' : 'border-ink-600'}`}>
                    {rulesOn[r.id] && <I.check className="w-3 h-3 text-ink-950"/>}
                  </span>
                  <span className="min-w-0">
                    <span className={`block text-sm ${rulesOn[r.id] ? 'text-deen' : 'text-bone-300'}`}>{r.label}</span>
                    <span className="block text-[10px] text-bone-500 font-mono tracking-wider">{r.hint}</span>
                  </span>
                </button>
              ))}
            </div>
            <p className="text-[10px] text-bone-500 mt-2">
              The two Eids and the days of Tashriq are never marked — fasting is not allowed on them, whatever is set here.
            </p>
          </div>

          <div>
            <div className="text-xs font-mono tracking-widest text-bone-400 mb-1">ALSO EVERY</div>
            <p className="text-xs text-bone-400 mb-3">
              Weekdays to fast on top of the above. Empty by default — Mondays and Thursdays are a choice, not a setting the app should make for you.
            </p>
            <div className="flex gap-2 flex-wrap">
              {DAY_NAMES.map((name, i) => (
                <button key={i} onClick={() => toggleFasting(i)}
                  className={`btn px-4 py-2 rounded-lg border text-sm ${fastingDays.includes(i) ? 'bg-deen/20 border-deen/50 text-deen' : 'border-ink-700 text-bone-400 hover:bg-ink-800'}`}>
                  {name.slice(0,3)}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="text-xs font-mono tracking-widest text-bone-400 mb-1">THE NIGHT BEFORE</div>
            <p className="text-xs text-bone-400 mb-3">
              A notification the evening before a fast, naming which one. Suhur gets planned the night before or not at all.
            </p>
            <div className="flex items-center gap-2">
              <input type="time" value={fastRem.time} aria-label="Fasting reminder time"
                onChange={e => setFastRem({ time: e.target.value })}
                className="bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 text-sm"/>
              <button onClick={() => setFastRem({ on: !fastRem.on })} data-testid="fast-reminder-toggle"
                className={`btn px-3 py-2 rounded-lg text-sm ${fastRem.on ? 'border border-combat/40 text-combat hover:bg-combat/10' : 'border border-ink-700 hover:bg-ink-800 text-bone-300'}`}>
                {fastRem.on ? 'Disable' : 'Enable'}
              </button>
            </div>
            {!state.ui?.notif && (
              <p className="text-[10px] text-bone-500 mt-2">Notifications are off — turn them on in Admin → Alerts for this to reach you.</p>
            )}
          </div>

          <div>
            <div className="text-xs font-mono tracking-widest text-bone-400 mb-1">HIJRI DATE</div>
            <p className="text-xs text-bone-400 mb-3">
              Calculated with Umm al-Qura. Nudge it if your local moonsighting runs a day ahead or behind.
            </p>
            <div className="flex items-center gap-2 flex-wrap">
              {[-2, -1, 0, 1, 2].map(o => (
                <button key={o} onClick={() => setHijriOffset(o)}
                  className={`btn px-3 py-2 rounded-lg border text-sm font-mono ${hijriOffset === o ? 'bg-deen/20 border-deen/50 text-deen' : 'border-ink-700 text-bone-400 hover:bg-ink-800'}`}>
                  {o > 0 ? `+${o}` : o}
                </button>
              ))}
              <span className="text-xs text-bone-400 ml-1" data-testid="hijri-today">
                Today is {fmtHijri(hijriOn(todayKey(), hijriOffset)) || 'not available on this device'}
              </span>
            </div>
          </div>

          <div>
            <div className="text-xs font-mono tracking-widest text-bone-400 mb-2">NEXT FASTS</div>
            {upcomingFasts.length === 0 ? (
              <p className="text-xs text-bone-400">Nothing selected above, so no fasting days in the next year.</p>
            ) : (
              <div className="space-y-1" data-testid="upcoming-fasts">
                {upcomingFasts.map(({ key, info, inDays }) => {
                  const g = parseKey(key);
                  return (
                    <div key={key} className="flex items-center gap-3 text-xs px-3 py-2 rounded-lg border border-ink-700">
                      <span className="font-mono text-bone-300 w-28 shrink-0">
                        {DAY_SHORT[g.getDay()]} {g.getDate()} {MONTHS[g.getMonth()].slice(0, 3)}
                      </span>
                      <span className="text-deen truncate">{info.reasons.join(' · ')}</span>
                      <span className="ml-auto font-mono text-bone-500 shrink-0">
                        {inDays === 0 ? 'today' : inDays === 1 ? 'tomorrow' : `in ${inDays}d`}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function DangerZone({ state, setState, hydrate }) {
  const exportData = () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `madinah-${todayKey()}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  };
  const importData = (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      /* Import and reset replace everything, so anything the replacement
         drops has to be tombstoned — otherwise the sync merge reads the
         missing items as "not heard about" and hands them straight back. */
      try {
        const parsed = JSON.parse(reader.result);
        if (parsed.habits) setState(s => tombMissing(s, hydrate(parsed)));
      }
      catch(err){ alert('Import failed: ' + err.message); }
    };
    reader.readAsText(f);
    e.target.value = '';
  };
  const reset = () => {
    if (confirm('Wipe everything and restore the default seed?')) setState(s => tombMissing(s, SEED()));
  };

  return (
    <div className="card p-5">
      <div className="text-[10px] font-mono tracking-widest text-bone-400">DATA</div>
      <div className="font-display text-xl text-bone-100 mt-1 mb-3">Backup, restore, reset</div>
      <div className="flex flex-wrap gap-2">
        <button onClick={exportData} className="btn px-3 py-2 rounded-lg border border-ink-700 hover:bg-ink-800 text-bone-300 text-sm">Export JSON</button>
        <label className="btn px-3 py-2 rounded-lg border border-ink-700 hover:bg-ink-800 text-bone-300 text-sm cursor-pointer">
          Import JSON
          <input type="file" accept="application/json" className="hidden" onChange={importData}/>
        </label>
        <button onClick={reset} className="btn px-3 py-2 rounded-lg border border-combat/40 text-combat hover:bg-combat/10 text-sm">Wipe & re-seed</button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------
   POMODORO VIEW  ─ the face of the timer in usePomodoro()
   ------------------------------------------------------------------
   No clock lives here. The engine runs at the app root so the session
   survives switching tabs, backgrounding the PWA and reloading; this
   view reads it, draws it, and offers the controls.
------------------------------------------------------------------- */

/* Everything a session can be aimed at, flattened into one list so the
   log, the roll-up and the picker all agree on what a target is. */
function focusTargets(state) {
  const pillars = resolvePillars(state);
  const byPillar = pillars.map(p => ({
    pillar: p,
    habits: (state.habits || []).filter(h => h.pillar === p.id),
  }));
  const tasks = (state.tasks || []).filter(t => !t.done);
  return { pillars, byPillar, tasks };
}

function PomodoroView({ state, setState, pomo }) {
  const { session, cfg, start, pause, reset, skip, goToPhase, setTarget, setBreakAfter, setTimerMode } = pomo;
  const { secsLeft, totalSecs } = useCountdown(session, cfg);
  const timerMode = session.timerMode || 'pomodoro';
  const [showCfg, setShowCfg] = useState(false);

  const target = session.target || { kind: 'free' };
  /* Which picker is open. Derived from the target rather than held
     separately, so a session restored from a reload opens on the right
     one instead of resetting to Free. */
  const [kind, setKind] = useState(target.kind || 'free');
  const [pillarId, setPillarId] = useState(target.pillarId || null);

  const { pillars, byPillar, tasks: openTasks } = focusTargets(state);
  const pillarHabits = pillarId ? (byPillar.find(b => b.pillar.id === pillarId)?.habits || []) : [];

  const chooseFree   = () => { setKind('free'); setPillarId(null); setTarget(null); };
  const chooseTask   = (id) => {
    const t = openTasks.find(x => x.id === id);
    setTarget(t ? { kind: 'task', id: t.id, label: t.title, color: '#ef4444' } : null);
  };
  const choosePillar = (p) => {
    setPillarId(p.id);
    setTarget({ kind: 'pillar', id: p.id, pillarId: p.id, label: p.name, color: p.color });
  };
  const chooseHabit  = (id) => {
    const p = pillars.find(x => x.id === pillarId);
    if (!id) return choosePillar(p);
    const h = pillarHabits.find(x => x.id === id);
    /* A habit carries its pillar so the pillar roll-up counts habit
       sessions too — an hour on Fajr is an hour on Deen. */
    if (h) setTarget({ kind: 'habit', id: h.id, pillarId: p.id, label: h.name, color: p.color });
  };

  const cur   = PHASES[session.phase];
  const pct   = totalSecs > 0 ? (totalSecs - secsLeft) / totalSecs : 0;
  const fmtMins = (m) => m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;

  const R = 88, CX = 110, circ = 2 * Math.PI * R;

  const todayLogs    = (state.pomodoroLogs || []).filter(l => l.date === todayKey());
  const totalFocused = todayLogs.reduce((a, l) => a + (Number(l.mins) || 0), 0);

  /* Group the day by what each session was aimed at. Old logs carry
     only taskId/taskTitle, so they fall through to the same shape. */
  const byTarget = {};
  todayLogs.forEach(l => {
    const key = l.habitId || l.pillarId || l.taskId || '__none__';
    if (!byTarget[key]) byTarget[key] = {
      label: l.label || l.taskTitle || 'Free focus',
      color: pillars.find(p => p.id === l.pillarId)?.color || '#ef4444',
      mins: 0, count: 0,
    };
    byTarget[key].mins  += Number(l.mins) || 0;
    byTarget[key].count += 1;
  });

  /* Where the hours went, by pillar. The point of aiming a timer at
     something is being able to read this back. */
  const pillarMins = pillars.map(p => ({
    pillar: p,
    mins: todayLogs.filter(l => l.pillarId === p.id).reduce((a, l) => a + (Number(l.mins) || 0), 0),
  })).filter(x => x.mins > 0);

  const updateCfg = (next) => setState(s => ({ ...s, pomodoro: next }));
  const cyclePos  = session.doneCount % cfg.longAfter;

  const KIND_BTN = 'font-mono tracking-wider text-[11px]';

  return (
    <div className="max-w-4xl mx-auto pt-6 fadeUp">
      <SectionHeading title="Focus timer"/>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6 mt-2">

        {/* ── Left: Timer ──────────────────────────────────── */}
        <div className="lg:col-span-3 space-y-4">

          {/* Timer mode + phase controls */}
          <div className="flex items-center gap-2 flex-wrap">
            <button onClick={() => { if (!session.running) setTimerMode('pomodoro'); }} aria-pressed={timerMode === 'pomodoro'}
              title="Full Pomodoro cycle — work then break, repeat"
              className="btn px-3 sm:px-4 py-1.5 rounded-full text-xs font-mono tracking-wider"
              style={timerMode === 'pomodoro'
                ? { background: '#ef4444' + '20', color: '#ef4444', border: '1px solid #ef444455' }
                : { color: '#9a9788', border: '1px solid #1f1f24' }}>
              POMODORO
            </button>
            <button onClick={() => { if (!session.running) setTimerMode('session'); }} aria-pressed={timerMode === 'session'}
              title="One-off timer — runs once and stops, no automatic break"
              className="btn px-3 sm:px-4 py-1.5 rounded-full text-xs font-mono tracking-wider"
              style={timerMode === 'session'
                ? { background: '#f59e0b20', color: '#f59e0b', border: '1px solid #f59e0b55' }
                : { color: '#9a9788', border: '1px solid #1f1f24' }}>
              SINGLE SESSION
            </button>

            {/* Break phase pills — Pomodoro mode only */}
            {timerMode === 'pomodoro' && PHASES.map((p, i) => (
              <button key={p.id} onClick={() => { if (!session.running) goToPhase(i); }}
                className="btn px-3 sm:px-4 py-1.5 rounded-full text-xs font-mono tracking-wider"
                style={session.phase === i
                  ? { background: `${p.color}20`, color: p.color, border: `1px solid ${p.color}55` }
                  : { color: '#9a9788', border: '1px solid #1f1f24' }}>
                {p.label.toUpperCase()}
              </button>
            ))}

            <span className="font-mono text-[10px] text-bone-400 ml-auto">SESSION #{session.doneCount + 1}</span>
          </div>

          {/* Saved timers — single session mode only */}
          {timerMode === 'session' && (cfg.savedTimers || []).length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              {(cfg.savedTimers || []).map(t => (
                <button key={t.id}
                  onClick={() => { if (!session.running) updateCfg({ ...cfg, sessionMins: t.mins }); }}
                  title={`${t.name} · ${t.mins}m`}
                  className="btn px-3 py-1.5 rounded-full text-xs font-mono tracking-wider"
                  style={Number(cfg.sessionMins) === t.mins
                    ? { background: '#f59e0b20', color: '#f59e0b', border: '1px solid #f59e0b55' }
                    : { color: '#9a9788', border: '1px solid #1f1f24' }}>
                  {t.name} · {t.mins}m
                </button>
              ))}
            </div>
          )}

          {/* Ring + clock */}
          <div className="card flex flex-col items-center py-10 gap-6">
            <div className="relative" style={{ width: 220, height: 220 }}>
              <svg viewBox="0 0 220 220" width="220" height="220" style={{ transform: 'rotate(-90deg)' }}>
                <circle cx={CX} cy={CX} r={R} fill="none" stroke="#1f1f24" strokeWidth="10"/>
                <circle cx={CX} cy={CX} r={R} fill="none"
                  stroke={cur.color} strokeWidth="10" strokeLinecap="round"
                  strokeDasharray={circ}
                  strokeDashoffset={circ * (1 - pct)}
                  style={{ transition: session.running ? 'stroke-dashoffset 1s linear' : 'none' }}/>
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1">
                <div data-testid="pomodoro-clock" className="font-mono text-5xl font-semibold" style={{ color: cur.color, letterSpacing: '-0.02em' }}>
                  {fmtClock(secsLeft)}
                </div>
                <div className="text-[10px] font-mono tracking-[0.2em] text-bone-400">{cur.label.toUpperCase()}</div>
                {targetLabel(session.target) && (
                  <div data-testid="focus-target" className="text-[11px] mt-0.5 truncate max-w-[170px] text-center"
                    style={{ color: session.target.color || '#9a9788' }}>
                    {targetLabel(session.target)}
                  </div>
                )}
              </div>
            </div>

            {/* Controls */}
            <div className="flex items-center gap-4">
              <button onClick={reset} title="Reset"
                className="btn w-11 h-11 rounded-full border border-ink-700 hover:bg-ink-800 flex items-center justify-center text-bone-400">
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                  <polyline points="1 4 1 10 7 10"/>
                  <path d="M3.51 15a9 9 0 1 0 .49-3.61"/>
                </svg>
              </button>

              {session.running
                ? <button onClick={pause} aria-label="Pause"
                    className="btn w-16 h-16 rounded-full flex items-center justify-center"
                    style={{ background: cur.color, boxShadow: `0 0 32px ${cur.color}55` }}>
                    <svg className="w-7 h-7" viewBox="0 0 24 24" fill="#0a0a0b">
                      <rect x="6" y="4" width="4" height="16" rx="1"/>
                      <rect x="14" y="4" width="4" height="16" rx="1"/>
                    </svg>
                  </button>
                : <button onClick={start} aria-label="Start"
                    className="btn w-16 h-16 rounded-full flex items-center justify-center"
                    style={{ background: cur.color, boxShadow: `0 0 24px ${cur.color}44` }}>
                    <svg className="w-7 h-7" viewBox="0 0 24 24" fill="#0a0a0b">
                      <polygon points="6 3 20 12 6 21 6 3"/>
                    </svg>
                  </button>
              }

              <button onClick={skip} title="Skip to next phase"
                className="btn w-11 h-11 rounded-full border border-ink-700 hover:bg-ink-800 flex items-center justify-center text-bone-400">
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                  <polygon points="5 4 15 12 5 20 5 4"/>
                  <line x1="19" y1="5" x2="19" y2="19"/>
                </svg>
              </button>
            </div>

            {/* Cycle progress dots — Pomodoro mode only */}
            {timerMode === 'pomodoro' && (
              <div className="flex gap-2.5">
                {Array.from({ length: cfg.longAfter }).map((_, i) => (
                  <div key={i} className="w-2.5 h-2.5 rounded-full transition-all"
                    style={{ background: i < cyclePos ? '#ef4444' : '#2a2a31',
                             boxShadow: i < cyclePos ? '0 0 6px #ef4444aa' : 'none' }}/>
                ))}
              </div>
            )}

            {session.running && (
              <div className="text-[10px] font-mono tracking-wider text-bone-400/70 text-center px-6">
                KEEPS RUNNING IF YOU SWITCH TABS OR CLOSE THE APP
                {timerMode === 'session' && ' · STOPS AFTER THIS ONE'}
              </div>
            )}
          </div>

          {/* Target picker */}
          <div className="card-soft p-4" data-testid="focus-picker">
            <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-2.5">FOCUS ON</div>

            <div className="seg mb-3" role="group" aria-label="Focus target">
              <button onClick={chooseFree}            aria-pressed={kind==='free'}   className={KIND_BTN}>FREE</button>
              <button onClick={()=>setKind('task')}   aria-pressed={kind==='task'}   className={KIND_BTN}>TASK</button>
              <button onClick={()=>setKind('pillar')} aria-pressed={kind==='pillar'} className={KIND_BTN}>PILLAR</button>
            </div>

            {kind === 'free' && (
              <p className="text-[11px] text-bone-400 italic">
                Not aimed at anything — the minutes are logged, just not attributed.
              </p>
            )}

            {kind === 'task' && (
              openTasks.length === 0
                ? <p className="text-[11px] text-bone-400 italic">No open tasks to point at.</p>
                : <select value={target.kind === 'task' ? target.id : ''} aria-label="Task"
                    onChange={e => chooseTask(e.target.value)}
                    className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2.5 text-bone-100 text-sm">
                    <option value="">— Pick a task —</option>
                    {openTasks.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
                  </select>
            )}

            {kind === 'pillar' && (
              <div className="space-y-2.5">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                  {pillars.map(p => {
                    const on = pillarId === p.id;
                    return (
                      <button key={p.id} onClick={() => choosePillar(p)} data-testid="pillar-choice"
                        className="btn px-2.5 py-2 rounded-lg text-xs truncate"
                        style={on
                          ? { background: `${p.color}22`, color: p.color, border: `1px solid ${p.color}66` }
                          : { color: '#9a9788', border: '1px solid #1f1f24' }}>
                        {p.name}
                      </button>
                    );
                  })}
                </div>

                {/* Narrowing to one habit is the whole reason pillars are
                    here — "an hour on Deen" is useful, "an hour on Fajr"
                    is actionable. */}
                {pillarId && (
                  pillarHabits.length === 0
                    ? <p className="text-[11px] text-bone-400 italic">
                        No habits under {pillars.find(p => p.id === pillarId)?.name} yet — the whole pillar it is.
                      </p>
                    : <select value={target.kind === 'habit' ? target.id : ''} aria-label="Habit"
                        onChange={e => chooseHabit(e.target.value)}
                        className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2.5 text-bone-100 text-sm">
                        <option value="">Whole pillar</option>
                        {pillarHabits.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
                      </select>
                )}
              </div>
            )}
          </div>
        </div>

        {/* ── Right: Log + Settings ─────────────────────────── */}
        <div className="lg:col-span-2 space-y-4">

          {/* Today's session log */}
          <div className="card p-4">
            <div className="flex items-start justify-between mb-3">
              <div>
                <div className="text-[10px] font-mono tracking-widest text-strategy mb-0.5">TODAY</div>
                <div className="font-display text-xl text-bone-100 leading-tight">Session log</div>
              </div>
              <div className="text-right">
                <div className="font-display text-4xl leading-none" style={{ color: '#ef4444' }}>{todayLogs.length}</div>
                <div className="text-[10px] font-mono tracking-wider text-bone-400 mt-0.5">SESSIONS</div>
              </div>
            </div>

            {Object.keys(byTarget).length === 0
              ? <EmptyHint text="No sessions yet — start the timer!"/>
              : (
                <div>
                  {Object.entries(byTarget).map(([key, { label, color, mins, count }]) => (
                    <div key={key} className="py-2.5 border-b border-ink-700 last:border-0">
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <div className="flex-1 min-w-0 text-sm text-bone-100 truncate">{label}</div>
                        <div className="font-mono text-sm font-semibold whitespace-nowrap" style={{ color }}>
                          {fmtMins(mins)}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="flex-1 h-1 rounded-full bg-ink-700 overflow-hidden">
                          <div className="h-full rounded-full" style={{
                            width: `${totalFocused ? (mins / totalFocused) * 100 : 0}%`,
                            background: color,
                          }}/>
                        </div>
                        <div className="text-[10px] font-mono text-bone-400 whitespace-nowrap">{count}×</div>
                      </div>
                    </div>
                  ))}
                  <div className="pt-2.5 flex items-center justify-between text-xs font-mono">
                    <span className="text-bone-400 tracking-wider">TOTAL FOCUSED</span>
                    <span className="font-semibold text-bone-100">{fmtMins(totalFocused)}</span>
                  </div>
                </div>
              )
            }
          </div>

          {/* Where the hours landed */}
          {pillarMins.length > 0 && (
            <div className="card p-4" data-testid="focus-by-pillar">
              <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-3">BY PILLAR</div>
              <div className="space-y-2">
                {pillarMins.sort((a, b) => b.mins - a.mins).map(({ pillar, mins }) => (
                  <div key={pillar.id} className="flex items-center gap-2.5">
                    <div className="w-2 h-2 rounded-full shrink-0" style={{ background: pillar.color }}/>
                    <span className="flex-1 min-w-0 text-sm text-bone-200 truncate">{pillar.name}</span>
                    <span className="font-mono text-xs" style={{ color: pillar.color }}>{fmtMins(mins)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Settings */}
          <div className="card p-4">
            <button className="w-full flex items-center justify-between mb-2" onClick={() => setShowCfg(v => !v)}>
              <div className="text-[10px] font-mono tracking-widest text-bone-400">
                {timerMode === 'session' ? 'SESSION SETTINGS' : 'POMODORO SETTINGS'}
              </div>
              <span className="text-[10px] font-mono text-bone-400">{showCfg ? '▲' : '▼'}</span>
            </button>
            {!showCfg && timerMode === 'pomodoro' && (
              <div className="text-sm text-bone-400">
                {cfg.workMins}m focus · {cfg.shortMins}m short · {cfg.longMins}m long · every {cfg.longAfter}
              </div>
            )}
            {!showCfg && timerMode === 'session' && (
              <div className="text-sm text-bone-400">
                {cfg.sessionMins || 25}m per session
              </div>
            )}
            {showCfg && timerMode === 'pomodoro' && (
              <PomodoroSettings cfg={cfg} onChange={next => { updateCfg(next); setShowCfg(false); }}/>
            )}
            {showCfg && timerMode === 'session' && (
              <SingleSessionSettings cfg={cfg} onChange={next => { updateCfg(next); setShowCfg(false); }}/>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function SingleSessionSettings({ cfg, onChange }) {
  const [mins,    setMins]    = useState(String(cfg.sessionMins || 25));
  const [timers,  setTimers]  = useState(cfg.savedTimers || []);
  const [newName, setNewName] = useState('');
  const [newMins, setNewMins] = useState('');
  const clamp = (v) => Math.max(1, Math.min(480, Math.round(Number(v)) || 25));
  const PRESETS = [15, 25, 30, 45, 60, 90];

  const addTimer = () => {
    const n = newName.trim();
    const m = clamp(newMins);
    if (!n || !newMins) return;
    setTimers(ts => [...ts, { id: `st-${Date.now()}`, name: n, mins: m }]);
    setNewName(''); setNewMins('');
  };

  return (
    <div className="space-y-4">
      {/* Quick presets — fixed durations, plus any saved timers */}
      <div>
        <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-2">QUICK PRESETS</div>
        <div className="grid grid-cols-3 gap-1.5">
          {PRESETS.map(p => (
            <button key={p} onClick={() => setMins(String(p))}
              className="btn py-2 rounded-lg text-xs font-mono"
              style={Number(mins) === p
                ? { background: '#f59e0b20', color: '#f59e0b', border: '1px solid #f59e0b55' }
                : { color: '#9a9788', border: '1px solid #1f1f24' }}>
              {p}m
            </button>
          ))}
          {timers.map(t => (
            <div key={t.id} className="relative">
              <button onClick={() => setMins(String(t.mins))}
                className="btn w-full py-2 rounded-lg text-xs font-mono flex flex-col items-center gap-0.5"
                style={Number(mins) === t.mins
                  ? { background: '#f59e0b20', color: '#f59e0b', border: '1px solid #f59e0b55' }
                  : { color: '#9a9788', border: '1px solid #1f1f24' }}>
                <span className="text-[9px] leading-none truncate w-full text-center">{t.name}</span>
                <span>{t.mins}m</span>
              </button>
              <button onClick={() => setTimers(ts => ts.filter(x => x.id !== t.id))}
                className="btn absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full flex items-center justify-center text-[9px] text-bone-500 hover:text-red-400 shrink-0"
                style={{ background: '#1a1a1f', border: '1px solid #2a2a31' }}>
                ×
              </button>
            </div>
          ))}
        </div>
      </div>

      {/* Custom duration field */}
      <Field label="Custom duration (min)">
        <input type="number" value={mins} min={1} max={480} aria-label="Session duration (min)"
          onChange={e => setMins(e.target.value)}
          onBlur={e => setMins(String(clamp(e.target.value)))}
          className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 font-mono text-sm"/>
      </Field>

      {/* Add a saved timer */}
      <div>
        <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-2">SAVE A TIMER</div>
        <div className="flex gap-2">
          <input type="text" value={newName} placeholder="Name…" maxLength={30}
            onChange={e => setNewName(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && addTimer()}
            className="flex-1 min-w-0 bg-ink-800 border border-ink-700 rounded-lg px-2.5 py-1.5 text-bone-100 text-sm placeholder-bone-500"/>
          <input type="number" value={newMins} min={1} max={480} placeholder="min"
            onChange={e => setNewMins(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && addTimer()}
            className="w-16 bg-ink-800 border border-ink-700 rounded-lg px-2 py-1.5 text-bone-100 font-mono text-sm"/>
          <button onClick={addTimer}
            className="btn px-3 py-1.5 rounded-lg text-xs font-mono border border-ink-700 hover:bg-ink-800 text-bone-300 shrink-0">
            Add
          </button>
        </div>
      </div>

      <button onClick={() => onChange({ ...cfg, sessionMins: clamp(mins), savedTimers: timers })}
        className="btn-primary w-full text-sm">
        Apply
      </button>
    </div>
  );
}

function PomodoroSettings({ cfg, onChange }) {
  /* Held as the raw typed string, not a clamped number. Clamping on every
     keystroke (the previous behaviour) fights the act of editing: clearing
     the field to type a fresh value produces an empty string for one
     render, `+'' ` is 0, and 0 is falsy — so the old clamp's `|| lo`
     snapped it straight back to the minimum before the next digit ever
     landed. From there every further digit composes against that
     resurrected "1" instead of what was actually typed, which is exactly
     the "defaults to 1, then 10, then won't move" symptom: it stopped
     changing because the field was rejecting the intended value on every
     single keystroke, not just the last one.

     The fix is to let the field hold whatever was typed — including
     empty, mid-edit — and only clamp once editing is actually finished:
     on blur, and defensively again in case Apply is reached some other
     way (e.g. Enter, which some browsers fire without a preceding blur). */
  const [work,  setWork]  = useState(String(cfg.workMins));
  const [short, setShort] = useState(String(cfg.shortMins));
  const [long,  setLong]  = useState(String(cfg.longMins));
  const [after, setAfter] = useState(String(cfg.longAfter));

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v)) || lo));

  const numFld = (label, val, set, lo, hi) => (
    <Field label={label}>
      <input type="number" value={val} min={lo} max={hi} aria-label={label}
        onChange={e => set(e.target.value)}
        onBlur={e => set(String(clamp(e.target.value, lo, hi)))}
        className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 font-mono text-sm"/>
    </Field>
  );
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        {numFld('Focus (min)',        work,  setWork,  1, 120)}
        {numFld('Short break (min)', short, setShort, 1,  60)}
        {numFld('Long break (min)',  long,  setLong,  1, 120)}
        {numFld('Long after (×)',    after, setAfter, 1,  10)}
      </div>
      <button onClick={() => onChange({
          workMins:  clamp(work,  1, 120),
          shortMins: clamp(short, 1, 60),
          longMins:  clamp(long,  1, 120),
          longAfter: clamp(after, 1, 10),
        })}
        className="btn-primary w-full text-sm">
        Apply settings
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------
   GOALS VIEW  ─ Timestripe-style nested time horizons + quarters
------------------------------------------------------------------- */
/* ------------------------------------------------------------------
   SHORTS  ─ short motivational videos, five minutes at most
   ------------------------------------------------------------------
   A swipe feed, one video per screen, modelled on For The Ummah's short
   lectures. The list comes from /api/shorts (functions/api/shorts.js),
   which reads the speakers' own Shorts-only YouTube feeds; the videos are
   embedded, never re-hosted.

   The embed is driven over YouTube's postMessage protocol, so no YouTube
   script is loaded into the app. Only the video on screen has a player —
   the rest are thumbnails — so the feed costs one iframe however long it
   is. Anything that turns out to be over five minutes, or can't be
   embedded, is skipped rather than shown.
------------------------------------------------------------------- */
const SHORTS_EMBED     = 'https://www.youtube-nocookie.com';
const SHORTS_MAX_SECS  = 300;   /* also the length of one part of a long video */
/* ------------------------------------------------------------------
   BEATS VIEW  ─ the face of the Beats engine
   ------------------------------------------------------------------
   Holds no audio and no settings of its own: everything is read from and
   written to the engine, so leaving this tab changes nothing about what
   is playing.
------------------------------------------------------------------- */
function BeatsSlider({ label, value, min, max, step, display, onChange, disabled, testId }) {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div className={disabled ? 'opacity-40' : ''}>
      <div className="flex items-baseline justify-between mb-1.5">
        <span className="text-[10px] font-mono tracking-widest text-bone-400">{label.toUpperCase()}</span>
        <span className="font-mono text-xs text-bone-100">{display}</span>
      </div>
      <input type="range" min={min} max={max} step={step} value={value} disabled={disabled}
        onChange={e => onChange(Number(e.target.value))}
        aria-label={label} aria-valuetext={display} data-testid={testId}
        className="glass-range" style={{ '--pct': `${pct}%` }}/>
    </div>
  );
}

/* The "Your music" row of the sound bed: your tracks, and a way to add
   more. Picking one plays it as the bed. */
const fmtSecs = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;

/* Cut a section out of one of your tracks to loop. The waveform with a
   handle at each end, exact times underneath, a crossfade for the seam,
   and a preview that plays the loop exactly as the bed will. */
function MusicLoopEditor({ track, onClose }) {
  const [status, setStatus] = useState('loading');
  const [buf, setBuf] = useState(null);
  const [peaks, setPeaks] = useState(null);
  const [loop, setLoop] = useState(null);       // { start, end, xfade }
  const [previewing, setPreviewing] = useState(false);
  const preview = useRef(null);                 // { ctx, src }
  const svgRef = useRef(null);
  const drag = useRef(null);

  /* Decode once, here — the waveform and the preview both need it. */
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const rec = await MusicStore.getRecord(track.id);
        const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        const decoded = await decodeAudio(new OAC(2, 1, 44100), await rec.blob.arrayBuffer());
        if (!live) return;
        const dur = decoded.duration;
        setBuf(decoded);
        const pk = rec.peaks || trackPeaks(decoded);
        setPeaks(pk);
        if (!rec.peaks) MusicStore.update(track.id, { peaks: pk }).catch(() => {});
        setLoop(sanitiseLoop(rec.loop, dur) || { start: 0, end: Math.min(dur, 60), xfade: Math.min(0.5, Math.min(dur, 60) / 3) });
        setStatus('ready');
      } catch { if (live) setStatus('error'); }
    })();
    return () => { live = false; stopPreview(); };
  }, [track.id]);

  const dur = buf?.duration || 0;
  const len = loop ? loop.end - loop.start : 0;
  /* Every edit goes through the same rules the engine applies. */
  const update = (patch) => setLoop(l => {
    const next = { ...l, ...patch };
    next.start = Math.max(0, Math.min(next.start, dur - MUSIC_LOOP_MIN));
    next.end = Math.min(dur, Math.max(next.end, next.start + MUSIC_LOOP_MIN));
    if (next.end - next.start > MUSIC_LOOP_MAX) {
      if ('start' in patch) next.end = next.start + MUSIC_LOOP_MAX; else next.start = next.end - MUSIC_LOOP_MAX;
    }
    next.xfade = Math.max(0, Math.min(next.xfade, (next.end - next.start) / 3, 3));
    return next;
  });

  const stopPreview = () => {
    const p = preview.current; preview.current = null;
    if (p) { try { p.src.stop(); } catch {} p.ctx.close().catch(() => {}); }
    setPreviewing(false);
  };
  const startPreview = (l = loop) => {
    stopPreview();
    if (!buf || !l) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC(), src = ctx.createBufferSource();
    src.buffer = buildLoopBuffer(ctx, buf, l);
    src.loop = true;
    src.connect(ctx.destination);
    src.start();
    preview.current = { ctx, src };
    setPreviewing(true);
  };
  /* While previewing, re-cut a moment after the handles stop moving. */
  useEffect(() => {
    if (!preview.current || !loop) return;
    const t = setTimeout(() => startPreview(loop), 250);
    return () => clearTimeout(t);
  }, [loop?.start, loop?.end, loop?.xfade]);

  const timeAt = (clientX) => {
    const r = svgRef.current.getBoundingClientRect();
    return Math.max(0, Math.min(dur, ((clientX - r.left) / r.width) * dur));
  };
  const onDown = (e) => {
    if (!loop) return;
    const t = timeAt(e.clientX);
    drag.current = Math.abs(t - loop.start) <= Math.abs(t - loop.end) ? 'start' : 'end';
    e.currentTarget.setPointerCapture?.(e.pointerId);
    update({ [drag.current]: t });
  };
  const onMove = (e) => { if (drag.current) update({ [drag.current]: timeAt(e.clientX) }); };
  const onUp = () => { drag.current = null; };

  const save = async () => {
    const l = sanitiseLoop(loop, dur);
    await MusicStore.update(track.id, { loop: l });
    stopPreview();
    if (Beats.get().cfg.noise === `music:${track.id}`) Beats.refreshBed();
    onClose();
  };
  const wholeTrack = async () => {
    await MusicStore.update(track.id, { loop: null });
    stopPreview();
    if (Beats.get().cfg.noise === `music:${track.id}`) Beats.refreshBed();
    onClose();
  };

  const W = 600, H = 90;
  const x = (t) => (t / (dur || 1)) * W;
  const numField = (label, key, max) => (
    <label className="flex-1 min-w-0">
      <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1">{label.toUpperCase()}</div>
      <input type="number" step="0.1" min="0" max={max} value={loop ? loop[key].toFixed(1) : ''}
        onChange={e => update({ [key]: Number(e.target.value) || 0 })} aria-label={`Loop ${label}`}
        className="w-full bg-ink-800 border border-ink-700 rounded-lg px-2.5 py-1.5 text-sm font-mono text-bone-100"/>
    </label>
  );

  return (
    <Modal onClose={() => { stopPreview(); onClose(); }} title="Loop a section">
      <div className="text-xs text-bone-400 -mt-2 truncate">{track.name}{dur ? ` · ${fmtSecs(dur)}` : ''}</div>
      {status === 'loading' && <div className="text-sm text-bone-400 py-6 text-center">Reading the track…</div>}
      {status === 'error' && (
        <div className="py-4 space-y-3 text-center" data-testid="loop-unreadable">
          <div className="text-sm text-bone-300">This track's audio can't be read on this device any more.</div>
          <div className="text-xs text-bone-400">
            If you cut a loop from it before this was fixed, Safari lost the audio when the loop was saved. Remove it and add the file again — it won't happen again.
          </div>
          <button type="button" className="btn-primary text-sm" onClick={async () => {
            if (Beats.get().cfg.noise === `music:${track.id}`) Beats.set({ noise: 'dreampad' });
            await MusicStore.remove(track.id).catch(() => {});
            onClose();
          }}>Remove this track</button>
        </div>
      )}
      {status === 'ready' && loop && <>
        <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" data-testid="loop-wave"
          className="w-full h-24 rounded-lg cursor-ew-resize touch-none select-none" style={{ background: 'var(--fill)' }}
          onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
          <rect x={x(loop.start)} y="0" width={Math.max(1, x(loop.end) - x(loop.start))} height={H} fill="var(--accent)" opacity=".16"/>
          {peaks.map((v, k) => {
            const px = (k + 0.5) * W / peaks.length, t = (k + 0.5) / peaks.length * dur, h = Math.max(1, v * (H - 8));
            const inside = t >= loop.start && t <= loop.end;
            return <line key={k} x1={px} x2={px} y1={(H - h) / 2} y2={(H + h) / 2} stroke={inside ? 'var(--accent)' : 'var(--f2)'} strokeOpacity={inside ? 0.95 : 0.4} strokeWidth={W / peaks.length * 0.7}/>;
          })}
          <rect x={x(loop.end) - x(loop.xfade)} y="0" width={x(loop.xfade)} height={H} fill="var(--accent)" opacity=".18"/>
          {['start', 'end'].map(k => (
            <g key={k}>
              <line x1={x(loop[k])} x2={x(loop[k])} y1="0" y2={H} stroke="var(--accent)" strokeWidth="2.5" vectorEffect="non-scaling-stroke"/>
              <rect x={x(loop[k]) - 5} y={k === 'start' ? 0 : H - 14} width="10" height="14" rx="3" fill="var(--accent)"/>
            </g>
          ))}
        </svg>
        <div className="flex gap-2">
          {numField('Start (s)', 'start', dur)}
          {numField('End (s)', 'end', dur)}
          <div className="flex-1 min-w-0">
            <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1">LENGTH</div>
            <div data-testid="loop-length" className="py-1.5 text-sm font-mono text-bone-100">{fmtSecs(Math.max(0, len - loop.xfade))}</div>
          </div>
        </div>
        <label className="block">
          <div className="flex justify-between text-[12.5px] text-bone-300 mb-1"><span>Crossfade at the seam</span><span>{loop.xfade.toFixed(1)} s</span></div>
          <input type="range" min="0" max={Math.min(3, len / 3)} step="0.1" value={loop.xfade} className="cafe-range w-full" aria-label="Crossfade"
            onChange={e => update({ xfade: Number(e.target.value) })}/>
        </label>
        <p className="text-[11px] text-bone-400">
          Drag the handles on the waveform, or type the times. The end blends back into the start over the crossfade, so the loop has no seam. Up to {MUSIC_LOOP_MAX / 60} minutes.
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          <button type="button" className="btn-ghost text-sm flex items-center gap-1.5" onClick={() => previewing ? stopPreview() : startPreview()}>
            {previewing ? <>{CAFE_PAUSE} Stop preview</> : <>{CAFE_PLAY} Preview loop</>}
          </button>
          <div className="flex-1"/>
          <button type="button" className="btn-ghost text-sm" onClick={wholeTrack}>Use whole track</button>
          <button type="button" className="btn-primary text-sm" onClick={save}>Save loop</button>
        </div>
      </>}
    </Modal>
  );
}

/* Where a track's audio is, in a word and an icon. */
const musicWhere = (t) => {
  if (t.status === 'uploading')   return { icon: I.cloudUp,   pulse: true, title: 'Uploading so your other devices get it' };
  if (t.status === 'downloading') return { icon: I.cloudDown, pulse: true, title: 'Downloading from your other device' };
  if (t.status === 'too-big')     return { icon: null, title: 'Too big to sync (over 95 MB) — on this device only' };
  if (t.status === 'upload-failed')   return { icon: I.cloudUp,   warn: true, title: "Couldn't upload — will try again when you're back online" };
  if (t.status === 'download-failed') return { icon: I.cloudDown, warn: true, title: "Couldn't download — tap to try again" };
  if (!t.local && t.cloud)  return { icon: I.cloudDown, title: 'On your other devices — tap to download and play' };
  if (!t.local && !t.cloud) return { icon: null, missing: true, title: "Added on another device and not uploaded yet — open it there to finish syncing" };
  if (t.cloud) return { icon: I.cloud, title: 'Synced to your other devices' };
  return { icon: null, title: Sync.configured() ? 'Waiting to upload' : 'On this device (sync is off)' };
};

function YourMusic({ cfg, set, band }) {
  const tracks = useMusicTracks();
  const [msg, setMsg] = useState(null);
  const [editing, setEditing] = useState(null);
  const add = async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    setMsg(null);
    let last = null;
    for (const f of files) {
      if (!isMusicFile(f)) { setMsg(`${f.name} isn't an audio or video file.`); continue; }
      if (f.size > MUSIC_MAX_BYTES) { setMsg(`${f.name} is over ${MUSIC_MAX_BYTES / 1024 / 1024} MB.`); continue; }
      if (!(await canPlayMusic(f))) { setMsg(`This device can't play ${f.name}. MP3 or M4A files work everywhere.`); continue; }
      try { last = await MusicStore.add(f); }
      catch { setMsg(`Couldn't save ${f.name} on this device — it may be out of storage space.`); }
    }
    if (last) set({ noise: `music:${last}` });
  };
  const remove = async (id) => {
    if (cfg.noise === `music:${id}`) set({ noise: 'dreampad' });
    await MusicStore.remove(id).catch(() => {});
  };
  return (
    <div data-testid="your-music">
      <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1.5">YOUR MUSIC</div>
      <div className="flex flex-wrap gap-1.5">
        {tracks.map(t => {
          const on = cfg.noise === `music:${t.id}`;
          return (
            <span key={t.id} className={`inline-flex items-center rounded-full text-xs border overflow-hidden ${on ? 'ink-on-paper' : ''}`}
              style={on
                ? { borderColor: `${band.color}88`, background: `${band.color}1f`, color: band.color }
                : { borderColor: 'var(--s3)', color: 'var(--f1, #c9c6b8)' }}>
              <button type="button" onClick={() => { if (t.status === 'download-failed') MusicStore.getRecord(t.id); set({ noise: `music:${t.id}` }); }} aria-pressed={on}
                title={musicWhere(t).title} data-where={t.status || (t.local ? (t.cloud ? 'synced' : 'local') : (t.cloud ? 'remote' : 'missing'))}
                className={`pl-3 pr-1.5 py-1.5 max-w-[200px] truncate inline-flex items-center gap-1 ${musicWhere(t).missing ? 'opacity-50' : ''}`}>
                {(() => { const w = musicWhere(t); const Ic = w.icon; return Ic
                  ? <Ic className={`w-3 h-3 shrink-0 ${w.pulse ? 'animate-pulse' : ''} ${w.warn ? 'text-combat' : 'opacity-70'}`} aria-hidden="true"/> : null; })()}
                <span className="truncate">{t.name}</span>
                {t.loop && <span className="font-mono opacity-70 shrink-0" title={`Looping ${fmtSecs(t.loop.start)}–${fmtSecs(t.loop.end)}`}> · ⟲ {fmtSecs(t.loop.end - t.loop.start - (t.loop.xfade || 0))}</span>}
              </button>
              <button type="button" onClick={() => setEditing(t)} aria-label={`Loop a section of ${t.name}`} title="Cut a section to loop"
                className="px-1 py-1.5 opacity-60 hover:opacity-100"><I.scissors className="w-3 h-3"/></button>
              <button type="button" onClick={() => remove(t.id)} aria-label={`Remove ${t.name}`} title="Remove from this device"
                className="pr-2.5 pl-0.5 py-1.5 opacity-60 hover:opacity-100"><I.x className="w-3 h-3"/></button>
            </span>
          );
        })}
        <label className="btn px-3 py-1.5 rounded-full text-xs border border-dashed cursor-pointer flex items-center gap-1"
          style={{ borderColor: 'var(--s4)', color: 'var(--f2)' }}>
          <I.plus className="w-3 h-3"/>Add music
          <input type="file" accept={MUSIC_ACCEPT} multiple className="hidden" onChange={add} data-testid="add-music"/>
        </label>
      </div>
      {msg && <div className="text-xs text-bone-400 mt-1.5">{msg}</div>}
      {MusicStore.serverMissing() && (
        <div data-testid="music-sync-off" className="text-[11px] text-bone-400 mt-1.5">
          Music sync isn't switched on for this deck yet, so tracks stay on the device they were added on.
        </div>
      )}
      {editing && <MusicLoopEditor track={editing} onClose={() => setEditing(null)}/>}
      {tracks.length === 0 && (
        <p className="text-[11px] text-bone-400 mt-1.5">
          Play a track of your own under the beat — music you own or have the rights to. MP3, M4A, or a video's soundtrack (MP4, MOV). {Sync.configured() ? 'It syncs to your other devices.' : 'It stays on this device.'}
        </p>
      )}
      {tracks.length > 0 && (
        <p className="text-[11px] text-bone-400 mt-1.5">
          ✂ cuts a section to loop. Your tracks aren't tuned to the beat the way the hums are, so they sit best with the bed low.
        </p>
      )}
    </div>
  );
}

function BeatsView() {
  const { playing, suspended, endsAt, cfg } = useBeats();
  const band = beatBand(cfg.beat);
  const set = (patch) => Beats.set(patch);

  /* The sleep timer's countdown, repainted here only. */
  const [, repaint] = useState(0);
  useEffect(() => {
    if (!endsAt) return;
    const id = setInterval(() => repaint(n => n + 1), 1000);
    return () => clearInterval(id);
  }, [endsAt]);
  const secsLeft = endsAt ? Math.max(0, Math.ceil((endsAt - Date.now()) / 1000)) : null;

  const status = suspended
    ? null
    : playing
      ? `Playing${secsLeft != null ? ` · stops in ${fmtClock(secsLeft)}` : ''}`
      : 'Headphones on, then press play';

  return (
    <div className="max-w-4xl mx-auto pt-6 fadeUp">
      <SectionHeading title="Binaural beats" sub="Headphones on · keeps playing in the background"/>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6 mt-2">

        {/* ── Left: what's playing ─────────────────────────── */}
        <div className="lg:col-span-3 space-y-4">
          <div className="card flex flex-col items-center py-10 gap-6">
            <div className="relative flex items-center justify-center" style={{ width: 220, height: 220 }}>
              <div className="beats-orb absolute inset-0 rounded-full" data-on={playing ? '' : undefined}
                style={{ background: `radial-gradient(circle, ${band.color}33 0%, ${band.color}11 55%, transparent 70%)`,
                         boxShadow: `inset 0 0 0 1px ${band.color}44` }}/>
              <div className="beats-orb absolute rounded-full" data-on={playing ? '' : undefined}
                style={{ inset: 38, animationDelay: '-3s', boxShadow: `inset 0 0 0 1px ${band.color}55` }}/>
              <div className="relative flex flex-col items-center gap-1">
                <div data-testid="beats-hz" className="ink-on-paper font-display text-5xl leading-none" style={{ color: band.color }}>
                  {fmtHz(cfg.beat)}
                </div>
                <div className="text-[10px] font-mono tracking-[0.2em] text-bone-400 mt-1">{band.name.toUpperCase()}</div>
                <div data-testid="beats-use" className="text-[11px] text-bone-300 text-center max-w-[160px]">
                  {beatPreset(cfg.beat)?.name || band.use}
                </div>
                <div className="text-[10px] font-mono tracking-wider text-bone-400 mt-1">
                  L {cfg.carrier} · R {fmtHz(cfg.carrier + cfg.beat)}
                </div>
              </div>
            </div>

            <button onClick={() => Beats.toggle()} aria-label={playing ? 'Stop beats' : 'Play beats'}
              className="btn w-16 h-16 rounded-full flex items-center justify-center"
              style={{ background: band.color, boxShadow: `0 0 ${playing ? 32 : 24}px ${band.color}${playing ? '55' : '44'}` }}>
              {playing
                ? <svg className="w-6 h-6" viewBox="0 0 24 24" fill="#0a0a0b"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
                : <svg className="w-7 h-7" viewBox="0 0 24 24" fill="#0a0a0b"><polygon points="7 4 20 12 7 20 7 4"/></svg>}
            </button>

            <div data-testid="beats-status" className="text-xs font-mono tracking-wider text-bone-400 min-h-[1rem] text-center px-4">
              {suspended
                ? <button onClick={() => Beats.resume()} className="text-strategy underline underline-offset-2">
                    Paused by your device — tap to resume
                  </button>
                : status}
            </div>

            <div className="flex flex-col items-center gap-1.5">
              <span className="text-[10px] font-mono tracking-widest text-bone-400">STOP AFTER</span>
              <div className="seg" role="group" aria-label="Stop after">
                {BEATS_STOP_AFTER.map(m => (
                  <button key={m} onClick={() => set({ stopAfter: m })} aria-pressed={cfg.stopAfter === m}>
                    {m ? `${m}m` : 'Off'}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Presets, grouped by band */}
          <div className="card p-4 space-y-3" role="group" aria-label="Presets">
            {BEAT_BANDS.map(b => (
              <div key={b.id}>
                <div className="flex items-baseline gap-2 mb-1.5">
                  <span className="ink-on-paper font-display text-base" style={{ color: b.color }}>{b.name}</span>
                  <span className="font-mono text-[10px] text-bone-400">{b.range}</span>
                  <span className="text-[10px] text-bone-400 ml-auto text-right hidden sm:inline">{b.use}</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {BEAT_PRESETS.filter(p => beatBand(p.hz).id === b.id).map(p => {
                    const on = cfg.beat === p.hz;
                    return (
                      <button key={p.hz} onClick={() => set({ beat: p.hz })} aria-pressed={on}
                        className={`btn px-3 py-1.5 rounded-full text-xs border flex items-baseline gap-1.5 ${on ? 'ink-on-paper' : ''}`}
                        style={on
                          ? { borderColor: `${b.color}88`, background: `${b.color}1f`, color: b.color }
                          : { borderColor: 'var(--s3)', color: 'var(--f1, #c9c6b8)' }}>
                        <span className="font-mono">{fmtHz(p.hz)}</span>
                        <span className="opacity-70">{p.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          <div className="card-soft p-4 flex gap-3 items-start">
            <I.headphones className="w-5 h-5 text-bone-400 shrink-0 mt-0.5"/>
            <p className="text-xs text-bone-400 leading-relaxed">
              Binaural beats need headphones. Each ear gets its own tone, and the beat is the
              difference between them, which only exists once your brain combines the two. Through a speaker
              you'll just hear a hum.
            </p>
          </div>
        </div>

        {/* ── Right: tuning ────────────────────────────────── */}
        <div className="lg:col-span-2 space-y-4">
          <div className="card p-5 space-y-4">
            <div>
              <div className="text-[10px] font-mono tracking-widest text-strategy mb-0.5">TUNING</div>
              <div className="font-display text-xl text-bone-100 leading-tight">Shape the tone</div>
            </div>
            <BeatsSlider label="Beat" testId="beats-beat" value={cfg.beat} min={BEAT_MIN} max={BEAT_MAX} step={0.1}
              display={`${fmtHz(cfg.beat)} · ${band.name}`} onChange={v => set({ beat: v })}/>
            <BeatsSlider label="Pitch" testId="beats-carrier" value={cfg.carrier} min={100} max={400} step={5}
              display={`${cfg.carrier} Hz`} onChange={v => set({ carrier: v })}/>
            <BeatsSlider label="Tone volume" testId="beats-volume" value={cfg.volume} min={0} max={100} step={1}
              display={`${cfg.volume}%`} onChange={v => set({ volume: v })}/>
            <p className="text-[10px] font-mono tracking-wider text-bone-400">
              Lower pitches are softer and easier to leave running. The volume starts low on purpose, so it sits underneath whatever else is playing.
            </p>
          </div>

          <div className="card p-5 space-y-4">
            <div>
              <div className="text-[10px] font-mono tracking-widest text-strategy mb-0.5">SOUND BED</div>
              <div className="font-display text-xl text-bone-100 leading-tight">A bed underneath</div>
            </div>
            <div className="space-y-3" role="group" aria-label="Sound bed">
              {BED_GROUPS.map(g => (
                <div key={g.id}>
                  <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1.5">{g.label.toUpperCase()}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {BED_SOUNDS.filter(x => x.group === g.id).map(x => {
                      const on = cfg.noise === x.id;
                      return (
                        <button key={x.id} onClick={() => set({ noise: x.id })} aria-pressed={on}
                          className={`btn px-3 py-1.5 rounded-full text-xs border ${on ? 'ink-on-paper' : ''}`}
                          style={on
                            ? { borderColor: `${band.color}88`, background: `${band.color}1f`, color: band.color }
                            : { borderColor: 'var(--s3)', color: 'var(--f1, #c9c6b8)' }}>
                          {x.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
              <YourMusic cfg={cfg} set={set} band={band}/>
            </div>
            <BeatsSlider label="Bed volume" testId="beats-noise-volume" value={cfg.noiseVol} min={0} max={100} step={1}
              display={`${cfg.noiseVol}%`} onChange={v => set({ noiseVol: v })} disabled={cfg.noise === 'none'}/>
            <p className="text-[10px] font-mono tracking-wider text-bone-400">
              Softens the bare tone and masks the room. The hums are written in the tone's key and never clash with it.
            </p>
          </div>

          <div className="card p-5 space-y-3">
            <div>
              <div className="text-[10px] font-mono tracking-widest text-strategy mb-0.5">PLAYBACK</div>
              <div className="font-display text-xl text-bone-100 leading-tight">Alongside other audio</div>
            </div>
            <div className="seg" role="group" aria-label="Playback mode">
              <button onClick={() => set({ mode: 'mix' })} aria-pressed={cfg.mode === 'mix'}>Mix with other audio</button>
              <button onClick={() => set({ mode: 'lock' })} aria-pressed={cfg.mode === 'lock'}>Lock screen</button>
            </div>
            <p data-testid="beats-mode-note" className="text-xs text-bone-400 leading-relaxed">
              {cfg.mode === 'mix'
                ? 'Plays alongside music, recitation and video without pausing them, and keeps going while you switch tabs here or work in other apps. On a phone, the system may pause it when the screen locks.'
                : 'Plays as media with lock-screen controls, so it can keep going with the screen off. On a phone that makes it the main audio, so it may pause music playing in another app. On a computer it still mixes with everything.'}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

const SHORTS_COUNTDOWN = 3;

/* ── Beats under Motivation ─────────────────────────────────────────
   The same engine as the Beats tab, started and tuned from inside the
   player, so a session of videos can run over a beat chosen for the
   mood. Six of the Beats presets, picked for taking things in rather
   than for sleep or for deep work: two theta, for the deep, reflective
   state where affirmations and new beliefs are said to sink in best,
   then alpha and beta for calm or energised listening. While a video is playing with its
   sound on, the beat ducks under the voice (Beats.duck) and comes back
   between videos; that can be switched off, and the choice is kept on
   this device. */
const SHORTS_BEATS = [
  { hz: 4,  why: 'Deep and still — rewire beliefs' },
  { hz: 6,  why: 'Reflective — let affirmations land' },
  { hz: 8,  why: 'Relaxed and open — let it sink in' },
  { hz: 10, why: 'Calm, positive focus' },
  { hz: 14, why: 'Alert and attentive' },
  { hz: 18, why: 'Energised — ready to act' },
];
const SHORTS_DUCK_KEY = 'cd.shorts.duck';
const readShortsDuck = () => { try { return localStorage.getItem(SHORTS_DUCK_KEY) !== '0'; } catch { return true; } };

/* ── Affirmations ──────────────────────────────────────────────────
   Positive self-talk, spoken over the beat. Each one is said TO you
   ("You are enough"), three times over, then on to the next. The voices
   are Kokoro's Michael and Nicole (open-source TTS, Apache-2.0), rendered
   ahead of time into /audio/affirmations/<voice>/ by
   scripts/render-affirmations.py — no
   key, no service, cached for offline like the rest of the app. A clip
   that can't load falls back to the device's own voice (speechSynthesis).
   The beat ducks while the voice speaks, exactly as it does under a video. Theta (6 Hz) is the suggested beat: the slow,
   reflective state is the one these are meant to sink into. */
/* In sections, so a session takes one from each in turn (see
   affirmSession). One per line, single-quoted, no apostrophes:
   scripts/render-affirmations.py reads them straight out of this file. */
const AFFIRMATION_SECTIONS = [
  { id: 'discipline', name: 'Discipline', items: [
    'You are disciplined. You do what you said you would do.',
    'You are becoming someone who finishes what you start.',
    'You show up, even when it is hard. That is who you are.',
    'You are focused on what matters most.',
    'You are learning to keep your promises to yourself, one at a time.',
    'You do the work, whether you feel like it or not.',
    'Discipline is your superpower.',
    'You choose what you want most over what you want now.',
    'You are consistent. Small steps, every single day.',
    'You show up early, and you stay focused.',
    'You do not negotiate with excuses.',
    'Your habits are building the life you want.',
    'Day by day, you are learning to master your mornings, and with them your day.',
    'You are in control of your time and your attention.',
  ] },
  { id: 'success', name: 'Success', items: [
    'You deserve good things, and they are coming to you.',
    'You have everything you need to succeed.',
    'Success comes naturally to you, because you put in the work.',
    'You attract good people and good opportunities.',
    'You have a purpose, and you are living it.',
    'You are a winner, and you carry yourself like one.',
    'Success is your natural state.',
    'You set big goals, and you achieve them.',
    'Opportunities find you, and you are ready for them.',
    'You are building something that will last.',
    'Every day you are moving closer to your goals.',
    'You turn pressure into performance.',
    'You were made for more, and you are going after it.',
    'You expect to win, and you prepare to win.',
    'You are becoming the person who has already achieved it.',
  ] },
  { id: 'worth', name: 'Self-worth', items: [
    'You are enough, exactly as you are.',
    'You are worthy of respect — starting with your own.',
    'You are proud of how far you have come.',
    'You are a good person, and the people around you are lucky to have you.',
    'You are confident in who you are.',
    'You are allowed to be proud of yourself.',
    'You are learning to speak to yourself with kindness.',
    'You are loved, and you are valued.',
  ] },
  { id: 'strength', name: 'Strength', items: [
    'You are capable of far more than you know.',
    'You are getting stronger every single day.',
    'You learn from every setback, and it makes you better.',
    'You can do hard things. You have done them before.',
    'Your effort is never wasted.',
    'You are resilient. Nothing keeps you down for long.',
    'You trust yourself to make good decisions.',
    'You are healthy, energetic and full of life.',
    'You are built for this.',
  ] },
  { id: 'peace', name: 'Peace & growth', items: [
    'You are doing well. Keep going.',
    'You are calm, focused and in control.',
    'Your past does not define you. Your choices today do.',
    'You are grateful for today, and for everything it brings.',
    'You let go of what you cannot control.',
    'With every breath, your mind grows clearer and your heart more at peace.',
    'You are becoming the best version of yourself.',
    'You choose progress over perfection.',
    'Every day, in every way, you are getting better and better.',
    'You are not behind. You are exactly where you need to be.',
  ] },
];
const AFFIRMATIONS = AFFIRMATION_SECTIONS.flatMap(sec => sec.items);
const AFFIRM_REPEATS = 3;
const AFFIRM_PAUSE_MS = 1800;  /* between the repeats of one affirmation */
const AFFIRM_NEXT_MS  = 3000;  /* before the next affirmation */
const AFFIRM_SILENT_MS = 8000; /* no voice (muted, or none available): reading time */

/* The clips: named by affirmSlug() of the text, which the render script
   mirrors. Played through Web Audio from a fetched, decoded buffer rather
   than an <audio> element: fetch() goes through the service worker's
   cache like any asset, where a media element's range requests would not
   (Safari won't play a cached 200 in answer to a range request). */
const AFFIRM_VOICES = [
  { id: 'michael', name: 'Michael', desc: 'Warm male voice' },
  { id: 'nicole', name: 'Nicole', desc: 'Soft female voice' },
];
const AFFIRM_VOICE_KEY = 'cd.affirm.voice';
const readAffirmVoice = () => {
  try { const v = localStorage.getItem(AFFIRM_VOICE_KEY); return AFFIRM_VOICES.some(x => x.id === v) ? v : 'michael'; }
  catch { return 'michael'; }
};
const affirmSlug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
const affirmUrl = (t, voice = 'michael') => `/audio/affirmations/${voice}/${affirmSlug(t)}.mp3`;

const AffirmAudio = (() => {
  let ctx = null;
  const bufs = new Map();          /* url → Promise<AudioBuffer>, the last few only */
  const ensure = () => {
    if (ctx && ctx.state !== 'closed') return ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = AC ? new AC() : null;
    return ctx;
  };
  const load = (url) => {
    if (bufs.has(url)) { const p = bufs.get(url); bufs.delete(url); bufs.set(url, p); return p; }
    const c = ensure();
    if (!c) return Promise.reject(new Error('no audio'));
    const p = fetch(url)
      .then(r => { if (!r.ok) throw new Error(String(r.status)); return r.arrayBuffer(); })
      .then(ab => decodeAudio(c, ab));
    p.catch(() => bufs.delete(url));
    bufs.set(url, p);
    while (bufs.size > 4) bufs.delete(bufs.keys().next().value);
    return p;
  };
  return {
    /* From inside the tap: iOS only lets a context start from a gesture. */
    unlock() { ensure()?.resume().catch(() => {}); },
    preload(url) { load(url).catch(() => {}); },
    /* Play one clip. Returns a stop function; exactly one of onend/onfail is called. */
    play(url, { onstart, onend, onfail }) {
      let src = null, stopped = false;
      load(url).then(buf => {
        if (stopped) return;
        src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.onended = () => { if (!stopped) { stopped = true; onend(); } };
        ctx.resume().catch(() => {});
        src.start();
        onstart();
      }).catch(() => { if (!stopped) { stopped = true; onfail(); } });
      return () => { stopped = true; try { src?.stop(); } catch {} };
    },
  };
})();

/* The device's voice, the fallback: the best English one on offer: a natural/enhanced one if the device
   has it, British first. */
const pickVoice = () => {
  const vs = (window.speechSynthesis?.getVoices?.() || []).filter(v => /^en(-|_|$)/i.test(v.lang));
  const score = (v) => (/natural|enhanced|premium|neural/i.test(v.name) ? 4 : 0)
    + (/en[-_]GB/i.test(v.lang) ? 2 : 0) + (/google/i.test(v.name) ? 1 : 0) + (v.localService ? 0.5 : 0);
  return vs.sort((a, b) => score(b) - score(a))[0] || null;
};

const shuffled = (n) => {
  const a = [...Array(n).keys()];
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

/* ── Sessions ──────────────────────────────────────────────────────
   A session is a list of affirmations, one from each section in turn —
   Discipline, then Success, then Self-worth… — so even three minutes
   covers every part of it. The short sessions ROTATE: each section keeps
   its own place on this device, so the next 3-minute session carries on
   where the last left off instead of saying the same ones again. A
   section is reshuffled each time it has all been heard. A place is
   only spent when that affirmation is actually played, so stopping early
   leaves the unheard ones for next time.

   Full plays every affirmation once, the sections interleaved the same
   way, and leaves the rotation alone. One affirmation (three repeats and
   the pauses) is about 20 seconds, which is what the counts assume. */
const AFFIRM_LENGTHS = [
  { id: '3',    label: '3 min', count: 9 },
  { id: '5',    label: '5 min', count: 15 },
  { id: 'full', label: 'Full',  count: null },
];
const AFFIRM_LENGTH_KEY = 'cd.affirm.length';
const AFFIRM_ROTATION_KEY = 'cd.affirm.rotation';
const readAffirmLength = () => {
  try { const v = localStorage.getItem(AFFIRM_LENGTH_KEY); return AFFIRM_LENGTHS.some(x => x.id === v) ? v : '3'; }
  catch { return '3'; }
};
const readAffirmRotation = () => {
  try { const v = JSON.parse(localStorage.getItem(AFFIRM_ROTATION_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; }
  catch { return {}; }
};

/* The next n affirmations from the rotation, one per section in turn.
   Pure: returns the picks, and with each one the rotation as it will be
   once that pick has been played — saved only then. */
function affirmSession(rotation, n) {
  const rot = {};
  for (const sec of AFFIRMATION_SECTIONS) {
    const r = rotation[sec.id];
    const ok = r && Array.isArray(r.order) && r.order.length === sec.items.length
      && r.order.every(i => Number.isInteger(i) && i >= 0 && i < sec.items.length);
    rot[sec.id] = ok ? { order: r.order, pos: Math.max(0, r.pos | 0) } : { order: shuffled(sec.items.length), pos: 0 };
  }
  const picks = [];
  for (let k = 0; picks.length < n; k++) {
    const sec = AFFIRMATION_SECTIONS[k % AFFIRMATION_SECTIONS.length];
    let r = rot[sec.id];
    if (r.pos >= r.order.length) {
      /* All heard: a fresh order — not starting on the one just said. */
      let order = shuffled(sec.items.length);
      if (order.length > 1 && order[0] === r.order[r.order.length - 1]) order.push(order.shift());
      r = { order, pos: 0 };
    }
    const next = { ...r, pos: r.pos + 1 };
    rot[sec.id] = next;
    picks.push({ section: sec, text: sec.items[r.order[r.pos]], after: JSON.parse(JSON.stringify(rot)) });
  }
  return picks;
}

/* Every affirmation once, sections interleaved, each section shuffled. */
function affirmFull() {
  const queues = AFFIRMATION_SECTIONS.map(sec => ({ sec, order: shuffled(sec.items.length) }));
  const picks = [];
  for (let k = 0; queues.some(q => q.order.length); k++) {
    const q = queues[k % queues.length];
    if (q.order.length) picks.push({ section: q.sec, text: q.sec.items[q.order.shift()], after: null });
  }
  return picks;
}

const buildAffirmSession = (lengthId) => {
  const len = AFFIRM_LENGTHS.find(l => l.id === lengthId) || AFFIRM_LENGTHS[0];
  return len.count ? affirmSession(readAffirmRotation(), len.count) : affirmFull();
};

function AffirmationsPlayer({ muted, onSpeaking, beatsPlaying }) {
  const [lengthId, setLengthId] = useState(readAffirmLength);
  const [list, setList] = useState(() => buildAffirmSession(readAffirmLength()));
  const [pos, setPos] = useState(0);
  const [running, setRunning] = useState(false);   /* a tap starts it: audio needs a gesture on iOS */
  const [finished, setFinished] = useState(false);
  const [rep, setRep] = useState(0);               /* which of the three is being said (0-based) */
  const [speaking, setSpeaking] = useState(false);
  const [voiceId, setVoiceId] = useState(readAffirmVoice);
  const chooseVoice = (id) => { setVoiceId(id); try { localStorage.setItem(AFFIRM_VOICE_KEY, id); } catch {} };
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
  const pick = list[Math.min(pos, list.length - 1)];
  const text = pick.text;

  /* A new session: from the rotation as it now stands. */
  const fresh = (id = lengthId) => { setList(buildAffirmSession(id)); setPos(0); setFinished(false); };
  const chooseLength = (id) => {
    try { localStorage.setItem(AFFIRM_LENGTH_KEY, id); } catch {}
    setLengthId(id); setRunning(false); fresh(id);
  };
  const step = (d) => {
    const next = pos + d;
    if (next < 0) return;
    if (next >= list.length) { setRunning(false); setFinished(true); return; }
    setPos(next);
  };

  /* Playing one spends its place in the rotation. */
  useEffect(() => {
    if (running && pick.after) { try { localStorage.setItem(AFFIRM_ROTATION_KEY, JSON.stringify(pick.after)); } catch {} }
  }, [running, pos, list]);

  /* One affirmation: said three times, a breath between each, then the
     next. Everything is cancelled if it is paused, skipped or muted. */
  useEffect(() => {
    setRep(0); setSpeaking(false);
    if (!running) { synth?.cancel(); onSpeaking(false); return; }
    let live = true, timer = null;
    const wait = (ms, fn) => { timer = setTimeout(() => { if (live) fn(); }, ms); };
    if (muted) { wait(AFFIRM_SILENT_MS, () => step(1)); return () => { live = false; clearTimeout(timer); }; }
    let stop = null;
    const url = affirmUrl(text, voiceId);
    const say = (n) => {
      setRep(n);
      const started = () => { if (live) { setSpeaking(true); onSpeaking(true); } };
      const done = () => {
        if (!live) return;
        setSpeaking(false); onSpeaking(false);
        if (n + 1 < AFFIRM_REPEATS) wait(AFFIRM_PAUSE_MS, () => say(n + 1));
        else wait(AFFIRM_NEXT_MS, () => step(1));
      };
      /* The device's voice, when the clip won't play — or, with no voice
         either, a pause the length of one. */
      const fallback = () => {
        if (!live) return;
        if (!synth) { wait(3000, done); return; }
        const u = new SpeechSynthesisUtterance(text);
        const voice = pickVoice();
        if (voice) { u.voice = voice; u.lang = voice.lang; } else u.lang = 'en-GB';
        u.rate = 0.88; u.pitch = 1;
        u.onstart = started;
        u.onend = done; u.onerror = done;
        synth.speak(u);
      };
      stop = AffirmAudio.play(url, { onstart: started, onend: done, onfail: fallback });
    };
    synth?.cancel();
    say(0);
    /* The next one, fetched behind this one, ready by the time it's done. */
    if (pos + 1 < list.length) AffirmAudio.preload(affirmUrl(list[pos + 1].text, voiceId));
    return () => { live = false; clearTimeout(timer); stop?.(); synth?.cancel(); onSpeaking(false); };
  }, [running, pos, list, muted, voiceId]);

  const toggle = () => {
    AffirmAudio.unlock();
    if (finished) { fresh(); setRunning(true); return; }
    setRunning(r => !r);
  };

  return (
    <div data-testid="affirmations" className="h-full flex flex-col items-center justify-center px-8 text-center"
      style={{ background: 'radial-gradient(ellipse at 50% 40%, rgba(16,185,129,.18), transparent 65%), #000' }}>
      {finished ? (
        <div className="max-w-xl" data-testid="affirm-finished">
          <p className="text-[28px] md:text-[36px] font-semibold leading-tight">Session complete.</p>
          <p className="mt-3 text-sm text-white/60">{list.length} affirmations. Carry them into your day.</p>
        </div>
      ) : (
        <div className="max-w-xl">
          <p data-testid="affirmation-section" className="mb-3 text-[11px] font-mono tracking-[0.2em] uppercase" style={{ color: '#10b981' }}>
            {pick.section.name}
          </p>
          <p data-testid="affirmation" className="text-[28px] md:text-[36px] font-semibold leading-tight"
            style={{ transition: 'opacity .6s', opacity: !running || speaking ? 1 : 0.6 }}>
            {text}
          </p>
          {/* Which of the three repeats this is. */}
          <div className="mt-5 flex justify-center gap-2" data-testid="affirmation-repeats" data-rep={running ? rep + 1 : 0}
            aria-label={running ? `Repeat ${rep + 1} of ${AFFIRM_REPEATS}` : undefined}>
            {Array.from({ length: AFFIRM_REPEATS }, (_, i) => (
              <span key={i} className="w-2 h-2 rounded-full"
                style={{ background: running && i <= rep ? '#10b981' : 'rgba(255,255,255,.2)', transition: 'background .3s' }}/>
            ))}
          </div>
          <p className="mt-4 text-[11px] font-mono text-white/40 tabular-nums" data-testid="affirmation-position">
            {pos + 1} / {list.length}
          </p>
        </div>
      )}

      <div role="radiogroup" aria-label="Session length" className="mt-8 flex rounded-full p-1" style={{ background: 'rgba(255,255,255,.08)' }}>
        {AFFIRM_LENGTHS.map(l => (
          <button key={l.id} role="radio" aria-checked={lengthId === l.id} onClick={() => chooseLength(l.id)}
            data-testid={`affirm-length-${l.id}`}
            className="btn rounded-full px-4 py-1.5 text-[12px] font-semibold"
            style={{ background: lengthId === l.id ? '#10b981' : 'transparent', color: lengthId === l.id ? '#000' : 'rgba(255,255,255,.75)' }}>
            {l.label}
          </button>
        ))}
      </div>
      <div role="radiogroup" aria-label="Voice" className="mt-3 flex rounded-full p-1" style={{ background: 'rgba(255,255,255,.08)' }}>
        {AFFIRM_VOICES.map(v => (
          <button key={v.id} role="radio" aria-checked={voiceId === v.id} onClick={() => chooseVoice(v.id)}
            data-testid={`affirm-voice-${v.id}`} title={v.desc}
            className="btn rounded-full px-4 py-1.5 text-[12px] font-semibold"
            style={{ background: voiceId === v.id ? '#fff' : 'transparent', color: voiceId === v.id ? '#000' : 'rgba(255,255,255,.75)' }}>
            {v.name}
          </button>
        ))}
      </div>

      <div className="mt-8 flex items-center gap-4">
        <button onClick={() => step(-1)} disabled={finished || pos === 0} aria-label="Previous affirmation" data-testid="affirm-prev"
          className="btn w-12 h-12 rounded-full grid place-items-center disabled:opacity-30" style={{ background: 'rgba(255,255,255,.1)' }}>
          <I.chev className="w-6 h-6" style={{ transform: 'rotate(90deg)' }}/>
        </button>
        <button onClick={toggle} data-testid="affirm-toggle"
          aria-label={finished ? 'Start a new session' : running ? 'Pause affirmations' : 'Play affirmations'}
          className="btn rounded-full grid place-items-center"
          style={{ width: 84, height: 84, background: '#fff', color: '#000' }}>
          {finished
            ? <I.refresh className="w-9 h-9"/>
            : running
            ? <svg viewBox="0 0 24 24" width="34" height="34" fill="currentColor" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>
            : <svg viewBox="0 0 24 24" width="38" height="38" fill="currentColor" aria-hidden="true" style={{ marginLeft: 5 }}><path d="M7 4.5v15l13-7.5z"/></svg>}
        </button>
        <button onClick={() => step(1)} disabled={finished} aria-label="Next affirmation" data-testid="affirm-next"
          className="btn w-12 h-12 rounded-full grid place-items-center disabled:opacity-30" style={{ background: 'rgba(255,255,255,.1)' }}>
          <I.chev className="w-6 h-6" style={{ transform: 'rotate(-90deg)' }}/>
        </button>
      </div>

      {!beatsPlaying && (
        <button onClick={() => { Beats.set({ beat: 6 }); Beats.start(); }} data-testid="affirm-theta"
          className="btn mt-8 flex items-center gap-2 rounded-full px-4 py-2 text-[12px] font-semibold"
          style={{ background: 'rgba(16,185,129,.18)', color: '#10b981', border: '1px solid rgba(16,185,129,.45)' }}>
          <I.headphones className="w-4 h-4"/> Play under a 6 Hz theta beat
        </button>
      )}
    </div>
  );
}

/* ── BREATHE ──────────────────────────────────────────────────────
   Guided breathing, picked by what you want from it. Each pattern is a
   cycle of phases — in, a top-up sip, hold, out — repeated for a
   length of 1, 3 or 5 minutes (4-7-8 counts rounds instead: it is meant
   to be short). Cues are spoken in your affirmations voice (Kokoro clips,
   scripts/render-breath-cues.py), or a soft tone, or nothing; the circle
   carries the rhythm either way. Timed from a start instant, like the
   focus timer, so a slow frame never stretches a breath. Nothing here
   asks you to over-breathe: no hyperventilation patterns, which can make
   people dizzy. */
const BREATH_PATTERNS = [
  { id: 'box', name: 'Box breathing', goal: 'Focus under pressure', color: '#22d3ee',
    why: 'Even counts of four: in, hold, out, hold. Used by soldiers and first responders to stay steady.',
    phases: [['in', 4], ['hold', 4], ['out', 4], ['hold', 4]], beat: 10 },
  { id: 'sigh', name: 'Cyclic sighing', goal: 'Stress relief, fast', color: '#10b981',
    why: 'A deep breath in, a short sip more, then a long slow breath out. In a Stanford study, five minutes a day lifted mood and eased anxiety.',
    phases: [['in', 2], ['top', 1], ['out', 6]], beat: 8 },
  { id: 'coherent', name: 'Coherent breathing', goal: 'Balance and calm', color: '#a78bfa',
    why: 'About five and a half breaths a minute, where breath and heart rate fall into step. Steady and easy to keep up.',
    phases: [['in', 5.5], ['out', 5.5]], beat: 6 },
  { id: 'exhale', name: 'Long exhale', goal: 'Calm anxiety', color: '#f59e0b',
    why: 'Breathing out for longer than in slows the heart and settles the nervous system.',
    phases: [['in', 4], ['out', 6]], beat: 8 },
  { id: '478', name: '4-7-8', goal: 'Wind down for sleep', color: '#818cf8',
    why: 'In for 4, hold for 7, out for 8. Short by design: start with four rounds, and stop if you feel light-headed.',
    phases: [['in', 4], ['hold', 7], ['out', 8]], rounds: [4, 8], beat: 4 },
];
const BREATH_MINUTES = [1, 3, 5];
const BREATH_WORDS = { in: 'Breathe in', top: 'Sip in', hold: 'Hold', out: 'Breathe out' };
const BREATH_SCALE = { in: 1, top: 1, out: 0.45 };      /* hold keeps the size it reached */
const BREATH_CUES = ['in', 'top', 'hold', 'out', 'done'];
const BREATH_PATTERN_KEY = 'cd.breathe.pattern', BREATH_LENGTH_KEY = 'cd.breathe.length', BREATH_CUE_KEY = 'cd.breathe.cue', BREATH_BEAT_KEY = 'cd.breathe.withBeat';
const breathUrl = (cue, voiceId) => `/audio/breath/${voiceId}/${cue}.mp3`;
const readLS = (k, ok, d) => { try { const v = localStorage.getItem(k); return ok(v) ? v : d; } catch { return d; } };
/* The session: how many rounds, and how long the whole thing lasts. */
const breathPlan = (p, lengthId) => {
  const cycle = p.phases.reduce((a, [, s]) => a + s, 0);
  const rounds = p.rounds
    ? (p.rounds.includes(Number(lengthId)) ? Number(lengthId) : p.rounds[0])
    : Math.max(1, Math.round((Number(lengthId) || 3) * 60 / cycle));
  return { cycle, rounds, total: rounds * cycle };
};
/* Where in the session `t` seconds falls. */
const breathAt = (p, plan, t) => {
  if (t >= plan.total) return { done: true, round: plan.rounds, phase: p.phases.length - 1, left: 0 };
  const round = Math.floor(t / plan.cycle);
  let r = t - round * plan.cycle, i = 0;
  while (r >= p.phases[i][1]) { r -= p.phases[i][1]; i++; }
  return { done: false, round, phase: i, left: p.phases[i][1] - r };
};
/* A soft chime: higher going in, lower going out, in between to hold. */
const ToneCue = (() => {
  let ctx = null;
  const ensure = () => {
    if (ctx && ctx.state !== 'closed') return ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    return (ctx = AC ? new AC() : null);
  };
  return {
    unlock() { ensure()?.resume().catch(() => {}); },
    play(kind) {
      const c = ensure(); if (!c) return;
      const f = { in: 528, top: 594, hold: 440, out: 352, done: 528 }[kind] || 440;
      const o = c.createOscillator(), g = c.createGain(), t = c.currentTime;
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.18, t + 0.04); g.gain.exponentialRampToValueAtTime(0.0001, t + 1.2);
      o.connect(g).connect(c.destination); o.start(t); o.stop(t + 1.3);
    },
  };
})();

function BreathePlayer({ muted }) {
  /* Each pattern suggests a beat to go under it. It can be started from
     here whatever is playing — or switched to, or stopped — and, if you
     like, it starts by itself with the breathing. Beats run on their own
     audio graph, so the beat and the spoken cues play together. */
  const beats = useBeats();
  const [withBeat, setWithBeat] = useState(() => readLS(BREATH_BEAT_KEY, v => v === '1' || v === '0', '0') === '1');
  const [patternId, setPatternId] = useState(() => readLS(BREATH_PATTERN_KEY, v => BREATH_PATTERNS.some(p => p.id === v), 'box'));
  const [lengthId, setLengthId] = useState(() => readLS(BREATH_LENGTH_KEY, v => !!v, '3'));
  const [cue, setCue] = useState(() => readLS(BREATH_CUE_KEY, v => ['voice', 'tone', 'off'].includes(v), 'voice'));
  const p = BREATH_PATTERNS.find(x => x.id === patternId) || BREATH_PATTERNS[0];
  const lengths = p.rounds ? p.rounds.map(n => ({ id: String(n), label: `${n} rounds` }))
                           : BREATH_MINUTES.map(m => ({ id: String(m), label: `${m} min` }));
  const lenId = lengths.some(l => l.id === lengthId) ? lengthId : lengths[0].id;
  const plan = breathPlan(p, lenId);

  /* elapsed = banked + (now − since) while running. */
  const [run, setRun] = useState({ running: false, since: 0, banked: 0, started: false });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!run.running) return;
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [run.running]);
  const elapsed = run.banked + (run.running ? Math.max(0, now - run.since) : 0) / 1000;
  const at = breathAt(p, plan, run.started ? elapsed : 0);
  const finished = run.started && at.done;
  const [kind] = p.phases[at.phase];

  const reset = () => setRun({ running: false, since: 0, banked: 0, started: false });
  const store = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  const choosePattern = (id) => { setPatternId(id); store(BREATH_PATTERN_KEY, id); reset(); };
  const chooseLength = (id) => { setLengthId(id); store(BREATH_LENGTH_KEY, id); reset(); };
  const chooseCue = (v) => { setCue(v); store(BREATH_CUE_KEY, v); };
  const playBeat = () => { Beats.set({ beat: p.beat }); if (!Beats.get().playing) Beats.start(); };
  const toggle = () => {
    AffirmAudio.unlock(); ToneCue.unlock();
    const t = Date.now(); setNow(t);
    if (finished || !run.started) {
      if (withBeat && !(beats.playing && beats.cfg.beat === p.beat)) playBeat();
      setRun({ running: true, since: t, banked: 0, started: true }); return;
    }
    setRun(r => r.running ? { ...r, running: false, banked: r.banked + (t - r.since) / 1000 } : { ...r, running: true, since: t });
  };
  useEffect(() => { if (finished && run.running) setRun(r => ({ ...r, running: false, banked: plan.total })); }, [finished]);

  /* A cue at every change of phase, and one to close. */
  const voiceId = readAffirmVoice();
  const sayCue = (c) => {
    if (muted || cue === 'off') return;
    if (cue === 'tone') { ToneCue.play(c); return; }
    AffirmAudio.play(breathUrl(c, voiceId), { onstart() {}, onend() {}, onfail: () => ToneCue.play(c) });
  };
  useEffect(() => {
    if (!run.running || finished) return;
    sayCue(kind);
    try { navigator.vibrate?.(kind === 'hold' ? 20 : 40); } catch {}
  }, [run.running, at.round, at.phase]);
  useEffect(() => { if (finished) sayCue('done'); }, [finished]);
  useEffect(() => { if (cue === 'voice') BREATH_CUES.forEach(c => AffirmAudio.preload(breathUrl(c, voiceId))); }, [cue, voiceId]);

  /* The circle: grows on the way in, holds, shrinks on the way out. */
  const prevScale = p.phases.slice(0, at.phase).reduce((s, [k]) => BREATH_SCALE[k] ?? s, 0.45);
  const scale = !run.started || finished ? 0.45
    : kind === 'in' && p.phases[at.phase + 1]?.[0] === 'top' ? 0.85
    : BREATH_SCALE[kind] ?? prevScale;
  const secs = p.phases[at.phase][1];
  const left = Math.max(0, Math.round(plan.total - (run.started ? Math.min(elapsed, plan.total) : 0)));

  return (
    <div data-testid="breathe" className="h-full overflow-y-auto no-scrollbar px-6 pb-10 text-center"
      style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 76px)', background: `radial-gradient(ellipse at 50% 35%, ${p.color}26, transparent 65%), #000` }}>
      <div role="radiogroup" aria-label="Breathing exercise" className="mx-auto max-w-2xl grid grid-cols-2 sm:grid-cols-3 gap-2">
        {BREATH_PATTERNS.map(x => (
          <button key={x.id} role="radio" aria-checked={x.id === p.id} onClick={() => choosePattern(x.id)}
            data-testid={`breathe-pattern-${x.id}`}
            className="btn rounded-xl px-3 py-2 text-left"
            style={{ background: x.id === p.id ? `${x.color}2e` : 'rgba(255,255,255,.07)', border: `1px solid ${x.id === p.id ? x.color : 'transparent'}` }}>
            <div className="text-[11px] font-mono tracking-wider uppercase" style={{ color: x.color }}>{x.goal}</div>
            <div className="text-[13px] font-semibold leading-tight mt-0.5">{x.name}</div>
          </button>
        ))}
      </div>
      <p className="mx-auto max-w-md mt-3 text-[12px] text-white/60 leading-snug" data-testid="breathe-why">{p.why}</p>

      <div className="relative mx-auto my-6 grid place-items-center" style={{ width: 260, height: 260 }}>
        <div aria-hidden="true" className="absolute rounded-full" style={{ inset: 0, border: `1px solid ${p.color}40` }}/>
        <div aria-hidden="true" data-testid="breathe-circle" data-scale={scale} className="absolute rounded-full"
          style={{ inset: 0, background: `radial-gradient(circle, ${p.color}aa, ${p.color}33 70%)`,
                   transform: `scale(${scale})`, transition: `transform ${run.running ? secs : 0.6}s ease-in-out` }}/>
        <div className="relative" aria-live="polite">
          {finished ? (
            <div data-testid="breathe-finished">
              <div className="text-[22px] font-semibold">Well done</div>
              <div className="text-[12px] text-white/70 mt-1">{plan.rounds} rounds</div>
            </div>
          ) : (
            <>
              <div data-testid="breathe-phase" className="text-[24px] font-semibold">{run.started ? BREATH_WORDS[kind] : 'Ready'}</div>
              <div data-testid="breathe-count" className="text-[40px] font-mono tabular-nums leading-none mt-1">
                {run.started ? Math.ceil(at.left) : p.phases.map(([, s]) => s).join('·')}
              </div>
            </>
          )}
        </div>
      </div>

      <p className="text-[11px] font-mono text-white/50 tabular-nums" data-testid="breathe-progress">
        ROUND {Math.min(at.round + 1, plan.rounds)} / {plan.rounds} · {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')} LEFT
      </p>

      <div className="mt-4 flex justify-center">
        <button onClick={toggle} data-testid="breathe-toggle"
          aria-label={finished ? 'Breathe again' : run.running ? 'Pause' : run.started ? 'Resume' : 'Start breathing'}
          className="btn rounded-full grid place-items-center" style={{ width: 76, height: 76, background: '#fff', color: '#000' }}>
          {finished ? <I.refresh className="w-8 h-8"/>
            : run.running
            ? <svg viewBox="0 0 24 24" width="30" height="30" fill="currentColor" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>
            : <svg viewBox="0 0 24 24" width="34" height="34" fill="currentColor" aria-hidden="true" style={{ marginLeft: 4 }}><path d="M7 4.5v15l13-7.5z"/></svg>}
        </button>
      </div>

      <div role="radiogroup" aria-label="Session length" className="mt-6 mx-auto w-fit flex rounded-full p-1" style={{ background: 'rgba(255,255,255,.08)' }}>
        {lengths.map(l => (
          <button key={l.id} role="radio" aria-checked={lenId === l.id} onClick={() => chooseLength(l.id)} data-testid={`breathe-length-${l.id}`}
            className="btn rounded-full px-4 py-1.5 text-[12px] font-semibold"
            style={{ background: lenId === l.id ? p.color : 'transparent', color: lenId === l.id ? '#000' : 'rgba(255,255,255,.75)' }}>
            {l.label}
          </button>
        ))}
      </div>
      <div role="radiogroup" aria-label="Cues" className="mt-3 mx-auto w-fit flex rounded-full p-1" style={{ background: 'rgba(255,255,255,.08)' }}>
        {[['voice', 'Voice'], ['tone', 'Tone'], ['off', 'Silent']].map(([id, label]) => (
          <button key={id} role="radio" aria-checked={cue === id} onClick={() => chooseCue(id)} data-testid={`breathe-cue-${id}`}
            className="btn rounded-full px-4 py-1.5 text-[12px] font-semibold"
            style={{ background: cue === id ? '#fff' : 'transparent', color: cue === id ? '#000' : 'rgba(255,255,255,.75)' }}>
            {label}
          </button>
        ))}
      </div>
      <div className="mt-5 mx-auto max-w-sm rounded-2xl p-3 text-left" data-testid="breathe-beat-panel"
        style={{ background: 'rgba(255,255,255,.06)', border: `1px solid ${p.color}40` }}>
        <div className="flex items-center gap-3">
          <I.headphones className="w-5 h-5 shrink-0" style={{ color: p.color }}/>
          <div className="flex-1 min-w-0">
            <div className="text-[11px] font-mono tracking-wider uppercase text-white/50">Suggested beat</div>
            <div className="text-[13px] font-semibold" data-testid="breathe-beat-name">{fmtHz(p.beat)} · {beatPreset(p.beat)?.name || beatBand(p.beat).name}</div>
          </div>
          {beats.playing && beats.cfg.beat === p.beat ? (
            <button onClick={() => Beats.stop()} data-testid="breathe-beat" aria-label={`Stop the ${fmtHz(p.beat)} beat`}
              className="btn shrink-0 rounded-full px-3 py-1.5 text-[12px] font-semibold" style={{ background: p.color, color: '#000' }}>
              Playing · Stop
            </button>
          ) : (
            <button onClick={playBeat} data-testid="breathe-beat"
              className="btn shrink-0 rounded-full px-3 py-1.5 text-[12px] font-semibold"
              style={{ background: `${p.color}2e`, color: p.color, border: `1px solid ${p.color}73` }}>
              {beats.playing ? `Switch from ${fmtHz(beats.cfg.beat)}` : 'Play'}
            </button>
          )}
        </div>
        <label className="mt-2.5 flex items-center gap-2 text-[12px] text-white/75 cursor-pointer">
          <input type="checkbox" checked={withBeat} data-testid="breathe-with-beat" className="accent-white"
            onChange={e => { setWithBeat(e.target.checked); store(BREATH_BEAT_KEY, e.target.checked ? '1' : '0'); }}/>
          Start it with the breathing
        </label>
        <p className="mt-1.5 text-[11px] text-white/45">Headphones on: each ear gets its own tone. The cues play over it.</p>
      </div>
    </div>
  );
}

function ShortsBeatsPanel({ duckOn, onDuck, onClose }) {
  const { playing, suspended, cfg } = useBeats();
  const band = beatBand(cfg.beat);
  const pick = (hz) => { Beats.set({ beat: hz }); if (!playing) Beats.start(); };
  return (
    <div data-testid="shorts-beats-panel" role="dialog" aria-label="Binaural beats"
      className="pointer-events-auto absolute right-3 z-50 w-[min(20rem,calc(100vw-1.5rem))] rounded-2xl p-4 text-white"
      style={{ top: 'calc(env(safe-area-inset-top, 0px) + 64px)', background: 'rgba(10,10,14,.88)', backdropFilter: 'blur(14px)', border: '1px solid rgba(255,255,255,.12)' }}>
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <I.headphones className="w-4 h-4"/> Beats
        </div>
        <button onClick={onClose} aria-label="Close beats" className="btn w-8 h-8 rounded-full grid place-items-center" style={{ background: 'rgba(255,255,255,.08)' }}>
          <I.x className="w-3.5 h-3.5"/>
        </button>
      </div>
      <p className="text-[11px] text-white/60 mb-3">Headphones on: each ear gets its own tone.</p>
      <div className="grid grid-cols-2 gap-2">
        {SHORTS_BEATS.map(p => {
          const on = playing && cfg.beat === p.hz, b = beatBand(p.hz);
          return (
            <button key={p.hz} onClick={() => pick(p.hz)} aria-pressed={on} data-testid={`shorts-beat-${p.hz}`}
              className="btn rounded-xl px-3 py-2.5 text-left"
              style={{ background: on ? `${b.color}33` : 'rgba(255,255,255,.07)', border: `1px solid ${on ? b.color : 'transparent'}` }}>
              <div className="font-mono text-xs" style={{ color: b.color }}>{fmtHz(p.hz)} · {b.name}</div>
              <div className="text-[12px] font-semibold leading-tight mt-0.5">{beatPreset(p.hz)?.name}</div>
              <div className="text-[11px] text-white/60 leading-snug mt-0.5">{p.why}</div>
            </button>
          );
        })}
      </div>
      <div className="mt-3 flex items-center gap-2">
        <button onClick={() => Beats.toggle()} data-testid="shorts-beats-toggle"
          aria-label={playing ? 'Stop beats' : 'Play beats'}
          className="btn flex-1 rounded-full px-4 py-2 text-sm font-semibold"
          style={{ background: playing ? 'rgba(255,255,255,.12)' : band.color, color: playing ? '#fff' : '#000' }}>
          {playing ? `Stop · ${fmtHz(cfg.beat)}` : `Play · ${fmtHz(cfg.beat)}`}
        </button>
        {suspended && (
          <button onClick={() => Beats.resume()} className="btn rounded-full px-3 py-2 text-xs font-semibold" style={{ background: 'rgba(255,255,255,.12)' }}>
            Resume
          </button>
        )}
      </div>
      <label className="mt-3 flex items-start gap-2.5 text-[12px] text-white/80 cursor-pointer">
        <input type="checkbox" checked={duckOn} onChange={e => onDuck(e.target.checked)} data-testid="shorts-beats-duck"
          className="mt-0.5 accent-white"/>
        <span>Lower the beat while a video or affirmation is speaking<span className="block text-white/50">It comes back up in between.</span></span>
      </label>
    </div>
  );
}

function ShortsView({ state, setState, onExit }) {
  const [shorts, setShorts] = useState(null);       // null = loading
  /* Show only what has been bookmarked, instead of the live feed. */
  const [savedOnly, setSavedOnly] = useState(false);
  const savedVideos = state?.savedVideos || [];
  const savedIds = useMemo(() => new Set(savedVideos.map(v => v.id)), [savedVideos]);

  /* Bookmark or un-bookmark. Removing leaves a tombstone so it syncs; saving
     again afterwards is newer than the tombstone, so it comes back. */
  const toggleSave = useCallback((v) => setState(s => {
    const list = s.savedVideos || [];
    return list.some(x => x.id === v.id)
      ? tomb({ ...s, savedVideos: list.filter(x => x.id !== v.id) }, v.id)
      : { ...s, savedVideos: [...list, {
          id: v.id, title: v.title, channel: v.channel,
          ...(v.long ? { long: true } : {}), modifiedAt: Date.now(),
        }] };
  }), [setState]);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(0);
  /* Sound on from the start. Starting muted and unmuting later meant
     reloading the player, and a reloaded player with sound is one the
     browser won't autoplay — it showed YouTube's play button instead. */
  const [muted, setMuted]   = useState(false);
  const [skip, setSkip]     = useState(() => new Set());
  const scroller = useRef(null);

  /* Beats: the panel, whether to duck, and whether the video on screen
     is playing right now. */
  const beats = useBeats();
  const [beatsOpen, setBeatsOpen] = useState(false);
  const [duckOn, setDuckOn] = useState(readShortsDuck);
  const [talking, setTalking] = useState(false);
  /* Videos, spoken affirmations, or guided breathing. */
  const [mode, setMode] = useState('videos');
  const switchMode = (m) => { setTalking(false); setMode(m); };
  const changeDuck = (on) => { setDuckOn(on); try { localStorage.setItem(SHORTS_DUCK_KEY, on ? '1' : '0'); } catch {} };
  useEffect(() => { Beats.duck(duckOn && talking && !muted); }, [duckOn, talking, muted]);
  /* Leaving Motivation hands the beat back at full level. */
  useEffect(() => () => Beats.duck(false), []);

  /* `fresh` asks the server to rebuild the feed rather than serve its cached
     copy. 'no-cache' either way: a browser that kept an older answer (the
     endpoint used to allow half an hour) must not keep showing it. */
  const load = useCallback(async (fresh = false) => {
    setFailed(false); setShorts(null);
    try {
      const r = await fetch(fresh ? '/api/shorts?refresh=1' : '/api/shorts', { cache: 'no-cache' });
      if (!r.ok) throw new Error(String(r.status));
      const list = (await r.json())?.shorts;
      if (!Array.isArray(list)) throw new Error('bad payload');
      setShorts(list);
    } catch { setFailed(true); setShorts([]); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const source = savedOnly
    ? [...savedVideos].sort((a, b) => (b.modifiedAt || 0) - (a.modifiedAt || 0))
    : (shorts || []);
  const feed = useMemo(() => source.filter(v => !skip.has(v.id)),
    [savedOnly, savedVideos, shorts, skip]);

  /* Which card is on screen. */
  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) setActive(Number(e.target.dataset.index));
    }, { root, threshold: 0.6 });
    root.querySelectorAll('[data-index]').forEach(el => io.observe(el));
    return () => io.disconnect();
  }, [feed.length]);

  const goTo = useCallback((i) => {
    scroller.current?.querySelector(`[data-index="${i}"]`)?.scrollIntoView({ behavior: 'smooth' });
  }, []);
  const drop = useCallback((id) => setSkip(s => new Set(s).add(id)), []);

  /* A full-screen view: the page underneath stays put, and Escape leaves. */
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onEsc = (e) => { if (e.key === 'Escape') onExit?.(); };
    window.addEventListener('keydown', onEsc);
    return () => { document.body.style.overflow = prev; window.removeEventListener('keydown', onEsc); };
  }, [onExit]);

  /* Arrow keys on a desktop, where there is no swipe. */
  useEffect(() => {
    const onKey = (e) => {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) return;
      if (mode !== 'videos') return;   // the feed's keys; affirmations and breathing have their own page
      if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); goTo(Math.min(active + 1, feed.length - 1)); }
      if (e.key === 'ArrowUp'   || e.key === 'k') { e.preventDefault(); goTo(Math.max(active - 1, 0)); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, feed.length, goTo, mode]);

  return (
    /* The whole screen, over the app's header and tabs — the player is the page. */
    <div data-testid="shorts"
      className="fixed inset-0 z-40 bg-black text-white" style={{ height: '100dvh' }}>
      <div className="pointer-events-none absolute inset-x-0 top-0 z-40 flex items-center justify-between px-3"
        style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 10px)' }}>
        <div className="pointer-events-auto flex items-center gap-2">
          <button onClick={onExit} aria-label="Back to Command Deck" title="Back (Esc)" data-testid="shorts-exit"
            className="btn w-11 h-11 rounded-full flex items-center justify-center"
            style={{ background: 'rgba(0,0,0,.5)', backdropFilter: 'blur(8px)' }}>
            <I.chev className="w-5 h-5" style={{ transform: 'rotate(90deg)' }}/>
          </button>
          {mode === 'videos' && <button onClick={() => { setSkip(new Set()); setActive(0); load(true); }} aria-label="Refresh motivation"
            title="Fetch the latest from the channels" data-testid="shorts-refresh"
            className="btn w-11 h-11 rounded-full flex items-center justify-center"
            style={{ background: 'rgba(0,0,0,.5)', backdropFilter: 'blur(8px)' }}>
            <I.refresh className="w-5 h-5"/>
          </button>}
        </div>
        <div className="pointer-events-auto flex items-center gap-2">
          {mode === 'videos' && <button onClick={() => { setSavedOnly(o => !o); setActive(0); }} aria-pressed={savedOnly}
            aria-label={savedOnly ? 'Show all videos' : 'Show saved videos'} data-testid="shorts-saved-toggle"
            className="btn h-11 min-w-11 px-3 rounded-full flex items-center justify-center gap-1.5 text-[13px] font-semibold tabular-nums"
            style={{ background: savedOnly ? '#f3d27a' : 'rgba(0,0,0,.5)', color: savedOnly ? '#000' : '#fff', backdropFilter: 'blur(8px)' }}>
            <I.bookmark filled={savedOnly} className="w-5 h-5"/>{savedVideos.length > 0 && savedVideos.length}
          </button>}
          <button onClick={() => switchMode(mode === 'affirm' ? 'videos' : 'affirm')} aria-pressed={mode === 'affirm'}
            data-testid="shorts-affirm" aria-label={mode === 'affirm' ? 'Back to videos' : 'Affirmations'} title="Affirmations"
            className="btn h-11 min-w-11 px-3 rounded-full flex items-center justify-center gap-1.5 text-[13px] font-semibold"
            style={{ background: mode === 'affirm' ? '#10b981' : 'rgba(0,0,0,.5)', color: mode === 'affirm' ? '#000' : '#fff', backdropFilter: 'blur(8px)' }}>
            <I.star className="w-5 h-5"/><span className="hidden sm:inline">Affirmations</span>
          </button>
          <button onClick={() => switchMode(mode === 'breathe' ? 'videos' : 'breathe')} aria-pressed={mode === 'breathe'}
            data-testid="shorts-breathe" aria-label={mode === 'breathe' ? 'Back to videos' : 'Breathe'} title="Breathe"
            className="btn h-11 min-w-11 px-3 rounded-full flex items-center justify-center gap-1.5 text-[13px] font-semibold"
            style={{ background: mode === 'breathe' ? '#22d3ee' : 'rgba(0,0,0,.5)', color: mode === 'breathe' ? '#000' : '#fff', backdropFilter: 'blur(8px)' }}>
            <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7" opacity=".6"/><circle cx="12" cy="12" r="10.5" opacity=".3"/>
            </svg><span className="hidden sm:inline">Breathe</span>
          </button>
          <button onClick={() => setBeatsOpen(o => !o)} aria-expanded={beatsOpen} data-testid="shorts-beats"
            aria-label={beats.playing ? `Binaural beats: ${fmtHz(beats.cfg.beat)} playing` : 'Binaural beats'}
            title="Binaural beats"
            className="btn h-11 min-w-11 px-3 rounded-full flex items-center justify-center gap-1.5 text-[12px] font-mono"
            style={{ background: beats.playing ? `${beatBand(beats.cfg.beat).color}cc` : 'rgba(0,0,0,.5)',
                     color: beats.playing ? '#000' : '#fff', backdropFilter: 'blur(8px)' }}>
            <I.headphones className="w-5 h-5"/>{beats.playing && fmtHz(beats.cfg.beat)}
          </button>
          <button onClick={() => setMuted(m => !m)} aria-label={muted ? 'Turn sound on' : 'Mute'}
            className="btn w-11 h-11 rounded-full flex items-center justify-center"
            style={{ background: 'rgba(0,0,0,.5)', backdropFilter: 'blur(8px)' }}>
            {muted ? <I.mute className="w-5 h-5"/> : <I.volume className="w-5 h-5"/>}
          </button>
        </div>
      </div>
      {beatsOpen && <ShortsBeatsPanel duckOn={duckOn} onDuck={changeDuck} onClose={() => setBeatsOpen(false)}/>}

        {mode === 'affirm' ? (
          <AffirmationsPlayer muted={muted} onSpeaking={setTalking} beatsPlaying={beats.playing}/>
        ) : mode === 'breathe' ? (
          <BreathePlayer muted={muted}/>
        ) : !savedOnly && shorts === null ? (
          <div className="h-full grid place-items-center text-sm text-white/70" data-testid="shorts-loading">Loading…</div>
        ) : !feed.length ? (
          savedOnly ? (
            <div className="h-full grid place-items-center px-8 text-center" data-testid="shorts-saved-empty">
              <div>
                <p className="text-sm text-white/80">Nothing saved yet.</p>
                <p className="text-xs text-white/60 mt-1">Tap the bookmark on any video to keep it here.</p>
                <button onClick={() => setSavedOnly(false)} className="btn mt-4 rounded-full px-5 py-2.5 text-sm font-semibold" style={{ background: 'rgba(255,255,255,.15)' }}>
                  Back to all videos
                </button>
              </div>
            </div>
          ) : (
            <div className="h-full grid place-items-center px-8 text-center" data-testid="shorts-error">
              <div>
                <p className="text-sm text-white/80">
                  {failed ? 'Couldn’t load the videos — check your connection.' : 'Nothing to show right now.'}
                </p>
                <button onClick={() => load()} className="btn mt-4 rounded-full px-5 py-2.5 text-sm font-semibold" style={{ background: 'rgba(255,255,255,.15)' }}>
                  Try again
                </button>
              </div>
            </div>
          )
        ) : (
          <div key={savedOnly ? 'saved' : 'all'} ref={scroller} className="no-scrollbar h-full overflow-y-scroll" style={{ scrollSnapType: 'y mandatory', overscrollBehavior: 'contain' }}>
            {feed.map((v, i) => (
              <section key={v.id} data-index={i} data-testid="short" data-id={v.id} aria-label={v.title}
                className="relative h-full w-full overflow-hidden" style={{ scrollSnapAlign: 'start', scrollSnapStop: 'always' }}>
                <ShortCard video={v} active={i === active} muted={muted} onUnmute={() => setMuted(false)}
                  position={`${i + 1} / ${feed.length}`}
                  saved={savedIds.has(v.id)} onToggleSave={() => toggleSave(v)}
                  hasPrev={i > 0} onPrev={() => goTo(i - 1)}
                  hasNext={i + 1 < feed.length} onNext={() => goTo(i + 1)} onSkip={drop}
                  onSpeaking={setTalking}/>
              </section>
            ))}
          </div>
        )}
    </div>
  );
}

function ShortCard({ video: v, active, muted, onUnmute, position, saved, onToggleSave, hasPrev, onPrev, hasNext, onNext, onSkip, onSpeaking }) {
  const [ended, setEnded] = useState(false);
  const [count, setCount] = useState(SHORTS_COUNTDOWN);
  /* A long video (a speaker with no Shorts of their own) plays in
     five-minute parts: start/end on the embed, the next part after the
     countdown. Its length comes from the player once it has loaded. */
  const [part, setPart]         = useState(0);
  const [duration, setDuration] = useState(null);
  /* The player's own state (YouTube's numbers: -1 not started, 1 playing,
     2 paused, 3 buffering, 5 cued). It drives the big play button: the
     embed's own is small, and when the browser refuses to autoplay it is the
     only way in. */
  const [ps, setPs]         = useState(-1);
  const [waited, setWaited] = useState(false);
  const frame = useRef(null);
  const parts   = v.long ? (duration ? Math.max(1, Math.ceil(duration / SHORTS_MAX_SECS)) : null) : 1;
  const hasMore = !!v.long && (parts == null || part + 1 < parts);
  const start   = v.long ? part * SHORTS_MAX_SECS : 0;
  const end     = v.long ? (part + 1) * SHORTS_MAX_SECS : SHORTS_MAX_SECS;
  const nextPart = () => { setPart(p => p + 1); setEnded(false); setCount(SHORTS_COUNTDOWN); };

  useEffect(() => { if (!active) { setEnded(false); setCount(SHORTS_COUNTDOWN); setPart(0); } }, [active]);

  /* A fresh player each time the card activates or moves to its next part.
     Give it a moment to start by itself before offering the button, so it
     doesn't flash up over a video that is about to play. */
  useEffect(() => {
    setPs(-1); setWaited(false);
    if (!active) return;
    const t = setTimeout(() => setWaited(true), 1500);
    return () => clearTimeout(t);
  }, [active, part]);

  const send = useCallback((func, args = []) => {
    frame.current?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args }), SHORTS_EMBED);
  }, []);

  /* This player's own events: its length, its end, and whether it can play here at all. */
  useEffect(() => {
    if (!active) return;
    const onMsg = (e) => {
      if (e.origin !== SHORTS_EMBED || e.source !== frame.current?.contentWindow || typeof e.data !== 'string') return;
      let m; try { m = JSON.parse(e.data); } catch { return; }
      const info = m.info;
      if (m.event === 'infoDelivery' && info && typeof info === 'object') {
        /* The section's promise: five minutes at most — a short that runs
           longer is dropped; a long video is played in parts instead. */
        if (info.duration > 0 && v.long) setDuration(info.duration);
        else if (info.duration > SHORTS_MAX_SECS) { onSkip(v.id); return; }
        if (typeof info.playerState === 'number') setPs(info.playerState);
        if (info.playerState === 0) setEnded(true);
      }
      if (m.event === 'onStateChange' && typeof info === 'number') setPs(info);
      if (m.event === 'onStateChange' && info === 0) setEnded(true);
      /* 100: removed or private · 101/150: the channel doesn't allow embedding. */
      if (m.event === 'onError' && (info === 100 || info === 101 || info === 150)) onSkip(v.id);
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [active, v.id, onSkip]);

  useEffect(() => { if (active) send(muted ? 'mute' : 'unMute'); }, [muted, active, send]);

  /* Tell the feed whether this video is playing, so the beat can duck
     under it. Only the card on screen speaks for the feed. */
  useEffect(() => { if (active) onSpeaking?.(ps === 1 && !ended); }, [active, ps, ended, onSpeaking]);

  /* The big button: a tap is the user gesture the browser wants for sound. */
  const showPlay = active && !ended && (ps === 2 || (waited && (ps === -1 || ps === 5)));
  const playNow = () => {
    send(muted ? 'mute' : 'unMute');
    send('playVideo');
    setPs(3);                                           // buffering — hides the button
    setTimeout(() => setPs(p => (p === 3 ? -1 : p)), 3000);   // …unless nothing started
  };

  /* Finished: count down, then on to the next part, or the next one. */
  useEffect(() => {
    if (!ended || !active) return;
    if (count <= 0) { if (hasMore) nextPart(); else if (hasNext) onNext(); return; }
    const t = setTimeout(() => setCount(c => c - 1), 1000);
    return () => clearTimeout(t);
  }, [ended, active, count, hasMore, hasNext, onNext]);

  /* end= caps playback at five minutes even before the player has said how long it is.
     The address is fixed for as long as this card is the active one: muting
     and unmuting go over postMessage, never through a changed src, because a
     changed src reloads the player. */
  const src = useMemo(() =>
    `${SHORTS_EMBED}/embed/${v.id}?enablejsapi=1&playsinline=1&autoplay=1&mute=${muted ? 1 : 0}`
    + `&rel=0&modestbranding=1&iv_load_policy=3&start=${start}&end=${end}&origin=${encodeURIComponent(location.origin)}`,
  [v.id, active, part]);
  const subscribe = () => frame.current?.contentWindow?.postMessage(JSON.stringify({ event: 'listening', id: v.id, channel: 'widget' }), SHORTS_EMBED);

  /* The stage: a portrait column for a Short (the whole width on a phone,
     centred on a wide screen), the full width for a landscape talk. */
  return (
    <div className="relative mx-auto h-full" data-testid="short-stage"
      style={{ width: v.long ? '100%' : 'min(100%, calc(100dvh * 9 / 16))' }}>
      <div className="absolute inset-0 grid place-items-center">
        {active ? (
          <iframe key={`${v.id}-${part}`} ref={frame} src={src} onLoad={subscribe} title={v.title} data-testid="short-player"
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowFullScreen
            className={v.long ? 'aspect-video w-full border-0' : 'h-full w-full border-0'}/>
        ) : (
          <img src={`https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`} alt="" loading="lazy"
            className={v.long ? 'aspect-video w-full object-cover opacity-60' : 'h-full w-full object-cover opacity-60'}/>
        )}
      </div>

      {/* The embedded player swallows swipes, so the feed is also scrollable
          from a thin strip down the left edge, and from these buttons. */}
      <div className="absolute inset-y-0 left-0 z-10 w-6" aria-hidden="true"/>
      {active && (
        <div className="absolute right-3 z-20 flex flex-col items-center gap-3"
          style={{ bottom: 'calc(env(safe-area-inset-bottom, 0px) + 7.5rem)' }}>
          <button onClick={onToggleSave} aria-pressed={saved} data-testid="short-bookmark"
            aria-label={saved ? 'Remove bookmark' : 'Bookmark this video'}
            className="btn w-12 h-12 rounded-full flex items-center justify-center mb-2"
            style={{ background: saved ? '#f3d27a' : 'rgba(0,0,0,.5)', color: saved ? '#000' : '#fff', backdropFilter: 'blur(8px)' }}>
            <I.bookmark filled={saved} className="w-6 h-6"/>
          </button>
          <button onClick={onPrev} disabled={!hasPrev} aria-label="Previous short" data-testid="short-prev"
            className="btn w-12 h-12 rounded-full flex items-center justify-center disabled:opacity-30"
            style={{ background: 'rgba(0,0,0,.5)', backdropFilter: 'blur(8px)' }}>
            <I.chev className="w-6 h-6" style={{ transform: 'rotate(180deg)' }}/>
          </button>
          <span className="text-[11px] font-mono tabular-nums text-white/80 drop-shadow" data-testid="short-position">{position}</span>
          <button onClick={onNext} disabled={!hasNext} aria-label="Next short" data-testid="short-next"
            className="btn w-12 h-12 rounded-full flex items-center justify-center disabled:opacity-30"
            style={{ background: 'rgba(0,0,0,.5)', backdropFilter: 'blur(8px)' }}>
            <I.chev className="w-6 h-6"/>
          </button>
        </div>
      )}

      {/* Large, central, and opaque enough to sit over the embed's own small
          button. The wrapper lets taps through everywhere but the button. */}
      {showPlay && (
        <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center">
          <button onClick={playNow} aria-label="Play video" data-testid="short-play"
            className="btn pointer-events-auto rounded-full grid place-items-center"
            style={{ width: 112, height: 112, background: 'rgba(255,255,255,.96)', color: '#000', boxShadow: '0 8px 40px rgba(0,0,0,.6)' }}>
            <svg viewBox="0 0 24 24" width="52" height="52" fill="currentColor" aria-hidden="true" style={{ marginLeft: 6 }}><path d="M7 4.5v15l13-7.5z"/></svg>
          </button>
        </div>
      )}

      {/* Over the bottom of the card; the middle stays free for the player's own controls. */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 pl-4 pr-20 pt-16"
        style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 20px)',
                 background: 'linear-gradient(to top, rgba(0,0,0,.9), rgba(0,0,0,.5) 55%, transparent)' }}>
        <div className="text-[12px] font-semibold" style={{ color: '#f3d27a' }}>{v.channel}</div>
        <div className="text-[15px] font-semibold leading-snug" style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{v.title}</div>
        <div className="pointer-events-auto mt-3 flex flex-wrap items-center gap-2">
          {v.long && (
            <span data-testid="short-part" className="rounded-full px-3 py-1.5 text-[12px] font-semibold tabular-nums" style={{ background: 'rgba(255,255,255,.15)' }}>
              Part {part + 1}{parts ? ` of ${parts}` : ''} · 5 min
            </span>
          )}
          {muted && active && (
            <button onClick={onUnmute} className="btn flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-semibold"
              style={{ background: '#fff', color: '#000' }}>
              <I.volume className="w-4 h-4"/> Tap for sound
            </button>
          )}
          {hasMore && (
            <button onClick={nextPart} className="btn rounded-full px-3 py-1.5 text-[12px] font-semibold" style={{ background: 'rgba(255,255,255,.15)' }}>
              Next part
            </button>
          )}
        </div>
      </div>

      {ended && active && (
        <div className="absolute inset-0 z-30 grid place-items-center px-8 text-center" style={{ background: 'rgba(0,0,0,.7)' }} data-testid="short-ended">
          <div>
            <p className="text-sm text-white/80">
              {hasMore ? `Part ${part + 2}${parts ? ` of ${parts}` : ''} in ${count}…` : hasNext ? `Next in ${count}…` : 'You’re all caught up.'}
            </p>
            <button onClick={() => { setEnded(false); setCount(SHORTS_COUNTDOWN); send('pauseVideo'); }}
              className="btn mt-4 rounded-full px-4 py-2.5 text-sm font-semibold" style={{ background: 'rgba(255,255,255,.15)' }}>
              Stay here
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function GoalsView({ state, setState }) {
  const [adding, setAdding] = useState(null);  /* { horizon, quarter } */
  const [editing, setEditing] = useState(null);
  const today = new Date();
  const yr = today.getFullYear();
  const currentQ = Math.ceil((today.getMonth() + 1) / 3);
  const [qYear, setQYear] = useState(yr);

  const goalsFor = (horizon) => (state.goals || []).filter(g => g.horizon === horizon);
  const goalsForQ  = (qKey)   => (state.goals || []).filter(g => g.horizon === 'quarter' && g.quarter === qKey);

  const quarters = [1,2,3,4].map(q => ({
    id: q, key: `${qYear}-Q${q}`, label: `Q${q}`,
    current: qYear === yr && q === currentQ,
  }));

  const saveGoal = (g) => {
    setState(s => {
      const exists = (s.goals || []).find(x => x.id === g.id);
      return { ...s, goals: exists ? s.goals.map(x => x.id === g.id ? g : x) : [...(s.goals || []), g] };
    });
    setAdding(null); setEditing(null);
  };

  const deleteGoal = (id) => {
    setState(s => tomb({ ...s, goals: (s.goals || []).filter(x => x.id !== id) }, id));
    setEditing(null);
  };

  const toggleComplete = (id) => {
    setState(s => ({ ...s, goals: (s.goals || []).map(g => g.id !== id ? g : {
      ...g,
      status: g.status === 'completed' ? 'active' : 'completed',
      completedAt: g.status !== 'completed' ? Date.now() : undefined,
      modifiedAt: Date.now(),
    }) }));
  };

  return (
    <div className="pt-6 fadeUp">
      <div className="flex items-end justify-between mb-6">
        <SectionHeading title="Goals"/>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {/* Life horizons */}
        <div className="lg:col-span-2 space-y-3">
          {HORIZONS.map(h => (
            <HorizonSection key={h.id} horizon={h} goals={goalsFor(h.id)} state={state}
              onAdd={() => setAdding({ horizon: h.id, quarter: null })}
              onEdit={setEditing} onToggle={toggleComplete}/>
          ))}
        </div>

        {/* Quarterly column */}
        <div className="space-y-3">
          <div className="flex items-center justify-between mb-1">
            <div className="text-[10px] font-mono tracking-widest text-strategy">QUARTERLY</div>
            <div className="flex items-center gap-1">
              <button onClick={()=>setQYear(y=>y-1)} className="btn w-6 h-6 rounded border border-ink-700 flex items-center justify-center text-bone-400 hover:text-bone-100 text-xs">‹</button>
              <span className="font-mono text-xs text-bone-300 w-10 text-center">{qYear}</span>
              <button onClick={()=>setQYear(y=>y+1)} className="btn w-6 h-6 rounded border border-ink-700 flex items-center justify-center text-bone-400 hover:text-bone-100 text-xs">›</button>
            </div>
          </div>
          {quarters.map(q => (
            <QuarterSection key={q.key} quarter={q} goals={goalsForQ(q.key)} state={state}
              onAdd={() => setAdding({ horizon:'quarter', quarter: q.key })}
              onEdit={setEditing} onToggle={toggleComplete}/>
          ))}
        </div>
      </div>

      {(adding || editing) && (
        <GoalModal
          goal={editing}
          defaultHorizon={adding?.horizon}
          defaultQuarter={adding?.quarter}
          habits={state.habits}
          state={state}
          onClose={() => { setAdding(null); setEditing(null); }}
          onSave={saveGoal}
          onDelete={deleteGoal}/>
      )}
    </div>
  );
}

function HorizonSection({ horizon, goals, state, onAdd, onEdit, onToggle }) {
  const active    = goals.filter(g => g.status !== 'completed');
  const completed = goals.filter(g => g.status === 'completed');
  const [showDone, setShowDone] = useState(false);

  return (
    <div className="card p-4">
      <div className="flex items-center justify-between mb-3">
        <div>
          <div className="font-display text-xl text-bone-100 leading-none">{horizon.label}</div>
          <div className="text-xs text-bone-400 mt-0.5">{horizon.sub}</div>
        </div>
        <button onClick={onAdd}
          className="btn w-7 h-7 rounded-md border border-ink-700 hover:bg-ink-800 flex items-center justify-center text-bone-400 hover:text-bone-100">
          <I.plus className="w-4 h-4"/>
        </button>
      </div>

      {goals.length === 0
        ? <div className="text-xs text-bone-400 italic py-0.5">No goals yet — what do you want to achieve?</div>
        : <div className="space-y-0.5">
            {active.map(g => <GoalCard key={g.id} goal={g} state={state} onEdit={onEdit} onToggle={onToggle}/>)}
            {completed.length > 0 && (
              <>
                <button onClick={()=>setShowDone(v=>!v)} className="text-[10px] font-mono tracking-wider text-bone-400 hover:text-bone-200 mt-2 flex items-center gap-1">
                  <I.chev className={`w-3 h-3 transition-transform ${showDone?'rotate-180':''}`}/>{completed.length} DONE
                </button>
                {showDone && completed.map(g => <GoalCard key={g.id} goal={g} state={state} onEdit={onEdit} onToggle={onToggle}/>)}
              </>
            )}
          </div>
      }
    </div>
  );
}

function QuarterSection({ quarter, goals, state, onAdd, onEdit, onToggle }) {
  const active    = goals.filter(g => g.status !== 'completed');
  const completed = goals.filter(g => g.status === 'completed');

  return (
    <div className={`card p-3 ${quarter.current ? 'border-strategy/40' : ''}`}>
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2">
          <div className="font-display text-lg text-bone-100 leading-none">{quarter.label}</div>
          {quarter.current && <span className="px-1.5 py-0.5 rounded text-[10px] font-mono tracking-wider bg-strategy/15 text-strategy border border-strategy/30">NOW</span>}
          {goals.length > 0 && <span className="font-mono text-[10px] text-bone-400">{completed.length}/{goals.length}</span>}
        </div>
        <button onClick={onAdd}
          className="btn w-6 h-6 rounded border border-ink-700 hover:bg-ink-800 flex items-center justify-center text-bone-400 hover:text-bone-100">
          <I.plus className="w-3.5 h-3.5"/>
        </button>
      </div>

      {goals.length === 0
        ? <div className="text-xs text-bone-400 italic">Nothing set for {quarter.label}.</div>
        : <div className="space-y-0.5">
            {[...active, ...completed].map(g => <GoalCard key={g.id} goal={g} state={state} onEdit={onEdit} onToggle={onToggle} compact/>)}
          </div>
      }
    </div>
  );
}

function GoalCard({ goal, state, onEdit, onToggle, compact=false }) {
  const p = goal.pillar ? pillarByIdFromState(goal.pillar, state) : null;
  const done = goal.status === 'completed';

  return (
    <div className={`flex items-start gap-2.5 ${compact ? 'py-1' : 'py-1.5 px-0.5'} group rounded`}>
      <button onClick={() => onToggle(goal.id)} className="mt-0.5 flex-shrink-0">
        <div className={`tick ${done ? 'on' : ''}`}
          style={done && p ? { background: p.color, borderColor: p.color }
               : done      ? {}
               : p         ? { borderColor: `${p.color}55` }
               :              {}}>
          {done && <I.check className="w-3 h-3" style={{color:'#0a0a0b'}}/>}
        </div>
      </button>
      <div className="flex-1 min-w-0">
        <div className={`text-sm leading-snug ${done ? 'line-through text-bone-400' : 'text-bone-100'}`}>{goal.title}</div>
        {!compact && goal.description && (
          <div className="text-xs text-bone-400 mt-0.5 line-clamp-2 leading-relaxed">{goal.description}</div>
        )}
        {!compact && (p || (goal.habitIds?.length > 0)) && (
          <div className="flex items-center gap-2 mt-1.5 flex-wrap">
            {p && <span className="px-1.5 py-0.5 rounded text-[10px] font-mono" style={{ background:`${p.color}18`, color:p.color }}>{p.name}</span>}
            {goal.habitIds?.length > 0 && (
              <span className="text-[10px] font-mono text-bone-400 flex items-center gap-1">
                <I.flame className="w-3 h-3"/>{goal.habitIds.length} habit{goal.habitIds.length===1?'':'s'}
              </span>
            )}
          </div>
        )}
        {compact && p && !done && (
          <span className="inline-block w-1.5 h-1.5 rounded-full ml-1 -mb-0.5" style={{ background: p.color }}/>
        )}
      </div>
      <button onClick={() => onEdit(goal)}
        className="opacity-0 group-hover:opacity-100 transition-opacity text-bone-400 hover:text-bone-100 flex-shrink-0 mt-0.5">
        <I.edit className="w-3.5 h-3.5"/>
      </button>
    </div>
  );
}

function GoalModal({ goal, state, defaultHorizon, defaultQuarter, habits, onClose, onSave, onDelete }) {
  const isNew = !goal;
  const [title,       setTitle]       = useState(goal?.title       || '');
  const [description, setDescription] = useState(goal?.description || '');
  const [pillar,      setPillar]      = useState(goal?.pillar      || '');
  const [horizon,     setHorizon]     = useState(goal?.horizon     || defaultHorizon || 'lifetime');
  const [quarter,     setQuarter]     = useState(goal?.quarter     || defaultQuarter || '');
  const [habitIds,    setHabitIds]    = useState(goal?.habitIds    || []);
  const [showHabits,  setShowHabits]  = useState(false);

  const today = new Date();
  const yr = today.getFullYear();
  const quarterOptions = [];
  for (let y = yr - 1; y <= yr + 2; y++) {
    for (let q = 1; q <= 4; q++) quarterOptions.push({ key:`${y}-Q${q}`, label:`${y} Q${q}` });
  }

  const toggleHabit = (id) => setHabitIds(ids => ids.includes(id) ? ids.filter(x=>x!==id) : [...ids, id]);

  const save = () => {
    if (!title.trim()) return;
    onSave({
      id: goal?.id || `g-${Date.now()}`,
      title: title.trim(),
      description: description.trim(),
      pillar: pillar || null,
      horizon,
      quarter: horizon === 'quarter' ? quarter : null,
      habitIds,
      status: goal?.status || 'active',
      created: goal?.created || Date.now(),
      completedAt: goal?.completedAt,
      modifiedAt: Date.now(),
    });
  };

  /* Group habits by pillar for the picker */
  const pillars = resolvePillars(state);
  const habitsByPillar = pillars.map(p => ({ pillar: p, items: habits.filter(h => h.pillar === p.id) })).filter(g => g.items.length);

  return (
    <Modal onClose={onClose} title={isNew ? 'New goal' : 'Edit goal'}>
      <Field label="Goal">
        <input autoFocus value={title} onChange={e=>setTitle(e.target.value)}
          onKeyDown={e=>{ if(e.key==='Enter') save(); }}
          placeholder="What do you want to achieve?"
          className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 text-sm"/>
      </Field>

      <Field label="Description">
        <textarea value={description} onChange={e=>setDescription(e.target.value)}
          placeholder="Why this matters, how you'll know you've arrived…"
          rows={2}
          className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 text-sm resize-none"/>
      </Field>

      <Field label="Horizon">
        <div className="grid grid-cols-4 gap-1.5">
          {HORIZONS.map(h => (
            <button key={h.id} onClick={()=>setHorizon(h.id)}
              className={`btn px-2 py-1.5 rounded-lg text-xs leading-tight text-center ${horizon===h.id ? 'bg-strategy text-ink-950 font-semibold' : 'border border-ink-700 text-bone-400'}`}>
              {h.label}
            </button>
          ))}
          <button onClick={()=>setHorizon('quarter')}
            className={`btn px-2 py-1.5 rounded-lg text-xs ${horizon==='quarter' ? 'bg-strategy text-ink-950 font-semibold' : 'border border-ink-700 text-bone-400'}`}>
            Quarter
          </button>
        </div>
      </Field>

      {horizon === 'quarter' && (
        <Field label="Quarter">
          <select value={quarter} onChange={e=>setQuarter(e.target.value)}
            className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 text-sm">
            <option value="">Select quarter…</option>
            {quarterOptions.map(q => <option key={q.key} value={q.key}>{q.label}</option>)}
          </select>
        </Field>
      )}

      <Field label="Pillar (optional)">
        <div className="flex gap-1.5 flex-wrap">
          <button onClick={()=>setPillar('')}
            className={`btn px-2.5 py-1.5 rounded-lg text-xs ${!pillar ? 'bg-ink-600 text-bone-100' : 'border border-ink-700 text-bone-400'}`}>
            None
          </button>
          {pillars.map(p => (
            <button key={p.id} onClick={()=>setPillar(p.id)}
              className={`btn px-2.5 py-1.5 rounded-lg text-xs ${pillar===p.id ? `glow-${p.tw}` : 'border border-ink-700'}`}
              style={pillar===p.id ? { background:`${p.color}22`, color:p.color } : { color:'#9a9788' }}>
              {p.name}
            </button>
          ))}
        </div>
      </Field>

      <Field label="Linked habits (optional)">
        <button onClick={()=>setShowHabits(v=>!v)}
          className="w-full flex items-center justify-between px-3 py-2 rounded-lg border border-ink-700 text-sm text-bone-300 hover:bg-ink-800">
          <span className="flex items-center gap-2">
            <I.flame className="w-4 h-4 text-bone-400"/>
            {habitIds.length ? `${habitIds.length} habit${habitIds.length===1?'':'s'} linked` : 'Link habits to this goal…'}
          </span>
          <I.chev className={`w-4 h-4 text-bone-400 transition-transform ${showHabits ? 'rotate-180' : ''}`}/>
        </button>
        {showHabits && (
          <div className="mt-1.5 card-soft p-2 max-h-52 overflow-y-auto scrollbar space-y-3">
            {habitsByPillar.map(g => (
              <div key={g.pillar.id}>
                <div className="text-[10px] font-mono tracking-widest mb-1" style={{ color: g.pillar.color }}>{g.pillar.name.toUpperCase()}</div>
                <div className="space-y-0.5">
                  {g.items.map(h => {
                    const linked = habitIds.includes(h.id);
                    return (
                      <button key={h.id} onClick={()=>toggleHabit(h.id)}
                        className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-md text-sm text-left hover:bg-ink-700 transition-colors">
                        <div className={`tick ${linked?'on':''}`}
                          style={linked ? { background:g.pillar.color, borderColor:g.pillar.color } : {}}>
                          {linked && <I.check className="w-3 h-3" style={{color:'#0a0a0b'}}/>}
                        </div>
                        <span className={linked ? 'text-bone-100' : 'text-bone-300'}>{h.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </Field>

      <div className="flex justify-between gap-2 pt-2">
        {!isNew && <button onClick={()=>onDelete(goal.id)} className="btn-ghost !text-combat hover:!bg-combat/10 text-sm flex items-center gap-1.5"><I.trash className="w-4 h-4"/>Delete</button>}
        <div className="flex-1"/>
        <button onClick={onClose} className="btn-ghost text-sm">Cancel</button>
        <button onClick={save} className="btn-primary !bg-bone-100 !text-ink-950 text-sm">Save</button>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------
   PRIMITIVES
------------------------------------------------------------------- */
/* Rendered into <body>, not where it was written.

   Every view's root carries `fadeUp`, and an element with a running or
   filled animation on transform makes a stacking context — so a modal
   written inside a view had its z-50 measured against its own view
   rather than against the page, which left it UNDER the sticky header
   at z-30. Nothing looked wrong: the card painted on top of the page
   body, and only the top ~130px of it, the part overlapping the header,
   quietly stopped taking clicks. A portal puts it back in the root
   stacking context where z-50 means what it says. */
function Modal({ children, onClose, title, top = false }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return ReactDOM.createPortal(
    /* data-modal: an open sheet is work in progress — the update check in the
       registration script below won't reload the app out from under it. */
    /* `top`: on a phone, open at the top of the screen rather than the
       bottom — for a sheet that brings the keyboard up, which would
       otherwise cover it. */
    <div data-modal className={`modal-scrim fixed inset-0 z-50 flex ${top ? 'scrim-top items-start' : 'items-end'} sm:items-center justify-center`} onClick={onClose}>
      <div className="glass-sheet modal-card scrollbar max-w-md w-full p-5 space-y-3 sheet" onClick={e=>e.stopPropagation()}>
        {!top && <div className="sheet-grabber sm:hidden" aria-hidden="true"/>}
        <div className="flex items-center justify-between mb-1">
          <div className="font-display text-2xl text-bone-100">{title}</div>
          <button onClick={onClose} aria-label="Close" className="icon-btn sm"><I.x className="w-4 h-4"/></button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

function Field({ label, children }) {
  return (
    <div>
      <div className="text-[10px] font-mono tracking-widest text-bone-400 mb-1.5">{label.toUpperCase()}</div>
      {children}
    </div>
  );
}

/* ------------------------------------------------------------------
   SYNC BADGE  ─ tiny dot showing D1 connection status
------------------------------------------------------------------- */
function SyncBadge({ status, onClick }) {
  const map = {
    idle:    { text:'…',         color:'#9a9788' },
    local:   { text:'LOCAL',     color:'#9a9788' },
    saving:  { text:'SAVING',    color:'#f59e0b' },
    synced:  { text:'D1',        color:'#10b981' },
    offline: { text:'OFFLINE',   color:'#ef4444' },
    unauth:  { text:'UNAUTHED',  color:'#ef4444' },
    toobig:  { text:'TOO BIG',   color:'#ef4444' },
  };
  const m = map[status] || map.idle;
  const pulse = status === 'saving';
  return (
    <button onClick={onClick} title="Configure D1 sync"
      className="btn bg-fill flex items-center gap-1.5 px-3 py-1.5 rounded-full">
      <span className={`w-1.5 h-1.5 rounded-full ${pulse ? 'animate-pulse' : ''}`} style={{ background: m.color, boxShadow: `0 0 8px ${m.color}88` }}/>
      <span className="font-mono text-[10px] tracking-widest" style={{ color: m.color }}>{m.text}</span>
    </button>
  );
}

/* ------------------------------------------------------------------
   TOKEN SETUP  ─ enter the SYNC_TOKEN env var to connect to D1
------------------------------------------------------------------- */
function TokenSetupModal({ current, onClose, onSubmit }) {
  const [token, setToken] = useState(current || '');
  const submit = () => { if (token.trim()) onSubmit(token.trim()); };
  return (
    <Modal onClose={onClose} title="Connect to Cloudflare D1">
      <div className="text-sm text-bone-300 leading-relaxed">
        Paste the value of the <code className="font-mono text-strategy bg-ink-800 px-1.5 py-0.5 rounded">SYNC_TOKEN</code> environment variable you set in your Cloudflare Pages project. Same token on every device that should sync.
      </div>
      <Field label="Sync token">
        <input autoFocus type="password" value={token} onChange={e=>setToken(e.target.value)}
          onKeyDown={e=>{ if (e.key==='Enter') submit(); }}
          placeholder="•••••••••••••••"
          className="w-full bg-ink-800 border border-ink-700 rounded-lg px-3 py-2 text-bone-100 font-mono"/>
      </Field>
      <div className="text-xs text-bone-400">
        Stored in this browser only. On first connect, if D1 is empty your local data is pushed up. Otherwise D1's data replaces what's here.
      </div>
      <div className="flex justify-end gap-2 pt-2">
        <button onClick={onClose} className="btn-ghost text-sm">Later</button>
        <button onClick={submit} className="btn-primary text-sm">Connect</button>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
ReactDOM.createRoot(document.getElementById('root')).render(<App/>);
