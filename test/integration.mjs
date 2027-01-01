// Integration test: real Worker (wrangler dev) + mocked Drive API.
// Covers auth, wizard errors, library, room sync over WebSocket, security,
// and counts Worker requests for a simulated movie night.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { startMockDrive, TEST_API_KEY, ROOT_ID, PRIVATE_ID } from './mock-drive.mjs';

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0, failed = 0, requestCount = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log('  ok -', name); }
  else { failed++; console.log('  FAIL -', name, extra); }
}

async function req(path, { method = 'GET', body, cookie } = {}) {
  requestCount++;
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, data, text, setCookie: res.headers.get('set-cookie') || '' };
}
const cookieOf = (setCookie) => setCookie.split(';')[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function wsClient(token, cookie, name = '', { readyDelay = 0, autoReady = true } = {}) {
  return new Promise((resolve, reject) => {
    // Node's WebSocket cannot set headers; pass cookie via undici dispatcher is
    // unavailable, so use the `ws` package if present, else fail loudly.
    import('ws').then(({ default: WebSocket }) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/room/ws?token=${encodeURIComponent(token)}${name ? '&name=' + encodeURIComponent(name) : ''}`,
        { headers: cookie ? { cookie } : {} });
      const messages = [];
      const waiters = [];
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        messages.push(msg);
        // Simulate a real client: report buffered when the gate opens.
        if (autoReady && msg.playback?.state === 'waiting' && msg.playback.gate) {
          const gateId = msg.playback.gate.id;
          setTimeout(() => { try { ws.send(JSON.stringify({ type: 'ready', gateId })); } catch {} }, readyDelay);
        }
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].pred(msg)) { waiters[i].resolve(msg); waiters.splice(i, 1); }
        }
      });
      ws.on('open', () => resolve({
        ws, messages,
        send: (obj) => ws.send(JSON.stringify(obj)),
        waitFor: (pred, timeout = 6000) => new Promise((res2, rej2) => {
          const found = messages.find(pred);
          if (found) return res2(found);
          const timer = setTimeout(() => rej2(new Error('ws wait timeout')), timeout);
          waiters.push({ pred, resolve: (m) => { clearTimeout(timer); res2(m); } });
        }),
        close: () => ws.close(),
      }));
      ws.on('error', reject);
    }).catch(reject);
  });
}

async function main() {
  const mock = await startMockDrive();
  const mockBase = `http://127.0.0.1:${mock.port}`;
  const persistDir = fs.mkdtempSync('/tmp/wp-state-');
  const wrangler = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--local',
    '--persist-to', persistDir,
    '--var', 'ADMIN_PASSWORD:test-admin-pass',
    '--var', `DRIVE_API_BASE:${mockBase}`,
    '--var', `DRIVE_PLAYBACK_BASE:${mockBase}`,
    '--var', `DRIVE_POSTER_BASE:${mockBase}`,
  ], {
    cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
  });
  let log = '';
  wrangler.stdout.on('data', (d) => { log += d; });
  wrangler.stderr.on('data', (d) => { log += d; });

  try {
    // wait for readiness
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(BASE + '/robots.txt'); if (r.ok) break; } catch { /* not up */ }
      await sleep(1000);
      if (i === 59) throw new Error('wrangler dev did not start\n' + log.slice(-2000));
    }
    console.log('worker up');

    // --- auth ---
    let r = await req('/api/state');
    check('state requires login', r.status === 401);
    r = await req('/api/login', { method: 'POST', body: { password: 'wrong' } });
    check('wrong password rejected', r.status === 401);
    r = await req('/api/login', { method: 'POST', body: { password: 'test-admin-pass' } });
    check('login ok', r.status === 200);
    const admin = cookieOf(r.setCookie);
    check('session cookie httponly', /HttpOnly/i.test(r.setCookie));

    r = await req('/api/state', { cookie: admin });
    check('not setup yet', r.data.setup === false);

    // --- wizard errors ---
    r = await req('/api/setup/test', { method: 'POST', cookie: admin, body: { folderLink: 'not a link', apiKey: TEST_API_KEY } });
    check('bad folder link -> step 1', r.status === 400 && r.data.error === 'bad_folder_link' && r.data.step === 1);
    r = await req('/api/setup/test', { method: 'POST', cookie: admin, body: { folderLink: `https://drive.google.com/drive/folders/${PRIVATE_ID}`, apiKey: TEST_API_KEY } });
    check('private folder -> folder_private step 1', r.data.error === 'folder_private' && r.data.step === 1);
    r = await req('/api/setup/test', { method: 'POST', cookie: admin, body: { folderLink: `https://drive.google.com/drive/folders/${ROOT_ID}`, apiKey: 'WRONGKEY' } });
    check('bad api key -> step 2', r.data.error === 'api_key_invalid' && r.data.step === 2);
    r = await req('/api/setup/draft', { method: 'POST', cookie: admin, body: { step: 2, folderLink: 'x' } });
    r = await req('/api/state', { cookie: admin });
    check('wizard draft resumable', r.data.draft?.step === 2);
    r = await req('/api/setup/test', { method: 'POST', cookie: admin, body: { folderLink: `https://drive.google.com/drive/folders/${ROOT_ID}`, apiKey: TEST_API_KEY } });
    check('connection test ok with counts', r.status === 200 && r.data.counts.titles === 5 && r.data.counts.videos === 7, JSON.stringify(r.data));
    r = await req('/api/setup/finish', { method: 'POST', cookie: admin, body: { folderLink: `https://drive.google.com/drive/folders/${ROOT_ID}`, apiKey: TEST_API_KEY } });
    check('setup finish ok', r.status === 200);
    r = await req('/api/state', { cookie: admin });
    check('setup done, api key masked', r.data.setup === true && r.data.config.apiKeyLast4 === TEST_API_KEY.slice(-4)
      && !JSON.stringify(r.data).includes(TEST_API_KEY));

    // --- library ---
    r = await req('/api/library', { cookie: admin });
    const dune = r.data.titles.find((t) => t.name.startsWith('Dune'));
    const series = r.data.titles.find((t) => t.name === 'Test Series');
    const loose = r.data.titles.find((t) => t.loose);
    check('library titles', !!dune && !!series && !!loose);
    check('series episodes', series.videos.length === 3);
    check('episodes naturally sorted', series.videos.map((v) => v.name).join(',') === 'S01E01.mp4,S01E02.mp4,S01E10.mp4',
      series.videos.map((v) => v.name).join(','));
    check('poster present', !!dune.poster);
    const mkvTitle = r.data.titles.find((t) => t.name === 'MKV Film');
    check('mkv compat flagged', mkvTitle?.videos[0].compat === 'mkv'
      && mkvTitle.videos[0].mime === 'video/x-matroska', JSON.stringify(mkvTitle));
    check('no api key in library response', !JSON.stringify(r.data).includes(TEST_API_KEY));

    // subtitle content incl windows-1256 decode
    r = await req(`/api/subtitle?titleId=${dune.id}&subId=sub-dune-fa`, { cookie: admin });
    check('persian subtitle decoded', r.text.includes('سلام') && r.text.includes('زیرنویس'), r.text.slice(0, 80));

    // --- solo ---
    r = await req('/api/solo', { method: 'POST', cookie: admin, body: { titleId: dune.id, videoId: 'vid-dune' } });
    check('solo playback url is signed same-origin stream', r.status === 200
      && r.data.playbackUrl.startsWith('/api/stream/vid-dune?t=')
      && r.data.episodes[0].playbackUrl.startsWith('/api/stream/vid-dune?t='));
    check('solo carries duration + folder subtitles', r.data.durationMs === 30000
      && r.data.subtitles.some((x) => x.name === 'Persian.srt')
      && r.data.subtitles.some((x) => x.name === 'English.srt'), JSON.stringify(r.data.subtitles));
    const soloStreamUrl = r.data.playbackUrl;

    // --- room create + guest security ---
    r = await req('/api/room/create', { method: 'POST', cookie: admin, body: { titleId: dune.id, videoId: 'vid-dune', subtitleId: 'sub-dune-fa', password: 'room123' } });
    check('room created', r.status === 200 && !!r.data.token);
    const token = r.data.token;
    // Host refresh / re-click same film: SAME invite link, room reused,
    // existing password not cleared by the empty password the client sends.
    r = await req('/api/room/create', { method: 'POST', cookie: admin, body: { titleId: dune.id, videoId: 'vid-dune', password: '' } });
    check('re-create same film keeps same invite token', r.status === 200
      && r.data.token === token && r.data.reused === true, JSON.stringify(r.data).slice(0, 200));
    r = await req('/api/state', { cookie: admin });
    check('state after refresh shows same token', r.data.activeRoom?.token === token);

    r = await req('/api/library'); // no cookie = guest
    check('guest cannot reach library', r.status === 401);
    r = await req('/api/library', { method: 'POST', body: {} });
    check('guest cannot reach admin api', r.status === 401);

    r = await req(`/api/room/info?token=${encodeURIComponent(token)}`);
    check('room info password required', r.data.passwordRequired === true && !JSON.stringify(r.data).includes(TEST_API_KEY));
    r = await req('/api/room/join', { method: 'POST', body: { token, name: '<b>Eve</b>', password: 'wrong' } });
    check('wrong room password rejected', r.status === 401);
    r = await req('/api/room/join', { method: 'POST', body: { token, name: '<b>Eve</b>', password: 'room123' } });
    check('guest joins', r.status === 200 && r.data.media.playbackUrl.startsWith('/api/stream/vid-dune?t='));
    check('guest media has folder subtitles + duration',
      r.data.media.subtitles.some((x) => x.name === 'Persian.srt')
      && r.data.media.durationMs === 30000);
    check('no api key in join response', !JSON.stringify(r.data).includes(TEST_API_KEY));
    const guest = cookieOf(r.setCookie);

    // guest subtitle access: only the host's chosen subtitle for the room
    r = await req(`/api/subtitle?titleId=${dune.id}&subId=sub-dune-fa`, { cookie: guest });
    check('guest can fetch host-chosen subtitle', r.status === 200);
    r = await req(`/api/subtitle?titleId=${dune.id}&subId=sub-dune-en`, { cookie: guest });
    check('guest cannot fetch non-chosen subtitle', r.status === 401);
    r = await req(`/api/subtitle?titleId=${series.id}&subId=sub-ep-fa`, { cookie: guest });
    check('guest cannot fetch other title subtitle', r.status === 401);
    r = await req(`/api/subtitle?titleId=${dune.id}&subId=vid-dune`, { cookie: guest });
    check('subtitle endpoint rejects non-subtitle file id', r.status === 401, 'status=' + r.status);
    // host-uploaded subtitle applies to the whole room
    r = await req('/api/room/subtitle-upload', { method: 'POST', cookie: guest,
      body: { name: 'x.srt', format: 'srt', text: '1\n00:00:01,000 --> 00:00:04,000\nhi\n' } });
    check('guest cannot upload room subtitle', r.status === 401);
    r = await req('/api/room/subtitle-upload', { method: 'POST', cookie: admin,
      body: { name: 'mine.srt', format: 'srt', text: '1\n00:00:01,000 --> 00:00:04,000\nزیرنویس میزبان\n' } });
    check('host uploads room subtitle', r.status === 200);
    r = await req('/api/room/subtitle-content', { cookie: guest });
    check('guest receives host-uploaded subtitle', r.status === 200
      && r.data.text.includes('زیرنویس میزبان'));

    // --- video stream endpoint ---
    const streamReq = async (path, cookie, range) => {
      requestCount++;
      const res = await fetch(BASE + path, { headers: {
        ...(cookie ? { cookie } : {}), ...(range ? { range } : {}) } });
      const buf = Buffer.from(await res.arrayBuffer());
      return { status: res.status, headers: res.headers, bytes: buf.length };
    };
    let sr = await streamReq('/api/stream/vid-dune', null, 'bytes=0-99');
    check('stream unauthenticated rejected', sr.status === 401, 'status=' + sr.status);
    sr = await streamReq('/api/stream/vid-dune', admin, 'bytes=0-99');
    check('host stream range 206', sr.status === 206 && sr.bytes === 100
      && (sr.headers.get('content-range') || '').startsWith('bytes 0-99/')
      && (sr.headers.get('content-type') || '').includes('video/mp4'), 'status=' + sr.status);
    check('stream strips CORP header', !sr.headers.get('cross-origin-resource-policy'));
    sr = await streamReq('/api/stream/vid-not-in-library', admin, 'bytes=0-99');
    check('host cannot stream non-library file', sr.status === 403, 'status=' + sr.status);
    sr = await streamReq('/api/stream/vid-dune', guest, 'bytes=100-199');
    check('guest streams room film range', sr.status === 206 && sr.bytes === 100, 'status=' + sr.status);
    sr = await streamReq('/api/stream/vid-ep1', guest, 'bytes=0-99');
    check('guest cannot stream other film', sr.status === 403, 'status=' + sr.status);
    sr = await streamReq('/api/stream/bad%20id', admin);
    check('stream rejects bad file id', sr.status === 400, 'status=' + sr.status);
    sr = await streamReq(soloStreamUrl, null, 'bytes=0-49');
    check('signed stream token works without cookie', sr.status === 206 && sr.bytes === 50, 'status=' + sr.status);
    sr = await streamReq('/api/stream/vid-mkv', admin, 'bytes=0-99');
    check('mkv stream gets matroska content-type (Drive sends octet-stream)',
      sr.status === 206 && (sr.headers.get('content-type') || '').includes('video/x-matroska'),
      'ct=' + sr.headers.get('content-type'));
    sr = await streamReq(soloStreamUrl.replace('vid-dune', 'vid-ep1'), null, 'bytes=0-49');
    check('stream token cannot be reused for another file', sr.status === 401, 'status=' + sr.status);

    // --- websocket sync ---
    const host = await wsClient(token, admin, 'عرفان');
    const guestWs = await wsClient(token, guest);
    await host.waitFor((m) => m.type === 'state');
    const presence = await host.waitFor((m) => m.type === 'presence' && m.participants.length === 2);
    check('presence shows host real name + guest', presence.participants.some((p) => p.role === 'host' && p.name === 'عرفان')
      && presence.participants.some((p) => p.name === '<b>Eve</b>'));

    // guest has NO control: every command rejected by server
    guestWs.messages.length = 0;
    for (const cmd of [{ action: 'play' }, { action: 'pause' }, { action: 'seek', position: 9 },
      { action: 'skipGate' }, { action: 'episode', videoId: 'vid-dune' }]) {
      guestWs.send({ type: 'command', ...cmd });
    }
    await sleep(600);
    check('guest commands all rejected (host-only)', !guestWs.messages.some(
      (m) => (m.type === 'state' || m.type === 'playback') && m.playback.state !== 'paused'));

    // host play -> buffer gate first, joint start only when all ready
    const gateT0 = Date.now();
    host.send({ type: 'command', action: 'play' });
    const gateState = await guestWs.waitFor((m) => m.type === 'playback' && m.playback.state === 'waiting');
    check('play opens buffer gate before starting', !!gateState.playback.gate
      && gateState.waitingFor.length >= 1, JSON.stringify(gateState.waitingFor));
    const playState = await guestWs.waitFor((m) => (m.type === 'state' || m.type === 'playback') && m.playback.state === 'playing');
    check('joint start after all ready, scheduled ahead',
      playState.playback.effectiveAt >= gateT0 && playState.playback.effectiveAt - Date.now() > -200
      && playState.playback.effectiveAt - Date.now() < 1500,
      'lead=' + (playState.playback.effectiveAt - Date.now()));

    // late joiner lands mid-playback
    await sleep(1500);
    r = await req('/api/room/join', { method: 'POST', body: { token, name: 'Late', password: 'room123' } });
    check('late joiner gets playing state', r.data.playback.state === 'playing');
    const late = await wsClient(token, cookieOf(r.setCookie));
    const lateState = await late.waitFor((m) => m.type === 'state');
    const expected = lateState.playback.position
      + Math.max(0, (Date.now() - lateState.playback.effectiveAt) / 1000);
    check('late joiner position advanced', expected > 0.5, 'expected=' + expected);

    // seek + pause propagate
    host.send({ type: 'command', action: 'seek', position: 20 });
    const seekGate = await guestWs.waitFor((m) => m.type === 'playback'
      && m.playback.state === 'waiting' && m.playback.position >= 20);
    const seekState = await guestWs.waitFor((m) => m.type === 'playback'
      && m.playback.state === 'playing' && m.playback.position >= 20
      && m.playback.version > seekGate.playback.version);
    check('seek gates at target then resumes together', seekState.playback.version > playState.playback.version);
    host.send({ type: 'command', action: 'pause' });
    await guestWs.waitFor((m) => (m.type === 'state' || m.type === 'playback') && m.playback.state === 'paused');
    check('pause propagates', true);

    // mid-play stall freezes everyone, resume together when ready
    host.send({ type: 'command', action: 'play' });
    await guestWs.waitFor((m) => m.type === 'playback' && m.playback.state === 'playing'
      && m.playback.version > seekState.playback.version + 1);
    await sleep(2700); // past the post-gate stall cooldown
    guestWs.send({ type: 'stall' });
    const stallGate = await host.waitFor((m) => m.type === 'playback' && m.playback.state === 'waiting'
      && m.playback.version > seekState.playback.version + 2);
    check('stall opens gate for everyone', !!stallGate.playback.gate);
    const resumed = await host.waitFor((m) => m.type === 'playback' && m.playback.state === 'playing'
      && m.playback.version > stallGate.playback.version);
    check('resume together after stall gate', resumed.playback.position >= 20);
    check('playback broadcast has no media payload', !('media' in resumed));
    host.send({ type: 'command', action: 'pause' });
    await guestWs.waitFor((m) => m.type === 'playback' && m.playback.state === 'paused'
      && m.playback.version > resumed.playback.version);

    // gate holds while a viewer is not ready; host skip starts anyway
    const slowJoin = await req('/api/room/join', { method: 'POST', body: { token, name: 'Slow', password: 'room123' } });
    const slow = await wsClient(token, cookieOf(slowJoin.setCookie), '', { autoReady: false });
    await slow.waitFor((m) => m.type === 'state');
    host.messages.length = 0;
    host.send({ type: 'command', action: 'play' });
    const heldGate = await host.waitFor((m) => m.type === 'playback' && m.playback.state === 'waiting');
    await sleep(900);
    check('gate holds until everyone buffered',
      !host.messages.some((m) => m.type === 'playback' && m.playback.state === 'playing')
      && heldGate.waitingFor.includes('Slow'), JSON.stringify(heldGate.waitingFor));
    host.send({ type: 'command', action: 'skipGate' });
    await host.waitFor((m) => m.type === 'playback' && m.playback.state === 'playing'
      && m.playback.version > heldGate.playback.version);
    check('host skip-waiting starts playback', true);
    host.send({ type: 'command', action: 'pause' });
    await host.waitFor((m) => m.type === 'playback' && m.playback.state === 'paused');
    slow.close();

    // refresh identity: same cookie rejoins, same sid, no duplicate viewer
    const infoBefore = await req(`/api/room/info?token=${encodeURIComponent(token)}`, { cookie: guest });
    check('returning guest session recognized', infoBefore.data.session?.name === '<b>Eve</b>');
    const rejoin = await req('/api/room/join', { method: 'POST', cookie: guest,
      body: { token, name: '<b>Eve</b>', password: '' } });
    check('refresh rejoin needs no password', rejoin.status === 200);
    const guestWs2 = await wsClient(token, cookieOf(rejoin.setCookie));
    const presAfter = await host.waitFor((m) => m.type === 'presence'
      && m.participants.filter((p) => p.name === '<b>Eve</b>').length === 1
      && m.participants.length >= 2);
    check('refresh keeps one viewer, no duplicate', !!presAfter);

    // chat: guest -> host, host -> guest, history for late joiner
    const chatT0 = Date.now();
    guestWs2.send({ type: 'chat', text: '<script>alert(9)</script> سلام', clientId: 'test-c1' });
    const chatMsg = await host.waitFor((m) => m.type === 'chat');
    check('chat guest->host with name', chatMsg.message.text.includes('سلام')
      && chatMsg.message.role === 'guest' && chatMsg.message.clientId === 'test-c1');
    check('chat latency < 500ms', Date.now() - chatT0 < 500, (Date.now() - chatT0) + 'ms');
    host.send({ type: 'chat', text: 'سلام! ' + 'x'.repeat(600) });
    const hostChat = await guestWs2.waitFor((m) => m.type === 'chat' && m.message.role === 'host');
    check('chat host->guest, length capped', hostChat.message.text.length === 500
      && hostChat.message.name === 'عرفان');
    const lateChat = await wsClient(token, cookieOf((await req('/api/room/join',
      { method: 'POST', body: { token, name: 'ChatLate', password: 'room123' } })).setCookie));
    const history = await lateChat.waitFor((m) => m.type === 'state' && Array.isArray(m.chat));
    check('chat history for late joiner', history.chat.length >= 2
      && history.chat.some((m) => m.text.includes('سلام')));
    lateChat.close();

    // clock ping
    guestWs2.send({ type: 'ping', t0: Date.now() });
    const pong = await guestWs2.waitFor((m) => m.type === 'pong');
    check('clock ping/pong', typeof pong.serverTime === 'number');

    // kick
    const guestSid = (await host.waitFor((m) => m.type === 'presence'
      && m.participants.some((p) => p.name === '<b>Eve</b>'))).participants
      .find((p) => p.name === '<b>Eve</b>')?.sid;
    host.send({ type: 'kick', sid: guestSid });
    await guestWs2.waitFor((m) => m.type === 'kicked');
    check('kick ends guest session', true);

    // rotate link invalidates old
    r = await req('/api/room/rotate', { method: 'POST', cookie: admin, body: {} });
    const newToken = r.data.token;
    check('rotate returns new token', !!newToken && newToken !== token);
    r = await req(`/api/room/info?token=${encodeURIComponent(token)}`);
    check('old link invalid after rotate', r.status === 410);
    r = await req(`/api/room/info?token=${encodeURIComponent(newToken)}`);
    check('new link works', r.status === 200);

    // close room
    r = await req('/api/room/close', { method: 'POST', cookie: admin, body: {} });
    r = await req(`/api/room/info?token=${encodeURIComponent(newToken)}`);
    check('closed room rejects entry', r.status === 410);

    // episode switch is a room command
    r = await req('/api/room/create', { method: 'POST', cookie: admin, body: { titleId: series.id, videoId: 'vid-ep1', password: '' } });
    const seriesToken = r.data.token;
    check('series room media has episodes', r.data.media.episodes?.length === 3);
    const sHost = await wsClient(seriesToken, admin);
    r = await req('/api/room/join', { method: 'POST', body: { token: seriesToken, name: 'Guest2', password: '' } });
    const sGuest = await wsClient(seriesToken, cookieOf(r.setCookie));
    sHost.send({ type: 'command', action: 'episode', videoId: 'vid-ep2' });
    const epState = await sGuest.waitFor((m) => m.type === 'state' && m.media?.videoId === 'vid-ep2');
    check('episode switch gates guest at 0', epState.playback.position === 0
      && ['waiting', 'playing'].includes(epState.playback.state));
    await sGuest.waitFor((m) => m.type === 'playback' && m.playback.state === 'playing');
    check('episode starts after gate', true);
    sGuest.send({ type: 'command', action: 'episode', videoId: 'vid-ep10' });
    await sleep(600);
    check('guest episode switch blocked host-only',
      !sGuest.messages.some((m) => m.type === 'state' && m.media?.videoId === 'vid-ep10'));
    sHost.close(); sGuest.close();

    // reconnect resync: new room, guest disconnects/reconnects
    r = await req('/api/room/create', { method: 'POST', cookie: admin, body: { titleId: dune.id, videoId: 'vid-dune', password: '' } });
    const token2 = r.data.token;
    const host2 = await wsClient(token2, admin);
    host2.send({ type: 'command', action: 'seek', position: 12 });
    await host2.waitFor((m) => (m.type === 'state' || m.type === 'playback') && m.playback.position >= 12);
    r = await req('/api/room/join', { method: 'POST', body: { token: token2, name: 'Re', password: '' } });
    const reCookie = cookieOf(r.setCookie);
    let reWs = await wsClient(token2, reCookie);
    await reWs.waitFor((m) => (m.type === 'state' || m.type === 'playback') && m.playback.position >= 12);
    reWs.close();
    await sleep(400);
    host2.send({ type: 'command', action: 'seek', position: 18 });
    await host2.waitFor((m) => (m.type === 'state' || m.type === 'playback') && m.playback.position >= 18);
    reWs = await wsClient(token2, reCookie);
    const resync = await reWs.waitFor((m) => m.type === 'state');
    check('reconnect resyncs to current position', resync.playback.position >= 18);
    host2.send({ type: 'close' });
    await reWs.waitFor((m) => m.type === 'ended');
    check('host close sends ended to guest', true);
    r = await req(`/api/room/info?token=${encodeURIComponent(token2)}`);
    check('closed room link shows ended', r.status === 410);
    reWs.close(); host2.close(); host.close(); late.close();

    // --- rate limiting login ---
    let limited = false;
    for (let i = 0; i < 7; i++) {
      r = await req('/api/login', { method: 'POST', body: { password: 'bad-' + i } });
      if (r.status === 429) limited = true;
    }
    check('login rate limiting triggers', limited);

    // --- extracted subtitle save/list/delete ---
    // (login may be rate-limited from same IP; admin cookie still valid)
    r = await req('/api/extracted', { method: 'POST', cookie: admin, body: { titleId: dune.id, name: 'Persian (extracted).srt', format: 'srt', text: '1\n00:00:01,000 --> 00:00:03,000\nاستخراج‌شده\n' } });
    check('extracted subtitle saved', r.status === 200);
    const extId = r.data.id;
    r = await req('/api/library', { cookie: admin });
    const dune2 = r.data.titles.find((t) => t.id === dune.id);
    check('extracted appears in subtitle list', dune2.subtitles.some((s) => s.id === extId && s.source === 'extracted'));
    r = await req(`/api/subtitle?titleId=${dune.id}&subId=${encodeURIComponent(extId)}`, { cookie: admin });
    check('extracted subtitle content served', r.text.includes('استخراج‌شده'));
    r = await req(`/api/extracted?id=${encodeURIComponent(extId)}`, { method: 'DELETE', cookie: admin });
    check('extracted deleted', r.status === 200);

    console.log(`\nrequest count (whole integration run): ${requestCount} worker HTTP requests`);
    console.log(`mock drive: ${mock.stats.listCalls} list calls, ${mock.stats.mediaCalls} subtitle fetches`);
    console.log(`\nintegration: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } finally {
    try { process.kill(-wrangler.pid, 'SIGTERM'); } catch { wrangler.kill('SIGTERM'); }
    mock.server.close();
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode || 0));
