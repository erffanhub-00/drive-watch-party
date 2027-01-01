import {
  signSession, verifySession, timingSafeEqual, hashPassword,
  parseCookies, sessionCookie, randomToken, sha256Hex,
  signStreamToken, verifyStreamToken,
} from './auth.js';
import {
  extractFolderId, buildLibrary, fetchSubtitleBytes, streamUrl, upstreamDownloadUrl,
  isValidFileId, posterUrl, DriveError, streamContentType,
} from './drive.js';
import { decodeSubtitleBytes } from '../client/lib-subtitles.js';

export { AppDO } from './app-do.js';
export { RoomDO } from './room-do.js';

const DRIVE_BASE_DEFAULT = 'https://www.googleapis.com';
const LIBRARY_STALE_MS = 30 * 60_000;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders },
  });
}

function securityHeaders(response, env = {}) {
  const extraImg = env.DRIVE_POSTER_BASE ? ' ' + new URL(env.DRIVE_POSTER_BASE).origin : '';
  const headers = new Headers(response.headers);
  headers.set('x-robots-tag', 'noindex, nofollow');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'same-origin');
  if ((headers.get('content-type') || '').includes('text/html')) {
    headers.set('cache-control', 'no-cache');
  }
  headers.set('content-security-policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    + "img-src 'self' https://drive.google.com https://*.googleusercontent.com data:" + extraImg + "; "
    + "media-src 'self'; "
    + "connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'");
  return new Response(response.body, { status: response.status, headers });
}

const appStub = (env) => env.APP.get(env.APP.idFromName('app'));
const roomStub = (env, roomId) => env.ROOM.get(env.ROOM.idFromName(roomId));
const driveBase = (env) => env.DRIVE_API_BASE || DRIVE_BASE_DEFAULT;
const clientIp = (request) => request.headers.get('cf-connecting-ip') || 'local';
const isSecure = (request) => new URL(request.url).protocol === 'https:';

async function adminSession(env, request) {
  const token = parseCookies(request).wp_admin;
  const payload = await verifySession(env.ADMIN_PASSWORD, token);
  return payload?.role === 'admin' ? payload : null;
}

