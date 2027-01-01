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
  flagDefault: 0x88, contentEncodings: 0x6d80, contentEncoding: 0x6240,
  contentCompression: 0x5034, contentCompAlgo: 0x4254,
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
      else if (cid === ID.flagDefault) t.flagDefault = readUint(b, cs, ce - cs);
      else if (cid === ID.audio) eachChild(b, cs, ce, (aid, as, ae) => {
        if (aid === ID.samplingFrequency) t.sampleRate = readFloat(b, as, ae - as);
        if (aid === ID.channels) t.channels = readUint(b, as, ae - as);
      });
      else if (cid === ID.contentEncodings) eachChild(b, cs, ce, (eid, es, ee) => {
        if (eid !== ID.contentEncoding) return;
        eachChild(b, es, ee, (xid, xs, xe) => {
          if (xid !== ID.contentCompression) return;
          eachChild(b, xs, xe, (aid, as, ae) => {
            if (aid === ID.contentCompAlgo) t.compression = readUint(b, as, ae - as);
          });
        });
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
    // View, not copy: the segment muxer copies once into mdat.
    out.push({ track: track.value, pts, key, data: b.subarray(pos, end) });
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
      data: b.subarray(pos, pos + sizes[i]), laceIndex: i,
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

export function buildInit(meta) {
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
// DTS must be monotonic and continuous across segments, while PTS is
// the film's real presentation time. With B-frames some samples
// present BEFORE their DTS slot, so composition offsets are signed
// (trun version 1). The previous version clamped negative offsets to
// zero, which duplicated/shuffled presentation times — glitchy frames
// then a decode error on Safari, exactly what a real B-frame film hit.
// startDts carries continuity from the previous segment; returns the
// next segment's startDts.
export function finishSamples(samples, nextPts, frameDur, startDts = null) {
  const sortedPts = samples.map((s) => s.pts).sort((a, b) => a - b);
  let dts = startDts ?? sortedPts[0];
  samples.forEach((s, i) => {
    s.dts = dts;
    const next = i + 1 < sortedPts.length ? sortedPts[i + 1] : nextPts;
    let dur = next !== null && next > sortedPts[i] ? next - sortedPts[i] : frameDur;
    if (!(dur > 0) || dur > frameDur * 1.5) dur = frameDur;
    s.dur = dur;
    dts += dur;
  });
  return dts;
}

function traf(trackId, samples, timescale, dataOffset) {
  const trunParts = [u32(samples.length), u32(dataOffset)];
  for (const s of samples) {
    trunParts.push(
      u32(Math.max(1, Math.round(s.dur * timescale))),
      u32(s.data.length),
      u32(s.key ? 0x02000000 : 0x01010000),
      // Signed composition offset (trun v1): u32 wraps to two's complement.
      u32(Math.round((s.pts - s.dts) * timescale)));
  }
  return box('traf',
    fullBox('tfhd', 0, 0x020000, u32(trackId)),
    fullBox('tfdt', 1, 0, u64(Math.max(0, Math.round(samples[0].dts * timescale)))),
    fullBox('trun', 1, 0x000f01, ...trunParts));
}

export function buildSegment(seq, vSamples, aSamples, audioRate) {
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

// Range slices streamed and parsed as bytes arrive, two in parallel
// so start/seek never wait on one slow connection or a whole chunk.
const SLICE = 1024 * 1024;
const PARALLEL = 2;
const BUFFER_AHEAD = 20; // seconds to keep buffered ahead of playhead
const SEG_SECONDS = 2; // segment at first keyframe at/after ~2s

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
    const stream = await this.#openRange(start, end, signal);
    const parts = [];
    let total = 0;
    while (true) {
      const chunk = await stream.read();
      if (!chunk) break;
      parts.push(chunk);
      total += chunk.length;
    }
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(total);
    let pos = 0;
    for (const part of parts) { out.set(part, pos); pos += part.length; }
    return out;
  }

  // Open a Range request as a stream: bytes are parsed as they arrive
  // instead of waiting for a whole multi-MB chunk to download first
  // (that wait was most of the slow start / slow seek).
  async #openRange(start, end, signal) {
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
    const reader = res.body.getReader();
    let pos = start;
    let skip = res.status === 200 ? start : 0; // Range ignored: discard prefix
    const limit = end + 1;
    return {
      // Next byte offset this stream will deliver / has delivered.
      get pos() { return pos; },
      async read() {
        while (true) {
          if (pos >= limit) return null;
          const { done, value } = await reader.read();
          if (done) return null;
          let chunk = value;
          if (skip) {
            if (chunk.length <= skip) { skip -= chunk.length; continue; }
            chunk = chunk.subarray(skip);
            skip = 0;
          }
          if (pos + chunk.length > limit) chunk = chunk.subarray(0, limit - pos);
          pos += chunk.length;
          return chunk;
        }
      },
      cancel() { reader.cancel().catch(() => {}); },
    };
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
    // Stream the header: stop as soon as tracks + first cluster are
    // known (usually the first network piece), keep the same stream
    // open for the pump so no byte is downloaded twice.
    let buf = new Uint8Array(0);
    let stream = await this.#openRange(0, SLICE - 1);
    this.headerStream = stream;
    this.headerStreamEnd = SLICE - 1;
    while (true) {
      const chunk = await stream.read();
      if (gen !== this.generation) throw new Error('superseded');
      if (!chunk) {
        if (this.fileSize && stream.pos < this.fileSize) {
          stream = await this.#openRange(stream.pos, stream.pos + SLICE - 1);
          this.headerStream = stream;
          this.headerStreamEnd = stream.pos + SLICE - 1;
          continue;
        }
        throw new Error('mkv header not found');
      }
      const merged = new Uint8Array(buf.length + chunk.length);
      merged.set(buf, 0);
      merged.set(chunk, buf.length);
      buf = merged;
      this.head = parseMkvHeader(buf);
      if (this.head.complete) break;
      if (buf.length > 32 * 1024 * 1024) throw new Error('mkv header not found');
    }
    const offset = buf.length;
    const { tracks, scale } = this.head;
    const video = tracks.find((t) => t.type === 1);
    const audioTracks = tracks.filter((t) => t.type === 2);
    const aacTracks = audioTracks.filter((t) => t.codec === 'A_AAC');
    const audio = aacTracks.find((t) => t.flagDefault !== 0) || aacTracks[0] || null;
    // 10/14-bit H.264 (High 10 / High 4:2:2 / High 4:4:4) cannot decode
    // on iPhone hardware even though the codec id says AVC.
    const profile = video?.private?.[1];
    if (!video || video.codec !== 'V_MPEG4/ISO/AVC' || !video.private?.length
      || [110, 122, 244].includes(profile)
      || (video.compression !== undefined && video.compression !== 0)
      || (audio && audio.compression !== undefined && audio.compression !== 0)
      || (audioTracks.length && !audio) || (audio && !audio.private?.length)) {
      const err = new UnsupportedCodecError(video?.codec, audioTracks[0]?.codec);
      err.detail = `profile=${profile ?? '?'} ${video?.width || '?'}x${video?.height || '?'}`;
      throw err;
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
    // AAC object type from AudioSpecificConfig (2=LC, 5=HE, 29=HEv2).
    const aacType = this.meta.audio ? (this.meta.audio.private[0] >> 3) || 2 : 2;
    this.codecString = 'video/mp4; codecs="avc1.'
      + hex(avcC[1]) + hex(avcC[2]) + hex(avcC[3])
      + (this.meta.audio ? `,mp4a.40.${aacType}` : '') + '"';
    if (Kind.isTypeSupported && !Kind.isTypeSupported(this.codecString)) {
      throw new UnsupportedCodecError('V_MPEG4/ISO/AVC', 'A_AAC');
    }
    this.mediaSource = new Kind();
    this.isMMS = !!MMS;
    this.streaming = true;
    if (MMS) {
      this.video.disableRemotePlayback = true;
      // ManagedMediaSource tells us when it wants data; honour it so
      // iPhone does not fight the pump over memory/battery.
      this.mediaSource.addEventListener('startstreaming', () => { this.streaming = true; });
      this.mediaSource.addEventListener('endstreaming', () => { this.streaming = false; });
    }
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

  // Sequential SourceBuffer operations through one promise chain, so
  // appends and evictions can never collide mid-update.
  #append(data) {
    return this.#sbOp(async () => {
      try {
        await this.#sbOnce(() => this.sourceBuffer.appendBuffer(data));
      } catch (err) {
        if (err?.name !== 'QuotaExceededError') throw err;
        // Buffer full (high bitrate / small iPhone quota): drop what is
        // behind the playhead and retry once, then keep less ahead.
        this.bufferAheadTarget = Math.max(8, (this.bufferAheadTarget || BUFFER_AHEAD) / 2);
        const v = this.video;
        if (v.buffered.length && v.buffered.start(0) < v.currentTime - 2) {
          await this.#sbOnce(() => this.sourceBuffer.remove(
            v.buffered.start(0), Math.max(v.buffered.start(0), v.currentTime - 2)));
        }
        await this.#sbOnce(() => this.sourceBuffer.appendBuffer(data));
      }
    });
  }
  #remove(start, end) {
    return this.#sbOp(() => this.#sbOnce(() => this.sourceBuffer.remove(start, end)));
  }
  #sbOp(fn) {
    const run = (this.sbChain || Promise.resolve()).then(fn, fn);
    this.sbChain = run.catch(() => {});
    return run;
  }
  #sbOnce(fn) {
    return new Promise((resolve, reject) => {
      const sb = this.sourceBuffer;
      const done = () => { cleanup(); resolve(); };
      const fail = () => {
        cleanup();
        const err = new Error('sourcebuffer error');
        err.detail = `${this.codecString} videoError=${this.video.error?.code ?? '-'}`;
        reject(err);
      };
      const cleanup = () => {
        sb.removeEventListener('updateend', done);
        sb.removeEventListener('error', fail);
      };
      sb.addEventListener('updateend', done);
      sb.addEventListener('error', fail);
      try { fn(); } catch (err) { cleanup(); reject(err); }
    });
  }

  async #ensureCues(signal) {
    if (this.head.cues) return this.head.cues;
    const pos = this.head.seekPositions[ID.cues];
    if (pos === undefined) return null;
    try {
      const start = this.head.segmentDataStart + pos;
      let buf = await this.#fetchRange(start, start + 256 * 1024 - 1, signal);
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
      const start = Math.max(this.head.firstClusterOffset, estimate - 256 * 1024);
      const buf = await this.#fetchRange(start, start + 512 * 1024 - 1, signal);
      const found = this.#scanCluster(buf, start, position);
      if (found) {
        if (found.time <= position && position - found.time < 90) return found.offset;
        estimate += Math.floor((position - found.time) * bytesPerSec);
      } else {
        estimate += 512 * 1024;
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
    this.abort = new AbortController();
    const { signal } = this.abort;
    this.eof = false;
    this.pendingSeek = position;
    // Find the target cluster while the MediaSource opens / old buffer
    // clears — these waits used to stack up serially on every seek.
    const offsetPromise = this.#offsetFor(position, signal);
    await this.sourceOpen;
    if (gen !== this.generation) return;
    if (!initial && this.video.buffered.length) {
      await this.#remove(0, Infinity).catch(() => {});
    }
    if (gen !== this.generation) return;
    // Init segment once per MediaSource; re-appending it on every seek
    // is needless work and some Safari builds reject it mid-stream.
    if (!this.initAppended) {
      await this.#append(buildInit(this.meta));
      this.initAppended = true;
    }
    const offset = await offsetPromise;
    if (gen !== this.generation) return;
    // Reuse header bytes + the still-open header stream when the
    // target cluster is inside them: zero re-download on start.
    let buf;
    let fetchOffset;
    let stream = null;
    let streamEnd = -1;
    if (offset < this.headerEnd) {
      buf = this.headerBytes.subarray(offset);
      fetchOffset = this.headerEnd;
      stream = this.headerStream;
      streamEnd = this.headerStreamEnd;
      this.headerStream = null;
    } else {
      buf = new Uint8Array(0);
      fetchOffset = offset;
      this.headerStream?.cancel();
      this.headerStream = null;
    }
    this.#pump(gen, signal, buf, fetchOffset, stream, streamEnd);
  }

  // Stream bytes in, parse clusters as they arrive, emit a segment
  // at each keyframe boundary (>=2s) the moment it is complete.
  // Segments MUST start at a keyframe: MSE holds non-keyframe
  // segments until the next keyframe, which stalls the playhead.
  // Streaming (not whole-chunk download) is what makes start/seek
  // fast on slow links: the first GOP is parsed while it downloads.
  async #pump(gen, signal, initialBuf, fetchOffset, stream = null, streamEnd = -1) {
    const { video: vTrack, audio: aTrack } = this.meta;
    const audioRate = aTrack ? Math.round(aTrack.sampleRate || 44100) : 44100;
    const vFrameDur = vTrack.defaultDuration || 1 / 24;
    const aFrameDur = aTrack?.defaultDuration || 1024 / audioRate;
    let buf = initialBuf;
    let clusterTs = null; // inside a cluster when not null
    let vSamples = [];
    let aSamples = [];
    let nextVideoDts = null; // DTS continuity across segments
    let lastAudioPts = -Infinity;
    let firstSegment = true;
    const alive = () => gen === this.generation && !this.destroyed;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const inflate = async (data) => {
      const s = new Blob([data]).stream()
        .pipeThrough(new DecompressionStream('deflate'));
      return new Uint8Array(await new Response(s).arrayBuffer());
    };
    const pushRaw = async (raw) => {
      for (const s of raw) {
        const isVideo = s.track === vTrack.number;
        if (!isVideo && !(aTrack && s.track === aTrack.number)) continue;
        if (s.laceIndex) s.pts += s.laceIndex * (isVideo ? vFrameDur : aFrameDur);
        const track = isVideo ? vTrack : aTrack;
        if (track.compression === 0) s.data = await inflate(s.data); // zlib header compression
        (isVideo ? vSamples : aSamples).push(s);
      }
    };

    const emitReady = async (flush) => {
      while (vSamples.length && alive()) {
        const segStartPts = vSamples[0].pts;
        const segMinPts = Math.min(...vSamples.slice(0, 8).map((s) => s.pts));
        let j = -1;
        for (let i = 1; i < vSamples.length; i++) {
          if (vSamples[i].key && vSamples[i].pts - segStartPts >= SEG_SECONDS) { j = i; break; }
        }
        if (j === -1) {
          if (!flush) return;
          j = vSamples.length;
        }
        const segVideo = vSamples.slice(0, j);
        const boundary = j < vSamples.length
          ? vSamples[j].pts
          : Math.max(...segVideo.map((s) => s.pts)) + vFrameDur;
        // Wait for audio covering this segment, unless the film simply
        // has no audio there (parsed well past it already).
        if (!flush && aTrack) {
          const audioCovered = aSamples.length
            && aSamples[aSamples.length - 1].pts >= boundary - 0.15;
          const parsedPast = vSamples[vSamples.length - 1].pts > boundary + 5;
          if (!audioCovered && !parsedPast) return;
        }
        let segAudio = aSamples.filter((s) => s.pts < boundary && s.pts > lastAudioPts);
        if (firstSegment) {
          // Drop AAC priming / audio starting before the picture; a
          // negative tfdt here corrupted the whole audio track.
          segAudio = segAudio.filter((s) => s.pts >= segMinPts - aFrameDur && s.pts >= -0.001);
        }
        nextVideoDts = finishSamples(segVideo, boundary, vFrameDur, nextVideoDts);
        if (segAudio.length) {
          finishSamples(segAudio, boundary, aFrameDur, segAudio[0].pts);
          lastAudioPts = segAudio[segAudio.length - 1].pts;
        }
        await this.#append(buildSegment(++this.seq, segVideo, segAudio, audioRate));
        firstSegment = false;
        vSamples = vSamples.slice(j);
        aSamples = aSamples.filter((s) => s.pts >= boundary);
        this.#afterAppend();
      }
    };

    // Parallel Range slices, consumed strictly in order: slice N+1
    // downloads while slice N is parsed, so a per-connection speed
    // limit does not cap start/seek. Backpressure stops opening new
    // slices; in-flight ones pause via flow control when unread.
    const slices = [];
    let nextSliceOffset = stream ? streamEnd + 1 : fetchOffset;
    if (stream) slices.push(Promise.resolve(stream));
    const ensureSlices = () => {
      const aheadTarget = this.bufferAheadTarget || BUFFER_AHEAD;
      while (slices.length < PARALLEL
        && this.#bufferedAhead() <= aheadTarget
        && !(this.fileSize && nextSliceOffset >= this.fileSize)) {
        const start = nextSliceOffset;
        nextSliceOffset += SLICE;
        const opened = this.#openRange(start, start + SLICE - 1, signal);
        opened.catch(() => {}); // surfaced when awaited below
        slices.push(opened);
      }
    };
    let pendingRead = null;
    const startRead = () => {
      if (pendingRead) return;
      pendingRead = (async () => {
        while (true) {
          ensureSlices();
          if (!slices.length) return null; // EOF
          const current = await slices[0];
          const chunk = await current.read();
          if (chunk) { fetchOffset = current.pos; ensureSlices(); return chunk; }
          slices.shift();
          fetchOffset = current.pos;
          if (this.fileSize && fetchOffset >= this.fileSize && !slices.length) return null;
        }
      })();
      pendingRead.catch(() => {}); // surfaced when awaited below
    };

    try {
      startRead();
      while (alive()) {
        let pos = 0;
        let needMore = false;
        while (pos < buf.length) {
          // A complete segment is waiting: emit it before parsing more.
          if (vSamples.length > 24 && vSamples[vSamples.length - 1].key
            && vSamples[vSamples.length - 1].pts - vSamples[0].pts >= SEG_SECONDS) break;
          const head = elementHeader(buf, pos);
          if (!head) { needMore = true; break; }
          if (clusterTs === null) {
            if (head.id === ID.cluster) { clusterTs = 0; pos = head.dataStart; continue; }
            if (head.dataEnd < 0 || head.dataEnd > buf.length) { needMore = true; break; }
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
            await pushRaw(raw);
            if (!alive()) return;
          }
          pos = head.dataEnd;
        }
        buf = buf.subarray(pos);
        await emitReady(false);
        if (!alive()) return;
        if (!needMore && buf.length) {
          // Emit was waiting on audio; parse more of what we already
          // have. Guard against spinning when nothing can progress.
          if (pos === 0) {
            // fall through to read more below
          } else continue;
        }

        // Backpressure: plenty ahead (or iPhone asked us to stop and
        // we are not starving) -> idle instead of downloading more.
        const aheadTarget = this.bufferAheadTarget || BUFFER_AHEAD;
        if (this.#bufferedAhead() > aheadTarget
          || (this.isMMS && !this.streaming && this.#bufferedAhead() > 10)) {
          await sleep(300);
          continue;
        }
        startRead();
        const chunk = await pendingRead;
        pendingRead = null;
        if (!alive()) return;
        if (!chunk) break; // EOF
        startRead(); // keep downloading while we parse this piece
        if (!buf.length) buf = chunk;
        else {
          const merged = new Uint8Array(buf.length + chunk.length);
          merged.set(buf, 0);
          merged.set(chunk, buf.length);
          buf = merged;
        }
      }
      if (!alive()) return;
      await emitReady(true);
      this.eof = true;
      this.#afterAppend();
      if (this.mediaSource?.readyState === 'open') {
        try { this.mediaSource.endOfStream(); } catch { /* already ended */ }
      }
    } catch (err) {
      if (alive() && err?.name !== 'AbortError') {
        err.detail = err.detail || `${this.codecString} videoError=${this.video.error?.code ?? '-'}`;
        this.onError?.(err);
      }
    } finally {
      for (const opened of slices) opened.then((s) => s.cancel()).catch(() => {});
    }
  }

  #bufferedAhead() {
    const v = this.video;
    const at = Math.max(v.currentTime, this.pendingSeek || 0);
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= at + 1 && v.buffered.end(i) > at) {
        return v.buffered.end(i) - at;
      }
    }
    return 0;
  }

  #afterAppend() {
    const v = this.video;
    // Land the playhead on the seek target once it is buffered. If the
    // film's first frame presents after the target, land on it instead
    // of stalling in the gap before it.
    if (this.pendingSeek !== null && v.buffered.length) {
      const target = this.pendingSeek;
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.end(i) > target && v.buffered.start(i) <= target + 1) {
          this.pendingSeek = null;
          try { v.currentTime = Math.max(target, v.buffered.start(i)); } catch { /* metadata pending */ }
          break;
        }
      }
    }
    // Evict far-behind buffer so long films stay within quota.
    if (v.buffered.length && v.currentTime > 45
      && v.buffered.start(0) < v.currentTime - 35) {
      this.#remove(v.buffered.start(0), v.currentTime - 20).catch(() => {});
    }
  }
}
