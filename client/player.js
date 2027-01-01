import { parseSubtitles, cueAt, decodeSubtitleBytes } from './lib-subtitles.js';
import { t } from './i18n.js';
import { fmtTime } from './lib-sync.js';
import { TransmuxPlayer, transmuxSupported } from './lib-transmux.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export { esc };

// Video player with subtitle overlay. Control callbacks are supplied by the
// caller: solo handles them locally, room sends them to the Room DO.
export class Player {
  constructor(container, { canControl = true, locked = false, onCommand = null, onStall = null } = {}) {
    this.canControl = canControl;
    // Locked = room guest: no playback controls at all, and any play /
    // pause / seek the browser itself offers (Safari native fullscreen)
    // is snapped back to the authoritative room state.
    this.locked = locked;
    this.onCommand = onCommand;
    this.onStall = onStall;
    this.authoritative = null; // () => {state, position} supplied by room
    this.onUnauthorized = null;
    this.applying = 0; // >0 while we apply authoritative state ourselves
    this.knownDuration = 0;
    this.cues = [];
    container.innerHTML = `
      <div class="player-box">
        <div class="video-wrap">
          <video playsinline preload="auto" disablepictureinpicture controlslist="nodownload noplaybackrate"></video>
          <div class="subtitle-overlay"><span hidden></span></div>
        </div>
        <div class="controls">
          <button class="btn btn-small btn-primary" data-act="toggle" type="button"></button>
          <button class="btn btn-small" data-act="back10" type="button">↺ ${esc(t('back10'))}</button>
          <button class="btn btn-small" data-act="fwd10" type="button">${esc(t('fwd10'))} ↻</button>
          <input type="range" data-act="seek" min="0" max="1000" value="0" step="1" aria-label="${esc(t('seek') || 'Seek')}">
          <span class="time" dir="ltr">0:00 / 0:00</span>
          <select data-act="subtitle" title="${esc(t('subtitle'))}"></select>
          <label class="btn btn-small" data-role="upload-label" style="margin:0">${esc(t('uploadSubtitle'))}
            <input type="file" data-act="upload" accept=".srt,.vtt,.ass,.ssa" hidden></label>
          <span data-role="episode-controls" hidden>
            <button class="btn btn-small" data-act="prev-ep" type="button">⏮ ${esc(t('prevEpisode'))}</button>
            <select data-act="episode" title="${esc(t('episode'))}"></select>
            <button class="btn btn-small" data-act="next-ep" type="button">${esc(t('nextEpisode'))} ⏭</button>
          </span>
          <button class="btn btn-small btn-blue" data-act="fullscreen" type="button">${esc(t('fullscreen'))}</button>
        </div>
        <div class="next-card" data-role="next-card" hidden>
          <div data-role="next-text"></div>
        </div>
      </div>
      <p class="error" data-role="video-error" hidden></p>`;
    this.box = container.querySelector('.player-box');
    this.controls = container.querySelector('.controls');
    this.video = container.querySelector('video');
    this.overlay = container.querySelector('.subtitle-overlay span');
    this.toggleBtn = container.querySelector('[data-act="toggle"]');
    this.seekBar = container.querySelector('[data-act="seek"]');
    this.timeLabel = container.querySelector('.time');
    this.subSelect = container.querySelector('[data-act="subtitle"]');
    this.errorEl = container.querySelector('[data-role="video-error"]');
    this.episodeControls = container.querySelector('[data-role="episode-controls"]');
    this.episodeSelect = container.querySelector('[data-act="episode"]');
    this.nextCard = container.querySelector('[data-role="next-card"]');
    this.nextText = container.querySelector('[data-role="next-text"]');
    if (this.locked) {
      // Guest keeps only: time + fullscreen. No playback controls and no
      // subtitle buttons — the host picks the subtitle for everyone.
      for (const sel of ['[data-act="toggle"]', '[data-act="back10"]',
        '[data-act="fwd10"]', '[data-act="seek"]', '[data-role="episode-controls"]',
        '[data-act="subtitle"]', '[data-role="upload-label"]']) {
        const el = container.querySelector(sel);
        if (el) el.hidden = true;
      }
    }
    this.episodes = [];
    this.autoAdvance = true;
    this.currentEpisodeId = null;
    this.#bind(container);
    this.#syncToggle();
  }

