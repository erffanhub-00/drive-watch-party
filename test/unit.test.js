import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractFolderId, buildLibrary, compatibility, streamUrl, upstreamDownloadUrl, isValidFileId, normalizeMedia, streamContentType } from '../src/drive.js';
import { signSession, verifySession, hashPassword, verifyPassword, timingSafeEqual, signStreamToken, verifyStreamToken } from '../src/auth.js';
import { parseSubtitles, decodeSubtitleBytes, cueAt } from '../client/lib-subtitles.js';
import { applyPause, gatePlayback, startPlayback, expectedPosition, driftAction, fmtTime, cleanChatText } from '../client/lib-sync.js';
import { parseMkvHeader, finishSamples, buildSegment } from '../client/lib-transmux.js';
import fs from 'node:fs';

test('extractFolderId from link, bare id, junk', () => {
  assert.equal(extractFolderId('https://drive.google.com/drive/folders/1AbC_dEfGhIjKlMnOp?usp=sharing'), '1AbC_dEfGhIjKlMnOp');
  assert.equal(extractFolderId('1AbC_dEfGhIjKlMnOp'), '1AbC_dEfGhIjKlMnOp');
  assert.equal(extractFolderId('https://example.com/nope'), null);
  assert.equal(extractFolderId(''), null);
  assert.equal(extractFolderId(null), null);
});

test('compatibility badges', () => {
  assert.equal(compatibility('movie.mp4'), 'likely');
  assert.equal(compatibility('movie.webm'), 'likely');
  assert.equal(compatibility('movie.mkv'), 'mkv');
  assert.equal(compatibility('movie.avi'), 'unsupported');
  assert.equal(compatibility('movie.mov'), 'uncertain');
});

test('playback is same-origin stream, upstream stays server-side', () => {
  assert.equal(streamUrl('abc123'), '/api/stream/abc123');
  assert.match(upstreamDownloadUrl('abc123'), /^https:\/\/drive\.usercontent\.google\.com\/download\?id=abc123/);
});

test('isValidFileId', () => {
  assert.equal(isValidFileId('1KMjZXIet9kZP4n_XMTFU2m-pyzMCgv_Z'), true);
  assert.equal(isValidFileId('vid-dune'), true);
  assert.equal(isValidFileId('../etc'), false);
  assert.equal(isValidFileId('a b'), false);
  assert.equal(isValidFileId(''), false);
});

test('normalizeMedia rewrites legacy direct urls to stream paths', () => {
  const media = normalizeMedia({
    videoId: 'v1', playbackUrl: 'https://drive.usercontent.google.com/download?id=v1',
    episodes: [{ id: 'v1', playbackUrl: 'https://x/y' }, { id: 'v2', playbackUrl: 'https://x/z' }],
  });
  assert.equal(media.playbackUrl, '/api/stream/v1');
  assert.deepEqual(media.episodes.map((e) => e.playbackUrl), ['/api/stream/v1', '/api/stream/v2']);
});

test('parse SRT', () => {
  const cues = parseSubtitles('1\n00:00:01,000 --> 00:00:03,500\nسلام دنیا\n\n2\n00:00:04,000 --> 00:00:06,000\nخط دوم\n', 'srt');
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1);
  assert.equal(cues[0].end, 3.5);
  assert.equal(cueAt(cues, 2).text, 'سلام دنیا');
  assert.equal(cueAt(cues, 3.8), null);
});

test('parse VTT with tags stripped', () => {
  const cues = parseSubtitles('WEBVTT\n\n00:01.000 --> 00:03.000\n<b>Hello</b> world\n', 'vtt');
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, 'Hello world');
});

test('parse ASS to plain cues', () => {
  const ass = `[Script Info]\nTitle: x\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\pos(10,10)}Hello, world\\Nsecond line\n`;
  const cues = parseSubtitles(ass, 'ass');
  assert.equal(cues.length, 1);
  assert.equal(cues[0].start, 1);
  assert.equal(cues[0].text, 'Hello, world\nsecond line');
});

