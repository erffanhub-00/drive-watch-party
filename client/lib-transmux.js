// MKV (H.264 + AAC) -> fragmented MP4, transmuxed in the browser and
// fed to MSE / ManagedMediaSource. No re-encode: frames are copied
// as-is, only the container changes, so Safari/iPhone (which reject
// Matroska) can play films whose codecs they already support.
// Streaming: the film is read through the existing /api/stream Range
// endpoint in chunks, clusters are parsed incrementally and segments
// appended with backpressure — the whole film is never held in memory.
// Proven on a real iPhone with a spike page before integration.

const ID = {
  ebml: 0x1a45dfa3, segment: 0x18538067, seekHead: 0x114d9b74,
  seek: 0x4dbb, seekId: 0x53ab, seekPosition: 0x53ac,
  info: 0x1549a966, timestampScale: 0x2ad7b1, duration: 0x4489,
  tracks: 0x1654ae6b, trackEntry: 0xae, trackNumber: 0xd7,
  trackType: 0x83, codecId: 0x86, codecPrivate: 0x63a2,
  defaultDuration: 0x23e383, video: 0xe0, pixelWidth: 0xb0,
  pixelHeight: 0xba, audio: 0xe1, samplingFrequency: 0xb5, channels: 0x9f,
  cluster: 0x1f43b675, timestamp: 0xe7, simpleBlock: 0xa3,
  blockGroup: 0xa0, block: 0xa1,
  cues: 0x1c53bb6b, cuePoint: 0xbb, cueTime: 0xb3,
  cueTrackPositions: 0xb7, cueClusterPosition: 0xf1,
};
const SEGMENT_LEVEL = new Set([
  ID.info, ID.tracks, ID.cluster, ID.seekHead, 0x1254c367, 0x1941a469,
  0x1043a770, 0x7373, ID.cues,
]);

export class UnsupportedCodecError extends Error {
  constructor(videoCodec, audioCodec) {
    super(`unsupported codec: ${videoCodec || '?'} / ${audioCodec || '-'}`);
    this.code = 'unsupported-codec';
    this.videoCodec = videoCodec || '';
    this.audioCodec = audioCodec || '';
  }
}

// ---- EBML primitives (null = need more bytes) ----

function readId(b, pos) {
  if (pos >= b.length) return null;
  const first = b[pos];
  if (!first) throw new Error('bad ebml id');
  let len = 1;
  while (len <= 4 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 4) throw new Error('bad ebml id length');
  if (pos + len > b.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + b[pos + i];
  return { id, len };
}

function readSize(b, pos) {
  if (pos >= b.length) return null;
  const first = b[pos];
  if (!first) throw new Error('bad ebml size');
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8) throw new Error('bad ebml size length');
  if (pos + len > b.length) return null;
  let value = first & (0xff >> len);
  let unknown = value === (0xff >> len);
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[pos + i];
    if (b[pos + i] !== 0xff) unknown = false;
  }
  return { value: unknown ? -1 : value, len };
}

// Element header at pos: {id, dataStart, dataEnd (-1 = unknown size)}
function elementHeader(b, pos) {
  const idPart = readId(b, pos);
  if (!idPart) return null;
  const sizePart = readSize(b, pos + idPart.len);
  if (!sizePart) return null;
  const dataStart = pos + idPart.len + sizePart.len;
  return {
    id: idPart.id, dataStart,
    dataEnd: sizePart.value < 0 ? -1 : dataStart + sizePart.value,
  };
}

function readUint(b, pos, len) {
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + b[pos + i];
  return v;
}
function readFloat(b, pos, len) {
  const view = new DataView(b.buffer, b.byteOffset + pos, len);
  return len === 4 ? view.getFloat32(0) : view.getFloat64(0);
}
const readStr = (b, pos, len) => new TextDecoder().decode(b.subarray(pos, pos + len));

// Iterate complete child elements in [start,end).
function eachChild(b, start, end, cb) {
  let pos = start;
  while (pos < end) {
    const head = elementHeader(b, pos);
    if (!head || head.dataEnd < 0 || head.dataEnd > end) break;
    cb(head.id, head.dataStart, head.dataEnd);
    pos = head.dataEnd;
  }
  return pos;
}