  #bind(container) {
    const v = this.video;
    this.toggleBtn.addEventListener('click', () => {
      if (!this.canControl) return;
      // In a room the button follows authoritative intent: during the
      // buffer gate the video is held paused, but the intent is playing,
      // so the button must offer (and send) pause, not play again.
      const action = this.toggleIntent
        ? (this.toggleIntent === 'pause' ? 'pause' : 'play')
        : (v.paused ? 'play' : 'pause');
      this.#command(action);
    });
    this.seekBar.addEventListener('change', () => {
      const dur = this.duration();
      if (!this.canControl || !dur) return;
      this.#command('seek', (this.seekBar.value / 1000) * dur);
    });
    this.backBtn = container.querySelector('[data-act="back10"]');
    this.fwdBtn = container.querySelector('[data-act="fwd10"]');
    this.backBtn.addEventListener('click', () => this.#step(-10));
    this.fwdBtn.addEventListener('click', () => this.#step(10));
    this.#bindAutoHide(container);
    container.querySelector('[data-act="fullscreen"]').addEventListener('click',
      () => this.toggleFullscreen());
    // iPhone Safari has no element fullscreen: the video itself goes native
    // fullscreen, where only a native text track can show subtitles.
    v.addEventListener('webkitbeginfullscreen', () => {
      if (this.nativeTrack) this.nativeTrack.mode = 'showing';
    });
    v.addEventListener('webkitendfullscreen', () => {
      if (this.nativeTrack) this.nativeTrack.mode = 'hidden';
    });
    document.addEventListener('fullscreenchange', this.onFsChange = () => {
      if (!document.fullscreenElement) screen.orientation?.unlock?.();
      this.showControls();
    });
    this.subSelect.addEventListener('change', () => this.onSubtitlePick?.(this.subSelect.value || null));
    container.querySelector('[data-act="upload"]').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const text = decodeSubtitleBytes(new Uint8Array(await file.arrayBuffer()));
      const format = file.name.split('.').pop();
      if (this.onSubtitleUpload) {
        this.onSubtitleUpload({ name: file.name, format, text });
      } else {
        this.setCues(parseSubtitles(text, format));
      }
      this.subSelect.value = '';
    });
    v.addEventListener('play', () => { this.#syncToggle(); this.#scheduleHide(); });
    v.addEventListener('pause', () => { this.#syncToggle(); this.showControls(); });
    v.addEventListener('timeupdate', () => this.#tick());
    for (const ev of ['loadedmetadata', 'durationchange', 'loadeddata', 'canplay', 'seeked']) {
      v.addEventListener(ev, () => this.#tick());
    }
    v.addEventListener('error', () => {
      if (this.transmux) return; // transmux path reports its own errors
      // MEDIA_ERR_SRC_NOT_SUPPORTED (4): container/codec this browser
      // cannot play — say exactly that, not a vague Drive hint.
      this.errorEl.textContent = (this.unsupported || v.error?.code === 4)
        ? t('videoErrorFormat', (this.formatExt || 'MKV').toUpperCase())
        : t('videoError');
      this.errorEl.hidden = false;
    }, true);
    // Mid-play stall: 'waiting' that persists while the room says
    // playing. The room then freezes everyone until all are buffered.
    let stallTimer = null;
    const armStall = () => {
      clearTimeout(stallTimer);
      const at = v.currentTime;
      stallTimer = setTimeout(() => {
        // Only a real stall freezes the room: still dry AND the playhead
        // has not moved. Micro-stalls that recover on their own (<1.5s)
        // must not pause everyone.
        if (this.authoritative?.().state === 'playing' && v.readyState < 3
          && v.currentTime - at < 0.2) {
          this.onStall?.();
        }
      }, 1500);
    };
    container.querySelector('[data-act="prev-ep"]').addEventListener('click', () => this.#stepEpisode(-1));
    container.querySelector('[data-act="next-ep"]').addEventListener('click', () => this.#stepEpisode(1));
    this.episodeSelect.addEventListener('change', () => {
      if (this.canControl) this.onEpisodePick?.(this.episodeSelect.value);
    });
    v.addEventListener('ended', () => this.#handleEnded());
    v.addEventListener('waiting', armStall);
    v.addEventListener('playing', () => clearTimeout(stallTimer));
    if (this.locked) this.#bindLocked(v);
  }

  // Guest lock: the browser's own controls (Safari native fullscreen,
  // media keys, programmatic calls) must not move this viewer off the
  // room state. Snap back and let the room re-apply authoritative state.
  #bindLocked(v) {
    v.addEventListener('play', () => {
      if (!this.authoritative) return;
      const state = this.authoritative().state;
      // Muted play while buffering (gate / pre-buffer) is our own trick.
      if (state === 'playing' || (this.buffering && v.muted)) return;
      v.pause();
      this.onUnauthorized?.();
    });
    v.addEventListener('pause', () => {
      if (!this.authoritative || v.ended) return;
      if (this.authoritative().state === 'playing') {
        v.play().catch(() => {});
        this.onUnauthorized?.();
      }
    });
    v.addEventListener('seeking', () => {
      if (this.applying || !this.authoritative) return;
      const expected = this.authoritative().position;
      if (Math.abs(v.currentTime - expected) > 0.6) {
        this.seekAuthoritative(expected);
        this.onUnauthorized?.();
      }
    });
    v.addEventListener('ratechange', () => {
      // Drift correction sets playbackRate itself (applying flag covers it).
      if (!this.applying && Math.abs(v.playbackRate - 1) > 0.07) v.playbackRate = 1;
    });
  }

  playAuthoritative() {
    this.applying++;
    const done = () => { this.applying--; };
    const p = this.video.play();
    if (p) p.then(done, done); else done();
    return p;
  }

  pauseAuthoritative() {
    this.applying++;
    this.video.pause();
    queueMicrotask(() => { this.applying--; });
  }

  seekAuthoritative(position) {
    this.applying++;
    let done = false;
    const finish = () => { if (!done) { done = true; this.applying--; } };
    this.video.addEventListener('seeked', finish, { once: true });
    setTimeout(finish, 600);
    if (this.transmux) this.transmux.seek(position);
    else try { this.video.currentTime = position; } catch { finish(); }
  }

  setRateAuthoritative(rate) {
    this.applying++;
    this.video.playbackRate = rate;
    queueMicrotask(() => { this.applying--; });
  }

  // How many seconds are buffered ahead of `position` (gate readiness).
  bufferedAhead(position) {
    const v = this.video;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= position + 0.25 && v.buffered.end(i) > position) {
        return v.buffered.end(i) - position;
      }
    }
    return 0;
  }

  #step(delta) {
    if (!this.canControl) return;
    const v = this.video;
    const end = this.duration() || Infinity;
    this.#command('seek', Math.min(Math.max(v.currentTime + delta, 0), end));
  }

  // Control bar floats over the video: while playing it hides after ~3s
  // idle; mouse move / tap brings it back; paused it always stays.
  // A tap/click on the video only toggles the bar, never play/pause.
  #bindAutoHide(container) {
    const wrap = container.querySelector('.video-wrap');
    // Subtitle sits above the bar when shown, near the bottom when hidden.
    this.controlsObserver = new ResizeObserver(() => {
      this.box.style.setProperty('--controls-h', this.controls.offsetHeight + 'px');
    });
    this.controlsObserver.observe(this.controls);
    this.box.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'mouse') this.showControls();
    });
    let lastPointerType = 'mouse';
    wrap.addEventListener('pointerdown', (e) => { lastPointerType = e.pointerType; });
    wrap.addEventListener('click', () => {
      // Touch tap toggles the bar; desktop click only brings it back
      // (mouse move already showed it, idle timer hides it again).
      if (lastPointerType !== 'mouse'
        && !this.box.classList.contains('controls-hidden')) this.#hideControls();
      else this.showControls();
    });
    this.controls.addEventListener('pointerdown', () => this.showControls());
    this.controls.addEventListener('pointermove', () => this.showControls());
    this.controls.addEventListener('focusin', () => this.showControls());
  }

