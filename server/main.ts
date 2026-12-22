/**
 * Starts the game server. Run: `npm run server`. Environment:
 *   PORT          TCP port for HTTP/WebSocket (default 8788); put a TLS proxy in front
 *   RTC_PORT      UDP port for WebRTC, forwarded as is (default 50000)
 *   RTC_ANNOUNCE  comma-separated addresses players reach RTC_PORT on, e.g. "game.example.com,192.168.1.20"
 */
import { startGameServer } from './gameServer.ts';
import { createRtcConnector, loadPeerConnection } from './rtc.ts';

const rtcPort = Number(process.env.RTC_PORT ?? 50000);
const announce = (process.env.RTC_ANNOUNCE ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const PeerConnection = await loadPeerConnection();
const rtc = PeerConnection && createRtcConnector(PeerConnection, { port: rtcPort, announce });

const server = await startGameServer({ port: Number(process.env.PORT ?? 8788), rtc });
console.log(`Paco Showdown game server listening on :${server.port} (WebSocket + GET /status)`);
if (rtc) console.log(`WebRTC on UDP port ${rtcPort}, announced as: ${announce.join(', ') || '(local addresses only)'}`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void server.close().then(() => process.exit(0)));
