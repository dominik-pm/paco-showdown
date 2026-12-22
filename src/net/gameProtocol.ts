import { isDir, type Dir } from '../game/types.ts';
import type { SelfState } from '../game/predict.ts';
import type { Snapshot } from '../game/snapshot.ts';
import { sanitizeProfile, type LobbyPlayer, type Profile } from './protocol.ts';

/**
 * Protocol between a player and the authoritative game server (server/gameServer.ts).
 * Every player speaks it, the room owner included: owning a room only adds the right to
 * send `start` and `toLobby`. (net/protocol.ts is the older browser-hosted protocol.)
 *
 * Bump GAME_PROTOCOL_VERSION on breaking changes. The server never trusts the wire:
 * everything goes through parsePlayerMsg.
 */
export const GAME_PROTOCOL_VERSION = 1;

/** The player's direction from simulation tick `tick` on. `seq` counts up per connection. */
export interface InputChange {
  seq: number;
  tick: number;
  dir: Dir | null;
}
const MAX_CHANGES = 32;

export type PlayerMsg =
  /**
   * First message on a connection. Without `code` a new room is created. With the `token`
   * of an earlier `welcome` the player gets their old place back.
   */
  | { t: 'hello'; v: number; profile: Profile; code?: string; token?: string }
  | { t: 'profile'; profile: Profile }
  /** Unreliable, so it repeats every change of match `m` the server hasn't confirmed yet. */
  | { t: 'input'; m: number; changes: InputChange[] }
  /** Unreliable; measures the round trip. */
  | { t: 'ping'; at: number }
  /** Owner only. */
  | { t: 'start'; highScore: number }
  /** Owner only: close the finished match and go back to the lobby. */
  | { t: 'toLobby' }
  | { t: 'leave' };

export type ServerMsg =
  /** `m`: the match running in the room, 0 = none. `token` is a secret, see `hello`. */
  | { t: 'welcome'; id: string; code: string; token: string; m: number }
  /** The connection is refused or over for good; the server closes it. */
  | { t: 'end'; reason: string }
  | { t: 'lobby'; players: LobbyPlayer[] }
  /** `m` numbers the matches of a room, so stragglers of an old match can be told apart. */
  | { t: 'start'; m: number }
  | { t: 'reset'; m: number }
  /** `ack`: last input change received. `you`: the player's own character, if they can steer it. */
  | { t: 'snap'; m: number; ack: number; you: SelfState | null; s: Snapshot }
  | { t: 'pong'; at: number };

const MAX_HIGH_SCORE = 1e8;

export function parsePlayerMsg(raw: unknown): PlayerMsg | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  switch (m.t) {
    case 'hello':
      if (typeof m.v !== 'number') return null;
      return {
        t: 'hello',
        v: m.v,
        profile: sanitizeProfile(m.profile),
        ...(typeof m.code === 'string' ? { code: m.code.toUpperCase().slice(0, 8) } : {}),
        ...(typeof m.token === 'string' ? { token: m.token.slice(0, 64) } : {}),
      };
    case 'profile':
      return m.profile && typeof m.profile === 'object' ? { t: 'profile', profile: sanitizeProfile(m.profile) } : null;
    case 'input':
      if (!Number.isInteger(m.m) || !Array.isArray(m.changes) || m.changes.length > MAX_CHANGES) return null;
      return m.changes.every(isInputChange) ? { t: 'input', m: m.m as number, changes: m.changes } : null;
    case 'ping':
      return typeof m.at === 'number' ? { t: 'ping', at: m.at } : null;
    case 'start': {
      const hs = typeof m.highScore === 'number' && Number.isFinite(m.highScore) ? m.highScore : 0;
      return { t: 'start', highScore: Math.min(MAX_HIGH_SCORE, Math.max(0, Math.floor(hs))) };
    }
    case 'toLobby':
      return { t: 'toLobby' };
    case 'leave':
      return { t: 'leave' };
    default:
      return null;
  }
}

function isInputChange(raw: unknown): raw is InputChange {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return Number.isSafeInteger(c.seq) && Number.isSafeInteger(c.tick) && (c.dir === null || isDir(c.dir));
}

/** The server is trusted more than players are, but its messages are still shape-checked. */
export function parseServerMsg(raw: unknown): ServerMsg | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  switch (m.t) {
    case 'welcome':
      return typeof m.id === 'string' && typeof m.code === 'string' && typeof m.token === 'string' && typeof m.m === 'number' ? (m as ServerMsg) : null;
    case 'end':
      return typeof m.reason === 'string' ? (m as ServerMsg) : null;
    case 'lobby':
      return Array.isArray(m.players) ? (m as ServerMsg) : null;
    case 'start':
    case 'reset':
      return typeof m.m === 'number' ? (m as ServerMsg) : null;
    case 'snap':
      return typeof m.m === 'number' && m.s && typeof (m.s as Snapshot).tick === 'number' ? (m as ServerMsg) : null;
    case 'pong':
      return typeof m.at === 'number' ? (m as ServerMsg) : null;
    default:
      return null;
  }
}
