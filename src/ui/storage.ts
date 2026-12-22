import type { Profile } from '../net/protocol.ts';
import type { NetKind } from '../net/transport.ts';
import { IN_DYNATRACE } from '../net/httpTransport.ts';
import { sanitizeProfile } from '../net/protocol.ts';

const KEY = 'paco.profile';
const HS = 'paco.highscore';
const NET = 'paco.net';

export function loadProfile(): Profile {
  try {
    return sanitizeProfile(JSON.parse(localStorage.getItem(KEY) ?? '{}'));
  } catch {
    return sanitizeProfile({});
  }
}

export function saveProfile(p: Profile): void {
  localStorage.setItem(KEY, JSON.stringify(p));
}

export function loadHighScore(): number {
  return Number(localStorage.getItem(HS) ?? 0) || 0;
}

export function saveHighScore(v: number): void {
  if (v > loadHighScore()) localStorage.setItem(HS, String(v));
}

/**
 * Multiplayer network choice: ?net=online|ws|http|local wins, then the saved choice, then
 * VITE_NET, then the game server over WebRTC (the relay inside a Dynatrace app, where WebRTC
 * signalling is blocked).
 */
export function loadNetKind(): NetKind {
  const ok = (v: unknown): v is NetKind => v === 'online' || v === 'ws' || v === 'http' || v === 'local';
  const q = new URLSearchParams(location.search).get('net');
  if (ok(q)) return q;
  const saved = localStorage.getItem(NET);
  if (ok(saved)) return saved;
  const built: unknown = import.meta.env?.VITE_NET;
  return IN_DYNATRACE ? 'ws' : ok(built) ? built : 'online';
}

export function saveNetKind(k: NetKind): void {
  localStorage.setItem(NET, k);
}
