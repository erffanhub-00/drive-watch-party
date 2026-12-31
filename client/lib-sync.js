// Pure sync logic shared by Room DO, browser client and tests.

// playback: {state:'playing'|'paused'|'waiting', position, effectiveAt,
//            rate, version, gate?}
// position is the media position at effectiveAt (server clock ms).
// 'waiting' = buffer gate: everyone paused at position until all viewers
// report buffered, then the DO schedules 'playing' from that position.
export function expectedPosition(playback, serverNow) {
  if (playback.state !== 'playing') return playback.position;
  const elapsed = Math.max(0, (serverNow - playback.effectiveAt) / 1000);
  return playback.position + elapsed * (playback.rate || 1);
}

// Pause is scheduled a hair in the future so every client stops at the
// same frame; play/seek go through the buffer gate instead (Room DO).
export function applyPause(playback, now) {
  const delay = 120;
  const current = expectedPosition(playback, now);
  const pos = playback.state === 'playing'
    ? current + (delay / 1000) * (playback.rate || 1)
    : playback.position;
  return {
    state: 'paused', position: pos, effectiveAt: now + delay,
    rate: playback.rate || 1, version: (playback.version || 0) + 1, gate: null,
  };
}

// Gate state: paused at position while viewers buffer.
export function gatePlayback(playback, position, gateId, deadline) {
  return {
    state: 'waiting', position: Math.max(0, position),
    effectiveAt: deadline, rate: 1,
    version: (playback.version || 0) + 1,
    gate: { id: gateId, deadline },
  };
}

// Everyone starts together: playing scheduled a short lead ahead so the
// broadcast reaches every client before the start moment.
export function startPlayback(playback, now, leadMs = 300) {
  return {
    state: 'playing', position: playback.position,
    effectiveAt: now + leadMs, rate: 1,
    version: (playback.version || 0) + 1, gate: null,
  };
}

// Drift correction decision for a client.
// drift = expected - actual (seconds). Positive: client is behind.
export function driftAction(driftSeconds) {
  const abs = Math.abs(driftSeconds);
  if (abs < 0.15) return { type: 'none', rate: 1 };
  if (abs <= 1.2) {
    // Gentle rate nudge only; a seek (visible judder + rebuffer) is
    // reserved for drift a rate change cannot close quickly.
    const rate = Math.min(1.04, Math.max(0.96, 1 + driftSeconds * 0.08));
    return { type: 'rate', rate };
  }
  return { type: 'seek', rate: 1 };
}

export function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
}

export function cleanChatText(text) {
  return String(text || '').trim().slice(0, 500);
}
