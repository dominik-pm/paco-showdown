import type { PlayerMsg } from './gameProtocol.ts';
import { CTL_CHANNEL, FAST_CHANNEL, parseRtcSignal, type RtcSignal } from './rtcSignal.ts';

/** A player's connection to the game server. Messages are JSON-serialisable values. */
export interface GameLink {
  /** `ws` means WebRTC could not connect and everything goes over the WebSocket. */
  readonly via: 'rtc' | 'ws';
  /** Reliable and ordered. */
  send(msg: PlayerMsg): void;
  /** May be lost or reordered, but never waits for anything else. */
  sendFast(msg: PlayerMsg): void;
  onMessage: (raw: unknown) => void;
  /** Called once when the connection is lost (not after close()). */
  onLost: () => void;
  close(): void;
}

/**
 * Address of the game server (server/main.ts): ?server=wss://…, else VITE_GAME_SERVER from the
 * build, else a local server when the page itself is served locally.
 */
export function gameServerUrl(): string {
  const page = typeof location !== 'undefined' ? location : null;
  const q = page ? new URLSearchParams(page.search).get('server') : null;
  if (q) return q;
  const env = import.meta.env?.VITE_GAME_SERVER as string | undefined;
  if (env) return env;
  if (page && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(page.hostname)) return 'ws://localhost:8788';
  throw new Error('No game server configured');
}

const CONNECT_TIMEOUT_MS = 8_000;

/** How long WebRTC may take before we settle for the WebSocket (e.g. UDP is blocked). */
const RTC_TIMEOUT_MS = 4_000;

/**
 * Opens a connection to the game server, or rejects with a readable Error. The WebSocket
 * comes first and carries the WebRTC handshake; if that fails, the game runs over it too.
 */
export async function connectGame(url: string = gameServerUrl()): Promise<GameLink> {
  const ws = await openSocket(url);
  const rtc = typeof RTCPeerConnection === 'undefined' ? null : await openRtc(ws);
  let done = ws.readyState !== WebSocket.OPEN;
  if (done) throw new Error('Cannot reach game server');

  const finish = () => {
    done = true;
    rtc?.pc.close();
    ws.close();
  };
  const lost = () => {
    if (done) return;
    finish();
    link.onLost();
  };
  const receive = (e: MessageEvent) => {
    if (!done) link.onMessage(JSON.parse(String(e.data)));
  };
  const link: GameLink = {
    via: rtc ? 'rtc' : 'ws',
    send: (msg) => post(rtc ? rtc.ctl : ws, msg),
    sendFast: (msg) => post(rtc ? rtc.fast : ws, msg),
    onMessage: () => {},
    onLost: () => {},
    close: finish,
  };
  if (rtc) {
    for (const ch of [rtc.ctl, rtc.fast]) {
      ch.onmessage = receive;
      ch.onclose = lost;
    }
    ws.onmessage = null;
  } else ws.onmessage = receive;
  ws.onclose = lost;
  return link;
}

function post(to: WebSocket | RTCDataChannel, msg: PlayerMsg): void {
  if (to.readyState === 'open' || to.readyState === WebSocket.OPEN) to.send(JSON.stringify(msg));
}

interface Rtc {
  pc: RTCPeerConnection;
  ctl: RTCDataChannel;
  fast: RTCDataChannel;
}

/** Upgrades to WebRTC. Resolves to null when that doesn't work out in time. */
function openRtc(ws: WebSocket): Promise<Rtc | null> {
  // No STUN/TURN: the server is directly reachable, it only has to answer us.
  const pc = new RTCPeerConnection();
  const ctl = pc.createDataChannel(CTL_CHANNEL);
  const fast = pc.createDataChannel(FAST_CHANNEL, { ordered: false, maxRetransmits: 0 });
  const signal = (m: RtcSignal) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));

  return new Promise((resolve) => {
    let settled = false;
    const settle = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.onmessage = ws.onclose = null;
      pc.onicecandidate = pc.onconnectionstatechange = null;
      if (!ok) pc.close();
      resolve(ok ? { pc, ctl, fast } : null);
    };
    const timer = setTimeout(() => settle(false), RTC_TIMEOUT_MS);
    const opened = () => ctl.readyState === 'open' && fast.readyState === 'open' && settle(true);
    ctl.onopen = fast.onopen = opened;
    pc.onconnectionstatechange = () => pc.connectionState === 'failed' && settle(false);
    pc.onicecandidate = (e) => {
      if (e.candidate?.candidate) signal({ t: 'rtc', candidate: e.candidate.candidate, mid: e.candidate.sdpMid ?? '0' });
    };
    ws.onclose = () => settle(false);

    /** Candidates that came before the answer was applied. */
    let early: RTCIceCandidateInit[] | null = [];
    const addCandidate = (c: RTCIceCandidateInit) => void pc.addIceCandidate(c).catch(() => {});
    ws.onmessage = async (e) => {
      const m = parseRtcSignal(JSON.parse(String(e.data)));
      if (!m) return;
      if ('off' in m) return settle(false);
      if ('candidate' in m) {
        const c = { candidate: m.candidate, sdpMid: m.mid };
        if (early) early.push(c);
        else addCandidate(c);
        return;
      }
      try {
        await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
        early?.forEach(addCandidate);
        early = null;
      } catch {
        settle(false);
      }
    };

    pc.setLocalDescription()
      .then(() => signal({ t: 'rtc', sdp: pc.localDescription!.sdp }))
      .catch(() => settle(false));
  });
}

function openSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const fail = () => {
      clearTimeout(timer);
      ws.onopen = ws.onerror = null;
      ws.close();
      reject(new Error('Cannot reach game server'));
    };
    const timer = setTimeout(fail, CONNECT_TIMEOUT_MS);
    ws.onerror = fail;
    ws.onopen = () => {
      clearTimeout(timer);
      ws.onerror = null;
      resolve(ws);
    };
  });
}
