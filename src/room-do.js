import { DurableObject } from 'cloudflare:workers';
import {
  applyPause, gatePlayback, startPlayback, expectedPosition, cleanChatText,
} from '../client/lib-sync.js';
import { verifyPassword, signStreamToken } from './auth.js';
import { normalizeMedia } from './drive.js';

// One room = one Durable Object. Authoritative playback state lives here;
// presence is derived from live sockets, never persisted.
//
// Playback model (host controls, guests only watch + chat):
// - Host play / seek-while-playing / episode change / mid-play stall opens
//   a buffer GATE: everyone pauses at the target position, clients report
//   "ready" once buffered there, and only when ALL connected viewers are
//   ready does the DO schedule a joint start (short lead, server clock).
// - Gate timeout (alarm) or host "skip waiting" starts anyway, so one
//   stuck/dead connection can never freeze the room forever.
// - Pause is scheduled 150ms ahead so all clients stop on the same frame.
//
// Room/chat are cached in memory: the hot paths (chat, commands, ready)
// never re-read storage or re-sign stream tokens, so messages broadcast
// immediately. Storage is the hibernation fallback.
const CHAT_KEEP = 50;
const GATE_TIMEOUT_MS = 10_000;
// After a gate completes, ignore stall reports briefly: a viewer who is
// still catching up must not immediately re-freeze everyone (gate loop).
const STALL_COOLDOWN_MS = 2500;

export class RoomDO extends DurableObject {
  #room = null; // raw persisted room (media urls may be legacy)
  #chat = null;
  #lastGateEndAt = 0;
  #mediaCache = null; // {key, media} normalized with signed stream urls
  #tokenCache = new Map();