function parseTracks(b, start, end) {
  const tracks = [];
  eachChild(b, start, end, (id, s, e) => {
    if (id !== ID.trackEntry) return;
    const t = {};
    eachChild(b, s, e, (cid, cs, ce) => {
      if (cid === ID.trackNumber) t.number = readUint(b, cs, ce - cs);
      else if (cid === ID.trackType) t.type = readUint(b, cs, ce - cs);
      else if (cid === ID.codecId) t.codec = readStr(b, cs, ce - cs);
      else if (cid === ID.codecPrivate) t.private = b.slice(cs, ce);
      else if (cid === ID.defaultDuration) t.defaultDuration = readUint(b, cs, ce - cs) / 1e9;
      else if (cid === ID.video) eachChild(b, cs, ce, (vid, vs, ve) => {
        if (vid === ID.pixelWidth) t.width = readUint(b, vs, ve - vs);
        if (vid === ID.pixelHeight) t.height = readUint(b, vs, ve - vs);
      });
      else if (cid === ID.audio) eachChild(b, cs, ce, (aid, as, ae) => {
        if (aid === ID.samplingFrequency) t.sampleRate = readFloat(b, as, ae - as);
        if (aid === ID.channels) t.channels = readUint(b, as, ae - as);
      });
    });
    tracks.push(t);
  });
  return tracks;
}

function parseCues(b, start, end, scale) {
  const cues = [];
  eachChild(b, start, end, (id, s, e) => {
    if (id !== ID.cuePoint) return;
    let time = null;
    let clusterPos = null;
    eachChild(b, s, e, (cid, cs, ce) => {
      if (cid === ID.cueTime) time = readUint(b, cs, ce - cs) * scale / 1e9;
      else if (cid === ID.cueTrackPositions) eachChild(b, cs, ce, (pid, ps, pe) => {
        if (pid === ID.cueClusterPosition) clusterPos = readUint(b, ps, pe - ps);
      });
    });
    if (time !== null && clusterPos !== null) cues.push({ time, clusterPos });
  });
  return cues.sort((a, b2) => a.time - b2.time);
}

// Parse everything before the first cluster from a buffer that starts
// at byte 0 of the file. complete=false means: fetch more header bytes.
export function parseMkvHeader(b) {
  const head = {
    scale: 1_000_000, duration: 0, tracks: [], cues: null,
    seekPositions: {}, segmentDataStart: 0, firstClusterOffset: -1,
    complete: false,
  };
  let pos = 0;
  let segmentEnd = -1;
  while (pos < b.length) {
    const el = elementHeader(b, pos);
    if (!el) return head;
    if (el.id === ID.segment) {
      head.segmentDataStart = el.dataStart;
      segmentEnd = el.dataEnd;
      pos = el.dataStart;
      continue;
    }
    if (head.segmentDataStart && pos >= head.segmentDataStart) {
      if (el.id === ID.cluster) {
        head.firstClusterOffset = pos;
        head.complete = head.tracks.length > 0;
        return head;
      }
      if (el.dataEnd < 0 || el.dataEnd > b.length) return head; // need more
      if (el.id === ID.info) eachChild(b, el.dataStart, el.dataEnd, (iid, is, ie) => {
        if (iid === ID.timestampScale) head.scale = readUint(b, is, ie - is);
        if (iid === ID.duration) head.duration = readFloat(b, is, ie - is);
      });
      else if (el.id === ID.tracks) head.tracks = parseTracks(b, el.dataStart, el.dataEnd);
      else if (el.id === ID.seekHead) eachChild(b, el.dataStart, el.dataEnd, (sid, ss, se) => {
        if (sid !== ID.seek) return;
        let seekId = null;
        let seekPos = null;
        eachChild(b, ss, se, (cid, cs, ce) => {
          if (cid === ID.seekId) seekId = readUint(b, cs, ce - cs);
          if (cid === ID.seekPosition) seekPos = readUint(b, cs, ce - cs);
        });
        if (seekId !== null && seekPos !== null) head.seekPositions[seekId] = seekPos;
      });
      else if (el.id === ID.cues) head.cues = parseCues(b, el.dataStart, el.dataEnd, head.scale);
      pos = el.dataEnd;
      if (segmentEnd > 0 && pos >= segmentEnd) break;
      continue;
    }
    if (el.dataEnd < 0 || el.dataEnd > b.length) return head;
    pos = el.dataEnd;
  }
  return head;
}

