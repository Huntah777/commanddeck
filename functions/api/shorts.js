/* ============================================================
   Madinah · Command Deck — /api/shorts
   ------------------------------------------------------------
   GET /api/shorts → the latest short motivational videos, newest first.

   Same approach as For The Ummah's short lectures (fortheummah/shared/
   lectures.ts): YouTube's public per-channel feeds, no API key, videos
   embedded rather than re-hosted, so the channels keep the views. The difference is the length. This reads each channel's
   SHORTS-ONLY uploads playlist (the channel id with UC → UUSH), so every
   entry is a YouTube Short — three minutes at most — and the page skips
   anything the player reports as longer than MAX_SECONDS anyway.

   Public data, no credentials, so no SYNC_TOKEN. Cached at the edge for
   30 minutes so YouTube's feeds are fetched rarely.
   ============================================================ */

/* Motivational channels. Channel ids, not handles: a handle can point at a
   look-alike channel, and impersonation channels are everywhere in this
   genre. Each id was resolved from the channel's own page and checked to
   have Shorts. Add or remove channels here.

   `titleMatch` keeps only matching videos from a shared channel; `exclude`
   drops matching ones — for a church channel's service notices, which are
   not motivation.

   `full` is for a speaker whose own channel posts no Shorts: its ordinary
   uploads are used instead, flagged `long`, and the page plays each one in
   five-minute parts (as For The Ummah's short lectures do).

   No David Goggins: he has no YouTube channel of his own, and the ones
   using his name are reposts with a few thousand subscribers. His speeches
   turn up on the compilation channels below (Motiversity in particular). */
export const CHANNELS = [
  { id: 'UCAPByrKU5-R1emswVlyH_-g', name: 'Motiversity' },
  { id: 'UCIrn3pSjhCLp8xA7JXxi6Bw', name: 'Mulligan Brothers' },
  { id: 'UCgkKA7xEOoBQNpC5TJxPLiw', name: 'Ben Lionel Scott' },
  { id: 'UCbV60AGIHKz2xIGvbk0LLvg', name: 'Jay Shetty' },
  { id: 'UCHCi9A9-ibkH3-fOw4GhZUg', name: 'Les Brown' },
  /* Mindset and positive thinking. These three ids were taken from the
     channel trackers (Social Counts, vidIQ), whose subscriber counts match
     the official channels, not from YouTube itself — if one turns out to
     be wrong or to have no Shorts, it simply contributes nothing. */
  { id: 'UCJLMboBYME_CLEfwsduI0wQ', name: 'Tony Robbins' },
  { id: 'UC1d28mrBqCQliL_N48tZZiw', name: 'Eric Thomas' },
  { id: 'UCvxWyn4rfcI2H9APhfUIB1Q', name: 'Joel Osteen' },
  /* T.D. Jakes' church. His own talk-show channel posts no Shorts. */
  { id: 'UCjQbTcszB-gRhDByY9WhySw', name: 'T.D. Jakes · The Potter’s House',
    exclude: /\b(join us|bible study|symposium|livestream|live stream|service times?|register|tickets?|conference)\b/i },
  /* His official channel mixes the motivation with Family Feud and kids
     clips; its motivational Shorts are tagged as such. */
  { id: 'UCNnnebGhmIJ8MQ4X1HwphRw', name: 'Steve Harvey', titleMatch: /motivation/i },
  /* Jim Rohn's own channel posts no Shorts, so his full talks are used and
     played in five-minute parts. The look-alike "Official Page" and tribute
     channels are reposts — not used. */
  { id: 'UCYTU8Egqn5826b0Pshx7ZeQ', name: 'Jim Rohn', full: true },
];

/* Five minutes. Shorts are capped well under this; it is the promise the
   section makes, enforced again by the page once a video reports its length. */
export const MAX_SECONDS = 300;

const TTL = 1800;

/* A channel's uploads playlist is UU + the channel id without its UC; the
   Shorts-only one is UUSH. */
