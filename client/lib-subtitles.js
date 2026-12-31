// Subtitle parsing + decoding, shared by browser, worker and tests.

export function decodeSubtitleBytes(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // Strip UTF-8 BOM.
  const body = u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf ? u8.subarray(3) : u8;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    // Persian subtitles are very often Windows-1256.
    try {
      // Normalize Arabic yeh/kaf variants to Persian forms for display.
      return new TextDecoder('windows-1256').decode(body).replace(/ي/g, 'ی').replace(/ك/g, 'ک');
    } catch {
      return new TextDecoder('utf-8').decode(body);
    }
  }
}

function parseTime(s) {
  const m = String(s).trim().match(/(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/);
  if (!m) return null;
  const [, h, min, sec, ms] = m;
  return (+(h || 0)) * 3600 + (+min) * 60 + (+sec) + (+ms.padEnd(3, '0')) / 1000;
}

function cleanText(s) {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\N/g, '\n')
    .replace(/\\h/g, ' ')
    .trim();
}

// Returns [{start, end, text}] sorted by start. Supports SRT, VTT, ASS/SSA.
export function parseSubtitles(text, formatHint = '') {
  const src = String(text || '').replace(/\r\n?/g, '\n');
  const fmt = formatHint.toLowerCase().replace('.', '');
  if (fmt === 'ass' || fmt === 'ssa' || /\[Script Info\]/i.test(src)) return parseAss(src);
  const cues = [];
  for (const block of src.split(/\n\n+/)) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    const timingIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingIdx === -1) continue;
    const [a, b] = lines[timingIdx].split('-->');
    const start = parseTime(a);
    const end = parseTime(b);
    if (start === null || end === null) continue;
    const body = cleanText(lines.slice(timingIdx + 1).join('\n'));
    if (body) cues.push({ start, end, text: body });
  }
  return cues.sort((x, y) => x.start - y.start);
}

function parseAss(src) {
  const cues = [];
  let fields = null;
  for (const line of src.split('\n')) {
    if (/^Format:/i.test(line)) {
      fields = line.slice(7).split(',').map((f) => f.trim().toLowerCase());
    } else if (/^Dialogue:/i.test(line) && fields) {
      const rest = line.slice(9);
      // Text is the last field and may contain commas.
      const parts = [];
      let cur = rest;
      for (let i = 0; i < fields.length - 1; i++) {
        const idx = cur.indexOf(',');
        if (idx === -1) break;
        parts.push(cur.slice(0, idx));
        cur = cur.slice(idx + 1);
      }
      parts.push(cur);
      const get = (name) => parts[fields.indexOf(name)] ?? '';
      const start = parseTime(get('start'));
      const end = parseTime(get('end'));
      const body = cleanText(get('text'));
      if (start !== null && end !== null && body) cues.push({ start, end, text: body });
    }
  }
  return cues.sort((x, y) => x.start - y.start);
}

export function cueAt(cues, time) {
  // Binary search for the last cue starting at or before time.
  let lo = 0, hi = cues.length - 1, found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= time) { found = cues[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return found && time <= found.end ? found : null;
}