function parseBlock(b, start, end, clusterTs, scale, out) {
  const track = readSize(b, start);
  let pos = start + track.len;
  const timecode = (b[pos] << 8) | b[pos + 1];
  const signed = timecode > 0x7fff ? timecode - 0x10000 : timecode;
  pos += 2;
  const flags = b[pos++];
  const key = !!(flags & 0x80);
  const lacing = (flags >> 1) & 0x03;
  const pts = (clusterTs + signed) * scale / 1e9;
  if (!lacing) {
    out.push({ track: track.value, pts, key, data: b.slice(pos, end) });
    return;
  }
  const count = b[pos++] + 1;
  const sizes = [];
  if (lacing === 1) { // Xiph
    for (let i = 0; i < count - 1; i++) {
      let s = 0;
      while (b[pos] === 255) { s += 255; pos++; }
      s += b[pos++];
      sizes.push(s);
    }
  } else if (lacing === 2) { // fixed
    const each = Math.floor((end - pos) / count);
    for (let i = 0; i < count - 1; i++) sizes.push(each);
  } else { // EBML
    const first = readSize(b, pos);
    pos += first.len;
    sizes.push(first.value);
    for (let i = 1; i < count - 1; i++) {
      const d = readSize(b, pos);
      const bias = Math.pow(2, 7 * d.len - 1) - 1;
      pos += d.len;
      sizes.push(sizes[i - 1] + d.value - bias);
    }
  }
  sizes.push(end - pos - sizes.reduce((a, s) => a + s, 0));
  for (let i = 0; i < count; i++) {
    out.push({
      track: track.value, pts, key: key && i === 0,
      data: b.slice(pos, pos + sizes[i]), laceIndex: i,
    });
    pos += sizes[i];
  }
}

// ---- fMP4 muxing ----

function box(type, ...parts) {
  const size = 8 + parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let pos = 8;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}
const u8 = (...v) => new Uint8Array(v);
const u16 = (v) => { const a = new Uint8Array(2); new DataView(a.buffer).setUint16(0, v); return a; };
const u32 = (v) => { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0); return a; };
const u64 = (v) => {
  const a = new Uint8Array(8);
  const view = new DataView(a.buffer);
  view.setUint32(0, Math.floor(v / 4294967296));
  view.setUint32(4, v >>> 0);
  return a;
};
const str = (s) => new TextEncoder().encode(s);
const zeros = (n) => new Uint8Array(n);
const fullBox = (type, version, flags, ...parts) =>
  box(type, u8(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...parts);
const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];
const VIDEO_TIMESCALE = 90000;

