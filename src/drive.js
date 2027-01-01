// Google Drive access: folder listing + playback streaming helpers.
// The API key is only ever used server-side here.

export function extractFolderId(input) {
  if (!input || typeof input !== 'string') return null;
  const s = input.trim();
  const fromUrl = s.match(/\/folders\/([A-Za-z0-9_-]{10,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  if (fromUrl) return fromUrl[1];
  if (/^[A-Za-z0-9_-]{10,}$/.test(s)) return s;
  return null;
}

// Playback goes through the Worker same-origin: Drive's download endpoint
// sends Cross-Origin-Resource-Policy: same-site, so browsers refuse to embed
// it as <video> from another origin (verified on a real file, 2026-12-31).
// The browser only ever sees this stream path; the upstream URL stays here.
export function streamUrl(fileId, token = '') {
  return `/api/stream/${encodeURIComponent(fileId)}`
    + (token ? `?t=${encodeURIComponent(token)}` : '');
}

export function upstreamDownloadUrl(fileId, base = 'https://drive.usercontent.google.com') {
  return `${base}/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;
}

export function isValidFileId(fileId) {
  return typeof fileId === 'string' && /^[A-Za-z0-9_-]{3,200}$/.test(fileId);
}

// Rewrite a media object's playback URLs to same-origin stream paths.
// Also fixes rooms created before streaming existed (legacy direct URLs
// persisted in the room DO).
export function normalizeMedia(media, tokenFor = null) {
  if (!media) return media;
  const url = (id) => streamUrl(id, tokenFor ? tokenFor(id) : '');
  return {
    ...media,
    compat: media.compat || compatibility(media.videoName || '', media.mime || ''),
    playbackUrl: url(media.videoId),
    episodes: (media.episodes || []).map((e) => ({
      ...e, compat: e.compat || compatibility(e.name || '', e.mime || ''),
      playbackUrl: url(e.id),
    })),
    subtitles: Array.isArray(media.subtitles) ? media.subtitles : [],
  };
}

export function posterUrl(fileId, base = 'https://drive.google.com') {
  return `${base}/thumbnail?id=${encodeURIComponent(fileId)}&sz=w320`;
}

const VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|avi)$/i;
const SUB_EXT = /\.(srt|vtt|ass|ssa)$/i;
const IMG_EXT = /\.(jpe?g|png|webp)$/i;

export function compatibility(name, mime = '') {
  const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
  if (ext === 'mp4' || ext === 'm4v' || mime === 'video/mp4') return 'likely';
  if (ext === 'webm') return 'likely';
  // MKV (Matroska): Chrome/Edge/Android play H.264+AAC MKV, Safari/iPhone
  // cannot play the container at all, whatever the codecs inside.
  if (ext === 'mkv' || mime === 'video/x-matroska') return 'mkv';
  if (ext === 'avi') return 'unsupported'; // no browser plays AVI
  return 'uncertain'; // mov etc: codec-dependent in browsers
}

const EXT_CONTENT_TYPE = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm',
  mkv: 'video/x-matroska', mov: 'video/quicktime', avi: 'video/x-msvideo',
};

// Drive's download endpoint serves films as application/octet-stream
// (verified on a real MKV, 2027-01-01); passing that through makes some
// browsers refuse the <video>. Derive the real type from the upstream
// Content-Disposition filename instead.
export function streamContentType(upstreamType = '', disposition = '') {
  const type = String(upstreamType).split(';')[0].trim().toLowerCase();
  if (type.startsWith('video/')) return type;
  const name = String(disposition).match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i)?.[1] || '';
  const ext = (decodeURIComponent(name).match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
  return EXT_CONTENT_TYPE[ext] || 'video/mp4';
}

export class DriveError extends Error {
  constructor(code, detail = '') {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

function mapDriveError(status, body) {
  const reason = body?.error?.errors?.[0]?.reason || '';
  const message = body?.error?.message || '';
  if (status === 400 && /api key/i.test(message)) return new DriveError('api_key_invalid', message);
  if (status === 403 && (reason === 'accessNotConfigured' || /has not been used|disabled/i.test(message)))
    return new DriveError('drive_api_disabled', message);
  if (status === 403) return new DriveError('folder_private', message);
  if (status === 404) return new DriveError('folder_not_found', message);
  if (status === 401) return new DriveError('api_key_invalid', message);
  return new DriveError('drive_error', message || `HTTP ${status}`);
}

const FIELDS = 'nextPageToken,files(id,name,mimeType,size,createdTime,videoMediaMetadata(durationMillis,width,height))';

export async function listChildren(fetchFn, base, apiKey, folderId) {
  const files = [];
  let pageToken = '';
  do {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    const url = `${base}/drive/v3/files?q=${q}&fields=${encodeURIComponent(FIELDS)}&pageSize=1000&key=${encodeURIComponent(apiKey)}`
      + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const res = await fetchFn(url);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw mapDriveError(res.status, body);
    files.push(...(body.files || []));
    pageToken = body.nextPageToken || '';
  } while (pageToken);
  return files;
}

function toVideo(f) {
  return {
    id: f.id,
    name: f.name,
    size: f.size ? Number(f.size) : null,
    mime: f.mimeType || '',
    durationMs: f.videoMediaMetadata?.durationMillis ? Number(f.videoMediaMetadata.durationMillis) : null,
    width: f.videoMediaMetadata?.width || null,
    height: f.videoMediaMetadata?.height || null,
    compat: compatibility(f.name, f.mimeType),
  };
}

const isVideo = (f) => f.mimeType?.startsWith('video/') || VIDEO_EXT.test(f.name);
const isSub = (f) => SUB_EXT.test(f.name);
const isImg = (f) => f.mimeType?.startsWith('image/') || IMG_EXT.test(f.name);
const isFolder = (f) => f.mimeType === 'application/vnd.google-apps.folder';
const sortSubs = (files) => files
  .map((f) => ({ id: f.id, name: f.name, source: 'drive' }))
  .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

// Build the library: root -> one subfolder per title.
// Loose videos in the root are kept as their own titles so nothing is lost.
export async function buildLibrary(fetchFn, base, apiKey, rootId) {
  const root = await listChildren(fetchFn, base, apiKey, rootId);
  const folders = root.filter(isFolder);
  const rootVideos = root.filter(isVideo);
  const rootSubs = sortSubs(root.filter(isSub));

  const titles = [];
  // Read subfolders in small parallel batches (refresh-only, then cached).
  for (let i = 0; i < folders.length; i += 8) {
    const batch = folders.slice(i, i + 8);
    const results = await Promise.all(batch.map(async (folder) => {
      const children = await listChildren(fetchFn, base, apiKey, folder.id);
      const videos = children.filter(isVideo).map(toVideo)
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      if (!videos.length) return null;
      const poster = children.find(isImg);
      return {
        id: folder.id,
        name: folder.name,
        posterId: poster?.id || null,
        videos,
        subtitles: sortSubs(children.filter(isSub)),
      };
    }));
    titles.push(...results.filter(Boolean));
  }

  for (const v of rootVideos) {
    titles.push({
      id: 'root:' + v.id,
      name: v.name.replace(/\.[a-z0-9]+$/i, ''),
      posterId: null,
      videos: [toVideo(v)],
      subtitles: rootSubs,
      loose: true,
    });
  }

  titles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const counts = {
    titles: titles.length,
    videos: titles.reduce((n, t) => n + t.videos.length, 0),
    subtitles: titles.reduce((n, t) => n + t.subtitles.length, 0),
  };
  return { titles, counts };
}

export async function fetchSubtitleBytes(fetchFn, base, apiKey, fileId) {
  const url = `${base}/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${encodeURIComponent(apiKey)}`;
  const res = await fetchFn(url);
  if (!res.ok) throw mapDriveError(res.status, await res.json().catch(() => ({})));
  return new Uint8Array(await res.arrayBuffer());
}