  showControls() {
    this.box.classList.remove('controls-hidden');
    this.#scheduleHide();
  }

  #hideControls() {
    clearTimeout(this.hideTimer);
    if (!this.video.paused) this.box.classList.add('controls-hidden');
  }

  #scheduleHide() {
    clearTimeout(this.hideTimer);
    if (this.video.paused) return;
    this.hideTimer = setTimeout(() => this.#hideControls(), 3000);
  }

  #command(action, position = null) {
    if (this.onCommand) this.onCommand(action, position);
    else if (action === 'play') this.video.play().catch(() => {});
    else if (action === 'pause') this.video.pause();
    else if (action === 'seek' && position !== null) {
      if (this.transmux) this.transmux.seek(position);
      else this.video.currentTime = position;
    }
  }


  #syncToggle() {
    const showPause = this.toggleIntent
      ? this.toggleIntent === 'pause' : !this.video.paused;
    this.toggleBtn.textContent = showPause ? '⏸ ' + t('pause') : '▶ ' + t('play');
  }

  setToggleIntent(intent) { // 'play' | 'pause' | null (solo)
    this.toggleIntent = intent;
    this.#syncToggle();
  }

  // Real media duration when the browser knows it; until then (streamed
  // files can report 0/Infinity for a while) the Drive metadata duration
  // keeps the clock and seek bar correct from the first second.
  duration() {
    const d = this.video.duration;
    if (isFinite(d) && d > 0) return d;
    return this.knownDuration > 0 ? this.knownDuration : 0;
  }

  load(url, durationMs = null, meta = null, startAt = 0) {
    this.errorEl.hidden = true;
    if (durationMs) this.knownDuration = durationMs / 1000;
    const name = meta?.name || meta?.videoName || '';
    this.formatExt = (name.match(/\.([a-z0-9]+)$/i) || [])[1] || '';
    const ext = this.formatExt.toLowerCase();
    const mime = meta?.mime || { mkv: 'video/x-matroska', avi: 'video/x-msvideo',
      mov: 'video/quicktime', webm: 'video/webm' }[ext] || '';
    const nativeOk = !mime || this.video.canPlayType(mime) !== '';
    // MKV where the browser cannot play it natively (Safari/iPhone):
    // transmux in-browser to fMP4/MSE (H.264+AAC only; other codecs get
    // a precise message). Chrome/Android keep the proven native path.
    // localStorage wp-force-transmux=1 forces it (tests / debugging).
    const force = (() => {
      try { return localStorage.getItem('wp-force-transmux') === '1'; }
      catch { return false; }
    })();
    const useTransmux = ext === 'mkv' && transmuxSupported() && (!nativeOk || force);
    if (this.transmux && this.transmuxUrl === url) { this.#tick(); return; }
    this.transmux?.destroy();
    this.transmux = null;
    this.transmuxUrl = null;
    this.unsupported = false;
    if (useTransmux) {
      this.transmuxUrl = url;
      this.transmux = new TransmuxPlayer(this.video, url, {
        duration: this.knownDuration || 0,
        onError: (err) => {
          if (err?.code === 'unsupported-codec') {
            this.unsupported = true; // room gate must not wait for us
            this.errorEl.textContent = t('videoErrorCodec',
              err.videoCodec || 'MKV', err.audioCodec || '');
          } else {
            this.errorEl.textContent = t('videoError');
          }
          // Tiny diagnostics line: a screenshot of the error then tells
          // us the exact codec/profile instead of another guessing round.
          if (err?.detail) this.errorEl.textContent += ` (${err.detail})`;
          this.errorEl.hidden = false;
          this.onTransmuxError?.(err);
        },
      });
      this.transmux.start(startAt);
      this.#tick();
      return;
    }
    // Early, honest detection for containers this browser cannot play
    // at all (AVI, or MKV with no MSE to transmux through).
    this.unsupported = !!mime && !nativeOk;
    if (this.unsupported) {
      this.errorEl.textContent = t('videoErrorFormat', this.formatExt.toUpperCase());
      this.errorEl.hidden = false;
    }
    if (this.video.getAttribute('src') !== url) this.video.src = url;
    this.#tick();
  }

  setSubtitleOptions(subtitles, chosenId) {
    this.subSelect.innerHTML = `<option value="">${esc(t('noSubtitle'))}</option>`
      + (subtitles || []).map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    this.subSelect.value = chosenId || '';
  }

  setCues(cues) {
    this.cues = cues || [];
    this.#syncNativeTrack();
    this.#renderCue();
  }

  // Mirror cues into a native text track (kept hidden; only shown inside
  // iPhone native fullscreen, where the custom overlay cannot appear).
  #syncNativeTrack() {
    const v = this.video;
    if (!v.addTextTrack || typeof VTTCue === 'undefined') return;
    if (!this.nativeTrack) {
      this.nativeTrack = v.addTextTrack('subtitles', 'Subtitles', '');
      this.nativeTrack.mode = 'hidden';
    }
    const track = this.nativeTrack;
    for (let i = track.cues.length - 1; i >= 0; i--) track.removeCue(track.cues[i]);
    for (const cue of this.cues) {
      try { track.addCue(new VTTCue(cue.start, cue.end, cue.text)); } catch { /* bad cue */ }
    }
  }

  async toggleFullscreen() {
    const v = this.video;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen)?.call(document);
      return;
    }
    if (this.box.requestFullscreen) {
      // Desktop, Android, iPad: whole player (overlay + controls) fullscreen.
      try { await this.box.requestFullscreen({ navigationUI: 'hide' }); }
      catch { try { await this.box.requestFullscreen(); } catch { /* denied */ } }
      // Best effort landscape on phones/tablets; ignored where not allowed.
      try { await screen.orientation?.lock?.('landscape'); } catch { /* portrait stays */ }
    } else if (this.box.webkitRequestFullscreen) {
      this.box.webkitRequestFullscreen();
    } else if (v.webkitEnterFullscreen) {
      // iPhone: native video fullscreen; native track carries subtitles.
      this.#syncNativeTrack();
      v.webkitEnterFullscreen();
    }
  }

  #tick() {
    const v = this.video;
    const dur = this.duration();
    const label = `${fmtTime(v.currentTime)} / ${fmtTime(dur)}`;
    if (this.timeLabel.textContent !== label) this.timeLabel.textContent = label;
    if (dur && document.activeElement !== this.seekBar) {
      const value = String(Math.min(1000, Math.max(0, Math.round((v.currentTime / dur) * 1000))));
      if (this.seekBar.value !== value) this.seekBar.value = value;
    }
    this.#renderCue();
    this.onTime?.(v.currentTime, dur);
  }

  #renderCue() {
    if (!this.cues.length) { this.overlay.hidden = true; return; }
    const cue = cueAt(this.cues, this.video.currentTime);
    if (cue) {
      this.overlay.textContent = cue.text;
      this.overlay.hidden = false;
    } else {
      this.overlay.hidden = true;
    }
  }

  setEpisodes(episodes, currentId) {
    this.episodes = episodes || [];
    this.currentEpisodeId = currentId;
    const isSeries = this.episodes.length > 1;
    this.episodeControls.hidden = !isSeries;
    if (isSeries) {
      this.episodeSelect.innerHTML = this.episodes.map((e) =>
        `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join('');
      this.episodeSelect.value = currentId;
    }
    this.cancelNext();
  }

  #episodeIndex() {
    return this.episodes.findIndex((e) => e.id === this.currentEpisodeId);
  }

  #nextEpisode() {
    const idx = this.#episodeIndex();
    return idx >= 0 && idx < this.episodes.length - 1 ? this.episodes[idx + 1] : null;
  }

  #stepEpisode(delta) {
    if (!this.canControl) return;
    const idx = this.#episodeIndex() + delta;
    if (idx >= 0 && idx < this.episodes.length) this.onEpisodePick?.(this.episodes[idx].id);
  }

  #handleEnded() {
    this.onEnded?.();
    const next = this.#nextEpisode();
    if (next && this.canControl && this.autoAdvance) {
      this.onEpisodePick?.(next.id);
    } else if (!next && this.episodes.length > 1) {
      this.showEndCard(t('seriesEnd'));
    }
  }

  showEndCard(text) {
    this.nextText.textContent = text;
    this.nextCard.hidden = false;
  }

  cancelNext() {
    if (this.nextCard) this.nextCard.hidden = true;
  }

  destroy() {
    document.removeEventListener('fullscreenchange', this.onFsChange);
    clearTimeout(this.hideTimer);
    this.controlsObserver?.disconnect();
    this.transmux?.destroy();
    this.transmux = null;
    this.cancelNext();
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
  }
}