test('decode Windows-1256 Persian subtitle', () => {
  // "سلام" in Windows-1256
  const bytes = new Uint8Array([0xd3, 0xe1, 0xc7, 0xe3]);
  assert.equal(decodeSubtitleBytes(bytes), 'سلام');
  const utf8 = new TextEncoder().encode('سلام');
  assert.equal(decodeSubtitleBytes(utf8), 'سلام');
});

test('drift actions', () => {
  assert.equal(driftAction(0.1).type, 'none');
  assert.equal(driftAction(0.5).type, 'rate');
  assert.ok(driftAction(0.5).rate > 1 && driftAction(0.5).rate <= 1.04);
  assert.ok(driftAction(-0.5).rate < 1 && driftAction(-0.5).rate >= 0.96);
  assert.equal(driftAction(2).type, 'seek');
  assert.equal(driftAction(-2).type, 'seek');
});

test('room state transitions: gate, joint start, pause scheduling', () => {
  const now = 1_000_000;
  let pb = { state: 'paused', position: 100, effectiveAt: now, rate: 1, version: 1 };
  // play opens the buffer gate: held at position, not yet playing
  pb = gatePlayback(pb, 100, 'g1', now + 10_000);
  assert.equal(pb.state, 'waiting');
  assert.equal(pb.gate.id, 'g1');
  assert.equal(expectedPosition(pb, now + 5000), 100);
  // all ready -> joint start scheduled a short lead ahead
  pb = startPlayback(pb, now + 2000);
  assert.equal(pb.state, 'playing');
  assert.equal(pb.gate, null);
  assert.equal(pb.effectiveAt, now + 2300);
  assert.equal(expectedPosition(pb, now + 2300), 100);
  assert.equal(expectedPosition(pb, now + 7300), 105);
  // pause scheduled 120ms ahead, same frame for everyone
  pb = applyPause(pb, now + 7300);
  assert.equal(pb.state, 'paused');
  assert.ok(Math.abs(pb.position - 105.12) < 0.01);
  // seek while playing gates at the target
  pb = gatePlayback(pb, 900, 'g2', now + 20_000);
  assert.equal(pb.state, 'waiting');
  assert.equal(pb.position, 900);
});

test('session sign/verify + expiry + tamper', async () => {
  const token = await signSession('secret', { role: 'admin', exp: Date.now() + 60_000 });
  assert.equal((await verifySession('secret', token)).role, 'admin');
  assert.equal(await verifySession('other', token), null);
  assert.equal(await verifySession('secret', token + 'x'), null);
  const expired = await signSession('secret', { role: 'admin', exp: Date.now() - 1 });
  assert.equal(await verifySession('secret', expired), null);
});

test('password hash/verify', async () => {
  const stored = await hashPassword('room-pass');
  assert.equal(await verifyPassword('room-pass', stored), true);
  assert.equal(await verifyPassword('wrong', stored), false);
  assert.equal(timingSafeEqual('abc', 'abc'), true);
  assert.equal(timingSafeEqual('abc', 'abd'), false);
});

