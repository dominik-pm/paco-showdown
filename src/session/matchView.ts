import { NETCODE } from '../config.ts';
import { Predictor, type SelfState } from '../game/predict.ts';
import type { Snapshot } from '../game/snapshot.ts';
import type { Dir } from '../game/types.ts';
import type { InputChange, PlayerMsg } from '../net/gameProtocol.ts';
import { interpolate, sameScene } from './interpolate.ts';
import { ServerClock, SmoothTicker } from './serverClock.ts';

/** Snapshots kept for interpolation. */
const HISTORY = 16;
const INPUT_RESEND_MS = 33;
const PING_MS = 250;

/**
 * One online match as seen by one player. Two timelines are drawn together:
 *  - Everybody else slightly in the past, blended between buffered snapshots.
 *  - The own character slightly in the future: it reacts to input at once, using the same
 *    movement code as the server. Inputs carry the tick they were applied on, so the
 *    server repeats exactly the same movement. Each snapshot restarts the prediction
 *    from the server's state; if they disagreed, the character glides to the right spot.
 */
export class MatchView {
  clock = new ServerClock();
  private clockStale = false;
  private readonly myId: string;
  private readonly matchNo: number;
  private readonly sendFast: (msg: PlayerMsg) => void;

  /** Received snapshots, oldest first. */
  private buffer: Snapshot[] = [];
  private readonly shownTick = new SmoothTicker();
  private lastUpdate = -1;

  private readonly predictor = new Predictor();
  private self: SelfState | null = null;
  private readonly ownTick = new SmoothTicker();
  /** Last tick the predictor has simulated. */
  private predicted = 0;
  private before = { x: 0, y: 0 };
  /** Correction that still has to fade out. */
  private offset = { x: 0, y: 0 };
  private lastShown: { x: number; y: number; predicted: boolean } | null = null;

  private dir: Dir | null = null;
  private seq = 0;
  /** Own direction changes, oldest first: for replays and until the server confirms them. */
  private changes: InputChange[] = [];
  private ack = 0;
  private sentInputAt = -Infinity;
  private sentPingAt = -Infinity;

  constructor(myId: string, matchNo: number, sendFast: (msg: PlayerMsg) => void) {
    this.myId = myId;
    this.matchNo = matchNo;
    this.sendFast = sendFast;
  }

  get newest(): Snapshot | undefined {
    return this.buffer.at(-1);
  }

  get over(): boolean {
    const s = this.newest;
    return s?.phase === 'gameOver' && s.phaseLeft <= 0;
  }

  /** Position and tick of the predicted own character (null while it isn't predicted). */
  get prediction(): { tick: number; x: number; y: number } | null {
    if (!this.self) return null;
    const { x, y } = this.predictor.actor;
    return { tick: this.predicted, x, y };
  }

  // ---------------------------------------------------------------- network

  onSnapshot(s: Snapshot, you: SelfState | null, ack: number, now: number): void {
    if (this.clockStale) this.clock = new ServerClock();
    this.clockStale = false;
    this.ack = Math.max(this.ack, ack);
    this.clock.onSnapshot(s.tick, now);
    if (this.newest && s.tick <= this.newest.tick) {
      // Late: too old to steer by, but it can still fill a gap.
      const i = this.buffer.findIndex((b) => b.tick >= s.tick);
      if (this.buffer[i]!.tick !== s.tick) this.buffer.splice(i, 0, s);
      return;
    }
    this.buffer.push(s);
    if (this.buffer.length > HISTORY) this.buffer.shift();
    this.reconcile(s, you);
  }

  onPong(at: number, now: number): void {
    this.clock.onRtt(now - at);
  }

  /** The match goes on over a new connection: inputs are counted from 1 again. */
  resync(): void {
    this.clockStale = true;
    this.ack = this.seq = 0;
    this.changes = [];
    this.dir = null; // the next setInput() sends the current direction again
  }

  /** Persistent until changed. Takes effect on the next predicted tick. */
  setInput(dir: Dir | null): void {
    if (dir === this.dir || !this.newest) return;
    this.dir = dir;
    this.changes.push({ seq: ++this.seq, tick: Math.max(this.predicted, this.newest.tick) + 1, dir });
    this.sentInputAt = -Infinity;
  }

  // ---------------------------------------------------------------- frame

