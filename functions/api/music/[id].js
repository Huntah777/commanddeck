/* ============================================================
   Madinah · Command Deck — /api/music/:id
   ------------------------------------------------------------
   Cloudflare Pages Function. The audio of "Your music" (Beats → Sound bed),
   so a track added on one device plays on the others. The track's details
   (name, loop points) sync in the state blob as `musicTracks`; only the
   audio lives here — far too big for D1.

   Bindings (Pages → Settings → Bindings):
     env.MUSIC        R2 bucket binding  (variable name: MUSIC)
     env.SYNC_TOKEN   secret, as for /api/state

   Endpoints:
     PUT    /api/music/<id>  → stores the request body as the track's audio
     GET    /api/music/<id>  → streams it back
     DELETE /api/music/<id>  → removes it

   Requires: Authorization: Bearer <SYNC_TOKEN>

   Served as an opaque download, never as a page: application/octet-stream,
   Content-Disposition: attachment, nosniff. This origin serves the app, so
   an upload rendered as a document would be script running as the app.
   The client fetches with its token and plays the bytes from a blob: URL,
   under the type it recorded itself.
   ============================================================ */

/* Pages Functions take request bodies up to 100 MB; a little headroom. */
export const MAX_MUSIC_BYTES = 95 * 1024 * 1024;

/* Ids are minted by the client as m-<base36 time>-<5 base36>. Re-checking
   the shape here stops this endpoint being used to reach arbitrary keys. */
const ID_RE = /^m-[a-z0-9]{4,12}-[a-z0-9]{3,8}$/;
const TYPE_RE = /^(audio|video)\/[a-z0-9.+-]{1,40}$/i;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });

/* Constant-time comparison via HMAC — see functions/api/state.js. */
const tokenOk = async (request, env) => {
  const header = request.headers.get('Authorization') || '';
  const given  = header.replace(/^Bearer\s+/i, '').trim();
  const expect = env.SYNC_TOKEN || '';
  if (!given || !expect) return false;
  const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.sign('HMAC', key, enc.encode(given)),
    crypto.subtle.sign('HMAC', key, enc.encode(expect)),
  ]);
  const ua = new Uint8Array(a), ub = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
};

export async function onRequest({ request, env, params }) {
  if (!await tokenOk(request, env)) return json({ error: 'Unauthorized' }, 401);
  /* No bucket bound: the client keeps the track on the device it was
     added on and says sync isn't set up. */
  if (!env.MUSIC) return json({ error: 'not_configured' }, 501);

  const id = Array.isArray(params.id) ? params.id.join('/') : String(params.id || '');
  if (!ID_RE.test(id)) return json({ error: 'Not found' }, 404);
  const key = `music/${id}`;

  try {
    if (request.method === 'PUT') {
      const len = Number(request.headers.get('Content-Length') || 0);
      if (len > MAX_MUSIC_BYTES) return json({ error: 'too_large' }, 413);
      const type = request.headers.get('Content-Type') || '';
      if (!TYPE_RE.test(type)) return json({ error: 'not_audio' }, 415);
      const body = await request.arrayBuffer();
      if (body.byteLength > MAX_MUSIC_BYTES) return json({ error: 'too_large' }, 413);
      if (!body.byteLength) return json({ error: 'empty' }, 400);
      await env.MUSIC.put(key, body, { httpMetadata: { contentType: 'application/octet-stream' }, customMetadata: { type } });
      return json({ ok: true, size: body.byteLength });
    }

    if (request.method === 'GET') {
      const obj = await env.MUSIC.get(key);
      if (!obj) return json({ error: 'Not found' }, 404);
      return new Response(obj.body, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(obj.size),
          'Content-Disposition': 'attachment',
          'X-Content-Type-Options': 'nosniff',
          /* Personal content behind a shared token: never a shared cache. */
          'Cache-Control': 'private, no-store',
          ...(obj.customMetadata?.type ? { 'X-Music-Type': obj.customMetadata.type } : {}),
        },
      });
    }

    if (request.method === 'DELETE') {
      await env.MUSIC.delete(key);
      return json({ ok: true });
    }

    return json({ error: 'Method not allowed' }, 405);
  } catch (err) {
    console.error('music handler error:', err);
    return json({ error: 'Internal server error' }, 500);
  }
}
