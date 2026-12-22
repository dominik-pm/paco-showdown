/**
 * Paco Showdown game server: runs every multiplayer match (see gameRoom.ts) and decides
 * the whole game state. Players only send inputs and draw the snapshots they get back.
 *
 * HTTP (same port):  GET /status → JSON health/status
 * WebSocket on any path: messages from src/net/gameProtocol.ts, or a WebRTC handshake
 * (src/net/rtcSignal.ts) after which the same messages go over data channels.
 */
import { createServer } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { SIM_HZ } from '../src/config.ts';
import { GAME_PROTOCOL_VERSION, parsePlayerMsg, type ServerMsg } from '../src/net/gameProtocol.ts';
import { makeRoomCode } from '../src/net/roomCode.ts';
import { parseRtcSignal, type RtcSignal } from '../src/net/rtcSignal.ts';
import { GameRoom, type PlayerConn, type Seat } from './gameRoom.ts';
import type { RtcConnector, RtcSession } from './rtc.ts';

const MAX_MSG_BYTES = 16 * 1024;
/** Keeps idle sockets alive through proxies and finds dead ones (within two beats). */
const HEARTBEAT_MS = 5_000;
/** A connection that has not said hello by then is closed. */
const HELLO_TIMEOUT_MS = 10_000;
/** Messages a player may send: sustained rate per second and burst. */
const MAX_MSG_RATE = 120;
const MAX_MSG_BURST = 240;
/** Snapshots are skipped while this much is still unsent: old ones are useless anyway. */
const MAX_BUFFERED_BYTES = 32 * 1024;

/** Time for the last WebRTC messages to arrive before the connection closes. */
const CLOSE_DELAY_MS = 200;
/** Handshake messages per connection (an offer plus its candidates). */
const MAX_SIGNALS = 64;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export interface GameServerOptions {
  port: number;
  host?: string;
  maxRooms?: number;
  /** Offers WebRTC to players. Without it everything stays on the WebSocket. */
  rtc?: RtcConnector | null;
}

export interface GameServerHandle {
  /** The bound port (useful with port 0). */
  readonly port: number;
  readonly rooms: ReadonlyMap<string, GameRoom>;
  close(): Promise<void>;
}

