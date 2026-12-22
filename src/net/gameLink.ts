import type { PlayerMsg } from './gameProtocol.ts';

/** A player's connection to the game server. Messages are JSON-serialisable values. */
export interface GameLink {
  /** Reliable and ordered. */
  send(msg: PlayerMsg): void;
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

/** Opens a connection to the game server, or rejects with a readable Error. */
export async function connectGame(url: string = gameServerUrl()): Promise<GameLink> {
  const ws = await openSocket(url);
  let done = false;
  const link: GameLink = {
    send: (msg) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    },
    onMessage: () => {},
    onLost: () => {},
    close: () => {
      done = true;
      ws.close();
    },
  };
  ws.onmessage = (e) => {
    if (!done) link.onMessage(JSON.parse(String(e.data)));
  };
  ws.onclose = () => {
    if (done) return;
    done = true;
    link.onLost();
  };
  return link;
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
