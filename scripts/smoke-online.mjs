/**
 * End-to-end test of multiplayer on the game server: two real browsers, one real server.
 * Lobby → match → moving → reload → the host leaves → the other player carries on.
 * Usage: npm run build && npm run smoke:online     (screenshots in ./screenshots)
 *   REQUIRE_RTC=1        fail unless both players are connected over WebRTC
 *   BASE_URL, GAME_SERVER  test an already running page / game server instead of starting them
 */
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const OUT = 'screenshots';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, msg) => {
  if (!c) throw new Error(`ASSERT: ${msg}`);
};

const cleanups = [];
async function startPage() {
  const { preview } = await import('vite');
  const server = await preview({ preview: { port: 4180, strictPort: true, host: '127.0.0.1' }, logLevel: 'warn' });
  cleanups.push(() => server.close());
  return 'http://127.0.0.1:4180/';
}
async function startServer() {
  const { startGameServer } = await import('../server/gameServer.ts');
  const { createRtcConnector, loadPeerConnection } = await import('../server/rtc.ts');
  const PeerConnection = await loadPeerConnection();
  const rtc = PeerConnection && createRtcConnector(PeerConnection, { port: 50099, announce: ['127.0.0.1'] });
  const server = await startGameServer({ port: 0, host: '127.0.0.1', rtc });
  cleanups.push(() => server.close());
  return `ws://127.0.0.1:${server.port}`;
}

const errors = [];
try {
  const base = process.env.BASE_URL ?? (await startPage());
  const game = process.env.GAME_SERVER ?? (await startServer());
  const url = `${base}?net=online&server=${encodeURIComponent(game)}`;
  const open = async (name) => {
    // One browser each, so that neither tab is in the background.
    const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    cleanups.push(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1100, height: 820 } });
    page.on('pageerror', (e) => errors.push(`[${name}] ${e.message}`));
    await page.goto(url);
    await page.click('[data-action=multi]');
    await page.fill('#nick', name);
    return page;
  };
  const snap = (page) => page.evaluate(() => window.__paco.snapshot);
  const via = (page) => page.evaluate(() => window.__paco.room.via);

  const host = await open('HOSTY');
  await host.click('[data-action=host]');
  await host.waitForSelector('#screen-lobby:not(.hidden)', { timeout: 15000 });
  const code = (await host.textContent('#room-code')).trim();
  const guest = await open('GUESTY');
  await guest.fill('#join-code', code);
  await guest.click('[data-action=join]');
  await guest.waitForSelector('#screen-lobby:not(.hidden)', { timeout: 15000 });
  await host.waitForFunction(() => document.querySelectorAll('#lobby-players li').length === 2);
  const net = [await via(host), await via(guest)];
  console.log('connected via', net.join(' + '));
  if (process.env.REQUIRE_RTC) assert(net.every((v) => v === 'rtc'), 'WebRTC did not connect');
  assert(!(await guest.isVisible('#btn-start-multi')), 'only the host may start');
  await host.screenshot({ path: `${OUT}/20-online-lobby.png` });

  await host.click('[data-action=start-multi]');
  await guest.waitForFunction(() => window.__paco.snapshot?.phase === 'playing', null, { timeout: 15000 });
  await host.waitForFunction(() => window.__paco.snapshot?.phase === 'playing');
  const before = (await snap(host)).paco;
  await host.keyboard.press('ArrowRight');
  await guest.keyboard.press('ArrowLeft');
  await sleep(1000);
  const [h, g] = [await snap(host), await snap(guest)];
  assert(h.players[0].score > 0, 'host should have eaten dots');
  assert(Math.hypot(h.paco.x - before.x, h.paco.y - before.y) > 0.5, 'Paco should have moved');
  assert(Math.abs(h.tick - g.tick) < 40, `players far apart: ${h.tick} vs ${g.tick}`);
  await host.screenshot({ path: `${OUT}/21-online-host.png` });
  await guest.screenshot({ path: `${OUT}/22-online-guest.png` });

  // Reloading the page mid-match brings the player back into it.
  const id = await guest.evaluate(() => window.__paco.room.myId);
  await guest.reload();
  await guest.waitForFunction((i) => window.__paco?.snapshot && window.__paco.room?.myId === i, id, { timeout: 15000 });
  assert((await snap(guest)).players.every((p) => p.connected), 'guest should be connected again');

  await host.keyboard.press('Escape');
  await guest.waitForFunction(() => {
    const p = window.__paco;
    return p.room?.isOwner && p.snapshot.paco.playerId === p.room.myId;
  });
  if (errors.length) throw new Error('page errors');
  console.log('ONLINE SMOKE OK');
} catch (e) {
  console.error('ONLINE SMOKE FAILED:', e.message, errors.join('\n'));
  process.exitCode = 1;
} finally {
  await Promise.race([Promise.allSettled(cleanups.reverse().map((f) => f())), sleep(3000)]);
  process.exit(process.exitCode ?? 0);
}
