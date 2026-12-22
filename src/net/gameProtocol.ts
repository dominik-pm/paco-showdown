import { isDir, type Dir } from '../game/types.ts';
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

export type PlayerMsg =
  /** First message on a connection. Without `code` a new room is created. */
  | { t: 'hello'; v: number; profile: Profile; code?: string }
  | { t: 'profile'; profile: Profile }
  | { t: 'input'; dir: Dir | null }
  /** Owner only. */
  | { t: 'start'; highScore: number }
  /** Owner only: close the finished match and go back to the lobby. */
  | { t: 'toLobby' }
  | { t: 'leave' };

export type ServerMsg =
  | { t: 'welcome'; id: string; code: string }
  /** The connection is refused or over for good; the server closes it. */
  | { t: 'end'; reason: string }
  | { t: 'lobby'; players: LobbyPlayer[] }
  /** `m` numbers the matches of a room, so stragglers of an old match can be told apart. */
  | { t: 'start'; m: number }
  | { t: 'reset'; m: number }
  | { t: 'snap'; m: number; s: Snapshot };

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
      };
    case 'profile':
      return m.profile && typeof m.profile === 'object' ? { t: 'profile', profile: sanitizeProfile(m.profile) } : null;
    case 'input':
      return m.dir === null || isDir(m.dir) ? { t: 'input', dir: m.dir } : null;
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

/** The server is trusted more than players are, but its messages are still shape-checked. */
export function parseServerMsg(raw: unknown): ServerMsg | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  switch (m.t) {
    case 'welcome':
      return typeof m.id === 'string' && typeof m.code === 'string' ? (m as ServerMsg) : null;
    case 'end':
      return typeof m.reason === 'string' ? (m as ServerMsg) : null;
    case 'lobby':
      return Array.isArray(m.players) ? (m as ServerMsg) : null;
    case 'start':
    case 'reset':
      return typeof m.m === 'number' ? (m as ServerMsg) : null;
    case 'snap':
      return typeof m.m === 'number' && m.s && typeof (m.s as Snapshot).tick === 'number' ? (m as ServerMsg) : null;
    default:
      return null;
  }
}