  async init(room, chat = []) {
    this.#room = room;
    this.#chat = chat.slice(-CHAT_KEEP);
    this.#mediaCache = null;
    await this.ctx.storage.put('room', room);
    await this.ctx.storage.put('chat', this.#chat);
    await this.ctx.storage.delete('blocked');
    await this.ctx.storage.delete('customSubtitle');
  }

  async #load() {
    if (!this.#room) this.#room = (await this.ctx.storage.get('room')) || null;
    return this.#room;
  }

  async #save() {
    await this.ctx.storage.put('room', this.#room);
  }

  // Host-uploaded subtitle for this room (guests just see it).
  async setCustomSubtitle(sub) {
    await this.ctx.storage.put('customSubtitle', sub);
    const room = await this.#load();
    if (room) {
      room.media = { ...room.media, defaultSubtitleId: 'custom' };
      await this.#save();
      this.#broadcast(await this.#stateMsg());
    }
  }

  async getCustomSubtitle() {
    return (await this.ctx.storage.get('customSubtitle')) || null;
  }

  async getChat() {
    if (!this.#chat) this.#chat = (await this.ctx.storage.get('chat')) || [];
    return this.#chat;
  }

  async #tokenFor(fileId) {
    const key = Math.floor(Date.now() / (8 * 3600_000)) + ':' + fileId;
    if (!this.#tokenCache.has(key)) {
      this.#tokenCache.clear();
      this.#tokenCache.set(key, await signStreamToken(this.env.ADMIN_PASSWORD, fileId));
    }
    return this.#tokenCache.get(key);
  }

  async #media() {
    const room = this.#room;
    const key = room.media.videoId + '|' + (room.media.episodes || []).map((e) => e.id).join(',')
      + '|' + (room.media.defaultSubtitleId || '')
      + '|' + (room.media.subtitles || []).map((sub) => sub.id).join(',');
    if (this.#mediaCache?.key === key) return this.#mediaCache.media;
    const ids = [room.media.videoId, ...(room.media.episodes || []).map((e) => e.id)];
    const tokens = new Map(await Promise.all(
      [...new Set(ids)].map(async (id) => [id, await this.#tokenFor(id)])));
    const media = normalizeMedia(room.media, (id) => tokens.get(id) || '');
    this.#mediaCache = { key, media };
    return media;
  }

  async getRoom() {
    const room = await this.#load();
    if (!room) return null;
    return { ...room, media: await this.#media() };
  }

  // Live viewers, one entry per identity: a refresh replaces the old
  // socket, and presence never lists the same person twice.
  #viewers() {
    const bySid = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      const att = ws.deserializeAttachment() || {};
      if (att.sid) bySid.set(att.sid, { ws, att });
    }
    return [...bySid.values()];
  }

  #waitingFor() {
    const gate = this.#room?.playback?.gate;
    if (!gate) return [];
    return this.#viewers()
      .filter(({ att }) => att.readyGate !== gate.id)
      .map(({ att }) => att.name || '');
  }

  #playbackMsg() {
    return {
      type: 'playback', playback: this.#room.playback,
      waitingFor: this.#waitingFor(), serverTime: Date.now(),
    };
  }

  async #stateMsg(extra = {}) {
    return {
      type: 'state', playback: this.#room.playback,
      media: await this.#media(), status: this.#room.status,
      waitingFor: this.#waitingFor(), serverTime: Date.now(), ...extra,
    };
  }

  async guestCount() {
    return this.#viewers().filter(({ att }) => att.role === 'guest').length;
  }

  async info() {
    const room = await this.#load();
    if (!room) return null;
    return {
      status: room.status,
      title: room.media.title,
      passwordRequired: !!room.passwordHash,
    };
  }

  // trusted = returning guest with a valid session cookie for this room
  // (refresh): no password re-entry.
  async join(password, ip, trusted = false) {
    const room = await this.#load();
    if (!room || room.status !== 'active') return { ok: false, code: 'room_ended' };
    if (room.passwordHash && !trusted) {
      const blockedFor = await this.#attemptBlocked(ip);
      if (blockedFor) return { ok: false, code: 'rate_limited', retryAfterSec: blockedFor };
      const ok = await verifyPassword(password || '', room.passwordHash);
      if (!ok) {
        await this.#recordAttempt(ip);
        return { ok: false, code: 'wrong_password' };
      }
    }
    return { ok: true, media: await this.#media(), playback: room.playback };
  }

  async #attemptBlocked(ip) {
    const rec = await this.ctx.storage.get('attempts:' + ip);
    return rec?.until > Date.now() ? Math.ceil((rec.until - Date.now()) / 1000) : 0;
  }

  async #recordAttempt(ip) {
    const key = 'attempts:' + ip;
    const now = Date.now();
    let rec = (await this.ctx.storage.get(key)) || { count: 0, until: 0, windowStart: now };
    if (now - rec.windowStart > 15 * 60_000) rec = { count: 0, until: 0, windowStart: now };
    rec.count += 1;
    if (rec.count >= 5) rec.until = now + 15 * 60_000;
    await this.ctx.storage.put(key, rec);
  }

  async updateSettings({ passwordHash }) {
    const room = await this.#load();
    if (!room) return null;
    if (passwordHash !== undefined) room.passwordHash = passwordHash;
    await this.#save();
    return { passwordRequired: !!room.passwordHash };
  }

