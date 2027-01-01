// Mock Google Drive API + direct-download server for local tests.
// Serves a realistic library and the real sample files with Range support.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const TEST_API_KEY = 'TESTKEY-1234567890';
export const ROOT_ID = 'ROOTFOLDER123456';
export const PRIVATE_ID = 'PRIVATEFOLDER123';

const FOLDER = 'application/vnd.google-apps.folder';
const TREE = {
  [ROOT_ID]: [
    { id: 'folder-dune', name: 'Dune (2021)', mimeType: FOLDER },
    { id: 'folder-series', name: 'Test Series', mimeType: FOLDER },
    { id: 'folder-xss', name: '<img src=x onerror=alert(1)>', mimeType: FOLDER },
    { id: 'folder-mkv', name: 'MKV Film', mimeType: FOLDER },
    { id: 'folder-hevc', name: 'HEVC Film', mimeType: FOLDER },
    { id: 'vid-loose', name: 'Loose Film.mp4', mimeType: 'video/mp4', size: '1590801' },
    { id: 'sub-root', name: 'root-fa.srt', mimeType: 'text/plain' },
  ],
  'folder-dune': [
    { id: 'vid-dune', name: 'Dune.2021.1080p.WEB-DL.mp4', mimeType: 'video/mp4', size: '1590801',
      videoMediaMetadata: { durationMillis: '30000', width: 640, height: 360 } },
    { id: 'sub-dune-fa', name: 'Persian.srt', mimeType: 'text/plain' },
    { id: 'sub-dune-en', name: 'English.srt', mimeType: 'text/plain' },
    { id: 'poster-dune', name: 'poster.jpg', mimeType: 'image/jpeg' },
  ],
  'folder-series': [
    { id: 'vid-ep10', name: 'S01E10.mp4', mimeType: 'video/mp4', size: '1590801',
      videoMediaMetadata: { durationMillis: '30000', width: 640, height: 360 } },
    { id: 'vid-ep2', name: 'S01E02.mp4', mimeType: 'video/mp4', size: '1590801',
      videoMediaMetadata: { durationMillis: '30000', width: 640, height: 360 } },
    { id: 'vid-ep1', name: 'S01E01.mp4', mimeType: 'video/mp4', size: '1590801',
      videoMediaMetadata: { durationMillis: '30000', width: 640, height: 360 } },
    { id: 'sub-ep-fa', name: 'fa.srt', mimeType: 'text/plain' },
  ],
  'folder-mkv': [
    { id: 'vid-mkv', name: 'Film.720p.Hardsub.mkv', mimeType: 'video/x-matroska', size: '210557531',
      videoMediaMetadata: { durationMillis: '1321488', width: 1280, height: 720 } },
  ],
  'folder-hevc': [
    { id: 'vid-hevc', name: 'Film.HEVC.mkv', mimeType: 'video/x-matroska', size: '150840',
      videoMediaMetadata: { durationMillis: '5000', width: 320, height: 180 } },
  ],
  'folder-xss': [
    { id: 'vid-xss', name: 'xss.mp4', mimeType: 'video/mp4', size: '1590801' },
    { id: 'sub-xss', name: '<script>alert(2)</script>.srt', mimeType: 'text/plain' },
  ],
};

const FILES = {
  'vid-dune': 'sample.mp4', 'vid-loose': 'sample.mp4', 'vid-ep1': 'sample.mp4',
  'vid-ep2': 'sample.mp4', 'vid-ep10': 'sample.mp4', 'vid-xss': 'sample.mp4', 'vid-mkv': 'sample-subs.mkv', 'vid-hevc': 'sample-hevc.mkv',
  'sub-dune-fa': 'fa-1256.srt', 'sub-root': 'fa-1256.srt', 'sub-ep-fa': 'fa.srt',
  'sub-dune-en': 'en.srt', 'poster-dune': 'poster.jpg',
};

export function startMockDrive(port = 0) {
  const stats = { listCalls: 0, downloadCalls: 0, mediaCalls: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://mock');
    const sendJson = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === '/drive/v3/files') {
      stats.listCalls++;
      if (url.searchParams.get('key') !== TEST_API_KEY) {
        return sendJson(400, { error: { message: 'API key not valid. Please pass a valid API key.', errors: [{ reason: 'badRequest' }] } });
      }
      const q = url.searchParams.get('q') || '';
      const parent = (q.match(/'([^']+)' in parents/) || [])[1];
      if (parent === PRIVATE_ID) {
        return sendJson(403, { error: { message: 'Forbidden', errors: [{ reason: 'forbidden' }] } });
      }
      if (!TREE[parent]) {
        return sendJson(404, { error: { message: 'File not found', errors: [{ reason: 'notFound' }] } });
      }
      return sendJson(200, { files: TREE[parent] });
    }
    const mediaMatch = url.pathname.match(/^\/drive\/v3\/files\/(.+)$/);
    if (mediaMatch && url.searchParams.get('alt') === 'media') {
      stats.mediaCalls++;
      const file = FILES[decodeURIComponent(mediaMatch[1])];
      if (!file) return sendJson(404, { error: { message: 'not found' } });
      const data = fs.readFileSync(path.join(FIX, file));
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(data);
    }
    if (url.pathname === '/download' || url.pathname === '/thumbnail') {
      stats.downloadCalls++;
      const id = url.searchParams.get('id');
      const file = FILES[id];
      if (!file) { res.writeHead(404); return res.end('not found'); }
      const filePath = path.join(FIX, file);
      const size = fs.statSync(filePath).size;
      const type = file.endsWith('.mp4') ? 'video/mp4'
        : file.endsWith('.jpg') ? 'image/jpeg' : 'application/octet-stream';
      const disposition = file.endsWith('.mkv')
        ? { 'content-disposition': `attachment; filename="${file}"` } : {};
      const range = req.headers.range;
      if (range) {
        const m = range.match(/bytes=(\d*)-(\d*)/);
        let start = m[1] ? Number(m[1]) : 0;
        let end = m[2] ? Number(m[2]) : size - 1;
        end = Math.min(end, size - 1);
        res.writeHead(206, {
          'content-type': type, 'accept-ranges': 'bytes', ...disposition,
          ...(url.pathname === '/download' ? { 'cross-origin-resource-policy': 'same-site' } : {}),
          'content-range': `bytes ${start}-${end}/${size}`,
          'content-length': end - start + 1,
        });
        return fs.createReadStream(filePath, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': size, ...disposition, ...(url.pathname === '/download' ? { 'cross-origin-resource-policy': 'same-site' } : {}) });
      return fs.createReadStream(filePath).pipe(res);
    }
    res.writeHead(404);
    res.end('mock: unknown path');
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({ server, stats, port: server.address().port }));
  });
}