export const shortsPlaylist = (channelId) => `UUSH${channelId.slice(2)}`;

/* What to read for a channel: its Shorts, or — for a `full` one — all its uploads (UU). */
export const feedPlaylist = (ch) => ch.full ? `UU${ch.id.slice(2)}` : shortsPlaylist(ch.id);

const decode = (s) => s
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&');

/* One feed → [{ id, title, channel, published, long? }]. Anything that is not
   a /shorts/ link is dropped: if YouTube ever answers the Shorts playlist with
   ordinary uploads, a forty-minute talk must not slip into a five-minute feed.
   A `full` channel is the one deliberate exception — its ordinary uploads are
   kept and marked `long`, so the page plays them in five-minute parts. */
export function parseFeed(xml, ch) {
  const out = [];
  for (const m of String(xml).matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1];
    const id        = /<yt:videoId>([^<]+)<\/yt:videoId>/.exec(e)?.[1];
    const title     = /<title>([^<]*)<\/title>/.exec(e)?.[1];
    const published = /<published>([^<]+)<\/published>/.exec(e)?.[1] || '';
    const link      = /<link rel="alternate" href="([^"]+)"/.exec(e)?.[1] || '';
    if (!id || !/^[\w-]{11}$/.test(id) || !title) continue;
    const isShort = link.includes('/shorts/');
    if (!isShort && !ch.full) continue;
    if (ch.titleMatch && !ch.titleMatch.test(decode(title))) continue;
    if (ch.exclude && ch.exclude.test(decode(title))) continue;
    out.push({ id, title: decode(title), channel: ch.name, published, ...(isShort ? {} : { long: true }) });
  }
  return out;
}

/* Newest first, a round at a time across channels, so one prolific channel
   can't fill the whole feed. */
export function interleave(lists) {
  const sorted = lists.map(l => [...l].sort((a, b) => b.published.localeCompare(a.published)));
  const out = [], seen = new Set();
  for (let i = 0; sorted.some(l => i < l.length); i++) {
    const round = sorted.map(l => l[i]).filter(Boolean).sort((a, b) => b.published.localeCompare(a.published));
    for (const v of round) if (!seen.has(v.id)) { seen.add(v.id); out.push(v); }
  }
  return out;
}

/* One channel failing (renamed, rate-limited, gone) costs that channel, not the feed. */
export async function fetchShorts(fetchFn = fetch) {
  const lists = await Promise.all(CHANNELS.map(async (ch) => {
    try {
      const r = await fetchFn(`https://www.youtube.com/feeds/videos.xml?playlist_id=${feedPlaylist(ch)}`);
      return r.ok ? parseFeed(await r.text(), ch) : [];
    } catch { return []; }
  }));
  return interleave(lists);
}

/* The edge cache outlives deploys. Keyed on the channel list itself, so
   changing CHANNELS takes effect on the very next request instead of
   serving the old line-up for up to half an hour. */
export const cacheKey = (origin) =>
  `${origin}/api/shorts?channels=${CHANNELS.map(c => c.id).join(',')}`;

export async function onRequestGet({ request, waitUntil }) {
  const cache = caches.default;
  const url = new URL(request.url);
  const key = new Request(cacheKey(url.origin));
  /* ?refresh=1 skips the cached copy and rebuilds it — for "I changed the
     channels, show me now". */
  if (!url.searchParams.has('refresh')) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }

  const shorts = await fetchShorts();
  const res = new Response(JSON.stringify({ shorts, maxSeconds: MAX_SECONDS, fetchedAt: Date.now() }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      /* s-maxage is the edge's half hour; max-age=0 keeps the browser from
         holding its own copy on top, which no deploy could ever reach. */
      'Cache-Control': `public, max-age=0, s-maxage=${TTL}`,
      'X-Content-Type-Options': 'nosniff',
    },
  });
  /* An empty result is an outage, not an answer worth keeping for half an hour. */
  if (shorts.length) waitUntil(cache.put(key, res.clone()));
  return res;
}