function buildInit(meta) {
  const { video, audio, duration } = meta;
  const durationMs = Math.round(duration * 1000);
  const audioRate = audio ? Math.round(audio.sampleRate || 44100) : 44100;
  const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(durationMs),
    u32(0x00010000), u16(0x0100), u16(0), zeros(8), ...MATRIX.map(u32), zeros(24), u32(3));
  const tkhd = (id, w, h) => fullBox('tkhd', 0, 3, u32(0), u32(0), u32(id), u32(0),
    u32(durationMs), zeros(8), u16(0), u16(0), u16(0), u16(0),
    ...MATRIX.map(u32), u32(w << 16), u32(h << 16));
  const mdhd = (timescale, dur) => fullBox('mdhd', 0, 0, u32(0), u32(0),
    u32(timescale), u32(dur), u16(0x55c4), u16(0));
  const hdlr = (type, name) => fullBox('hdlr', 0, 0, u32(0), str(type), zeros(12), str(name + '\0'));
  const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const stbl = (stsd) => box('stbl', stsd,
    fullBox('stts', 0, 0, u32(0)), fullBox('stsc', 0, 0, u32(0)),
    fullBox('stsz', 0, 0, u32(0), u32(0)), fullBox('stco', 0, 0, u32(0)));
  const avc1 = box('avc1', zeros(6), u16(1), zeros(16),
    u16(video.width), u16(video.height), u32(0x00480000), u32(0x00480000),
    u32(0), u16(1), zeros(32), u16(0x0018), u16(0xffff), box('avcC', video.private));
  const videoTrak = box('trak', tkhd(1, video.width, video.height),
    box('mdia', mdhd(VIDEO_TIMESCALE, Math.round(duration * VIDEO_TIMESCALE)),
      hdlr('vide', 'VideoHandler'),
      box('minf', fullBox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0)),
        dinf, stbl(fullBox('stsd', 0, 0, u32(1), avc1)))));
  const parts = [videoTrak];
  if (audio) {
    const asc = audio.private.slice(0, 2);
    const decSpecific = u8(0x05, asc.length, ...asc);
    const decConfig = u8(0x04, 13 + decSpecific.length, 0x40, 0x15,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...decSpecific);
    const sl = u8(0x06, 1, 0x02);
    const esds = fullBox('esds', 0, 0,
      u8(0x03, 3 + decConfig.length + sl.length, 0, 2, 0, ...decConfig, ...sl));
    const mp4a = box('mp4a', zeros(6), u16(1), zeros(8),
      u16(audio.channels || 2), u16(16), u16(0), u16(0),
      u32(audioRate << 16), esds);
    parts.push(box('trak', tkhd(2, 0, 0),
      box('mdia', mdhd(audioRate, Math.round(duration * audioRate)),
        hdlr('soun', 'SoundHandler'),
        box('minf', fullBox('smhd', 0, 0, u16(0), u16(0)),
          dinf, stbl(fullBox('stsd', 0, 0, u32(1), mp4a))))));
  }
  const trex = (id) => fullBox('trex', 0, 0, u32(id), u32(1), u32(0), u32(0), u32(0));
  const moov = box('moov', mvhd, ...parts,
    box('mvex', fullBox('mehd', 0, 0, u32(durationMs)),
      trex(1), ...(audio ? [trex(2)] : [])));
  const ftyp = box('ftyp', str('iso6'), u32(1),
    str('iso6'), str('iso5'), str('avc1'), str('mp41'));
  const out = new Uint8Array(ftyp.length + moov.length);
  out.set(ftyp, 0);
  out.set(moov, ftyp.length);
  return out;
}

// Assign DTS + durations within one segment (decode-order samples).
function finishSamples(samples, nextPts, frameDur) {
  const sortedPts = samples.map((s) => s.pts).sort((a, b) => a - b);
  samples.forEach((s, i) => { s.dts = sortedPts[i]; });
  const byPts = [...samples].sort((a, b) => a.pts - b.pts);
  byPts.forEach((s, i) => {
    const next = i + 1 < byPts.length ? byPts[i + 1].pts : nextPts;
    s.dur = next !== null && next > s.pts ? next - s.pts : frameDur;
  });
  return samples;
}

function traf(trackId, samples, timescale, dataOffset) {
  const trunParts = [u32(samples.length), u32(dataOffset)];
  for (const s of samples) {
    trunParts.push(
      u32(Math.max(1, Math.round(s.dur * timescale))),
      u32(s.data.length),
      u32(s.key ? 0x02000000 : 0x01010000),
      u32(Math.max(0, Math.round((s.pts - s.dts) * timescale))));
  }
  return box('traf',
    fullBox('tfhd', 0, 0x020000, u32(trackId)),
    fullBox('tfdt', 1, 0, u64(Math.round(samples[0].dts * timescale))),
    fullBox('trun', 0, 0x000f01, ...trunParts));
}

function buildSegment(seq, vSamples, aSamples, audioRate) {
  const vBytes = vSamples.reduce((a, s) => a + s.data.length, 0);
  const aBytes = aSamples.reduce((a, s) => a + s.data.length, 0);
  const buildMoof = (vOffset, aOffset) => box('moof',
    fullBox('mfhd', 0, 0, u32(seq)),
    traf(1, vSamples, VIDEO_TIMESCALE, vOffset),
    ...(aSamples.length ? [traf(2, aSamples, audioRate, aOffset)] : []));
  const moofSize = buildMoof(0, 0).length;
  const moof = buildMoof(moofSize + 8, moofSize + 8 + vBytes);
  const mdat = new Uint8Array(8 + vBytes + aBytes);
  new DataView(mdat.buffer).setUint32(0, mdat.length);
  mdat.set(str('mdat'), 4);
  let pos = 8;
  for (const s of vSamples) { mdat.set(s.data, pos); pos += s.data.length; }
  for (const s of aSamples) { mdat.set(s.data, pos); pos += s.data.length; }
  const data = new Uint8Array(moof.length + mdat.length);
  data.set(moof, 0);
  data.set(mdat, moof.length);
  return data;
}