async function guestSession(env, request) {
  const token = parseCookies(request).wp_guest;
  const payload = await verifySession(env.ADMIN_PASSWORD, token);
  return payload?.role === 'guest' ? payload : null;
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

function publicConfig(config) {
  if (!config) return null;
  return {
    folderId: config.folderId,
    apiKeyLast4: config.apiKey ? config.apiKey.slice(-4) : '',
  };
}

async function mergedLibrary(env, { refresh = false, allowStale = false } = {}) {
  const app = appStub(env);
  const [config, cached] = await Promise.all([app.getConfig(), app.getLibrary()]);
  if (!config) return null;
  let library = cached;
  const stale = !library || Date.now() - library.fetchedAt > LIBRARY_STALE_MS;
  if (refresh || (stale && !(allowStale && library))) {
    try {
      const built = await buildLibrary(fetch, driveBase(env), config.apiKey, config.folderId);
      library = { fetchedAt: Date.now(), titles: built.titles, counts: built.counts };
      await app.setLibrary(library);
    } catch (err) {
      if (!library) throw err;
      library = { ...library, refreshError: err.code || 'drive_error' };
    }
  }
  const [choices, extracted] = await Promise.all([app.getChoices(), app.listExtracted()]);
  const titles = library.titles.map((title) => ({
    ...title,
    poster: title.posterId ? posterUrl(title.posterId, env.DRIVE_POSTER_BASE || undefined) : null,
    subtitles: [
      ...title.subtitles,
      ...extracted.filter((e) => e.titleId === title.id)
        .map((e) => ({ id: e.id, name: e.name, source: 'extracted' })),
    ],
    chosenSubtitleId: choices[title.id] || null,
  }));
  return { fetchedAt: library.fetchedAt, counts: library.counts, titles, refreshError: library.refreshError || null };
}

function findTitle(library, titleId) {
  return library?.titles.find((t) => t.id === titleId) || null;
}

// Media payload for solo/room: signed same-origin stream URLs, episode
// durations (correct clock before metadata loads), and the subtitle files
// sitting beside the film in its Drive folder (+ extracted ones).
async function buildMedia(env, title, video, defaultSubtitleId = null) {
  const episodes = await Promise.all(title.videos.map(async (v) => ({
    id: v.id, name: v.name, durationMs: v.durationMs || null,
    mime: v.mime || '', compat: v.compat || 'uncertain',
    playbackUrl: streamUrl(v.id, await signStreamToken(env.ADMIN_PASSWORD, v.id)),
  })));
  const current = episodes.find((e) => e.id === video.id);
  return {
    titleId: title.id, title: title.name,
    videoId: video.id, videoName: video.name,
    mime: video.mime || '', compat: video.compat || 'uncertain',
    durationMs: video.durationMs || null,
    playbackUrl: current.playbackUrl,
    episodes,
    subtitles: title.subtitles || [],
    defaultSubtitleId: defaultSubtitleId || title.chosenSubtitleId || null,
  };
}

// Rooms snapshot media at creation; refresh the subtitle list from the
// cached library on entry so subtitles added/extracted later still show
// for host and guests. Cache-only: no Drive call on this path.
async function withFreshSubtitles(env, media) {
  try {
    const library = await mergedLibrary(env, { allowStale: true });
    const title = findTitle(library, media.titleId);
    if (title) {
      return {
        ...media,
        subtitles: title.subtitles || [],
        defaultSubtitleId: media.defaultSubtitleId || title.chosenSubtitleId || null,
      };
    }
  } catch { /* keep snapshot */ }
  return { ...media, subtitles: media.subtitles || [] };
}

async function handleApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;
  const app = appStub(env);

  // ---- auth ----
  if (path === '/api/login' && method === 'POST') {
    const ip = clientIp(request);
    const blocked = await app.loginBlocked(ip);
    if (blocked) return json({ error: 'rate_limited', retryAfterSec: blocked }, 429);
    const { password } = await readJson(request);
    if (!env.ADMIN_PASSWORD) return json({ error: 'no_admin_password' }, 500);
    if (!timingSafeEqual(password || '', env.ADMIN_PASSWORD)) {
      const result = await app.loginAttempt(ip, false);
      return json({ error: 'wrong_password', ...result }, result.blocked ? 429 : 401);
    }
    await app.loginAttempt(ip, true);
    const token = await signSession(env.ADMIN_PASSWORD,
      { role: 'admin', exp: Date.now() + 7 * 24 * 3600_000 });
    return json({ ok: true }, 200,
      { 'set-cookie': sessionCookie('wp_admin', token, 7 * 24 * 3600, isSecure(request)) });
  }
  if (path === '/api/logout' && method === 'POST') {
    return json({ ok: true }, 200,
      { 'set-cookie': sessionCookie('wp_admin', '', 0, isSecure(request)) });
  }

  // ---- guest room entry (no admin session) ----
  if (path === '/api/room/info' && method === 'GET') {
    const token = url.searchParams.get('token') || '';
    if (!token) return json({ error: 'bad_token' }, 400);
    const roomId = await sha256Hex(token);
    const info = await roomStub(env, roomId).info();
    if (!info || info.status !== 'active') return json({ error: 'room_ended' }, 410);
    // Returning guest (refresh): valid session cookie for this room means
    // the client rejoins automatically, no name/password re-entry.
    const guest = await guestSession(env, request);
    if (guest && guest.roomId === roomId) info.session = { name: guest.name };
    return json(info);
  }
  if (path === '/api/room/join' && method === 'POST') {
    const { token, name, password } = await readJson(request);
    const cleanName = String(name || '').trim().slice(0, 40);
    if (!token || !cleanName) return json({ error: 'bad_request' }, 400);
    const roomId = await sha256Hex(token);
    const existing = await guestSession(env, request);
    const returning = existing && existing.roomId === roomId ? existing : null;
    const result = await roomStub(env, roomId).join(password, clientIp(request), !!returning);
    if (!result.ok) {
      const status = result.code === 'rate_limited' ? 429 : result.code === 'room_ended' ? 410 : 401;
      return json({ error: result.code, retryAfterSec: result.retryAfterSec }, status);
    }
    const sid = returning ? returning.sid : randomToken(12); // refresh keeps identity
    const guestToken = await signSession(env.ADMIN_PASSWORD,
      { role: 'guest', roomId, sid, name: cleanName, exp: Date.now() + 24 * 3600_000 });
    return json({ ok: true, media: await withFreshSubtitles(env, result.media), playback: result.playback }, 200,
      { 'set-cookie': sessionCookie('wp_guest', guestToken, 24 * 3600, isSecure(request)) });
  }
  if (path === '/api/room/ws' && method === 'GET') {
    const token = url.searchParams.get('token') || '';
    if (!token) return json({ error: 'bad_token' }, 400);
    const roomId = await sha256Hex(token);
    const admin = await adminSession(env, request);
    const guest = admin ? null : await guestSession(env, request);
    let role, name, sid;
    if (admin) {
      role = 'host'; sid = 'host';
      name = String(url.searchParams.get('name') || '').trim().slice(0, 40) || 'میزبان';
    }
    else if (guest && guest.roomId === roomId) { role = 'guest'; name = guest.name; sid = guest.sid; }
    else return json({ error: 'unauthorized' }, 401);
    const inner = new URL(request.url);
    inner.searchParams.set('role', role);
    inner.searchParams.set('name', name);
    inner.searchParams.set('sid', sid);
    return roomStub(env, roomId).fetch(new Request(inner, request));
  }

  // ---- subtitle content (admin, or guest fetching the host's chosen
  // subtitle for their room — guests have no subtitle choice of their own)
  if (path === '/api/subtitle' && method === 'GET') {
    const titleId = url.searchParams.get('titleId') || '';
    const subId = url.searchParams.get('subId') || '';
    const admin = await adminSession(env, request);
    if (!admin) {
      const guest = await guestSession(env, request);
      const active = await app.getActiveRoom();
      const room = guest && active && guest.roomId === active.roomId
        ? await roomStub(env, active.roomId).getRoom() : null;
      if (!room || active.titleId !== titleId
        || room.media.defaultSubtitleId !== subId) {
        return json({ error: 'unauthorized' }, 401);
      }
    }
    const extracted = await app.getExtracted(subId);
    if (extracted && extracted.titleId === titleId) {
      return new Response(extracted.text, {
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'private, max-age=3600' },
      });
    }
    const config = await app.getConfig();
    if (!config) return json({ error: 'not_setup' }, 409);
    // Only subtitle files listed beside this title may be fetched — never
    // an arbitrary Drive file id through the host's API key.
    const library = await mergedLibrary(env, { allowStale: true });
    const title = findTitle(library, titleId);
    if (!title || !(title.subtitles || []).some((sub) => sub.id === subId)) {
      return json({ error: 'not_found' }, 404);
    }
    try {
      const bytes = await fetchSubtitleBytes(fetch, driveBase(env), config.apiKey, subId);
      return new Response(decodeSubtitleBytes(bytes), {
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'private, max-age=3600' },
      });
    } catch (err) {
      return json({ error: err.code || 'drive_error' }, 502);
    }
  }

  // ---- host-uploaded subtitle for the room (shown to everyone) ----
  if (path === '/api/room/subtitle-content' && method === 'GET') {
    const admin = await adminSession(env, request);
    const guest = admin ? null : await guestSession(env, request);
    const active = await app.getActiveRoom();
    if (!active || (!admin && (!guest || guest.roomId !== active.roomId))) {
      return json({ error: 'unauthorized' }, 401);
    }
    const sub = await roomStub(env, active.roomId).getCustomSubtitle();
    if (!sub) return json({ error: 'not_found' }, 404);
    return json(sub, 200, { 'cache-control': 'private, max-age=3600' });
  }

  // ---- video stream (host: any library file; guest: current room film only) ----
  // Same-origin proxy because Drive sends CORP: same-site, which blocks
  // direct <video> embedding. Range is forwarded and the body streamed
  // through untouched; nothing is buffered or cached here.
  if (path.startsWith('/api/stream/') && (method === 'GET' || method === 'HEAD')) {
    const fileId = decodeURIComponent(path.slice('/api/stream/'.length));
    if (!isValidFileId(fileId)) return json({ error: 'bad_file_id' }, 400);
    // Signed-token fast path: no Durable Object round-trips per Range.
    const tokenOk = await verifyStreamToken(
      env.ADMIN_PASSWORD, url.searchParams.get('t') || '', fileId);
    const admin = tokenOk ? null : await adminSession(env, request);
    if (tokenOk) {
      // authorized for this file only
    } else if (admin) {
      const library = await app.getLibrary();
      const inLibrary = library?.titles.some((t) => t.videos.some((v) => v.id === fileId));
      if (!inLibrary) return json({ error: 'forbidden' }, 403);
    } else {
      const guest = await guestSession(env, request);
      const active = guest ? await app.getActiveRoom() : null;
      if (!guest || !active || guest.roomId !== active.roomId) {
        return json({ error: 'unauthorized' }, 401);
      }
      const room = await roomStub(env, active.roomId).getRoom();
      const allowed = room?.status === 'active'
        && (room.media.videoId === fileId
          || (room.media.episodes || []).some((e) => e.id === fileId));
      if (!allowed) return json({ error: 'forbidden' }, 403);
    }
    const upstreamHeaders = {};
    const range = request.headers.get('range');
    if (range) upstreamHeaders.range = range;
    const ifRange = request.headers.get('if-range');
    if (ifRange) upstreamHeaders['if-range'] = ifRange;
    let upstream;
    try {
      upstream = await fetch(upstreamDownloadUrl(fileId, env.DRIVE_PLAYBACK_BASE || undefined),
        { method, headers: upstreamHeaders });
    } catch {
      return json({ error: 'drive_error' }, 502);
    }
    const contentType = upstream.headers.get('content-type') || '';
    if (upstream.status === 416) {
      const headers = { 'accept-ranges': 'bytes', 'cache-control': 'private, no-store' };
      const cr = upstream.headers.get('content-range');
      if (cr) headers['content-range'] = cr;
      return new Response(null, { status: 416, headers });
    }
    // A non-video body means Drive served a warning/sign-in page, not the film.
    if (!upstream.ok || contentType.startsWith('text/html')) {
      return json({ error: 'drive_error' }, 502);
    }
    const headers = {
      'content-type': streamContentType(contentType,
        upstream.headers.get('content-disposition') || ''),
      'accept-ranges': 'bytes',
      // Browser-private cache only (never shared/CDN): seeking back to an
      // already-seen part reuses it instead of re-streaming from Drive.
      'cache-control': 'private, max-age=3600',
    };
    for (const name of ['content-length', 'content-range', 'etag', 'last-modified']) {
      const value = upstream.headers.get(name);
      if (value) headers[name] = value;
    }
    // Upstream CORP/COEP/sandbox headers are deliberately not copied.
    return new Response(method === 'HEAD' ? null : upstream.body,
      { status: upstream.status, headers });
  }

  // ---- everything below needs admin ----
  const admin = await adminSession(env, request);
  if (!admin) return json({ error: 'unauthorized' }, 401);

  if (path === '/api/state' && method === 'GET') {
    const [config, draft, activeRoom] = await Promise.all([
      app.getConfig(), app.getDraft(), app.getActiveRoom()]);
    return json({
      setup: !!config,
      config: publicConfig(config),
      draft: draft ? { step: draft.step, folderLink: draft.folderLink || '' } : null,
      activeRoom: activeRoom
        ? { token: activeRoom.token, titleId: activeRoom.titleId, videoId: activeRoom.videoId, title: activeRoom.title }
        : null,
    });
  }

  if (path === '/api/setup/draft' && method === 'POST') {
    const { step, folderLink } = await readJson(request);
    await app.setDraft({ step: Math.min(4, Math.max(1, step | 0)), folderLink: String(folderLink || '').slice(0, 500) });
    return json({ ok: true });
  }

  if ((path === '/api/setup/test' || path === '/api/setup/finish' || path === '/api/settings/connection')
    && method === 'POST') {
    const body = await readJson(request);
    const existing = await app.getConfig();
    const folderId = extractFolderId(body.folderLink || '');
    const apiKey = (body.apiKey || '').trim() || existing?.apiKey || '';
    if (!folderId) return json({ error: 'bad_folder_link', step: 1 }, 400);
    if (!apiKey) return json({ error: 'api_key_missing', step: 2 }, 400);
    let built;
    try {
      built = await buildLibrary(fetch, driveBase(env), apiKey, folderId);
    } catch (err) {
      const code = err instanceof DriveError ? err.code : 'drive_error';
      const step = code === 'api_key_invalid' || code === 'drive_api_disabled' ? 2 : 1;
      return json({ error: code, step }, 400);
    }
    if (path === '/api/setup/test') return json({ ok: true, counts: built.counts });
    await app.setConfig({ folderId, apiKey });
    await app.setLibrary({ fetchedAt: Date.now(), titles: built.titles, counts: built.counts });
    await app.setDraft(null);
    return json({ ok: true, counts: built.counts });
  }

  if (path === '/api/reset' && method === 'POST') {
    const { password } = await readJson(request);
    if (!timingSafeEqual(password || '', env.ADMIN_PASSWORD)) return json({ error: 'wrong_password' }, 401);
    const active = await app.getActiveRoom();
    if (active) await roomStub(env, active.roomId).close().catch(() => {});
    await app.resetAll();
    return json({ ok: true });
  }

  if (path === '/api/library' && method === 'GET') {
    try {
      const library = await mergedLibrary(env, { refresh: url.searchParams.get('refresh') === '1' });
      if (!library) return json({ error: 'not_setup' }, 409);
      return json(library, 200, { 'cache-control': 'private, max-age=20' });
    } catch (err) {
      return json({ error: err.code || 'drive_error' }, 502);
    }
  }

  if (path === '/api/choice' && method === 'POST') {
    const { titleId, subtitleId } = await readJson(request);
    if (!titleId) return json({ error: 'bad_request' }, 400);
    await app.setChoice(titleId, subtitleId || null);
    return json({ ok: true });
  }

  if (path === '/api/solo' && method === 'POST') {
    const { titleId, videoId } = await readJson(request);
    const library = await mergedLibrary(env);
    const title = findTitle(library, titleId);
    const video = title?.videos.find((v) => v.id === videoId);
    if (!title || !video) return json({ error: 'not_found' }, 404);
    const media = await buildMedia(env, title, video);
    return json({ ...media, chosenSubtitleId: title.chosenSubtitleId });
  }

  if (path === '/api/room/create' && method === 'POST') {
    const { titleId, videoId, subtitleId, password } = await readJson(request);
    const library = await mergedLibrary(env);
    const title = findTitle(library, titleId);
    const video = title?.videos.find((v) => v.id === videoId);
    if (!title || !video) return json({ error: 'not_found' }, 404);
    const previous = await app.getActiveRoom();
    // Same film again (host refreshed / re-entered / re-clicked): the
    // invite link must NOT change. Reuse the live room as-is; only an
    // explicit close/rotate or a different film makes a new link.
    if (previous && previous.titleId === titleId) {
      const room = await roomStub(env, previous.roomId).getRoom();
      if (room && room.status === 'active') {
        if (password) {
          await roomStub(env, previous.roomId)
            .updateSettings({ passwordHash: await hashPassword(String(password)) });
        }
        const media = await withFreshSubtitles(env, room.media);
        return json({ ok: true, token: previous.token, media, reused: true });
      }
    }
    if (previous) await roomStub(env, previous.roomId).close().catch(() => {});
    const token = randomToken(32);
    const roomId = await sha256Hex(token);
    const media = await buildMedia(env, title, video, subtitleId || null);
    await roomStub(env, roomId).init({
      status: 'active',
      media,
      playback: { state: 'paused', position: 0, effectiveAt: Date.now(), rate: 1, version: 1 },
      passwordHash: password ? await hashPassword(String(password)) : null,
      createdAt: Date.now(),
    });
    await app.setActiveRoom({ token, roomId, titleId, videoId, title: title.name });
    return json({ ok: true, token, media });
  }

  if (path === '/api/room/host-media' && method === 'GET') {
    const active = await app.getActiveRoom();
    if (!active) return json({ error: 'no_room' }, 409);
    const room = await roomStub(env, active.roomId).getRoom();
    if (!room || room.status !== 'active') return json({ error: 'room_ended' }, 410);
    return json({
      token: active.token, media: await withFreshSubtitles(env, room.media),
      passwordRequired: !!room.passwordHash,
      guests: await roomStub(env, active.roomId).guestCount(),
    });
  }

  if (path === '/api/room/subtitle-upload' && method === 'POST') {
    const active = await app.getActiveRoom();
    if (!active) return json({ error: 'no_room' }, 409);
    const { name, format, text } = await readJson(request);
    if (!text || text.length > 2_000_000) return json({ error: 'bad_request' }, 400);
    await roomStub(env, active.roomId).setCustomSubtitle({
      name: String(name || 'subtitle.srt').slice(0, 120),
      format: String(format || 'srt').slice(0, 10),
      text,
    });
    return json({ ok: true });
  }

  if (path === '/api/room/settings' && method === 'POST') {
    const active = await app.getActiveRoom();
    if (!active) return json({ error: 'no_room' }, 409);
    const { password } = await readJson(request);
    const update = {};
    if (password !== undefined) update.passwordHash = password ? await hashPassword(String(password)) : null;
    const result = await roomStub(env, active.roomId).updateSettings(update);
    return json({ ok: true, ...result });
  }

  if (path === '/api/room/close' && method === 'POST') {
    const active = await app.getActiveRoom();
    if (active) await roomStub(env, active.roomId).close().catch(() => {});
    await app.setActiveRoom(null);
    return json({ ok: true });
  }

  if (path === '/api/room/rotate' && method === 'POST') {
    const active = await app.getActiveRoom();
    if (!active) return json({ error: 'no_room' }, 409);
    const oldStub = roomStub(env, active.roomId);
    const [oldRoom, oldChat] = await Promise.all([oldStub.getRoom(), oldStub.getChat()]);
    if (!oldRoom) return json({ error: 'no_room' }, 409);
    await oldStub.close().catch(() => {});
    const token = randomToken(32);
    const roomId = await sha256Hex(token);
    await roomStub(env, roomId).init({ ...oldRoom, status: 'active' }, oldChat);
    await app.setActiveRoom({ ...active, token, roomId });
    return json({ ok: true, token });
  }

  if (path === '/api/extracted' && method === 'POST') {
    const { titleId, name, format, text } = await readJson(request);
    if (!titleId || !text || text.length > 2_000_000) return json({ error: 'bad_request' }, 400);
    const id = 'ext:' + randomToken(9);
    await app.putExtracted({
      id, titleId, name: String(name || 'Extracted subtitle').slice(0, 120),
      format: String(format || 'srt').slice(0, 10), text, createdAt: Date.now(),
    });
    return json({ ok: true, id });
  }
  if (path === '/api/extracted' && method === 'DELETE') {
    await app.deleteExtracted(url.searchParams.get('id') || '');
    return json({ ok: true });
  }

  return json({ error: 'not_found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/api/')) {
        const response = await handleApi(request, env, url);
        if (response.status === 101) return response; // WebSocket upgrade
        return securityHeaders(response, env);
      }
      if (url.pathname === '/robots.txt') {
        return securityHeaders(new Response('User-agent: *\nDisallow: /\n',
          { headers: { 'content-type': 'text/plain' } }));
      }
      if (url.pathname === '/' || url.pathname.startsWith('/r/')) {
        const index = await env.ASSETS.fetch(new Request(new URL('/index.html', url), request));
        return securityHeaders(index, env);
      }
      return securityHeaders(await env.ASSETS.fetch(request), env);
    } catch (err) {
      return securityHeaders(json({ error: 'server_error', detail: String(err?.message || err) }, 500));
    }
  },
};
