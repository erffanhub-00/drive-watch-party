// Perf probe: host+guest, guest throttled. Measures play / far-seek+play /
// seek-while-playing latency and gate-banner appearances.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { startMockDrive, TEST_API_KEY, ROOT_ID } from './mock-drive.mjs';

const PORT = 8807, BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = await startMockDrive();
const persistDir = fs.mkdtempSync('/tmp/wp-perf-');
const wrangler = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--local',
  '--persist-to', persistDir, '--var', 'ADMIN_PASSWORD:test-admin-pass',
  '--var', `DRIVE_API_BASE:http://127.0.0.1:${mock.port}`,
  '--var', `DRIVE_PLAYBACK_BASE:http://127.0.0.1:${mock.port}`,
  '--var', `DRIVE_POSTER_BASE:http://127.0.0.1:${mock.port}`,
], { cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' } });
let browser;
try {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/robots.txt'); if (r.ok) break; } catch {}
    await sleep(1000);
  }
  browser = await chromium.launch({
    executablePath: process.env.HOME + '/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  const hostCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const host = await hostCtx.newPage();
  await host.goto(BASE + '/');
  await host.evaluate(async ({ key, root }) => {
    const post = (p, b) => fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    await post('/api/login', { password: 'test-admin-pass' });
    await post('/api/setup/finish', { folderLink: 'https://drive.google.com/drive/folders/' + root, apiKey: key });
    localStorage.setItem('wp-host-name', 'Host');
  }, { key: TEST_API_KEY, root: ROOT_ID });
  await host.reload();
  await host.waitForSelector('.film');
  await host.locator('.film', { hasText: 'Dune (2021)' }).locator('[data-room]').click();
  await host.waitForSelector('video');
  const invite = await host.evaluate(async () => {
    const d = await (await fetch('/api/state')).json();
    return location.origin + '/r/' + d.activeRoom.token;
  });

  const guestCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const guest = await guestCtx.newPage();
  // Throttle guest: ~180 KB/s down, 60ms latency (slow connection).
  const cdp = await guestCtx.newCDPSession(guest);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: 120, downloadThroughput: 65 * 1024, uploadThroughput: 65 * 1024,
  });
  await guest.goto(invite);
  await guest.fill('#guest-name', 'Guest');
  await guest.click('#guest-join');
  await guest.waitForSelector('video');
  await sleep(1500); // settle / initial buffer

  const bothPlaying = async (minT = 0) => {
    const [h, g] = await Promise.all([
      host.evaluate(() => { const v = document.querySelector('video'); return { p: v.paused, t: v.currentTime }; }),
      guest.evaluate(() => { const v = document.querySelector('video'); return { p: v.paused, t: v.currentTime }; }),
    ]);
    return !h.p && !g.p && g.t >= minT ? { h: h.t, g: g.t } : null;
  };
  const waitBoth = async (minT, timeout = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const r = await bothPlaying(minT);
      if (r) return { ms: Date.now() - t0, ...r };
      await sleep(50);
    }
    return { ms: -1 };
  };
  const seekHost = (frac) => host.evaluate((f) => {
    const bar = document.querySelector('[data-act="seek"]');
    bar.value = String(Math.round(f * 1000));
    bar.dispatchEvent(new Event('change'));
  }, frac);
  const gateCount = (pg) => pg.evaluate(() => window.__gateShows || 0);
  for (const pg of [host, guest]) {
    await pg.evaluate(() => {
      window.__gateShows = 0;
      const banner = document.querySelector('#gate-banner');
      let was = banner.hidden;
      new MutationObserver(() => {
        if (was && !banner.hidden) window.__gateShows++;
        was = banner.hidden;
      }).observe(banner, { attributes: true, attributeFilter: ['hidden'] });
    });
  }

  // 1) plain play
  let t0 = Date.now();
  await host.click('[data-act="toggle"]');
  let r = await waitBoth(0.2);
  console.log(`play->both playing: ${Date.now() - t0}ms (host=${r.h?.toFixed(2)} guest=${r.g?.toFixed(2)})`);

  // play 6s, count gates/stalls
  await sleep(6000);
  console.log(`gate shows during 6s play: host=${await gateCount(host)} guest=${await gateCount(guest)}`);
  const mid = await bothPlaying();
  console.log(`positions after ~6s: host=${mid?.h.toFixed(2)} guest=${mid?.g.toFixed(2)} drift=${mid ? Math.abs(mid.h - mid.g).toFixed(2) : '?'}`);

  // 2) pause, far seek to 25s, wait 400ms, play (Erfan's scenario)
  await host.mouse.move(640, 300); await sleep(200);
  await host.click('[data-act="toggle"]');
  await guest.waitForFunction(() => document.querySelector('video').paused, null, { timeout: 10000 });
  await seekHost(25 / 30);
  await sleep(2000); // host looks, then plays (pre-buffer runs meanwhile)
  t0 = Date.now();
  await host.click('[data-act="toggle"]');
  r = await waitBoth(24.5);
  console.log(`paused far-seek(25s)+play->both playing: ${Date.now() - t0}ms (host=${r.h?.toFixed(2)} guest=${r.g?.toFixed(2)})`);

  // 3) seek while playing back to 4s
  await sleep(2000);
  t0 = Date.now();
  await seekHost(4 / 30);
  r = await waitBoth(3.5);
  // ensure near 4 not still near 27
  console.log(`seek-while-playing(4s)->both playing: ${Date.now() - t0}ms (host=${r.h?.toFixed(2)} guest=${r.g?.toFixed(2)})`);
  await sleep(4000);
  console.log(`gate shows total: host=${await gateCount(host)} guest=${await gateCount(guest)}`);
  const end = await bothPlaying();
  console.log(`final positions: host=${end?.h.toFixed(2)} guest=${end?.g.toFixed(2)} drift=${end ? Math.abs(end.h - end.g).toFixed(2) : '?'}`);
} finally {
  await browser?.close().catch(() => {});
  try { process.kill(-wrangler.pid, 'SIGTERM'); } catch { wrangler.kill('SIGTERM'); }
  mock.server.close();
  fs.rmSync(persistDir, { recursive: true, force: true });
}