// ---- streaming player ----

const CHUNK = 2 * 1024 * 1024;
const BUFFER_AHEAD = 30; // seconds to keep buffered ahead of playhead

export function transmuxSupported() {
  return typeof window !== 'undefined'
    && !!(window.ManagedMediaSource || window.MediaSource);
}

export class TransmuxPlayer {
  constructor(video, url, { duration = 0, onError = null } = {}) {
    this.video = video;
    this.url = url;
    this.knownDuration = duration;
    this.onError = onError;
    this.generation = 0;
    this.destroyed = false;
    this.seq = 0;
    this.fileSize = 0;
    this.head = null;
    this.meta = null;
    this.pendingSeek = null;
    this.eof = false;
  }

  async #fetchRange(start, end, signal) {
    const res = await fetch(this.url, {
      headers: { Range: `bytes=${start}-${end}` }, signal,
    });
    if (res.status !== 206 && res.status !== 200) {
      throw new Error('stream HTTP ' + res.status);
    }
    const range = res.headers.get('content-range') || '';
    const total = Number((range.match(/\/(\d+)\s*$/) || [])[1]);
    if (total) this.fileSize = total;
    else if (res.status === 200) {
      this.fileSize = Number(res.headers.get('content-length')) || 0;
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async start(position = 0) {
    const gen = ++this.generation;
    try {
      await this.#loadHeader(gen);
      this.#setupMediaSource();
      await this.#seekInternal(position, gen, true);
    } catch (err) {
      if (!this.destroyed && gen === this.generation) this.onError?.(err);
    }
  }

  async seek(position) {
    if (this.destroyed || !this.meta) { this.pendingSeek = position; return; }
    // Already buffered there: plain MSE seek, pump keeps flowing.
    const v = this.video;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= position + 0.25 && v.buffered.end(i) > position + 0.5) {
        this.pendingSeek = null;
        try { v.currentTime = position; } catch { /* metadata pending */ }
        return;
      }
    }
    const gen = ++this.generation;
    this.abort?.abort();
    try {
      await this.#seekInternal(position, gen, false);
    } catch (err) {
      if (!this.destroyed && gen === this.generation) this.onError?.(err);
    }
  }

  destroy() {
    this.destroyed = true;
    this.generation++;
    this.abort?.abort();
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
    this.sourceBuffer = null;
    this.mediaSource = null;
  }

  async #loadHeader(gen) {
    let buf = new Uint8Array(0);
    let offset = 0;
    while (true) {
      const chunk = await this.#fetchRange(offset, offset + CHUNK - 1);
      if (gen !== this.generation) throw new Error('superseded');
      const merged = new Uint8Array(buf.length + chunk.length);
      merged.set(buf, 0);
      merged.set(chunk, buf.length);
      buf = merged;
      offset += chunk.length;
      this.head = parseMkvHeader(buf);
      if (this.head.complete) break;
      if (!chunk.length || offset >= this.fileSize || buf.length > 32 * 1024 * 1024) {
        throw new Error('mkv header not found');
      }
    }
    const { tracks, scale } = this.head;
    const video = tracks.find((t) => t.type === 1);
    const audioTracks = tracks.filter((t) => t.type === 2);
    const audio = audioTracks.find((t) => t.codec === 'A_AAC') || null;
    if (!video || video.codec !== 'V_MPEG4/ISO/AVC' || !video.private?.length
      || (audioTracks.length && !audio) || (audio && !audio.private?.length)) {
      throw new UnsupportedCodecError(video?.codec, audioTracks[0]?.codec);
    }
    const duration = this.knownDuration
      || (this.head.duration ? this.head.duration * scale / 1e9 : 0);
    this.meta = { video, audio, duration };
    this.duration = duration;
    this.headerBytes = buf; // first chunk(s): reused, no refetch
    this.headerEnd = offset;
  }

  #setupMediaSource() {
    const MMS = window.ManagedMediaSource;
    const MS = window.MediaSource;
    const Kind = MMS || MS;
    if (!Kind) throw new UnsupportedCodecError('V_MPEG4/ISO/AVC', 'A_AAC');
    const avcC = this.meta.video.private;
    const hex = (n) => n.toString(16).padStart(2, '0');
    this.codecString = 'video/mp4; codecs="avc1.'
      + hex(avcC[1]) + hex(avcC[2]) + hex(avcC[3])
      + (this.meta.audio ? ',mp4a.40.2' : '') + '"';
    if (Kind.isTypeSupported && !Kind.isTypeSupported(this.codecString)) {
      throw new UnsupportedCodecError('V_MPEG4/ISO/AVC', 'A_AAC');
    }
    this.mediaSource = new Kind();
    if (MMS) this.video.disableRemotePlayback = true;
    this.objectUrl = URL.createObjectURL(this.mediaSource);
    this.video.src = this.objectUrl;
    this.sourceOpen = new Promise((resolve) => {
      this.mediaSource.addEventListener('sourceopen', () => {
        if (!this.sourceBuffer) {
          this.sourceBuffer = this.mediaSource.addSourceBuffer(this.codecString);
          this.sourceBuffer.mode = 'segments';
          if (this.duration) {
            try { this.mediaSource.duration = this.duration; } catch { /* later */ }
          }
        }
        resolve();
      }, { once: true });
    });
  }

  // Sequential SourceBuffer operations.
  #append(data) {
    return this.#sbOp(() => this.sourceBuffer.appendBuffer(data));
  }
  #remove(start, end) {
    return this.#sbOp(() => this.sourceBuffer.remove(start, end));
  }
  #sbOp(fn) {
    return new Promise((resolve, reject) => {
      const sb = this.sourceBuffer;
      const run = () => {
        const done = () => { cleanup(); resolve(); };
        const fail = (e) => { cleanup(); reject(e); };
        const cleanup = () => {
          sb.removeEventListener('updateend', done);
          sb.removeEventListener('error', fail);
        };
        sb.addEventListener('updateend', done);
        sb.addEventListener('error', fail);
        try { fn(); } catch (err) { cleanup(); reject(err); }
      };
      if (!sb.updating) run();
      else sb.addEventListener('updateend', run, { once: true });
    });
  }

  async #ensureCues(signal) {
    if (this.head.cues) return this.head.cues;
    const pos = this.head.seekPositions[ID.cues];
    if (pos === undefined) return null;
    try {
      const start = this.head.segmentDataStart + pos;
      let buf = await this.#fetchRange(start, start + 1024 * 1024 - 1, signal);
      let el = elementHeader(buf, 0);
      while (el && el.dataEnd > buf.length && buf.length < 32 * 1024 * 1024) {
        const more = await this.#fetchRange(start + buf.length,
          start + el.dataEnd - 1, signal);
        if (!more.length) break;
        const merged = new Uint8Array(buf.length + more.length);
        merged.set(buf, 0);
        merged.set(more, buf.length);
        buf = merged;
        el = elementHeader(buf, 0);
      }
      if (el && el.id === ID.cues) {
        this.head.cues = parseCues(buf, el.dataStart,
          Math.min(el.dataEnd, buf.length), this.head.scale);
      }
    } catch { /* estimate path below */ }
    return this.head.cues;
  }

  // Byte offset of a cluster at/before `position` seconds.
  async #offsetFor(position, signal) {
    if (position < 2 || !this.duration || !this.fileSize) {
      return this.head.firstClusterOffset;
    }
    const cues = await this.#ensureCues(signal);
    if (cues?.length) {
      let best = cues[0];
      for (const cue of cues) {
        if (cue.time <= position) best = cue;
        else break;
      }
      return this.head.segmentDataStart + best.clusterPos;
    }
    // No cues: estimate by byte ratio, then scan for a cluster whose
    // timestamp lands at/before the target; adjust and retry.
    const bytesPerSec = this.fileSize / this.duration;
    let estimate = Math.floor(position * bytesPerSec);
    for (let attempt = 0; attempt < 6; attempt++) {
      const start = Math.max(this.head.firstClusterOffset, estimate - 512 * 1024);
      const buf = await this.#fetchRange(start, start + 1024 * 1024 - 1, signal);
      const found = this.#scanCluster(buf, start, position);
      if (found) {
        if (found.time <= position && position - found.time < 90) return found.offset;
        estimate += Math.floor((position - found.time) * bytesPerSec);
      } else {
        estimate += 1024 * 1024;
      }
      estimate = Math.max(this.head.firstClusterOffset,
        Math.min(estimate, this.fileSize - 1));
    }
    return estimate;
  }

  #scanCluster(buf, baseOffset, targetTime) {
    let best = null;
    for (let i = 0; i + 12 < buf.length; i++) {
      if (buf[i] !== 0x1f || buf[i + 1] !== 0x43 || buf[i + 2] !== 0xb6 || buf[i + 3] !== 0x75) continue;
      const head = elementHeader(buf, i);
      if (!head || head.id !== ID.cluster) continue;
      // Timestamp is normally the first child.
      const child = elementHeader(buf, head.dataStart);
      if (!child || child.id !== ID.timestamp || child.dataEnd > buf.length) continue;
      const time = readUint(buf, child.dataStart, child.dataEnd - child.dataStart)
        * this.head.scale / 1e9;
      if (time < 0 || (this.duration && time > this.duration + 60)) continue;
      const candidate = { offset: baseOffset + i, time };
      if (time <= targetTime && (!best || time > best.time)) best = candidate;
      else if (!best && time > targetTime) return candidate;
    }
    return best;
  }

  async #seekInternal(position, gen, initial) {
    await this.sourceOpen;
    if (gen !== this.generation) return;
    this.abort = new AbortController();
    const { signal } = this.abort;
    this.eof = false;
    this.pendingSeek = position;
    if (!initial && this.video.buffered.length) {
      await this.#remove(0, Infinity).catch(() => {});
    }
    if (gen !== this.generation) return;
    await this.#append(buildInit(this.meta));
    const offset = await this.#offsetFor(position, signal);
    if (gen !== this.generation) return;
    // Reuse header bytes when the target cluster is inside them.
    let buf;
    let fetchOffset;
    if (offset < this.headerEnd) {
      buf = this.headerBytes.subarray(offset);
      fetchOffset = this.headerEnd;
    } else {
      buf = new Uint8Array(0);
      fetchOffset = offset;
    }
    this.#pump(gen, signal, buf, fetchOffset);
  }

  // Fetch -> parse clusters -> emit segments, with backpressure.
  async #pump(gen, signal, initialBuf, fetchOffset) {
    const { video: vTrack, audio: aTrack } = this.meta;
    const audioRate = aTrack ? Math.round(aTrack.sampleRate || 44100) : 44100;
    const vFrameDur = vTrack.defaultDuration || 1 / 24;
    const aFrameDur = aTrack?.defaultDuration || 1024 / audioRate;
    let buf = initialBuf;
    let clusterTs = null; // inside a cluster when not null
    let vSamples = [];
    let aSamples = [];
    const alive = () => gen === this.generation && !this.destroyed;

    const emitReady = async (flush) => {
      while (vSamples.length) {
        const startPts = vSamples[0].pts;
        let j = -1;
        for (let i = 1; i < vSamples.length; i++) {
          if (vSamples[i].key && vSamples[i].pts - startPts >= 2) { j = i; break; }
        }
        if (j === -1) {
          if (!flush) return;
          j = vSamples.length;
        }
        const segEnd = j < vSamples.length ? vSamples[j].pts : null;
        const segAudio = aSamples.filter(
          (s) => s.pts >= startPts - 0.05 && (segEnd === null || s.pts < segEnd - 0.05));
        // Wait for the audio covering this segment (unless flushing).
        if (!flush && aTrack && segEnd !== null
          && (!aSamples.length || aSamples[aSamples.length - 1].pts < segEnd - 0.15)) return;
        const segVideo = finishSamples(vSamples.slice(0, j), segEnd, vFrameDur);
        const nextAudio = aSamples.find((s) => segEnd !== null && s.pts >= segEnd - 0.05);
        finishSamples(segAudio, nextAudio?.pts ?? null, aFrameDur);
        await this.#append(buildSegment(++this.seq, segVideo, segAudio, audioRate));
        vSamples = vSamples.slice(j);
        aSamples = aSamples.filter(
          (s) => segEnd === null ? false : s.pts >= segEnd - 0.05);
        this.#afterAppend();
        if (!alive()) return;
      }
    };

    try {
      while (alive()) {
        // Parse everything complete in buf.
        let pos = 0;
        let needMore = false;
        while (pos < buf.length) {
          const head = elementHeader(buf, pos);
          if (!head) { needMore = true; break; }
          if (clusterTs === null) {
            if (head.id === ID.cluster) { clusterTs = 0; pos = head.dataStart; continue; }
            if (head.dataEnd < 0) { needMore = true; break; }
            if (head.dataEnd > buf.length) { needMore = true; break; }
            pos = head.dataEnd; // skip cues/tags/etc between clusters
            continue;
          }
          if (SEGMENT_LEVEL.has(head.id)) { clusterTs = null; continue; }
          if (head.dataEnd < 0 || head.dataEnd > buf.length) { needMore = true; break; }
          if (head.id === ID.timestamp) {
            clusterTs = readUint(buf, head.dataStart, head.dataEnd - head.dataStart);
          } else if (head.id === ID.simpleBlock || head.id === ID.blockGroup) {
            const raw = [];
            if (head.id === ID.simpleBlock) {
              parseBlock(buf, head.dataStart, head.dataEnd, clusterTs, this.head.scale, raw);
            } else {
              eachChild(buf, head.dataStart, head.dataEnd, (bid, bs, be) => {
                if (bid === ID.block) parseBlock(buf, bs, be, clusterTs, this.head.scale, raw);
              });
            }
            for (const s of raw) {
              if (s.track === vTrack.number) {
                if (s.laceIndex) s.pts += s.laceIndex * vFrameDur;
                vSamples.push(s);
              } else if (aTrack && s.track === aTrack.number) {
                if (s.laceIndex) s.pts += s.laceIndex * aFrameDur;
                aSamples.push(s);
              }
            }
          }
          pos = head.dataEnd;
        }
        buf = buf.subarray(pos);
        await emitReady(false);
        if (!alive()) return;

        const atEof = fetchOffset >= this.fileSize && this.fileSize > 0;
        if (atEof && !buf.length) break;
        if (atEof && needMore) break; // truncated tail: flush what we have
        // Backpressure: enough buffered ahead -> idle until playhead moves.
        if (this.#bufferedAhead() > BUFFER_AHEAD && !needMore) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        if (fetchOffset >= this.fileSize && this.fileSize > 0) {
          if (!needMore) break;
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }
        const chunk = await this.#fetchRange(
          fetchOffset, fetchOffset + CHUNK - 1, signal);
        if (!alive()) return;
        if (!chunk.length) break;
        fetchOffset += chunk.length;
        const merged = new Uint8Array(buf.length + chunk.length);
        merged.set(buf, 0);
        merged.set(chunk, buf.length);
        buf = merged;
      }
      if (!alive()) return;
      await emitReady(true);
      this.eof = true;
      this.#afterAppend();
      if (this.mediaSource?.readyState === 'open') {
        try { this.mediaSource.endOfStream(); } catch { /* already ended */ }
      }
    } catch (err) {
      if (alive() && err?.name !== 'AbortError') this.onError?.(err);
    }
  }

  #bufferedAhead() {
    const v = this.video;
    const at = Math.max(v.currentTime, this.pendingSeek || 0);
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= at + 0.25 && v.buffered.end(i) > at) {
        return v.buffered.end(i) - at;
      }
    }
    return 0;
  }

  #afterAppend() {
    const v = this.video;
    // Land the playhead on the seek target once it is buffered.
    if (this.pendingSeek !== null && this.#bufferedAhead() > 0) {
      const target = this.pendingSeek;
      this.pendingSeek = null;
      try { v.currentTime = target; } catch { /* metadata pending */ }
    }
    // Evict far-behind buffer so long films stay within quota.
    if (v.buffered.length && v.currentTime > 60
      && v.buffered.start(0) < v.currentTime - 45) {
      this.#remove(v.buffered.start(0), v.currentTime - 30).catch(() => {});
    }
  }
}
