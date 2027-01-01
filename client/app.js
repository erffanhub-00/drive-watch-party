import { t, getLang, setLang } from './i18n.js';
import { Player, esc } from './player.js';
import { parseSubtitles } from './lib-subtitles.js';
import { expectedPosition, driftAction } from './lib-sync.js';

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
let toastTimer = null;
function toast(message) {
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function getProgress(titleId) {
  try { return JSON.parse(localStorage.getItem('wp-progress:' + titleId) || '{}'); }
  catch { return {}; }
}
function saveProgress(titleId, videoId, position, duration) {
  const progress = getProgress(titleId);
  progress[videoId] = {
    position, duration: duration || 0,
    watched: duration > 0 && position / duration >= 0.9,
  };
  progress.lastVideoId = videoId;
  localStorage.setItem('wp-progress:' + titleId, JSON.stringify(progress));
}
function continueEpisode(title) {
  const progress = getProgress(title.id);
  if (!progress.lastVideoId) return null;
  const idx = title.videos.findIndex((v) => v.id === progress.lastVideoId);
  if (idx === -1) return null;
  if (progress[progress.lastVideoId]?.watched && idx < title.videos.length - 1) {
    return title.videos[idx + 1];
  }
  return title.videos[idx];
}

document.getElementById('brand').textContent = '🎬 ' + t('appName');
const langBtn = document.getElementById('lang-toggle');
langBtn.textContent = t('langToggle');
langBtn.addEventListener('click', () => {
  setLang(getLang() === 'fa' ? 'en' : 'fa');
  location.reload();
});

const roomTokenFromPath = () => {
  const m = location.pathname.match(/^\/r\/(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
};

// ---------------- guest room ----------------
function roomClosedView(expired = false) {
  app.innerHTML = `
    <div class="card room-closed">
      <div class="room-closed-icon">🎬</div>
      <h1>${esc(t('roomClosedTitle'))}</h1>
      <p class="muted">${esc(t(expired ? 'roomExpiredHelp' : 'roomClosedHelp'))}</p>
    </div>`;
}

async function guestView(token) {
  const { status, data } = await api('/api/room/info?token=' + encodeURIComponent(token));
  if (status !== 200) return roomClosedView(true);
  // Refresh / returning guest: session cookie still valid -> straight
  // back into the room, same identity, no name/password re-entry.
  if (data.session?.name) {
    const { status: joinStatus, data: joined } = await api('/api/room/join', {
      method: 'POST', body: { token, name: data.session.name, password: '' },
    });
    if (joinStatus === 200) {
      return roomView({ token, media: joined.media, role: 'guest',
        name: data.session.name, onBack: () => location.reload() });
    }
    if (joined.error === 'room_ended') return roomClosedView(true);
  }
  app.innerHTML = `
    <div class="card">
      <h1>${esc(data.title)}</h1>
      <label>${esc(t('yourName'))}</label>
      <input type="text" id="guest-name" maxlength="40" autocomplete="name"
        value="${esc(localStorage.getItem('wp-guest-name') || '')}">
      ${data.passwordRequired ? `<label>${esc(t('roomPasswordLabel'))}</label>
      <input type="password" id="guest-password">` : ''}
      <p class="error" id="guest-error" hidden></p>
      <div class="row"><button class="btn btn-primary" id="guest-join" type="button">${esc(t('joinWatch'))}</button></div>
    </div>`;
  document.getElementById('guest-join').addEventListener('click', async () => {
    const name = document.getElementById('guest-name').value.trim();
    const password = document.getElementById('guest-password')?.value || '';
    const errEl = document.getElementById('guest-error');
    const { status: joinStatus, data: joined } = await api('/api/room/join', {
      method: 'POST', body: { token, name, password },
    });
    if (joinStatus !== 200) {
      if (joined.error === 'room_ended') return roomClosedView(true);
      errEl.textContent = joined.error === 'wrong_password' ? t('wrongRoomPassword')
        : joined.error === 'rate_limited' ? t('rateLimited') : t('roomEnded');
      errEl.hidden = false;
      return;
    }
    localStorage.setItem('wp-guest-name', name);
    roomView({ token, media: joined.media, role: 'guest', name,
      onBack: () => location.reload() });
  });
}

// ---------------- shared room view (host + guest) ----------------
// YouTube-like watch layout: large video window + tidy chat panel beside
// it (stacked below on mobile), same jellykit look.
// Host controls playback; guests only watch + chat. Play/seek start only
// after every viewer is buffered (server gate), then all start together.
function roomView({ token, media: initialMedia, role, name = '', container = app, presenceEl = null, onBack = null }) {
  let media = initialMedia;
  const myName = name || localStorage.getItem(role === 'host' ? 'wp-host-name' : 'wp-guest-name') || '';
  container.innerHTML = `
    <div class="watch-layout">
      <section class="watch-main card">
        ${role === 'guest' && onBack ? `<p class="watch-back"><button class="btn btn-small" id="room-leave" type="button">← ${esc(t('leaveRoom'))}</button></p>` : ''}
        <div id="player"></div>
        <div class="gate-banner" id="gate-banner" hidden>
          <span id="gate-text"></span>
          ${role === 'host' ? `<button class="btn btn-small" id="gate-skip" type="button">${esc(t('skipWaiting'))}</button>` : ''}
        </div>
        <h1 class="watch-title">${esc(media.title)}</h1>
        <p class="muted watch-file" data-role="video-name">${esc(media.videoName)}</p>
        ${role === 'guest' ? `<p class="muted">${esc(t('hostControls'))}</p>` : ''}
        ${presenceEl ? '' : `<div class="presence" id="presence"></div>`}
        <p class="error" id="room-error" hidden></p>
      </section>
      <aside class="chat-panel card" aria-label="${esc(t('chat'))}">
        <h2 class="chat-title">💬 ${esc(t('chat'))}</h2>
        <div class="chat-messages" id="chat-messages"></div>
        <form class="chat-form" id="chat-form">
          <input type="text" id="chat-input" maxlength="500" autocomplete="off"
            placeholder="${esc(t('chatPlaceholder'))}" aria-label="${esc(t('chatPlaceholder'))}">
          <button class="btn btn-primary btn-small" type="submit">${esc(t('send'))}</button>
        </form>
      </aside>
    </div>`;

  let ws = null;
  let clockOffset = 0;
  let playback = null;
  let waitingFor = [];
  let applyTimer = null;
  let gateTimer = null;
  let closed = false;
  let ended = false;
  let reconnectMs = 1000;
  const send = (obj) => ws?.readyState === 1 && ws.send(JSON.stringify(obj));

  container.querySelector('#room-leave')?.addEventListener('click', () => onBack?.());
  container.querySelector('#gate-skip')?.addEventListener('click',
    () => send({ type: 'command', action: 'skipGate' }));

  const player = new Player(container.querySelector('#player'), {
    canControl: role === 'host',
    locked: role === 'guest',
    onCommand: (action, position) => {
      // Host UI responds instantly; the gate broadcast right behind it
      // aligns everyone to the same start.
      if (action === 'pause') { player.setToggleIntent('play'); player.pauseAuthoritative(); }
      else if (action === 'seek' && position !== null) {
        player.seekAuthoritative(position);
        if (playback?.state !== 'paused') player.pauseAuthoritative();
      } else if (action === 'play') {
        player.setToggleIntent('pause');
        player.pauseAuthoritative(); // hold at position until gate opens
      }
      send({ type: 'command', action, position });
    },
    onStall: () => send({ type: 'stall' }),
  });
  const episodeDuration = (m) =>
    (m.episodes || []).find((e) => e.id === m.videoId)?.durationMs || m.durationMs || null;
  player.load(media.playbackUrl, episodeDuration(media), media);
  player.setEpisodes(media.episodes || [], media.videoId);
  if (role === 'guest') player.autoAdvance = false; // host drives auto-advance
  player.onEpisodePick = (videoId) => {
    if (role !== 'host') return;
    player.pauseAuthoritative();
    send({ type: 'command', action: 'episode', videoId });
  };
  // Host picks the subtitle (folder / extracted / own upload / none) and
  // it applies to everyone in the room, synced through the Room DO.
  // Guests have no subtitle buttons; they just see the host's choice.
  let appliedSubId = undefined;
  const applyRoomSubtitle = () => {
    const subId = media.defaultSubtitleId || null;
    if (subId === appliedSubId) return;
    appliedSubId = subId;
    if (role === 'host') player.setSubtitleOptions(media.subtitles, subId);
    loadSubtitle(media, subId, player);
  };
  if (role === 'host') {
    player.setSubtitleOptions(media.subtitles, media.defaultSubtitleId);
    player.onSubtitlePick = (subId) => {
      appliedSubId = subId || null;
      loadSubtitle(media, subId, player);
      send({ type: 'subtitle', subtitleId: subId || null });
    };
    player.onSubtitleUpload = async ({ name, format, text }) => {
      const { status } = await api('/api/room/subtitle-upload', {
        method: 'POST', body: { name, format, text },
      });
      if (status === 200) {
        appliedSubId = 'custom';
        player.setCues(parseSubtitles(text, format));
      }
    };
  }
  applyRoomSubtitle();

  // Tap-to-unlock: only shown if the browser blocks sound-on play
  // (e.g. guest refreshed mid-film). One tap, then exact sync resumes.
  const tapOverlay = document.createElement('button');
  tapOverlay.className = 'tap-overlay';
  tapOverlay.type = 'button';
  tapOverlay.textContent = '▶ ' + t('tapToContinue');
  tapOverlay.hidden = true;
  container.querySelector('.video-wrap').appendChild(tapOverlay);
  tapOverlay.addEventListener('click', () => {
    tapOverlay.hidden = true;
    if (playback) applyPlayback(playback, waitingFor, true);
  });

  const serverNow = () => Date.now() + clockOffset;
  player.authoritative = () => playback
    ? { state: playback.state, position: expectedPosition(playback, serverNow()) }
    : { state: 'paused', position: 0 };
  player.onUnauthorized = () => { if (playback) applyPlayback(playback, waitingFor, true); };

  // ---- chat (optimistic echo, reconciled by clientId) ----
  const chatBox = container.querySelector('#chat-messages');
  const chatInput = container.querySelector('#chat-input');
  const seenChat = new Set();
  function chatEl(msg) {
    const time = new Date(msg.at).toLocaleTimeString(
      getLang() === 'fa' ? 'fa-IR' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
    const el = document.createElement('div');
    el.className = 'chat-msg';
    el.dataset.chatId = msg.id;
    if (msg.clientId) el.dataset.clientId = msg.clientId;
    el.innerHTML = `<span class="chat-name">${esc(msg.name)}${msg.role === 'host'
      ? ` <span class="badge neutral">${esc(t('host'))}</span>` : ''}</span>
      <span class="chat-time" dir="ltr">${esc(time)}</span>
      <div class="chat-text">${esc(msg.text)}</div>`;
    return el;
  }
  function renderChatMessage(msg) {
    if (!msg || seenChat.has(msg.id)) return;
    seenChat.add(msg.id);
    chatBox.querySelector('.chat-empty')?.remove();
    const nearBottom = chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight < 80;
    // Replace my optimistic echo with the server copy.
    const optimistic = msg.clientId
      ? chatBox.querySelector(`[data-client-id="${CSS.escape(msg.clientId)}"]`) : null;
    if (optimistic) optimistic.replaceWith(chatEl(msg));
    else chatBox.appendChild(chatEl(msg));
    while (chatBox.children.length > 100) chatBox.firstChild.remove();
    if (nearBottom || optimistic) chatBox.scrollTop = chatBox.scrollHeight;
  }
  function renderChatHistory(messages) {
    chatBox.innerHTML = '';
    seenChat.clear();
    if (!messages?.length) {
      chatBox.innerHTML = `<p class="muted chat-empty">${esc(t('chatEmpty'))}</p>`;
      return;
    }
    messages.forEach(renderChatMessage);
    chatBox.scrollTop = chatBox.scrollHeight;
  }
  renderChatHistory([]);
  container.querySelector('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = chatInput.value.trim();
    if (!text || ws?.readyState !== 1) return;
    const clientId = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    renderChatMessage({ id: clientId, clientId, name: myName, role, text, at: Date.now() });
    send({ type: 'chat', text, clientId });
    chatInput.value = '';
    chatInput.focus();
  });

  // ---- authoritative playback + buffer gate ----
  const gateBanner = container.querySelector('#gate-banner');
  const gateText = container.querySelector('#gate-text');
  function renderGate() {
    const waiting = playback?.state === 'waiting';
    gateBanner.hidden = !waiting;
    if (waiting) gateText.textContent = t('waitingForAll', waitingFor);
  }

  // Buffering engine, shared by the gate and paused pre-buffering:
  // seek to the target, pull data in with muted play if the browser will
  // not buffer while paused, then hold PAUSED exactly at the target with
  // data ahead — so the joint start needs no seek and no rebuffer.
  // (Before: muted play ran past the target and the start seeked back,
  // which rebuffered and re-opened the gate — the visible stutter.)
  let bufferToken = 0;
  function bufferAt(position, onReady = null) {
    if (player.unsupported) { onReady?.(); return; } // cannot play here; don't freeze everyone
    const token = ++bufferToken;
    const v = player.video;
    clearInterval(gateTimer);
    player.buffering = true;
    if (Math.abs(v.currentTime - position) > 0.25) player.seekAuthoritative(position);
    const need = Math.min(1, Math.max(0.4, (player.duration() || position + 1) - position));
    const done = () => {
      clearInterval(gateTimer);
      player.buffering = false;
      if (!v.paused) player.pauseAuthoritative();
      if (Math.abs(v.currentTime - position) > 0.05) player.seekAuthoritative(position);
      v.muted = false;
      onReady?.();
    };
    const check = () => {
      if (token !== bufferToken || ended) { clearInterval(gateTimer); return; }
      if (player.unsupported) { done(); return; } // cannot play here; don't freeze everyone
      if (player.bufferedAhead(position) >= need
        || (v.readyState >= 4 && player.bufferedAhead(position) >= 0.5)) {
        done();
        return;
      }
      // Start pulling data immediately (no artificial wait): some
      // browsers barely buffer a paused seek on their own.
      if (v.paused) {
        v.muted = true;
        player.playAuthoritative()?.catch(() => {});
      }
    };
    gateTimer = setInterval(check, 100);
    check();
  }
  function stopBuffering() {
    bufferToken++;
    clearInterval(gateTimer);
    player.buffering = false;
    player.video.muted = false;
  }

  function applyPlayback(nextPlayback, nextWaitingFor = [], force = false) {
    if (!nextPlayback) return;
    if (!force && playback && nextPlayback.version < playback.version) return;
    // Same gate re-broadcast (someone else became ready): only the
    // waiting names changed — never re-seek/re-pause and restart buffering.
    if (!force && playback?.state === 'waiting' && nextPlayback.state === 'waiting'
      && playback.gate?.id === nextPlayback.gate?.id) {
      waitingFor = nextWaitingFor || [];
      renderGate();
      return;
    }
    playback = nextPlayback;
    waitingFor = nextWaitingFor || [];
    player.setToggleIntent(playback.state === 'paused' ? 'play' : 'pause');
    renderGate();
    clearTimeout(applyTimer);
    const v = player.video;
    if (playback.state === 'waiting') {
      // Gate: everyone buffers at the target, then all start together.
      const gateId = playback.gate.id;
      bufferAt(playback.position, () => send({ type: 'ready', gateId }));
      return;
    }
    stopBuffering();
    const waitMs = Math.max(0, playback.effectiveAt - serverNow());
    applyTimer = setTimeout(() => {
      if (ended || !playback) return;
      const target = expectedPosition(playback, serverNow());
      if (playback.state === 'playing') {
        if (Math.abs(v.currentTime - target) > 0.35) player.seekAuthoritative(target);
        player.playAuthoritative()?.catch((err) => {
          // Only a real autoplay block needs the tap; an interrupted
          // play() (pause/seek right behind it) must not show it.
          if (err?.name === 'NotAllowedError') tapOverlay.hidden = false;
        });
      } else {
        player.pauseAuthoritative();
        // Paused (incl. far seek while paused): pre-buffer at the target
        // now, so the host pressing Play starts everyone instantly.
        bufferAt(target);
      }
    }, waitMs);
  }

  function applyState(state) {
    if (state.chat) renderChatHistory(state.chat);
    if (state.media) {
      const changed = state.media.videoId !== media.videoId;
      const subsChanged = JSON.stringify(state.media.subtitles || [])
        !== JSON.stringify(media.subtitles || []);
      media = state.media;
      if (changed) {
        player.load(media.playbackUrl, episodeDuration(media), media);
        player.setEpisodes(media.episodes || [], media.videoId);
        const nameEl = container.querySelector('[data-role="video-name"]');
        if (nameEl) nameEl.textContent = media.videoName;
      }
      if (subsChanged && role === 'host') {
        player.setSubtitleOptions(media.subtitles, media.defaultSubtitleId);
      }
      applyRoomSubtitle();
    }
    applyPlayback(state.playback, state.waitingFor);
  }

  // Tight drift correction while playing.
  const driftTimer = setInterval(() => {
    if (!playback || playback.state !== 'playing' || player.video.paused) return;
    if (player.video.readyState < 3) return; // stall path handles this
    const expected = expectedPosition(playback, serverNow());
    const drift = expected - player.video.currentTime;
    const action = driftAction(drift);
    if (action.type === 'seek') {
      player.seekAuthoritative(expected);
      player.setRateAuthoritative(1);
    } else if (Math.abs(player.video.playbackRate - action.rate) > 0.005) {
      player.setRateAuthoritative(action.rate); // no rate churn every tick
    }
  }, 1500);

  function renderPresence(participants) {
    const el = presenceEl || container.querySelector('#presence');
    if (!el) return;
    const seen = new Set();
    const unique = participants.filter((p) => !seen.has(p.sid) && seen.add(p.sid));
    el.innerHTML = unique.map((p) => `
      <span class="person ${p.buffering ? 'buffering' : ''}">${esc(p.name)}${p.role === 'host'
        ? ` <span class="badge neutral">${esc(t('host'))}</span>` : ''}${p.buffering ? ' · ' + esc(t('buffering')) : ''}
        ${role === 'host' && p.role === 'guest'
          ? `<button class="btn btn-small" data-kick="${esc(p.sid)}" type="button">${esc(t('kick'))}</button>` : ''}
      </span>`).join('');
    el.querySelectorAll('[data-kick]').forEach((btn) => {
      btn.addEventListener('click', () => send({ type: 'kick', sid: btn.dataset.kick }));
    });
  }

  function showEnded(kind) {
    if (ended) return;
    ended = true;
    closed = true;
    clearInterval(driftTimer);
    clearInterval(gateTimer);
    clearTimeout(applyTimer);
    player.pauseAuthoritative();
    try { ws?.close(); } catch { /* gone */ }
    if (role === 'guest') {
      player.destroy();
      roomClosedView(kind !== 'ended');
      return;
    }
    const errEl = container.querySelector('#room-error');
    if (errEl) {
      errEl.textContent = kind === 'kicked' ? t('kicked') : t('roomEnded');
      errEl.hidden = false;
    }
  }

  function connect() {
    if (closed) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const hostName = role === 'host'
      ? `&name=${encodeURIComponent(localStorage.getItem('wp-host-name') || '')}` : '';
    ws = new WebSocket(`${proto}//${location.host}/api/room/ws?token=${encodeURIComponent(token)}${hostName}`);
    const pingSamples = [];
    let pingTimer = null;
    const ping = () => send({ type: 'ping', t0: Date.now() });
    ws.addEventListener('open', () => {
      reconnectMs = 1000;
      ping(); setTimeout(ping, 250); setTimeout(ping, 500);
      pingTimer = setInterval(ping, 15000); // clock stays honest
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'pong') {
        const rtt = Date.now() - msg.t0;
        pingSamples.push({ rtt, offset: msg.serverTime + rtt / 2 - Date.now() });
        if (pingSamples.length > 8) pingSamples.shift();
        clockOffset = [...pingSamples].sort((a, b) => a.rtt - b.rtt)[0].offset;
      } else if (msg.type === 'state') {
        applyState(msg);
      } else if (msg.type === 'playback') {
        applyPlayback(msg.playback, msg.waitingFor);
      } else if (msg.type === 'chat') {
        renderChatMessage(msg.message);
      } else if (msg.type === 'presence') {
        if (msg.waitingFor) { waitingFor = msg.waitingFor; renderGate(); }
        renderPresence(msg.participants);
      } else if (msg.type === 'ended' || msg.type === 'kicked') {
        showEnded(msg.type);
      }
    });
    ws.addEventListener('close', (event) => {
      clearInterval(pingTimer);
      if (closed || ended) return;
      // 4000 = replaced by my own newer socket; 4001 ended; 4003 kicked.
      if (event.code === 4000) return;
      if (event.code === 4001) return showEnded('ended');
      if (event.code === 4003) return showEnded('kicked');
      setTimeout(connect, reconnectMs); // reconnect + resync from server
      reconnectMs = Math.min(5000, reconnectMs * 2);
    });
  }
  connect();
  return () => {
    closed = true;
    clearInterval(driftTimer);
    clearInterval(gateTimer);
    clearTimeout(applyTimer);
    try { ws?.close(); } catch { /* gone */ }
    player.destroy();
  };
}

async function loadSubtitle(media, subId, player) {
  if (!subId) { player.setCues([]); return; }
  if (subId === 'custom') {
    const res = await fetch('/api/room/subtitle-content');
    if (!res.ok) { player.setCues([]); return; }
    const { name, format, text } = await res.json();
    player.setCues(parseSubtitles(text, format || (name.match(/\.([a-z]+)$/i) || [])[1] || 'srt'));
    return;
  }
  const sub = (media.subtitles || []).find((s) => s.id === subId);
  const res = await fetch(`/api/subtitle?titleId=${encodeURIComponent(media.titleId)}&subId=${encodeURIComponent(subId)}`);
  if (!res.ok) { player.setCues([]); return; }
  const text = await res.text();
  const format = (sub?.name.match(/\.([a-z]+)$/i) || [])[1] || 'srt';
  player.setCues(parseSubtitles(text, format));
}

// ---------------- login + wizard + panel ----------------
async function panelFlow() {
  const { status, data } = await api('/api/state');
  if (status === 401) return loginView();
  if (!data.setup) return wizardView(data.draft);
  return panelView(data);
}

function loginView() {
  app.innerHTML = `
    <div class="card">
      <h1>${esc(t('appName'))}</h1>
      <label>${esc(t('password'))}</label>
      <input type="password" id="login-password" autocomplete="current-password">
      <p class="error" id="login-error" hidden></p>
      <div class="row"><button class="btn btn-primary" id="login-btn" type="button">${esc(t('login'))}</button></div>
    </div>`;
  const submit = async () => {
    const password = document.getElementById('login-password').value;
    const { status, data } = await api('/api/login', { method: 'POST', body: { password } });
    if (status === 200) return panelFlow();
    const errEl = document.getElementById('login-error');
    errEl.textContent = data.error === 'rate_limited' ? t('rateLimited')
      : data.error === 'no_admin_password' ? t('noAdminPassword') : t('wrongPassword');
    errEl.hidden = false;
  };
  document.getElementById('login-btn').addEventListener('click', submit);
  document.getElementById('login-password').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
}

function wizardView(draft) {
  let step = draft?.step || 1;
  let folderLink = draft?.folderLink || '';
  let apiKey = '';
  let testCounts = null;

  const saveDraft = () => api('/api/setup/draft', { method: 'POST', body: { step, folderLink } });

  function render(errorCode = null) {
    const progress = [1, 2, 3].map((n) => `<span class="${n <= step ? 'done' : ''}"></span>`).join('');
    let body = '';
    if (step === 1) {
      body = `
        <h2>${esc(t('step1Title'))}</h2>
        <p class="muted">${esc(t('step1Help'))}</p>
        <ol class="guide">
          <li>${esc(t('step1Guide1'))}</li><li>${esc(t('step1Guide2'))}</li>
          <li>${esc(t('step1Guide3'))}</li><li>${esc(t('step1Guide4'))}</li>
        </ol>
        <p><a class="btn btn-blue btn-small" href="https://drive.google.com/drive/my-drive" target="_blank" rel="noopener">${esc(t('openDrive'))}</a></p>
        <label>${esc(t('folderLink'))}</label>
        <input type="text" id="wiz-folder" dir="ltr" value="${esc(folderLink)}" placeholder="https://drive.google.com/drive/folders/…">
        <div class="row"><button class="btn btn-primary" id="wiz-next" type="button">${esc(t('next'))}</button></div>`;
    } else if (step === 2) {
      body = `
        <h2>${esc(t('step2Title'))}</h2>
        <p class="muted">${esc(t('step2Help'))}</p>
        <ol class="guide">
          <li>${esc(t('step2Guide1'))}</li><li>${esc(t('step2Guide2'))}</li>
          <li>${esc(t('step2Guide3'))}</li><li>${esc(t('step2Guide4'))}</li>
          <li>${esc(t('step2Guide5'))}</li><li>${esc(t('step2Guide6'))}</li>
          <li>${esc(t('step2Guide7'))}</li>
        </ol>
        <p class="row">
          <a class="btn btn-blue btn-small" href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener">${esc(t('openCloudConsole'))}</a>
          <a class="btn btn-small" href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noopener">${esc(t('openDriveApi'))}</a>
        </p>
        <label>${esc(t('apiKey'))}</label>
        <input type="text" id="wiz-key" dir="ltr" value="${esc(apiKey)}" autocomplete="off">
        <div class="row">
          <button class="btn" id="wiz-back" type="button">${esc(t('back'))}</button>
          <button class="btn btn-primary" id="wiz-next" type="button">${esc(t('next'))}</button>
        </div>`;
    } else {
      body = `
        <h2>${esc(t('step3Title'))}</h2>
        <p class="muted">${esc(t('step3Help'))}</p>
        <p id="wiz-test-result">${testCounts ? `<span class="ok">${esc(t('testOk', testCounts))}</span>` : ''}</p>
        <div class="row">
          <button class="btn" id="wiz-back" type="button">${esc(t('back'))}</button>
          <button class="btn btn-blue" id="wiz-test" type="button">${esc(t('testConnection'))}</button>
          <button class="btn btn-primary" id="wiz-finish" type="button" ${testCounts ? '' : 'disabled'}>${esc(t('finish'))}</button>
        </div>`;
    }
    app.innerHTML = `
      <div class="card">
        <h1>${esc(t('setupTitle'))}</h1>
        <p class="muted">${esc(t('stepOf', step, 3))}</p>
        <div class="progress">${progress}</div>
        ${errorCode ? `<p class="error">${esc(t('err_' + errorCode))}</p>` : ''}
        ${body}
      </div>`;
    document.getElementById('wiz-back')?.addEventListener('click', () => {
      step -= 1; saveDraft(); render();
    });
    document.getElementById('wiz-next')?.addEventListener('click', () => {
      if (step === 1) {
        folderLink = document.getElementById('wiz-folder').value.trim();
        if (!/\/folders\/[A-Za-z0-9_-]{10,}/.test(folderLink) && !/^[A-Za-z0-9_-]{10,}$/.test(folderLink)) {
          return render('bad_folder_link');
        }
      } else if (step === 2) {
        apiKey = document.getElementById('wiz-key').value.trim();
        if (!apiKey) return render('api_key_missing');
      }
      step += 1; saveDraft(); render();
    });
    document.getElementById('wiz-test')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      e.target.textContent = t('testing');
      const { status, data } = await api('/api/setup/test', { method: 'POST', body: { folderLink, apiKey } });
      if (status === 200 && data.counts.videos > 0) {
        testCounts = data.counts;
        render();
      } else if (status === 200) {
        testCounts = null;
        render('empty');
      } else {
        testCounts = null;
        step = data.step || 1;
        saveDraft();
        render(data.error);
      }
    });
    document.getElementById('wiz-finish')?.addEventListener('click', async () => {
      const { status, data } = await api('/api/setup/finish', { method: 'POST', body: { folderLink, apiKey } });
      if (status === 200) panelFlow();
      else { step = data.step || 1; render(data.error); }
    });
  }
  render();
}