test('buildLibrary with mocked Drive', async () => {
  const FOLDER = 'application/vnd.google-apps.folder';
  const data = {
    root: [
      { id: 'f1', name: 'Dune (2021)', mimeType: FOLDER },
      { id: 'f2', name: 'Series', mimeType: FOLDER },
      { id: 'loose1', name: 'Loose.mp4', mimeType: 'video/mp4', size: '1000' },
      { id: 'rootsub', name: 'root-fa.srt', mimeType: 'text/plain' },
    ],
    f1: [
      { id: 'v1', name: 'dune.mkv', mimeType: 'video/x-matroska', size: '2000', videoMediaMetadata: { durationMillis: '9360000', width: 1920, height: 1080 } },
      { id: 's1', name: 'Persian.srt', mimeType: 'text/plain' },
      { id: 'p1', name: 'poster.jpg', mimeType: 'image/jpeg' },
    ],
    f2: [
      { id: 'e1', name: 'S01E01.mp4', mimeType: 'video/mp4' },
      { id: 'e2', name: 'S01E02.mp4', mimeType: 'video/mp4' },
      { id: 's2', name: 'en.srt', mimeType: 'text/plain' },
    ],
  };
  const fetchFn = async (url) => {
    const q = decodeURIComponent(new URL(url).searchParams.get('q'));
    const parent = q.match(/'([^']+)' in parents/)[1];
    return { ok: true, json: async () => ({ files: data[parent] || [] }) };
  };
  const { titles, counts } = await buildLibrary(fetchFn, 'http://mock', 'KEY', 'root');
  assert.equal(counts.titles, 3);
  assert.equal(counts.videos, 4);
  const dune = titles.find((t) => t.name.startsWith('Dune'));
  assert.equal(dune.posterId, 'p1');
  assert.equal(dune.videos[0].compat, 'mkv');
  assert.equal(dune.videos[0].durationMs, 9360000);
  const loose = titles.find((t) => t.loose);
  assert.equal(loose.subtitles[0].name, 'root-fa.srt');
});

test('buildLibrary maps private folder error', async () => {
  const fetchFn = async () => ({
    ok: false, status: 403,
    json: async () => ({ error: { message: 'Forbidden', errors: [{ reason: 'forbidden' }] } }),
  });
  await assert.rejects(buildLibrary(fetchFn, 'http://mock', 'KEY', 'root'),
    (err) => err.code === 'folder_private');
});

test('fmtTime current/total incl long films', () => {
  assert.equal(fmtTime(0), '0:00');
  assert.equal(fmtTime(65), '1:05');
  assert.equal(fmtTime(3600), '1:00:00');
  assert.equal(fmtTime(3723), '1:02:03');
  assert.equal(fmtTime(9360), '2:36:00');
  assert.equal(fmtTime(Infinity), '0:00');
  assert.equal(fmtTime(NaN), '0:00');
});

test('stream token scoped to one file', async () => {
  const token = await signStreamToken('secret', 'vid-1');
  assert.equal(await verifyStreamToken('secret', token, 'vid-1'), true);
  assert.equal(await verifyStreamToken('secret', token, 'vid-2'), false);
  assert.equal(await verifyStreamToken('other', token, 'vid-1'), false);
  assert.equal(streamUrl('vid-1', token), '/api/stream/vid-1?t=' + encodeURIComponent(token));
});

test('normalizeMedia keeps folder subtitles, defaults empty', () => {
  const subs = [{ id: 's1', name: 'Persian.srt', source: 'drive' }];
  assert.deepEqual(normalizeMedia({ videoId: 'v1', subtitles: subs }).subtitles, subs);
  assert.deepEqual(normalizeMedia({ videoId: 'v1' }).subtitles, []);
});

test('cleanChatText trims and caps', () => {
  assert.equal(cleanChatText('  سلام  '), 'سلام');
  assert.equal(cleanChatText('x'.repeat(600)).length, 500);
  assert.equal(cleanChatText(null), '');
});

test('stream content type from Drive disposition', () => {
  assert.equal(streamContentType('application/octet-stream',
    'attachment; filename="Film.720p.Hardsub.mkv"'), 'video/x-matroska');
  assert.equal(streamContentType('video/mp4', ''), 'video/mp4');
  assert.equal(streamContentType('application/octet-stream', ''), 'video/mp4');
  assert.equal(streamContentType('', 'attachment; filename="a.webm"'), 'video/webm');
});

test('transmux header parse: real MKV tracks + first cluster', () => {
  const bytes = new Uint8Array(fs.readFileSync(new URL('./fixtures/sample-subs.mkv', import.meta.url)));
  const head = parseMkvHeader(bytes.subarray(0, 1024 * 1024));
  assert.equal(head.complete, true);
  const video = head.tracks.find((t) => t.type === 1);
  const audio = head.tracks.find((t) => t.type === 2);
  assert.equal(video.codec, 'V_MPEG4/ISO/AVC');
  assert.equal(audio.codec, 'A_AAC');
  assert.ok(head.firstClusterOffset > 0);
  assert.ok(head.duration > 0);
});