  update(now: number): void {
    const newest = this.newest;
    if (!newest) return;
    const ms = this.lastUpdate < 0 ? 0 : now - this.lastUpdate;
    this.lastUpdate = now;
    this.shownTick.advance(ms, this.clock.arriving(now) - NETCODE.interpDelay);
    this.ownTick.advance(ms, this.clock.inputTick(now));

    const target = Math.min(Math.floor(this.ownTick.value), newest.tick + NETCODE.maxPredict);
    while (this.predicted < target) this.predictTick();

    const fade = Math.exp(-ms / 1000 / NETCODE.smoothTime);
    this.offset.x *= fade;
    this.offset.y *= fade;

    if (now - this.sentPingAt >= PING_MS) {
      this.sentPingAt = now;
      this.sendFast({ t: 'ping', at: now });
    }
    const open = this.changes.filter((c) => c.seq > this.ack).slice(-32);
    if (open.length && now - this.sentInputAt >= INPUT_RESEND_MS) {
      this.sentInputAt = now;
      this.sendFast({ t: 'input', m: this.matchNo, changes: open });
    }
  }

  view(): Snapshot | null {
    const newest = this.newest;
    if (!newest) return null;
    if (this.over) return newest;
    const t = this.shownTick.value;
    let i = this.buffer.findIndex((s) => s.tick >= t);
    if (i < 0) i = this.buffer.length - 1;
    const b = this.buffer[i]!;
    const a = this.buffer[i - 1] ?? null;
    return this.withOwnCharacter(interpolate(a, b, a ? (t - a.tick) / (b.tick - a.tick) : 1), newest);
  }

  // ---------------------------------------------------------------- own character

  private predictTick(): void {
    this.predicted++;
    if (!this.self) return;
    const { x, y } = this.predictor.actor;
    this.before = { x, y };
    this.predictor.step(this.dirAt(this.predicted));
  }

  private dirAt(tick: number): Dir | null {
    for (let i = this.changes.length - 1; i >= 0; i--) if (this.changes[i]!.tick <= tick) return this.changes[i]!.dir;
    return null;
  }

  /** Restarts the prediction from the server's state and replays the ticks since then. */
  private reconcile(s: Snapshot, you: SelfState | null): void {
    // Keep the newest change that is already in effect, drop everything before it.
    while (this.changes[1] && this.changes[1].tick <= s.tick && this.changes[1].seq <= this.ack) this.changes.shift();

    const old = this.self && you && this.self.slot === you.slot ? { ...this.predictor.actor } : null;
    this.self = you;
    const until = Math.max(this.predicted, s.tick);
    this.predicted = s.tick;
    if (!you) {
      this.predicted = until;
      return;
    }
    this.predictor.reset(s, you);
    this.before = { x: you.x, y: you.y };
    while (this.predicted < until) this.predictTick();
    if (old) {
      const { x, y } = this.predictor.actor;
      this.offset.x += old.x - x;
      this.offset.y += old.y - y;
      this.dropLongOffset();
    }
  }

  private dropLongOffset(): void {
    if (Math.hypot(this.offset.x, this.offset.y) > NETCODE.snapDistance) this.offset = { x: 0, y: 0 };
  }

  /** Puts the own character where the player should see it. */
  private withOwnCharacter(v: Snapshot, newest: Snapshot): Snapshot {
    const slot = newest.paco.playerId === this.myId ? -1 : newest.ghosts.findIndex((g) => g.playerId === this.myId);
    const shown = slot < 0 ? v.paco : v.ghosts[slot];
    if (!shown || shown.playerId !== this.myId || !sameScene(v, newest)) {
      this.lastShown = null;
      return v;
    }
    const ended = newest.phase === 'dying' || newest.phase === 'levelComplete' || newest.phase === 'gameOver';
    let own = { ...shown };
    let dots = v.dots;
    const predicted = !!this.self;
    if (this.self) {
      const p = this.predictor.actor;
      const part = Math.min(1, Math.max(0, this.ownTick.value - this.predicted));
      const mix = (from: number, to: number) => (Math.abs(to - from) > 1 ? to : from + (to - from) * part);
      Object.assign(own, { x: mix(this.before.x, p.x), y: mix(this.before.y, p.y), dir: p.dir ?? own.dir });
      if (slot < 0) {
        Object.assign(own, { chomp: p.chomp, moving: p.moving });
        // The dots under the predicted Paco are gone at once, too.
        if (v.phase === 'playing') dots = this.predictor.dots;
      }
    } else if (ended) {
      // Show the final spot right away instead of walking there again in the past.
      own = { ...own, ...(slot < 0 ? newest.paco : newest.ghosts[slot]!) };
      dots = newest.dots;
    }
    // Switching between predicted and not predicted must not make the character jump.
    if (this.lastShown && this.lastShown.predicted !== predicted) {
      this.offset = { x: this.lastShown.x - own.x, y: this.lastShown.y - own.y };
      this.dropLongOffset();
    }
    own.x += this.offset.x;
    own.y += this.offset.y;
    this.lastShown = { x: own.x, y: own.y, predicted };
    if (slot < 0) return { ...v, dots, paco: own as Snapshot['paco'] };
    return { ...v, dots, ghosts: v.ghosts.map((g, i) => (i === slot ? (own as Snapshot['ghosts'][number]) : g)) };
  }
}