export async function startGameServer(opts: GameServerOptions): Promise<GameServerHandle> {
  const maxRooms = opts.maxRooms ?? 200;
  const rooms = new Map<string, GameRoom>();
  const startedAt = Date.now();

  const http = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const ok = req.method === 'GET' && (path === '/status' || path === '/health');
    res.writeHead(ok ? 200 : 404, {
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
      'content-type': 'application/json',
    });
    if (!ok) return res.end(JSON.stringify({ ok: false, error: 'Not found' }));
    let players = 0;
    let matches = 0;
    for (const r of rooms.values()) {
      players += r.seats.length;
      if (r.match) matches++;
    }
    res.end(
      JSON.stringify({
        ok: true,
        service: 'paco-showdown-game',
        protocol: GAME_PROTOCOL_VERSION,
        webrtc: !!opts.rtc,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        rooms: rooms.size,
        matches,
        players,
      }),
    );
  });
  const wss = new WebSocketServer({ server: http, maxPayload: MAX_MSG_BYTES });

  const removeIfEmpty = (room: GameRoom) => {
    if (room.empty) rooms.delete(room.code);
  };

  /** Finds the player's room, or opens a new one. Returns the reason as text on failure. */
  const roomFor = (code: string | undefined): GameRoom | string => {
    if (code !== undefined) return rooms.get(code) ?? 'Room not found';
    if (rooms.size >= maxRooms) return 'Server is full, try again later';
    let fresh = makeRoomCode();
    while (rooms.has(fresh)) fresh = makeRoomCode();
    const room = new GameRoom(fresh);
    rooms.set(fresh, room);
    return room;
  };

  /** Game protocol for one connection. Returns the handlers its transport feeds. */
  const serve = (conn: PlayerConn) => {
    let place: { room: GameRoom; seat: Seat } | null = null;
    let budget = MAX_MSG_BURST;
    let budgetAt = performance.now();
    let closed = false;

    const refuse = (reason: string) => {
      closed = true;
      clearTimeout(helloTimer);
      if (place) place.room.leave(place.seat);
      conn.send(JSON.stringify({ t: 'end', reason } satisfies ServerMsg));
      conn.close();
    };
    const helloTimer = setTimeout(() => !place && refuse('No hello received'), HELLO_TIMEOUT_MS);
    helloTimer.unref?.();

    return {
      message(raw: unknown) {
        if (closed) return;
        const now = performance.now();
        budget = Math.min(MAX_MSG_BURST, budget + ((now - budgetAt) / 1000) * MAX_MSG_RATE);
        budgetAt = now;
        if (--budget < 0) return refuse('Too many messages');
        const msg = parsePlayerMsg(raw);
        if (!msg) return;
        if (place) {
          // The player has moved on to a newer connection.
          if (place.seat.conn !== conn) return;
          place.room.message(place.seat, msg);
          return removeIfEmpty(place.room);
        }
        if (msg.t !== 'hello') return;
        clearTimeout(helloTimer);
        if (msg.v !== GAME_PROTOCOL_VERSION) return refuse('Version mismatch – reload the page');
        const room = roomFor(msg.code);
        if (typeof room === 'string') return refuse(room);
        const seat = (msg.token && room.resume(conn, msg.token)) || room.join(conn, msg.profile);
        if (typeof seat === 'string') return refuse(seat);
        place = { room, seat };
      },
      /** The connection is gone; the player may come back on a new one. */
      close() {
        if (closed) return;
        closed = true;
        clearTimeout(helloTimer);
        if (place) place.room.lost(place.seat, conn);
      },
    };
  };

  // ---------------------------------------------------------------- connections

  const alive = new WeakSet<WebSocket>();
  let nextConn = 1;
  wss.on('connection', (ws) => {
    alive.add(ws);
    ws.on('pong', () => alive.add(ws));
    ws.on('error', () => ws.terminate());
    let rtc: RtcSession | null = null;
    /** The player talks to us over the data channels (decided by where they say hello). */
    let onRtc = false;
    const wsSend = (json: string) => {
      if (ws.readyState === ws.OPEN) ws.send(json);
    };
    const close = () => {
      if (!rtc) return ws.close();
      // Closing at once would drop (or overtake) messages that are still on their way.
      setTimeout(() => {
        rtc?.close();
        ws.close();
      }, CLOSE_DELAY_MS);
    };
    const player = serve({
      send: (json) => (onRtc ? rtc!.send(json) : wsSend(json)),
      sendFast: (json) => {
        if (onRtc) rtc!.sendFast(json);
        else if (ws.bufferedAmount < MAX_BUFFERED_BYTES) wsSend(json);
      },
      close,
    });

    const signal = (msg: RtcSignal) => {
      if (!rtc) {
        try {
          rtc = opts.rtc?.(`c${nextConn++}`, {
            signal: (m) => wsSend(JSON.stringify(m)),
            message: (text) => {
              onRtc = true;
              player.message(parseJson(text));
            },
            lost: () => onRtc && ws.terminate(),
          }) ?? null;
        } catch (e) {
          console.warn(`WebRTC unavailable: ${(e as Error).message}`);
        }
      }
      if (rtc) rtc.signal(msg);
      else wsSend(JSON.stringify({ t: 'rtc', off: true } satisfies RtcSignal));
    };
    let signals = 0;
    ws.on('message', (data) => {
      const raw = parseJson(String(data));
      const s = parseRtcSignal(raw);
      if (!s) {
        if (!onRtc) player.message(raw);
      } else if (++signals <= MAX_SIGNALS) signal(s);
    });
    // The WebSocket stays open next to WebRTC: it notices a vanished player much faster.
    ws.on('close', () => {
      player.close();
      close();
    });
  });

  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.delete(ws)) ws.terminate();
      else ws.ping();
    }
  }, HEARTBEAT_MS);

  const loop = setInterval(() => {
    const now = performance.now();
    for (const room of rooms.values()) {
      try {
        room.advance(now);
        removeIfEmpty(room);
      } catch (e) {
        // One broken room must not take the others down.
        console.error(`Room ${room.code} crashed`, e);
        for (const s of [...room.seats]) {
          s.conn?.send(JSON.stringify({ t: 'end', reason: 'Server error, please start a new room' } satisfies ServerMsg));
          room.leave(s);
        }
        rooms.delete(room.code);
      }
    }
  }, 1000 / SIM_HZ);

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(opts.port, opts.host ?? '0.0.0.0', () => resolve());
  });
  const addr = http.address();

  return {
    port: typeof addr === 'object' && addr ? addr.port : opts.port,
    rooms,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(beat);
        clearInterval(loop);
        for (const ws of wss.clients) ws.terminate();
        wss.close(() => http.close(() => resolve()));
      }),
  };
}