test('transmux B-frame timestamps: exact PTS, monotonic continuous DTS', () => {
  // Real decode order from an x264 High-profile MKV (25fps, B-frames):
  // presentation times arrive out of order.
  const ptsSeq = [0, 0.16, 0.08, 0.04, 0.12, 0.32, 0.24, 0.20, 0.28, 0.48];
  const mk = (pts) => ({ pts, key: pts === 0, data: new Uint8Array(10) });
  const seg1 = ptsSeq.slice(0, 5).map(mk);
  const nextDts = finishSamples(seg1, 0.20, 0.04, null);
  // DTS monotonic, presentation (dts + signed offset) exactly the PTS.
  for (let i = 0; i < seg1.length; i++) {
    if (i) assert.ok(seg1[i].dts > seg1[i - 1].dts, 'dts monotonic');
    assert.ok(Math.abs(seg1[i].dts + (seg1[i].pts - seg1[i].dts) - seg1[i].pts) < 1e-9);
  }
  // Some offsets MUST be negative (B-frames present before their DTS
  // slot); clamping them to zero was the iPhone glitch/error bug.
  assert.ok(seg1.some((s) => s.pts - s.dts < 0), 'signed offsets present');
  const seg2 = ptsSeq.slice(5).map(mk);
  finishSamples(seg2, 0.52, 0.04, nextDts);
  assert.ok(seg2[0].dts > seg1[seg1.length - 1].dts, 'dts continuous across segments');
  assert.ok(Math.abs(seg2[0].dts - (seg1[seg1.length - 1].dts + seg1[seg1.length - 1].dur)) < 1e-9);

  // The muxed trun is version 1 and carries the negative offset as
  // two's complement, not clamped to zero.
  const seg = buildSegment(1, seg1, [], 44100);
  const text = Buffer.from(seg).toString('latin1');
  const trunAt = text.indexOf('trun');
  assert.ok(trunAt > 0);
  assert.equal(seg[trunAt + 4], 1, 'trun version 1 (signed offsets)');
  const view = new DataView(seg.buffer, seg.byteOffset, seg.byteLength);
  // trun body: version/flags(4) count(4) data-offset(4), then per
  // sample: duration, size, flags, composition offset (signed).
  let p = trunAt + 4 + 4 + 4 + 4;
  const offsets = [];
  for (let i = 0; i < seg1.length; i++) { offsets.push(view.getInt32(p + 12)); p += 16; }
  assert.ok(offsets.some((o) => o < 0), 'negative composition offset in trun');
  seg1.forEach((s, i) => {
    const presented = s.dts + offsets[i] / 90000;
    assert.ok(Math.abs(presented - s.pts) < 0.001, `sample ${i} presents at its PTS`);
  });
});

test('transmux audio priming: negative PTS never reaches tfdt', () => {
  const audio = [{ pts: 0, key: true, data: new Uint8Array(4) },
    { pts: 0.023, key: true, data: new Uint8Array(4) }];
  finishSamples(audio, 0.046, 0.023, audio[0].pts);
  assert.ok(audio[0].dts >= 0);
  const seg = buildSegment(1, [{ pts: 0, key: true, data: new Uint8Array(4), dts: 0, dur: 0.04 }], audio, 44100);
  const text = Buffer.from(seg).toString('latin1');
  const tfdtAt = text.lastIndexOf('tfdt');
  const view = new DataView(seg.buffer, seg.byteOffset, seg.byteLength);
  // tfdt v1: version/flags(4) + uint64 baseMediaDecodeTime.
  const hi = view.getUint32(tfdtAt + 8);
  const lo = view.getUint32(tfdtAt + 12);
  assert.equal(hi, 0, 'audio tfdt not wrapped negative');
  assert.ok(lo < 44100, 'audio tfdt near zero');
});
