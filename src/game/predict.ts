import { SIM_DT } from '../config.ts';
import { Level } from './level.ts';
import { MAPS } from './maps/index.ts';
import type { Match } from './match.ts';
import { decodeBits, encodeBits, type Snapshot } from './snapshot.ts';
import type { Dir } from './types.ts';

/**
 * Exact state of one player's own character. The game server adds it to that player's
 * snapshots so their browser can run the same movement code ahead of the server.
 */
export interface SelfState {
  /** Ghost slot, -1 = Paco. */
  slot: number;
  /** Ticks until the round starts (READY!), 0 = running. */
  startIn: number;
  x: number;
  y: number;
  dir: Dir | null;
  next: Dir | null;
  chomp: number;
  smashing: boolean;
  frightened: boolean;
  freeze: number;
  frightLeft: number;
  monsterLeft: number;
}

/** State to predict from, or null while the player can't steer (in the house, dying, ...). */
export function captureSelf(match: Match, playerId: string): SelfState | null {
  const { level, phase } = match;
  const waiting = phase === 'ready' || phase === 'intro';
  if ((!waiting && phase !== 'playing') || level.outcome) return null;
  const slot = playerId === match.pacoId ? -1 : match.ghostOwners.indexOf(playerId);
  if (slot < 0 && playerId !== match.pacoId) return null;
  const ghost = slot < 0 ? null : level.ghosts[slot]!;
  if (ghost && ghost.state !== 'active') return null;
  const { x, y, dir, next } = ghost ?? level.paco;
  return {
    slot,
    startIn: waiting ? Math.ceil(match.phaseLeft / SIM_DT - 1e-6) : 0,
    x,
    y,
    dir,
    next,
    chomp: level.paco.chomp,
    smashing: level.paco.smashing,
    frightened: ghost?.frightened ?? false,
    freeze: level.freeze,
    frightLeft: level.frightLeft,
    monsterLeft: level.monsterLeft,
  };
}

/**
 * Runs the player's own character ahead of the server with the server's own movement
 * code (Level.predictStep). Catches, points and deaths are never predicted.
 */
export class Predictor {
  private level: Level | null = null;
  private key = '';
  private fullDots = new Uint8Array(0);
  private slot = -1;
  private startIn = 0;

  /** Restarts from the server's state. */
  reset(s: Snapshot, self: SelfState): void {
    const key = `${s.mapIndex}:${s.level}`;
    if (!this.level || this.key !== key) {
      this.level = new Level(MAPS[s.mapIndex]!, s.level);
      this.fullDots = this.level.maze.dots.slice();
      this.key = key;
    }
    const L = this.level;
    const present = decodeBits(s.dots, this.fullDots.length);
    for (let i = 0; i < present.length; i++) L.maze.dots[i] = present[i] ? this.fullDots[i]! : 0;
    L.dotsLeft = s.dotsLeft;
    L.maze.resetBroken(s.broken);
    L.outcome = null;
    L.freeze = self.freeze;
    L.frightLeft = self.frightLeft;
    L.monster = self.monsterLeft > 0;
    L.monsterLeft = self.monsterLeft;
    this.slot = self.slot;
    this.startIn = self.startIn;
    const { x, y, dir, next } = self;
    if (this.slot < 0) Object.assign(L.paco, { x, y, dir, next, chomp: self.chomp, smashing: self.smashing });
    else Object.assign(L.ghosts[this.slot]!, { x, y, dir, next, state: 'active', human: true, frightened: self.frightened });
  }

  /** One simulation tick with the player's input. */
  step(want: Dir | null): void {
    if (this.startIn > 0) this.startIn--;
    else this.level?.predictStep(SIM_DT, this.slot, want);
  }

  get actor(): { x: number; y: number; dir: Dir | null; chomp: number; moving: boolean } {
    const L = this.level!;
    const { x, y, dir } = this.slot < 0 ? L.paco : L.ghosts[this.slot]!;
    return { x, y, dir, chomp: L.paco.chomp, moving: L.paco.moving };
  }

  /** Dots left when the predicted Paco has eaten his way here (same encoding as Snapshot.dots). */
  get dots(): string {
    return encodeBits(this.level!.maze.dots);
  }
}