function fmtSize(bytes) {
  if (!bytes) return '';
  const gb = bytes / 1e9;
  return gb >= 1 ? gb.toFixed(2) + ' GB' : Math.round(bytes / 1e6) + ' MB';
}

async function panelView(state) {
  app.innerHTML = `<div class="card"><p class="muted">…</p></div>`;
  const { status, data: library } = await api('/api/library');
  if (status !== 200) {
    app.innerHTML = `<div class="card"><p class="error">${esc(t('err_' + (library.error || 'drive_error')))}</p></div>`;
    return;
  }
  let titles = library.titles;
  let activeRoom = state.activeRoom;
  let tab = 'movies';
  // Host refresh while in the room lands back in the room.
  let roomOpen = !!activeRoom
    && localStorage.getItem('wp-room-open') === activeRoom.token;
  let roomCleanup = null;

  function filmCard(title) {
    const video = title.videos[0];
    const meta = [
      title.videos.length > 1 ? `${title.videos.length} ${t('episodes')}` : '',
      video.durationMs ? Math.round(video.durationMs / 60000) + ' ' + t('minutes') : '',
      fmtSize(video.size),
    ].filter(Boolean).map((x) => `<bdi>${esc(x)}</bdi>`).join(' · ');
    return `
    <article class="film" data-title="${esc(title.id)}">
      <div class="poster">${title.poster ? `<img src="${esc(title.poster)}" alt="" loading="lazy" decoding="async" fetchpriority="low" width="640" height="360">` : '🎬'}</div>
      <div class="body">
        <h3>${esc(title.name)}</h3>
        ${meta ? `<div class="muted">${meta}</div>` : ''}
        ${video.compat === 'mkv' ? `<div><span class="badge">${esc(t('compatMkv'))}</span></div>`
          : video.compat === 'unsupported' ? `<div><span class="badge">${esc(t('compatUnsupported'))}</span></div>`
          : video.compat === 'uncertain' ? `<div><span class="badge">${esc(t('compatUncertain'))}</span></div>` : ''}
        <div class="row">
          <button class="btn btn-primary" data-room="${esc(title.id)}" type="button">${esc(t('watchWithFriends'))}</button>
          <button class="btn" data-solo="${esc(title.id)}" type="button">${esc(t('solo'))}</button>
        </div>
      </div>
    </article>`;
  }

  function render(filter = '') {
    if (roomCleanup) { roomCleanup(); roomCleanup = null; }
    if (roomOpen && activeRoom) localStorage.setItem('wp-room-open', activeRoom.token);
    else localStorage.removeItem('wp-room-open');
    const shown = titles.filter((title) =>
      title.name.toLowerCase().includes(filter.toLowerCase()));
    const invite = activeRoom ? `${location.origin}/r/${activeRoom.token}` : '';
    const tabBar = `
      <nav class="tabs">
        <button class="tab ${tab === 'movies' && !roomOpen ? 'active' : ''}" data-tab="movies" type="button">${esc(t('library'))}</button>
        <button class="tab ${tab === 'settings' && !roomOpen ? 'active' : ''}" data-tab="settings" type="button">${esc(t('settings'))}</button>
      </nav>`;
    let body = '';
    if (roomOpen && activeRoom) {
      // One room only: no room tab. Slim bar above the player, back keeps
      // the room alive for guests.
      body = `
      <div class="room-bar">
        <button class="btn" id="room-back" type="button">← ${esc(t('backToFilms'))}</button>
        <input type="text" id="invite-link" dir="ltr" readonly value="${esc(invite)}" aria-label="${esc(t('inviteLink'))}">
        <button class="btn btn-blue btn-small" id="copy-invite" type="button">${esc(t('copy'))}</button>
        <span class="presence" id="presence"></span>
        <input type="text" id="room-new-password" autocomplete="off"
          placeholder="${esc(t('changeRoomPassword'))}" aria-label="${esc(t('changeRoomPassword'))}">
        <button class="btn btn-small" id="room-password-apply" type="button">${esc(t('apply'))}</button>
        <button class="btn btn-pink btn-small" id="close-room" type="button">${esc(t('closeRoom'))}</button>
      </div>
      <div id="room-mount"></div>`;
    } else if (tab === 'movies') {
      body = `
      ${activeRoom ? `<div class="room-banner">
        <span>${esc(t('activeRoom'))}: ${esc(activeRoom.title)}</span>
        <button class="btn btn-primary btn-small" id="enter-room" type="button">${esc(t('enterRoom'))}</button>
      </div>` : ''}
      <div class="toolbar">
        <input type="text" id="search" placeholder="${esc(t('search'))}" value="${esc(filter)}">
        <button class="btn" id="refresh" type="button">${esc(t('refresh'))}</button>
      </div>
      <div class="grid">${shown.map(filmCard).join('') || `<p class="muted">${esc(t('emptyLibrary'))}</p>`}</div>`;
    } else {
      body = `
      <div class="card">
        <h2>${esc(t('settings'))}</h2>
        <label>${esc(t('yourName'))}</label>
        <input type="text" id="host-name-setting" maxlength="40" autocomplete="name"
          value="${esc(localStorage.getItem('wp-host-name') || '')}">
        <p class="muted">${esc(t('hostNameHelp'))}</p>
        <h3>${esc(t('changeConnection'))}</h3>
        <p class="muted">${esc(t('apiKeySaved', state.config.apiKeyLast4))}</p>
        <label>${esc(t('folderLink'))}</label>
        <input type="text" id="set-folder" dir="ltr" value="https://drive.google.com/drive/folders/${esc(state.config.folderId)}">
        <label>${esc(t('apiKey'))}</label>
        <input type="text" id="set-key" dir="ltr" autocomplete="off" placeholder="…${esc(state.config.apiKeyLast4)}">
        <p class="error" id="settings-error" hidden></p>
        <p class="ok" id="settings-ok" hidden></p>
        <div class="row">
          <button class="btn btn-blue" id="settings-save" type="button">${esc(t('testConnection'))} + ${esc(t('save'))}</button>
        </div>
        <p><button class="btn btn-small" id="open-extract" type="button">${esc(t('extract'))}</button></p>
        <div class="row">
          <button class="btn" id="logout" type="button">${esc(t('logout'))}</button>
          <button class="btn btn-pink" id="reset" type="button">${esc(t('resetSetup'))}</button>
        </div>
      </div>`;
    }
    app.innerHTML = tabBar + body + `
      <dialog id="extract-dialog"></dialog>
      <dialog id="host-name-dialog">
        <h2>${esc(t('hostNameTitle'))}</h2>
        <p class="muted">${esc(t('hostNameHelp'))}</p>
        <label>${esc(t('yourName'))}</label>
        <input type="text" id="host-name-input" maxlength="40" autocomplete="name">
        <div class="row">
          <button class="btn btn-primary" id="host-name-save" type="button">${esc(t('startWatch'))}</button>
          <button class="btn" id="host-name-cancel" type="button">${esc(t('cancel'))}</button>
        </div>
      </dialog>
`;
    bind(filter);
    if (roomOpen && activeRoom) mountRoom();
  }

  async function mountRoom() {
    const mount = document.getElementById('room-mount');
    if (!mount) return;
    const { status, data } = await api('/api/room/host-media');
    if (status !== 200) {
      activeRoom = null;
      roomOpen = false;
      render();
      return;
    }
    if (!document.getElementById('room-mount')) return; // tab switched meanwhile
    roomCleanup = roomView({ token: data.token, media: data.media, role: 'host', container: mount,
      presenceEl: document.getElementById('presence'),
      onBack: () => { roomOpen = false; tab = 'movies'; render(); } });
  }

  function startVideoId(titleId) {
    const title = titles.find((x) => x.id === titleId);
    return continueEpisode(title)?.id || title.videos[0].id;
  }
  function savedSubId(titleId) {
    return titles.find((x) => x.id === titleId)?.chosenSubtitleId || null;
  }

  function bind(filter) {
    document.querySelectorAll('.poster img').forEach((img) => {
      img.addEventListener('error', () => img.remove());
    });
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => { tab = btn.dataset.tab; roomOpen = false; render(filter); });
    });
    document.getElementById('search')?.addEventListener('input', (e) => {
      const value = e.target.value;
      render(value);
      const input = document.getElementById('search');
      input.focus();
      input.setSelectionRange(value.length, value.length);
    });
    document.getElementById('refresh')?.addEventListener('click', async () => {
      const { data } = await api('/api/library?refresh=1');
      if (data.titles) { titles = data.titles; library.fetchedAt = data.fetchedAt; library.refreshError = data.refreshError; }
      render(filter);
    });
    document.querySelectorAll('[data-solo]').forEach((btn) => {
      btn.addEventListener('click', () => soloView(btn.dataset.solo, startVideoId(btn.dataset.solo), savedSubId(btn.dataset.solo)));
    });
    document.querySelectorAll('[data-room]').forEach((btn) => {
      btn.addEventListener('click', () => createRoomDirect(btn.dataset.room));
    });
    document.getElementById('enter-room')?.addEventListener('click', async () => {
      if (!await ensureHostName()) return;
      roomOpen = true; render(filter);
    });
    document.getElementById('host-name-setting')?.addEventListener('change', (e) => {
      const name = e.target.value.trim().slice(0, 40);
      if (name) localStorage.setItem('wp-host-name', name);
      else localStorage.removeItem('wp-host-name');
    });
    document.getElementById('room-back')?.addEventListener('click', () => {
      roomOpen = false; tab = 'movies'; render(filter);
    });
    document.getElementById('copy-invite')?.addEventListener('click', async () => {
      await navigator.clipboard.writeText(document.getElementById('invite-link').value);
      toast(t('copied'));
    });
    document.getElementById('close-room')?.addEventListener('click', async () => {
      await api('/api/room/close', { method: 'POST', body: {} });
      activeRoom = null;
      roomOpen = false;
      tab = 'movies';
      render(filter);
    });
    document.getElementById('room-password-apply')?.addEventListener('click', async () => {
      const password = document.getElementById('room-new-password').value;
      const { data } = await api('/api/room/settings', { method: 'POST', body: { password } });
      toast(getLang() === 'fa' ? 'ذخیره شد' : 'Saved');
    });
    document.getElementById('settings-save')?.addEventListener('click', async () => {
      const folderLink = document.getElementById('set-folder').value;
      const apiKey = document.getElementById('set-key').value.trim();
      const { status, data } = await api('/api/settings/connection', {
        method: 'POST', body: { folderLink, apiKey },
      });
      const errEl = document.getElementById('settings-error');
      const okEl = document.getElementById('settings-ok');
      if (status === 200) {
        okEl.textContent = t('testOk', data.counts);
        okEl.hidden = false;
        errEl.hidden = true;
        setTimeout(() => panelFlow(), 900);
      } else {
        errEl.textContent = t('err_' + (data.error || 'drive_error'));
        errEl.hidden = false;
        okEl.hidden = true;
      }
    });
    document.getElementById('open-extract')?.addEventListener('click', () => extractDialog());
    document.getElementById('logout')?.addEventListener('click', async () => {
      await api('/api/logout', { method: 'POST', body: {} });
      loginView();
    });
    document.getElementById('reset')?.addEventListener('click', async () => {
      const password = prompt(t('resetConfirm'));
      if (!password) return;
      const { status } = await api('/api/reset', { method: 'POST', body: { password } });
      if (status === 200) panelFlow();
      else toast(t('wrongPassword'));
    });
  }

  // Host display name: asked once, remembered; guests see this exact name.
  function ensureHostName() {
    if ((localStorage.getItem('wp-host-name') || '').trim()) return Promise.resolve(true);
    const dialog = document.getElementById('host-name-dialog');
    const input = document.getElementById('host-name-input');
    return new Promise((resolve) => {
      const done = (ok) => { dialog.close(); resolve(ok); };
      document.getElementById('host-name-save').onclick = () => {
        const name = input.value.trim().slice(0, 40);
        if (!name) { input.focus(); return; }
        localStorage.setItem('wp-host-name', name);
        done(true);
      };
      document.getElementById('host-name-cancel').onclick = () => done(false);
      input.onkeydown = (e) => {
        if (e.key === 'Enter') document.getElementById('host-name-save').click();
      };
      dialog.oncancel = () => resolve(false);
      dialog.showModal();
      input.focus();
    });
  }

  async function createRoomDirect(titleId) {
    if (!await ensureHostName()) return;
    const title = titles.find((x) => x.id === titleId);
    if (activeRoom && activeRoom.titleId === titleId) {
      roomOpen = true; // same film: back into the existing room
      render();
      return;
    }
    if (activeRoom) {
      const { data } = await api('/api/room/host-media');
      if (data.guests > 0 && !confirm(t('replaceRoomConfirm'))) return;
    }
    const { status, data } = await api('/api/room/create', {
      method: 'POST',
      body: {
        titleId, videoId: startVideoId(titleId), subtitleId: savedSubId(titleId),
        password: '',
      },
    });
    if (status === 200) {
      activeRoom = { token: data.token, titleId, title: title.name };
      roomOpen = true;
      render();
    }
  }

  function extractDialog() {
    const dialog = document.getElementById('extract-dialog');
    dialog.innerHTML = `
      <h2>${esc(t('extractTitle'))}</h2>
      <p class="muted">${esc(t('extractHelp'))}</p>
      <label>${esc(t('library'))}</label>
      <select id="extract-title">${titles.map((x) =>
        `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('')}</select>
      <label class="btn btn-blue">${esc(t('chooseFile'))}
        <input type="file" id="extract-file" accept=".mkv,.webm,video/x-matroska" hidden></label>
      <div id="extract-tracks"></div>
      <p class="error" id="extract-error" hidden></p>
      <p class="ok" id="extract-ok" hidden></p>
      <div class="row"><button class="btn" id="extract-cancel" type="button">${esc(t('cancel'))}</button></div>`;
    dialog.showModal();
    dialog.querySelector('#extract-cancel').addEventListener('click', () => dialog.close());
    dialog.querySelector('#extract-file').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const errEl = dialog.querySelector('#extract-error');
      const okEl = dialog.querySelector('#extract-ok');
      const tracksEl = dialog.querySelector('#extract-tracks');
      errEl.hidden = true; okEl.hidden = true; tracksEl.innerHTML = '';
      try {
        if (!window.__mkvSubs) {
          await new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = '/js/extract.bundle.js?v=6';
            script.onload = resolve;
            script.onerror = reject;
            document.head.appendChild(script);
          });
        }
        const mkv = await window.__mkvSubs.openMkv(file);
        const tracks = mkv.subtitleTracks || [];
        const supported = tracks.filter((track) => track.format);
        if (!tracks.length) { errEl.textContent = t('extractNoTracks'); errEl.hidden = false; return; }
        if (!supported.length) { errEl.textContent = t('extractImageTracks'); errEl.hidden = false; return; }
        tracksEl.innerHTML = supported.map((track) => `
          <div class="row">
            <span>${esc(t('track'))} ${track.number}: ${esc(track.name || track.language || track.languageBcp47 || '')} (${esc(track.format)})</span>
            <button class="btn btn-green btn-small" data-track="${track.number}" type="button">${esc(t('extract'))}</button>
          </div>`).join('');
        tracksEl.querySelectorAll('[data-track]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            btn.textContent = t('extracting');
            try {
              const { subtitles, failures } = await mkv.extract({
                tracks: [Number(btn.dataset.track)], workers: 0,
              });
              if (!subtitles.length) throw new Error(failures?.[0]?.error?.message || 'failed');
              const sub = subtitles[0];
              const name = (sub.track.name || sub.track.language || ('Track ' + sub.track.number))
                + ' (' + t('extractedTag') + ').' + sub.format;
              const { status } = await api('/api/extracted', {
                method: 'POST',
                body: { titleId: dialog.querySelector('#extract-title').value, name, format: sub.format, text: sub.text },
              });
              if (status !== 200) throw new Error('save failed');
              okEl.textContent = t('extractDone');
              okEl.hidden = false;
              setTimeout(() => { dialog.close(); panelFlow(); }, 900);
            } catch {
              errEl.textContent = t('extractFailed');
              errEl.hidden = false;
              btn.disabled = false;
              btn.textContent = t('extract');
            }
          });
        });
      } catch {
        errEl.textContent = t('extractFailed');
        errEl.hidden = false;
      }
    });
  }

  render();
}

async function soloView(titleId, videoId, subtitleId) {
  const { status, data } = await api('/api/solo', { method: 'POST', body: { titleId, videoId } });
  if (status !== 200) { toast(t('err_drive_error')); return; }
  app.innerHTML = `
    <div class="card watch-main">
      <p class="watch-back"><button class="btn btn-small" id="solo-back" type="button">← ${esc(t('backToFilms'))}</button></p>
      <div id="player"></div>
      <h1 class="watch-title">${esc(data.title)}</h1>
      <p class="muted watch-file" data-role="video-name">${esc(data.videoName)}</p>
    </div>`;
  const media = {
    titleId, title: data.title, videoName: data.videoName, videoId: data.videoId,
    mime: data.mime, compat: data.compat,
    playbackUrl: data.playbackUrl, episodes: data.episodes || [],
    subtitles: data.subtitles,
    defaultSubtitleId: subtitleId ?? data.chosenSubtitleId,
  };
  const goBack = () => { player.destroy(); panelFlow(); };
  const player = new Player(document.getElementById('player'), { canControl: true });
  document.getElementById('solo-back').addEventListener('click', goBack);
  player.setSubtitleOptions(media.subtitles, media.defaultSubtitleId);
  loadSubtitle(media, media.defaultSubtitleId, player);
  player.onSubtitlePick = async (subId) => {
    loadSubtitle(media, subId, player);
    await api('/api/choice', { method: 'POST', body: { titleId, subtitleId: subId } });
  };

  let currentId = null;
  let lastSave = 0;
  function playEpisode(episodeId) {
    const episode = media.episodes.find((e) => e.id === episodeId)
      || { id: media.videoId, name: media.videoName, playbackUrl: media.playbackUrl };
    currentId = episode.id;
    document.querySelector('[data-role="video-name"]').textContent = episode.name;
    player.setEpisodes(media.episodes, currentId);
    const progress = getProgress(titleId)[currentId];
    const resumeAt = progress && !progress.watched ? progress.position : 0;
    const startAt = resumeAt > 5 ? resumeAt : 0;
    player.load(episode.playbackUrl, episode.durationMs || data.durationMs || null, episode, startAt);
    if (!player.transmux && startAt) {
      player.video.addEventListener('loadedmetadata', () => {
        if (startAt < player.duration() - 10) player.video.currentTime = startAt;
      }, { once: true });
    }
    player.video.play().catch(() => {});
  }
  player.onEpisodePick = playEpisode;
  player.onTime = (time, duration) => {
    if (currentId && Math.abs(time - lastSave) > 5) {
      lastSave = time;
      saveProgress(titleId, currentId, time, duration);
    }
  };
  player.onEnded = () => {
    if (currentId) saveProgress(titleId, currentId, player.duration(), player.duration());
  };
  playEpisode(media.videoId);
}

const token = roomTokenFromPath();
if (token) guestView(token);
else panelFlow();
