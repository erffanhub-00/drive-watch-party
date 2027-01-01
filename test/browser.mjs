// Browser test: real headless Chrome against wrangler dev + mocked Drive.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startMockDrive, TEST_API_KEY, ROOT_ID, PRIVATE_ID } from './mock-drive.mjs';

const PORT = 8801;
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = new URL('./screenshots/', import.meta.url).pathname;
const FIX = new URL('./fixtures/', import.meta.url).pathname;
let passed = 0, failed = 0, workerRequests = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log('  ok -', name); }
  else { failed++; console.log('  FAIL -', name, extra); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const showControls = async (pg) => {
  await pg.mouse.move(640, 300); await pg.mouse.move(641, 301); await sleep(150);
};
const tapVideo = (pg) => pg.evaluate(() => {
  const wrap = document.querySelector('.video-wrap');
  wrap.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true }));
  wrap.dispatchEvent(new MouseEvent('click', { bubbles: true }));
});

async function main() {
  const mock = await startMockDrive();
  const mockBase = `http://127.0.0.1:${mock.port}`;
  const persistDir = fs.mkdtempSync('/tmp/wp-browser-');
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
  let browser;
  try {
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(BASE + '/robots.txt'); if (r.ok) break; } catch { /* wait */ }
      await sleep(1000);
    }
    browser = await chromium.launch({
      executablePath: process.env.CHROME_PATH
        || (await import('node:os')).homedir() + '/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
      args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    let xssFired = false;
    let acceptConfirm = false;
    let confirmShown = false;
    page.on('dialog', async (d) => {
      if (d.type() === 'confirm') {
        confirmShown = true;
        if (acceptConfirm) await d.accept(); else await d.dismiss();
      } else { xssFired = true; await d.dismiss(); }
    });
    page.on('request', (r) => { if (r.url().startsWith(BASE)) workerRequests++; });
    page.on('pageerror', (e) => console.log('  pageerror:', e.message));

    // login wrong/right
    await page.goto(BASE + '/');
    await page.fill('#login-password', 'wrong');
    await page.click('#login-btn');
    await page.waitForSelector('#login-error:not([hidden])');
    check('wrong login shows error', true);
    await page.fill('#login-password', 'test-admin-pass');
    await page.click('#login-btn');
    await page.waitForSelector('#wiz-folder');
    check('wizard step 1 after login', true);
    check('fa RTL by default', await page.evaluate(() => document.documentElement.dir) === 'rtl');
    const step1Text = await page.locator('.card').innerText();
    check('folder sharing guidance exact fa', step1Text.includes('General access')
      && step1Text.includes('Anyone with the link') && step1Text.includes('Copy link'), step1Text.slice(0, 200));

    // bad folder link
    await page.fill('#wiz-folder', 'hello');
    await page.click('#wiz-next');
    await page.waitForSelector('.error');
    check('bad folder link error', true);

    // private folder -> test fails back to step 1
    await page.fill('#wiz-folder', `https://drive.google.com/drive/folders/${PRIVATE_ID}`);
    await page.click('#wiz-next');
    await page.waitForSelector('#wiz-key');
    await page.fill('#wiz-key', TEST_API_KEY);
    await page.click('#wiz-next');
    await page.waitForSelector('#wiz-test');
    await page.click('#wiz-test');
    await page.waitForSelector('#wiz-folder');
    check('private folder error returns to step 1', true);

    // resume after interrupt: go to step 2, reload, still step 2
    await page.fill('#wiz-folder', `https://drive.google.com/drive/folders/${ROOT_ID}`);
    await page.click('#wiz-next');
    await page.waitForSelector('#wiz-key');
    await page.reload();
    await page.waitForSelector('#wiz-key');
    check('wizard resumes after reload', true);
    const step2Text = await page.locator('.card').innerText();
    check('api key guidance exact fa', step2Text.includes('+ Create credentials')
      && step2Text.includes('Which API are you using?') && step2Text.includes('User data')
      && step2Text.includes('Application restrictions') && step2Text.includes('None')
      && step2Text.includes('Enable'), step2Text.slice(0, 200));
    await page.click('#lang-toggle');
    await page.waitForSelector('#wiz-key');
    const step2En = await page.locator('.card').innerText();
    check('api key guidance exact en', step2En.includes('+ Create credentials')
      && step2En.includes('wrong path') && step2En.includes('server-side'), step2En.slice(0, 200));
    await page.click('#lang-toggle');
    await page.waitForSelector('#wiz-key');

    // bad API key -> step 2
    await page.fill('#wiz-key', 'WRONGKEY');
    await page.click('#wiz-next');
    await page.waitForSelector('#wiz-test');
    await page.click('#wiz-test');
    await page.waitForSelector('#wiz-key');
    check('bad api key error returns to step 2', true);

    // good key -> test -> finish -> panel
    await page.fill('#wiz-key', TEST_API_KEY);
    await page.click('#wiz-next');
    await page.waitForSelector('#wiz-test');
    await page.click('#wiz-test');
    await page.waitForFunction(() => !document.querySelector('#wiz-finish').disabled);
    await page.screenshot({ path: SHOTS + 'wizard-fa-desktop.png' });
    await page.click('#wiz-finish');
    await page.waitForSelector('.film');
    const filmCount = await page.locator('.film').count();
    check('panel shows films', filmCount === 6, 'count=' + filmCount);
    const pageText = await page.content();
    check('api key not in panel HTML', !pageText.includes(TEST_API_KEY));
    check('xss film name did not execute', !xssFired);
    await page.screenshot({ path: SHOTS + 'films-fa-desktop.png', fullPage: true });
    // tabs: films + settings only, no room tab
    check('two tabs only, no room tab', await page.locator('.tab').count() === 2
      && await page.locator('[data-tab="room"]').count() === 0);
    const posterOk = await page.waitForFunction(() => {
      const img = document.querySelector('.film .poster img');
      return !!img && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 10000 }).then(() => true).catch(() => false);
    check('poster image actually loaded', posterOk);
    await page.click('[data-tab="settings"]');
    await page.waitForSelector('#set-folder');
    check('settings tab separate', await page.locator('.film').count() === 0);
    await page.screenshot({ path: SHOTS + 'settings-fa-desktop.png', fullPage: true });
    await page.click('[data-tab="movies"]');
    await page.waitForSelector('.film');

    // english LTR
    await page.click('#lang-toggle');
    await page.waitForSelector('.film');
    check('en LTR after toggle', await page.evaluate(() => document.documentElement.dir) === 'ltr');
    await page.screenshot({ path: SHOTS + 'films-en-desktop.png', fullPage: true });
    await page.click('#lang-toggle');
    await page.waitForSelector('.film');

    // mobile width, no horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(400);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check('mobile no horizontal overflow', overflow <= 1, 'overflow=' + overflow);
    await page.screenshot({ path: SHOTS + 'films-fa-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 820, height: 1180 });
    await sleep(400);
    const tabletOverflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check('tablet no horizontal overflow', tabletOverflow <= 1, 'overflow=' + tabletOverflow);
    await page.screenshot({ path: SHOTS + 'films-fa-tablet.png', fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });

    // solo playback + subtitle overlay + seek + resume
    const duneCard = page.locator('.film', { hasText: 'Dune (2021)' });
    check('card has no subtitle/episode dropdowns',
      await duneCard.locator('select').count() === 0);
    await duneCard.locator('[data-solo]').click();
    await page.waitForSelector('video');
    const soloSubOptions = await page.locator('[data-act="subtitle"] option').allInnerTexts();
    check('folder subtitles listed in solo player',
      soloSubOptions.some((o) => o.includes('Persian.srt'))
      && soloSubOptions.some((o) => o.includes('English.srt')), soloSubOptions.join('|'));
    await page.selectOption('[data-act="subtitle"]', 'sub-dune-fa');
    await page.waitForFunction(() => {
      const v = document.querySelector('video');
      return v && !v.paused && v.currentTime > 1.2;
    }, null, { timeout: 15000 });
    check('solo video playing', true);
    const timeLabel = await page.locator('.time').innerText();
    check('time label current/total correct', /^0:0\d \/ 0:30$/.test(timeLabel.trim()), timeLabel);
    check('solo back button visible', await page.locator('#solo-back').isVisible());
    check('no duplicate back button in player bar', await page.locator('[data-act="back"]').count() === 0);
    check('solo video src is same-origin stream', await page.evaluate(() =>
      document.querySelector('video').currentSrc.includes('/api/stream/')));
    await page.waitForFunction(() => {
      const o = document.querySelector('.subtitle-overlay span');
      return o && !o.hidden && o.textContent.includes('سلام');
    }, null, { timeout: 10000 });
    check('persian subtitle overlay visible', true);
    const overlap = await page.evaluate(() => {
      const o = document.querySelector('.subtitle-overlay span').getBoundingClientRect();
      const c = document.querySelector('.controls').getBoundingClientRect();
      return o.bottom - c.top;
    });
    check('subtitle overlay does not overlap controls', overlap <= 0, 'overlap=' + overlap);
    check('no volume slider', await page.locator('[data-act="volume"]').count() === 0);
    check('back/forward 10s buttons exist',
      await page.locator('[data-act="back10"]').count() === 1
      && await page.locator('[data-act="fwd10"]').count() === 1);
    await showControls(page);
    await page.screenshot({ path: SHOTS + 'solo-player-fa-desktop.png' });
    // auto-hide while playing; subtitle stays; mouse move brings bar back
    await page.evaluate(() => { document.querySelector('video').currentTime = 5.5; });
    await showControls(page);
    await page.waitForFunction(() =>
      document.querySelector('.player-box').classList.contains('controls-hidden'),
      null, { timeout: 7000 });
    check('controls auto-hide while playing', true);
    check('subtitle still visible with bar hidden', await page.evaluate(() => {
      const o = document.querySelector('.subtitle-overlay span');
      return o && !o.hidden;
    }));
    await showControls(page);
    check('mouse move shows controls again', await page.evaluate(() =>
      !document.querySelector('.player-box').classList.contains('controls-hidden')));
    // touch tap toggles bar without pausing
    await tapVideo(page);
    check('tap hides bar, still playing', await page.evaluate(() =>
      document.querySelector('.player-box').classList.contains('controls-hidden')
      && !document.querySelector('video').paused));
    await tapVideo(page);
    check('tap shows bar again, still playing', await page.evaluate(() =>
      !document.querySelector('.player-box').classList.contains('controls-hidden')
      && !document.querySelector('video').paused));
    // fullscreen enter/exit keeps player + subtitle overlay inside
    await page.click('[data-act="fullscreen"]');
    await page.waitForFunction(() => !!document.fullscreenElement, null, { timeout: 10000 });
    const fsState = await page.evaluate(() => ({
      box: document.fullscreenElement?.classList.contains('player-box'),
      overlayInside: document.fullscreenElement?.contains(document.querySelector('.subtitle-overlay')),
      controlsInside: document.fullscreenElement?.contains(document.querySelector('.controls')),
      nativeCues: document.querySelector('video').textTracks[0]?.cues.length || 0,
    }));
    check('fullscreen is player box with overlay+controls+native track',
      fsState.box && fsState.overlayInside && fsState.controlsInside && fsState.nativeCues > 0,
      JSON.stringify(fsState));
    await page.waitForFunction(() =>
      document.querySelector('.player-box').classList.contains('controls-hidden'),
      null, { timeout: 7000 });
    check('fullscreen bar auto-hides', true);
    await sleep(500); // let the fade finish before the screenshot
    await page.screenshot({ path: SHOTS + 'fullscreen-hidden-fa-desktop.png' });
    await page.mouse.click(640, 450);
    await sleep(300);
    check('click in fullscreen shows bar, still playing', await page.evaluate(() =>
      !document.querySelector('.player-box').classList.contains('controls-hidden')
      && !document.querySelector('video').paused));
    await page.screenshot({ path: SHOTS + 'fullscreen-fa-desktop.png' });
    await page.click('[data-act="fullscreen"]');
    await page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 10000 });
    check('fullscreen exit works, still playing',
      await page.evaluate(() => !document.querySelector('video').paused));
    // seek via control
    await page.evaluate(() => {
      const bar = document.querySelector('[data-act="seek"]');
      bar.value = '500';
      bar.dispatchEvent(new Event('change'));
    });
    await page.waitForFunction(() => document.querySelector('video').currentTime > 12, null, { timeout: 10000 });
    check('solo seek works', true);
    await showControls(page);
    const beforeBack = await page.evaluate(() => document.querySelector('video').currentTime);
    await page.click('[data-act="back10"]');
    await page.waitForFunction((t) => document.querySelector('video').currentTime < t - 8,
      beforeBack, { timeout: 10000 });
    check('back 10s works', true);
    await showControls(page);
    await page.click('[data-act="fwd10"]');
    await page.waitForFunction((t) => document.querySelector('video').currentTime > t - 2,
      beforeBack, { timeout: 10000 });
    check('forward 10s works', true);
    // paused: bar stays visible
    await showControls(page);
    await page.click('[data-act="toggle"]');
    await page.waitForFunction(() => document.querySelector('video').paused);
    await sleep(3600);
    check('bar stays while paused', await page.evaluate(() =>
      !document.querySelector('.player-box').classList.contains('controls-hidden')));
    await page.click('[data-act="toggle"]');
    await page.waitForFunction(() => !document.querySelector('video').paused);
    await sleep(6000); // let resume position save
    const savedPos = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('wp-progress:'));
      if (!key) return 0;
      const progress = JSON.parse(localStorage.getItem(key));
      return progress[progress.lastVideoId]?.position || 0;
    });
    check('resume position saved', savedPos > 12, 'saved=' + savedPos);
    await page.goto(BASE + '/');
    await page.waitForSelector('.film');
    await page.locator('.film', { hasText: 'Dune (2021)' }).locator('[data-solo]').click();
    await page.waitForFunction(() => document.querySelector('video')?.currentTime > 10, null, { timeout: 15000 });
    check('solo resumes from saved position', true);
    await page.click('#solo-back');
    await page.waitForSelector('.film');
    check('solo back button returns to films', true);

    // embedded subtitle extraction from real MKV
    await page.click('[data-tab="settings"]');
    await page.click('#open-extract');
    await page.waitForSelector('#extract-file', { state: 'attached' });
    await page.selectOption('#extract-title', { label: 'Dune (2021)' });
    await page.setInputFiles('#extract-file', path.join(FIX, 'sample-subs.mkv'));
    await page.waitForSelector('[data-track]', { timeout: 15000 });
    const trackText = await page.locator('#extract-tracks').innerText();
    check('embedded tracks listed', /Persian|fas/.test(trackText) && /English|eng/.test(trackText), trackText);
    await page.screenshot({ path: SHOTS + 'extract-fa-desktop.png' });
    await page.locator('[data-track]').first().click();
    await page.waitForSelector('#extract-ok:not([hidden])', { timeout: 20000 });
    check('extraction saved', true);
    await page.waitForSelector('.film');
    await page.locator('.film', { hasText: 'Dune (2021)' }).locator('[data-solo]').click();
    await page.waitForSelector('[data-act="subtitle"]');
    const subOptions = await page.locator('[data-act="subtitle"] option').allInnerTexts();
    check('extracted subtitle in player list', subOptions.some((o) => o.includes('استخراج‌شده')), subOptions.join('|'));
    await page.goto(BASE + '/');
    await page.waitForSelector('.film');

    // no-subtitle MKV error path
    await page.click('[data-tab="settings"]');
    await page.click('#open-extract');
    await page.waitForSelector('#extract-file', { state: 'attached' });
    await page.setInputFiles('#extract-file', path.join(FIX, 'sample-nosubs.mkv'));
    await page.waitForSelector('#extract-error:not([hidden])', { timeout: 15000 });
    check('no-subtitle file error shown', true);
    await page.click('#extract-cancel');
    await page.click('[data-tab="movies"]');
    await page.waitForSelector('.film');

    // series solo: auto-next, watched mark, continue button
    const seriesCard = page.locator('.film', { hasText: 'Test Series' });
    const seriesText = await seriesCard.innerText();
    check('series card shows episode count only', seriesText.includes('3 قسمت'), seriesText);
    await seriesCard.locator('[data-solo]').click();
    await page.waitForSelector('video');
    await page.waitForFunction(() => document.querySelector('[data-act="episode"]')?.value === 'vid-ep1');
    await page.evaluate(() => { document.querySelector('video').currentTime = 29.2; });
    await page.waitForFunction(() =>
      document.querySelector('[data-act="episode"]')?.value === 'vid-ep2'
      && !document.querySelector('video').paused, null, { timeout: 20000 });
    check('solo auto-next to episode 2', true);
    await page.screenshot({ path: SHOTS + 'series-solo-fa-desktop.png' });
    await page.goto(BASE + '/');
    await page.waitForSelector('.film');
    await page.locator('.film', { hasText: 'Test Series' }).locator('[data-solo]').click();
    await page.waitForFunction(() =>
      document.querySelector('[data-act="episode"]')?.value === 'vid-ep2', null, { timeout: 10000 });
    check('solo resumes at last episode invisibly', true);
    const epOrder = await page.locator('[data-act="episode"] option').allInnerTexts();
    check('episodes naturally ordered in player',
      epOrder[0].includes('S01E01') && epOrder[2].includes('S01E10'), epOrder.join('|'));
    await page.goto(BASE + '/');
    await page.waitForSelector('.film');

    const mkvCardText = await page.locator('.film', { hasText: 'MKV Film' }).innerText();
    check('mkv card says iPhone plays it too', mkvCardText.includes('MKV')
      && mkvCardText.includes('آیفون هم'), mkvCardText);

    // room: host creates, guest joins in second context
    await page.locator('.film', { hasText: 'Dune (2021)' }).locator('[data-room]').click();
    await page.waitForSelector('#host-name-dialog[open]');
    check('host name asked first time', true);
    await page.fill('#host-name-input', 'عرفان');
    await page.click('#host-name-save');
    await page.waitForSelector('video');
    await page.fill('#room-new-password', 'room123');
    await page.click('#room-password-apply');
    await sleep(600);
    const invite = await page.evaluate(async () => {
      const res = await fetch('/api/state');
      const data = await res.json();
      return location.origin + '/r/' + data.activeRoom.token;
    });
    check('room created, host in room view', !!invite);
    check('host room back-to-films visible', await page.locator('#room-back').isVisible()
      && (await page.locator('#room-back').innerText()).includes('برگشت به فیلم‌ها')
      && await page.locator('[data-act="back"]').count() === 0);
    check('creating room goes straight to player with slim room bar',
      await page.locator('.room-bar').count() === 1
      && await page.locator('#invite-link').count() === 1
      && await page.locator('#close-room').count() === 1);
    await page.screenshot({ path: SHOTS + 'host-room-fa-desktop.png', fullPage: true });

    // host refresh: back in the same room, invite link unchanged
    await page.reload();
    await page.waitForSelector('#invite-link');
    check('host refresh keeps same invite link',
      await page.locator('#invite-link').inputValue() === invite);

    const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const guest = await guestContext.newPage();
    guest.on('dialog', async (d) => { xssFired = true; await d.dismiss(); });
    guest.on('request', (r) => { if (r.url().startsWith(BASE)) workerRequests++; });
    await guest.goto(invite);
    await guest.fill('#guest-name', '<img src=x onerror=alert(3)>');
    await guest.fill('#guest-password', 'wrong');
    await guest.click('#guest-join');
    await guest.waitForSelector('#guest-error:not([hidden])');
    check('guest wrong room password error', true);
    await guest.fill('#guest-password', 'room123');
    await guest.click('#guest-join');
    await guest.waitForSelector('video');
    check('guest joined room', true);
    check('guest leave-room button visible on mobile', await guest.locator('#room-leave').isVisible()
      && await guest.locator('[data-act="back"]').count() === 0);
    check('guest has no subtitle buttons at all',
      await guest.locator('[data-act="subtitle"]').isHidden()
      && await guest.locator('[data-role="upload-label"]').isHidden());
    check('guest xss name did not execute', !xssFired);
    const guestHtml = await guest.content();
    check('api key not in guest page', !guestHtml.includes(TEST_API_KEY));

    // host plays -> guest plays; host seeks -> guest follows
    await showControls(page);
    await page.click('[data-act="toggle"]');
    await guest.waitForFunction(() => {
      const v = document.querySelector('video');
      return v && !v.paused && v.currentTime > 0.5;
    }, null, { timeout: 15000 });
    check('guest playback synced on play', true);
    await page.evaluate(() => {
      const bar = document.querySelector('[data-act="seek"]');
      bar.value = '700';
      bar.dispatchEvent(new Event('change'));
    });
    await guest.waitForFunction(() => document.querySelector('video').currentTime > 18, null, { timeout: 15000 });
    const [hostTime, guestTime] = await Promise.all([
      page.evaluate(() => document.querySelector('video').currentTime),
      guest.evaluate(() => document.querySelector('video').currentTime),
    ]);
    check('guest follows seek, drift < 2s', Math.abs(hostTime - guestTime) < 2,
      `host=${hostTime.toFixed(2)} guest=${guestTime.toFixed(2)}`);
    await sleep(4000); // drift correction must keep them together, not reset
    const [hostTime2, guestTime2] = await Promise.all([
      page.evaluate(() => document.querySelector('video').currentTime),
      guest.evaluate(() => document.querySelector('video').currentTime),
    ]);
    check('sync stable after 4s, no reset', guestTime2 > 20 && Math.abs(hostTime2 - guestTime2) < 2,
      `host=${hostTime2.toFixed(2)} guest=${guestTime2.toFixed(2)}`);
    await tapVideo(guest);
    await sleep(300);
    await guest.screenshot({ path: SHOTS + 'guest-room-fa-mobile.png' });
    // host pause -> guest pauses
    await showControls(page);
    await page.click('[data-act="toggle"]');
    await guest.waitForFunction(() => document.querySelector('video').paused, null, { timeout: 10000 });
    check('guest pauses with host', true);
    // presence visible with escaped name
    const presenceText = await page.locator('#presence').innerText();
    check('presence shows real names + host tag',
      presenceText.includes('عرفان') && presenceText.includes('میزبان')
      && !presenceText.includes('Host'), presenceText);
    await showControls(page);
    await page.screenshot({ path: SHOTS + 'host-room-fa-desktop.png', fullPage: true });

    // back to films keeps room alive; banner returns host to it
    await page.click('#room-back');
    await page.waitForSelector('.room-banner');
    check('active room banner on films tab', true);
    await page.click('#enter-room');
    await page.waitForSelector('.room-bar');
    await page.waitForSelector('video');
    check('banner re-enters room', await page.locator('video').count() === 1);
    // series room replaces Dune room; guest present -> confirm first
    await page.click('#room-back');
    await page.waitForSelector('.film');
    acceptConfirm = true;
    await page.locator('.film', { hasText: 'Test Series' }).locator('[data-room]').click();
    await page.waitForSelector('.room-bar');
    check('replacing room with guests asked confirm', confirmShown);
    acceptConfirm = false;
    const seriesInvite = await page.evaluate(async () => {
      const data = await (await fetch('/api/state')).json();
      return location.origin + '/r/' + data.activeRoom.token;
    });
    await guest.goto(seriesInvite);
    await guest.fill('#guest-name', 'سارا');
    await guest.click('#guest-join');
    await guest.waitForSelector('video');
    await page.selectOption('[data-act="episode"]', 'vid-ep1');
    await guest.waitForFunction(() =>
      document.querySelector('[data-act="episode"]')?.value === 'vid-ep1'
      && !document.querySelector('video').paused, null, { timeout: 15000 });
    await showControls(page);
    await page.click('[data-act="next-ep"]');
    await guest.waitForFunction(() =>
      document.querySelector('[data-act="episode"]')?.value === 'vid-ep2'
      && !document.querySelector('video').paused, null, { timeout: 15000 });
    check('room next-episode switches guest synced', true);
    const guestPresence = await guest.locator('#presence').innerText();
    check('guest sees real host+guest names',
      guestPresence.includes('عرفان') && guestPresence.includes('سارا')
      && guestPresence.includes('میزبان'), guestPresence);
    await guest.screenshot({ path: SHOTS + 'series-guest-fa-desktop.png' });
    await showControls(page);
    await page.screenshot({ path: SHOTS + 'room-names-fa-desktop.png', fullPage: true });
    // host forward-10 in room: guest follows; guest has NO controls at all
    check('guest playback controls absent (host-only)',
      await guest.locator('[data-act="fwd10"]').isHidden()
      && await guest.locator('[data-act="toggle"]').isHidden()
      && await guest.locator('[data-act="seek"]').isHidden()
      && await guest.locator('#room-shared-toggle').count() === 0);
    check('guest keeps fullscreen, still no subtitle buttons',
      await guest.locator('[data-act="fullscreen"]').isVisible()
      && await guest.locator('[data-act="subtitle"]').isHidden()
      && await guest.locator('[data-role="upload-label"]').isHidden());
    const guestBefore = await guest.evaluate(() => document.querySelector('video').currentTime);
    await page.click('[data-act="fwd10"]');
    await guest.waitForFunction((t) => document.querySelector('video').currentTime > t + 7,
      guestBefore, { timeout: 15000 });
    check('host forward 10s syncs guest', true);

    // chat panel beside video on desktop, stacked on mobile, no overflow
    const hostLayout = await page.evaluate(() => {
      const v = document.querySelector('.player-box').getBoundingClientRect();
      const c = document.querySelector('.chat-panel').getBoundingClientRect();
      return { videoRight: v.right, videoLeft: v.left, chatLeft: c.left, chatRight: c.right,
        vTop: v.top, vBottom: v.bottom, cTop: c.top, overflow: document.documentElement.scrollWidth - innerWidth };
    });
    check('chat panel beside video on desktop',
      (hostLayout.chatLeft >= hostLayout.videoRight - 2 || hostLayout.chatRight <= hostLayout.videoLeft + 2)
      && hostLayout.cTop < hostLayout.vBottom && hostLayout.overflow <= 1,
      JSON.stringify(hostLayout));
    const guestLayout = await guest.evaluate(() => {
      const v = document.querySelector('.player-box').getBoundingClientRect();
      const c = document.querySelector('.chat-panel').getBoundingClientRect();
      return { videoBottom: v.bottom, chatTop: c.top, overflow: document.documentElement.scrollWidth - innerWidth };
    });
    check('chat stacked below video on mobile, no overflow',
      guestLayout.chatTop >= guestLayout.videoBottom - 2 && guestLayout.overflow <= 1,
      JSON.stringify(guestLayout));

    // chat both ways, XSS-safe
    await page.fill('#chat-input', 'سلام سارا!');
    const chatT0 = Date.now();
    await page.press('#chat-input', 'Enter');
    await guest.waitForFunction(() =>
      document.querySelector('#chat-messages').textContent.includes('سلام سارا!'),
      null, { timeout: 10000 });
    check('chat host->guest visible fast', Date.now() - chatT0 < 3000, (Date.now() - chatT0) + 'ms');
    await guest.fill('#chat-input', '<img src=x onerror=alert(7)>');
    await guest.press('#chat-input', 'Enter');
    await page.waitForFunction(() =>
      document.querySelector('#chat-messages').textContent.includes('<img src=x'),
      null, { timeout: 10000 });
    check('chat guest->host literal, no xss', !xssFired);

    // guest cannot control anything, even programmatically (Safari-style):
    // host pauses, guest tries play + seek on the element itself
    await showControls(page);
    await page.click('[data-act="toggle"]'); // host pause
    await guest.waitForFunction(() => document.querySelector('video').paused, null, { timeout: 10000 });
    const guestPosBefore = await guest.evaluate(() => document.querySelector('video').currentTime);
    await guest.evaluate(() => {
      const v = document.querySelector('video');
      v.currentTime = 1;
      v.play().catch(() => {});
    });
    await sleep(1200);
    const guestAfterAttempt = await guest.evaluate(() => ({
      paused: document.querySelector('video').paused,
      time: document.querySelector('video').currentTime,
    }));
    check('guest programmatic play/seek snapped back',
      guestAfterAttempt.paused && Math.abs(guestAfterAttempt.time - guestPosBefore) < 1.5,
      JSON.stringify(guestAfterAttempt) + ' before=' + guestPosBefore);
    // host plays again; guest native pause attempt snaps back to playing
    await page.click('[data-act="toggle"]');
    await guest.waitForFunction(() => !document.querySelector('video').paused, null, { timeout: 15000 });
    await guest.evaluate(() => document.querySelector('video').pause());
    await guest.waitForFunction(() => !document.querySelector('video').paused, null, { timeout: 5000 });
    check('guest native pause snapped back to playing', true);
    // tight sync: positions within 0.6s of each other
    await sleep(2500);
    const [syncHost, syncGuest] = await Promise.all([
      page.evaluate(() => document.querySelector('video').currentTime),
      guest.evaluate(() => document.querySelector('video').currentTime),
    ]);
    check('host/guest positions tightly synced', Math.abs(syncHost - syncGuest) < 0.6,
      `host=${syncHost.toFixed(2)} guest=${syncGuest.toFixed(2)}`);

    // host picks subtitle -> guest sees it (guest has no choice)
    await showControls(page);
    await page.selectOption('[data-act="subtitle"]', 'sub-ep-fa');
    await page.evaluate(() => {
      const bar = document.querySelector('[data-act="seek"]');
      bar.value = '50'; // ~1.5s, inside first cues
      bar.dispatchEvent(new Event('change'));
    });
    await guest.waitForFunction(() => {
      const o = document.querySelector('.subtitle-overlay span');
      return o && !o.hidden && (o.textContent.includes('سلام') || o.textContent.includes('فیلم آزمایشی'));
    }, null, { timeout: 15000 });
    check('host subtitle choice shown to guest', true);
    // host removes subtitle -> guest overlay clears
    await showControls(page);
    await page.selectOption('[data-act="subtitle"]', '');
    await guest.waitForFunction(() => {
      const o = document.querySelector('.subtitle-overlay span');
      return !o || o.hidden;
    }, null, { timeout: 10000 });
    check('host subtitle removal clears guest overlay', true);

    // Erfan's scenario: pause, seek far, then play -> fast for everyone
    await showControls(page);
    await page.click('[data-act="toggle"]'); // pause
    await guest.waitForFunction(() => document.querySelector('video').paused, null, { timeout: 10000 });
    await page.evaluate(() => {
      const bar = document.querySelector('[data-act="seek"]');
      bar.value = '833'; // ~25s
      bar.dispatchEvent(new Event('change'));
    });
    await sleep(600); // pre-buffer at target while paused
    const farT0 = Date.now();
    await page.click('[data-act="toggle"]'); // play
    await guest.waitForFunction(() => {
      const v = document.querySelector('video');
      return !v.paused && v.currentTime > 24.5;
    }, null, { timeout: 15000 });
    const farMs = Date.now() - farT0;
    check('far seek then play starts guest fast', farMs < 2500, farMs + 'ms');
    console.log(`  far-seek+play guest playing in ${farMs}ms`);

    // guest refresh: straight back in, same viewer, no duplicate, synced
    await guest.reload();
    await guest.waitForSelector('video', { timeout: 15000 });
    check('guest refresh rejoins without form',
      await guest.locator('#guest-join').count() === 0);
    await guest.waitForFunction(() => !document.querySelector('video').paused
      || document.querySelector('.tap-overlay:not([hidden])'), null, { timeout: 15000 });
    if (await guest.locator('.tap-overlay:not([hidden])').count()) {
      await guest.click('.tap-overlay');
      await guest.waitForFunction(() => !document.querySelector('video').paused, null, { timeout: 10000 });
    }
    await sleep(1500);
    const presenceAfterRefresh = await page.locator('#presence').innerText();
    check('no duplicate guest after refresh',
      (presenceAfterRefresh.match(/سارا/g) || []).length === 1, presenceAfterRefresh);
    const [rh, rg] = await Promise.all([
      page.evaluate(() => document.querySelector('video').currentTime),
      guest.evaluate(() => document.querySelector('video').currentTime),
    ]);
    check('guest resynced after refresh', Math.abs(rh - rg) < 1.5,
      `host=${rh.toFixed(2)} guest=${rg.toFixed(2)}`);

    // host refresh: back into the room, guest stays, still synced
    await page.reload();
    await page.waitForSelector('.room-bar', { timeout: 15000 });
    await page.waitForSelector('video');
    check('host refresh returns to room', true);
    await sleep(2000);
    const presenceHostRefresh = await guest.locator('#presence').innerText();
    check('single host + guest after host refresh',
      (presenceHostRefresh.match(/عرفان/g) || []).length === 1
      && (presenceHostRefresh.match(/سارا/g) || []).length === 1, presenceHostRefresh);

    // host closes room -> guest lands on room-closed page, video gone
    await page.click('#close-room');
    await guest.waitForFunction(() =>
      document.body.textContent.includes('اتاق بسته شد'), null, { timeout: 10000 });
    check('guest taken to room-closed page', await guest.locator('video').count() === 0);
    await page.waitForSelector('.film');
    check('host back to films after close', await page.locator('.room-banner').count() === 0);


    // MKV room with guest forced through transmux (simulates Safari):
    // host native, guest in-browser remux; sync + far seek + subtitle.
    await page.locator('.film', { hasText: 'MKV Film' }).locator('[data-room]').click();
    await page.waitForSelector('video');
    const mkvInvite = await page.evaluate(async () => {
      const res = await fetch('/api/state');
      const data = await res.json();
      return location.origin + '/r/' + data.activeRoom.token;
    });
    const tmContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await tmContext.addInitScript(() => localStorage.setItem('wp-force-transmux', '1'));
    const tmGuest = await tmContext.newPage();
    tmGuest.on('request', (r) => { if (r.url().startsWith(BASE)) workerRequests++; });
    await tmGuest.goto(mkvInvite);
    await tmGuest.fill('#guest-name', 'آیفون');
    await tmGuest.click('#guest-join');
    await tmGuest.waitForSelector('video');
    check('transmux guest uses MSE blob source',
      (await tmGuest.evaluate(() => document.querySelector('video').src)).startsWith('blob:'));
    await showControls(page);
    await page.click('[data-act="toggle"]'); // play
    await tmGuest.waitForFunction(() => {
      const v = document.querySelector('video');
      return v && !v.paused && v.currentTime > 0.5;
    }, null, { timeout: 20000 });
    check('transmux guest plays in sync (buffer gate passed)', true);
    // host far seek to ~25s
    await page.evaluate(() => {
      const bar = document.querySelector('[data-act="seek"]');
      bar.value = '833';
      bar.dispatchEvent(new Event('change'));
    });
    await tmGuest.waitForFunction(() => {
      const v = document.querySelector('video');
      return v.currentTime > 23 && !v.paused;
    }, null, { timeout: 20000 });
    check('transmux guest follows far seek and plays', true);
    // host uploads subtitle -> transmux guest sees overlay at cue time
    await showControls(page);
    await page.setInputFiles('[data-act="upload"]', path.join(FIX, 'fa.srt'));
    await page.evaluate(() => {
      const bar = document.querySelector('[data-act="seek"]');
      bar.value = '50'; // ~1.5s, inside first cue
      bar.dispatchEvent(new Event('change'));
    });
    await tmGuest.waitForFunction(() => {
      const o = document.querySelector('.subtitle-overlay span');
      return o && !o.hidden && o.textContent.includes('سلام');
    }, null, { timeout: 20000 });
    check('subtitle overlay over transmux guest', true);
    await page.click('#close-room');
    await tmGuest.waitForFunction(() =>
      document.body.textContent.includes('اتاق بسته شد'), null, { timeout: 10000 });
    check('transmux guest taken to room-closed page', true);
    await page.waitForSelector('.film');

    // unsupported codec inside MKV: precise message, no black player
    await page.evaluate(() => localStorage.setItem('wp-force-transmux', '1'));
    await page.locator('.film', { hasText: 'HEVC Film' }).locator('[data-solo]').click();
    await page.waitForSelector('[data-role="video-error"]:not([hidden])', { timeout: 15000 });
    const codecErr = await page.locator('[data-role="video-error"]').innerText();
    check('HEVC mkv shows precise codec message',
      codecErr.includes('V_MPEGH/ISO/HEVC') && codecErr.includes('H.264'), codecErr);
    await page.evaluate(() => localStorage.removeItem('wp-force-transmux'));
    await page.click('#solo-back');
    await page.waitForSelector('.film');

    console.log(`\nworker HTTP requests during browser run: ${workerRequests}`);
    console.log(`mock drive: ${mock.stats.listCalls} list, ${mock.stats.downloadCalls} downloads, ${mock.stats.mediaCalls} subtitle fetches`);
    console.log(`browser: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } finally {
    await browser?.close().catch(() => {});
    try { process.kill(-wrangler.pid, 'SIGTERM'); } catch { wrangler.kill('SIGTERM'); }
    mock.server.close();
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode || 0));