  async close() {
    const room = await this.#load();
    if (!room) return;
    room.status = 'ended';
    room.playback = { ...room.playback, state: 'paused', gate: null };
    await this.#save();
    this.#chat = [];
    await this.ctx.storage.delete('chat');
    this.#broadcast({ type: 'ended' });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(4001, 'room ended'); } catch { /* already closed */ }
    }
  }

  async fetch(request) {
    const room = await this.#load();
    if (!room || room.status !== 'active') return new Response('room ended', { status: 410 });
    const url = new URL(request.url);
    const role = url.searchParams.get('role') === 'host' ? 'host' : 'guest';
    const name = (url.searchParams.get('name') || '').slice(0, 40);
    const sid = url.searchParams.get('sid') || '';
    const blocked = (await this.ctx.storage.get('blocked')) || [];
    if (role === 'guest' && blocked.includes(sid)) return new Response('kicked', { status: 403 });

    // Same identity reconnecting (refresh / second tab) replaces the old
    // socket instead of adding a duplicate viewer.
    for (const other of this.ctx.getWebSockets()) {
      if ((other.deserializeAttachment() || {}).sid === sid) {
        try { other.close(4000, 'replaced'); } catch { /* gone */ }
      }
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ sid, name, role, readyGate: null, chatTimes: [] });
    if (!room.playback.gate) await this.ctx.storage.deleteAlarm();

    server.send(JSON.stringify(await this.#stateMsg({ chat: await this.getChat() })));
    this.#broadcastPresence();
    this.#checkGate(); // a viewer leaving/joining can complete the gate
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---- buffer gate ----
  async #openGate(position) {
    const gateId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    this.#room.playback = gatePlayback(
      this.#room.playback, position, gateId, Date.now() + GATE_TIMEOUT_MS);
    for (const { ws, att } of this.#viewers()) {
      att.readyGate = null;
      ws.serializeAttachment(att);
    }
    // Broadcast first, persist after: storage latency must never delay
    // the command reaching the viewers.
    this.#broadcast(this.#playbackMsg());
    this.#broadcastPresence();
    await this.#save();
    await this.ctx.storage.setAlarm(Date.now() + GATE_TIMEOUT_MS);
  }

  async #startFromGate() {
    if (!this.#room.playback.gate) return;
    this.#room.playback = startPlayback(this.#room.playback, Date.now());
    this.#lastGateEndAt = Date.now();
    this.#broadcast(this.#playbackMsg());
    this.#broadcastPresence();
    await this.#save();
    await this.ctx.storage.deleteAlarm();
  }

  #checkGate() {
    const gate = this.#room?.playback?.gate;
    if (!gate) return;
    const viewers = this.#viewers();
    if (viewers.length && viewers.every(({ att }) => att.readyGate === gate.id)) {
      this.#startFromGate();
    }
    // Otherwise presence (with waiting names) is enough. Re-broadcasting
    // playback here made clients re-seek and restart buffering.
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw === 'ping') return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const me = ws.deserializeAttachment() || {};
    const room = await this.#load();
    if (!room || room.status !== 'active') return;

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', t0: msg.t0, serverTime: Date.now() }));
      return;
    }
    if (msg.type === 'chat') {
      const text = cleanChatText(msg.text);
      if (!text) return;
      const now = Date.now();
      me.chatTimes = (me.chatTimes || []).filter((t) => now - t < 10_000);
      if (me.chatTimes.length >= 8) return; // rate limit: 8 messages / 10s
      me.chatTimes.push(now);
      ws.serializeAttachment(me);
      const message = {
        id: now.toString(36) + '-' + Math.random().toString(36).slice(2, 8),
        clientId: typeof msg.clientId === 'string' ? msg.clientId.slice(0, 64) : null,
        name: me.name || '', role: me.role, text, at: now,
      };
      // Broadcast FIRST, persist after: storage latency must never delay
      // the message reaching the other viewers.
      this.#broadcast({ type: 'chat', message });
      this.#chat = [...(await this.getChat()), message].slice(-CHAT_KEEP);
      await this.ctx.storage.put('chat', this.#chat);
      return;
    }
    if (msg.type === 'ready') {
      const gate = room.playback.gate;
      if (gate && msg.gateId === gate.id && me.readyGate !== gate.id) {
        me.readyGate = gate.id;
        ws.serializeAttachment(me);
        this.#checkGate();
        this.#broadcastPresence();
      }
      return;
    }
    if (msg.type === 'stall') {
      // A viewer ran dry mid-play: freeze everyone at the authoritative
      // position and resume together once all are buffered again.
      if (room.playback.state === 'playing' && !room.playback.gate
        && Date.now() - this.#lastGateEndAt > STALL_COOLDOWN_MS) {
        await this.#openGate(expectedPosition(room.playback, Date.now()));
      }
      return;
    }
    // Everything below is host-only. Guests watch and chat; their
    // commands are rejected here regardless of what their client sends.
    if (me.role !== 'host') return;
    if (msg.type === 'command') {
      const now = Date.now();
      if (msg.action === 'episode') {
        const episode = (room.media.episodes || []).find((e) => e.id === msg.videoId);
        if (!episode) return;
        room.media = { ...room.media, videoId: episode.id, videoName: episode.name };
        this.#mediaCache = null;
        await this.#openGate(0);
        this.#broadcast(await this.#stateMsg());
        return;
      }
      if (msg.action === 'pause') {
        room.playback = applyPause(room.playback, now);
        this.#broadcast(this.#playbackMsg());
        this.#broadcastPresence();
        await this.#save();
        await this.ctx.storage.deleteAlarm();
      } else if (msg.action === 'play') {
        if (room.playback.state === 'playing') return;
        const pos = room.playback.state === 'waiting'
          ? room.playback.position
          : expectedPosition(room.playback, now);
        await this.#openGate(pos);
      } else if (msg.action === 'seek'
        && typeof msg.position === 'number' && isFinite(msg.position)) {
        if (room.playback.state === 'paused') {
          room.playback = {
            state: 'paused', position: Math.max(0, msg.position),
            effectiveAt: now + 150, rate: 1,
            version: (room.playback.version || 0) + 1, gate: null,
          };
          this.#broadcast(this.#playbackMsg());
          await this.#save();
        } else {
          await this.#openGate(msg.position);
        }
      } else if (msg.action === 'skipGate') {
        await this.#startFromGate();
      }
      return;
    }
    if (msg.type === 'subtitle') {
      // Host picks the subtitle for the whole room (folder / extracted /
      // none; uploads go through /api/room/subtitle-upload).
      const subId = typeof msg.subtitleId === 'string' ? msg.subtitleId.slice(0, 200) : null;
      const known = !subId || subId === 'custom'
        || (room.media.subtitles || []).some((sub) => sub.id === subId);
      if (!known) return;
      room.media = { ...room.media, defaultSubtitleId: subId };
      this.#broadcast(await this.#stateMsg());
      await this.#save();
      return;
    }
    if (msg.type === 'kick' && msg.sid) {
      const blocked = (await this.ctx.storage.get('blocked')) || [];
      if (!blocked.includes(msg.sid)) blocked.push(msg.sid);
      await this.ctx.storage.put('blocked', blocked);
      for (const other of this.ctx.getWebSockets()) {
        if ((other.deserializeAttachment() || {}).sid === msg.sid) {
          try { other.send(JSON.stringify({ type: 'kicked' })); other.close(4003, 'kicked'); } catch { /* gone */ }
        }
      }
      this.#broadcastPresence();
      this.#checkGate();
    } else if (msg.type === 'close') {
      await this.close();
    }
  }

  async webSocketClose() {
    this.#broadcastPresence();
    this.#checkGate(); // the stuck viewer may have been the one who left
    if (this.ctx.getWebSockets().length === 0 && !this.#room?.playback?.gate) {
      // Expire only after the room sits empty; never mid-movie.
      await this.ctx.storage.setAlarm(Date.now() + 6 * 3600_000);
    }
  }

  async webSocketError() { await this.webSocketClose(); }

  async alarm() {
    const room = await this.#load();
    if (!room) return;
    if (room.playback.gate) {
      // Gate timeout: start without the stuck viewer(s).
      await this.#startFromGate();
      return;
    }
    if (this.ctx.getWebSockets().length > 0) return;
    if (room.status === 'active') {
      room.status = 'expired';
      await this.#save();
    }
  }

  #broadcast(obj) {
    const text = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      try { ws.send(text); } catch { /* closing */ }
    }
  }

  #broadcastPresence() {
    if (!this.#room) return;
    const gate = this.#room.playback.gate;
    const participants = this.#viewers().map(({ att }) => ({
      sid: att.sid, name: att.name, role: att.role,
      buffering: !!gate && att.readyGate !== gate.id,
    }));
    this.#broadcast({ type: 'presence', participants, waitingFor: this.#waitingFor() });
  }
}
