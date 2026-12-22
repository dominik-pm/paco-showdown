import { randomBytes } from 'node:crypto';
import { MAX_PLAYERS, NETCODE, SIM_DT, SIM_HZ, SNAPSHOT_HZ } from '../src/config.ts';
import { Match } from '../src/game/match.ts';
import { captureSelf } from '../src/game/predict.ts';
import type { InputChange, PlayerMsg, ServerMsg } from '../src/net/gameProtocol.ts';
import type { LobbyPlayer, Profile } from '../src/net/protocol.ts';

/** One player's connection, whatever carries it. Messages are JSON strings. */
export interface PlayerConn {
  /** Reliable and ordered: lobby, start, reset, the final snapshot. */
  send(json: string): void;
  /** Newest-wins data (regular snapshots). May be dropped or reordered. */
  sendFast(json: string): void;
  close(): void;
}

/** A player's place in the room. */
export interface Seat {
  readonly id: string;
  /** Secret that lets the player take this place again after losing the connection. */
  readonly token: string;
  profile: Profile;
  /** Null while the connection is lost. */
  conn: PlayerConn | null;
  /** Server time (ms) when the connection was lost. */
  lostAt: number;
  /** Away for so long that the match goes on without them. */
  out: boolean;
  /** Input changes waiting for their tick, oldest first. */
  inputs: InputChange[];
  /** Highest input `seq` received. */
  ack: number;
}

const TICKS_PER_SNAPSHOT = Math.round(SIM_HZ / SNAPSHOT_HZ);
/** Longest stall (ms) the simulation catches up on; anything longer is skipped. */
const MAX_CATCH_UP_MS = 250;

/**
 * One multiplayer room, run by the server: the lobby and the authoritative Match.
 * No player's browser decides anything. The owner (first player, shown as HOST) may
 * start the match and bring the room back to the lobby; if they leave, the next player
 * becomes the owner and the game goes on.
 *
 * A player whose connection breaks keeps their place: they have a few seconds before an AI
 * steps in, and can take over again any time during the match.
 */
export class GameRoom {
  readonly code: string;
  readonly seats: Seat[] = [];
  ownerId = '';
  match: Match | null = null;
  /** Number of the current (or last) match in this room. */
  matchNo = 0;
  private nextId = 1;
  private acc = 0;
  private lastNow = 0;
  private sentTick = 0;
  private sentFinal = false;
  private readonly newSeed: () => number;

  constructor(code: string, newSeed: () => number = () => Math.floor(Math.random() * 1e9)) {
    this.code = code;
    this.newSeed = newSeed;
  }

  get empty(): boolean {
    return this.seats.length === 0;
  }

  /** Seats a new player. Returns the reason as text if they can't join. */
  join(conn: PlayerConn, profile: Profile): Seat | string {
    if (this.match) return 'Game already started';
    if (this.seats.length >= MAX_PLAYERS) return 'Room is full';
    const token = randomBytes(16).toString('base64url');
    const seat: Seat = { id: `p${this.nextId++}`, token, profile, conn, lostAt: 0, out: false, inputs: [], ack: 0 };
    this.seats.push(seat);
    if (!this.ownerId) this.ownerId = seat.id;
    this.welcome(seat);
    this.lobbyChanged();
    return seat;
  }

  /** Gives a returning player their place back, or returns null if it no longer exists. */
  resume(conn: PlayerConn, token: string): Seat | null {
    const seat = this.seats.find((s) => s.token === token);
    if (!seat) return null;
    const old = seat.conn;
    seat.conn = conn;
    seat.inputs = [];
    seat.ack = 0;
    if (old) {
      old.send(JSON.stringify({ t: 'end', reason: 'Continued in another window' } satisfies ServerMsg));
      old.close();
    }
    if (seat.out) this.match?.reconnect(seat.id);
    seat.out = false;
    this.welcome(seat);
    this.lobbyChanged();
    if (this.match) {
      seat.conn.send(JSON.stringify({ t: 'start', m: this.matchNo } satisfies ServerMsg));
      this.sendSnapshot(true, [seat]);
    }
    return seat;
  }

  /** The connection broke without a goodbye. */
  lost(seat: Seat, conn: PlayerConn): void {
    if (seat.conn !== conn) return; // already back on another connection
    seat.conn = null;
    seat.lostAt = this.lastNow;
  }

  message(seat: Seat, msg: PlayerMsg): void {
    switch (msg.t) {
      case 'profile':
        if (this.match) return;
        seat.profile = msg.profile;
        this.lobbyChanged();
        break;
      case 'input':
        if (this.match && msg.m === this.matchNo) this.queueInputs(seat, msg.changes);
        break;
      case 'ping':
        seat.conn?.sendFast(JSON.stringify({ t: 'pong', at: msg.at } satisfies ServerMsg));
        break;
      case 'start':
        if (seat.id === this.ownerId) this.start(msg.highScore);
        break;
      case 'toLobby':
        if (seat.id === this.ownerId) this.backToLobby();
        break;
      case 'leave':
        this.leave(seat);
        break;
      case 'hello':
        break; // handled by the server before the player has a seat
    }
  }

  /** The player is gone: their ghost turns into an AI, or the next player becomes Paco. */
  leave(seat: Seat): void {
    const i = this.seats.indexOf(seat);
    if (i < 0) return;
    this.seats.splice(i, 1);
    const conn = seat.conn;
    seat.conn = null;
    this.match?.disconnect(seat.id);
    if (seat.id === this.ownerId) this.passOwnership();
    this.lobbyChanged();
    conn?.close();
  }

  /** Runs the match up to `now` (ms, any monotonic clock) and sends due snapshots. */
  advance(now: number): void {
    const elapsed = Math.min(MAX_CATCH_UP_MS, now - this.lastNow);
    this.lastNow = now;
    this.checkLost(now);
    const match = this.match;
    if (!match || match.finished) return;
    // Nobody is connected: wait for someone to come back.
    if (this.seats.every((s) => !s.conn)) return;
    this.acc += elapsed / 1000;
    while (this.acc >= SIM_DT && !match.finished) {
      this.acc -= SIM_DT;
      for (const s of this.seats) this.applyInputs(s, match);
      match.step(SIM_DT);
    }
    if (match.finished && !this.sentFinal) {
      // The results screen needs this one, so it goes over the reliable channel.
      this.sentFinal = true;
      this.sendSnapshot(true);
    } else if (match.tick - this.sentTick >= TICKS_PER_SNAPSHOT) {
      this.sendSnapshot(false);
    }
  }

  // ---------------------------------------------------------------- internals

  private checkLost(now: number): void {
    const away = (s: Seat, sec: number) => !s.conn && now - s.lostAt > sec * 1000;
    const nobody = this.seats.every((s) => !s.conn);
    const playing = !!this.match && !this.match.finished;
    for (const s of [...this.seats]) {
      if (playing && !nobody) {
        if (s.out || !away(s, NETCODE.dropGrace)) continue;
        s.out = true;
        this.match!.disconnect(s.id);
        if (s.id === this.ownerId) {
          this.passOwnership();
          this.lobbyChanged();
        }
      } else if (away(s, NETCODE.seatGrace)) this.leave(s);
    }
  }

  /** Players who are away right now don't take part in what comes next. */
  private dropAbsent(): void {
    const present = this.seats.filter((s) => s.conn);
    this.seats.splice(0, this.seats.length, ...present);
  }

  private passOwnership(): void {
    this.ownerId = (this.seats.find((s) => s.conn && s.id !== this.ownerId) ?? this.seats[0])?.id ?? '';
  }

  private queueInputs(seat: Seat, changes: InputChange[]): void {
    const latest = this.match!.tick + NETCODE.maxInputLead;
    for (const c of changes) {
      if (c.seq <= seat.ack) continue; // a repeat
      seat.ack = c.seq;
      seat.inputs.push({ ...c, tick: Math.min(c.tick, latest) });
    }
  }

  /** Applies what is due on the coming tick. Inputs that arrive late count from now on. */
  private applyInputs(seat: Seat, match: Match): void {
    while (seat.inputs.length && seat.inputs[0]!.tick <= match.tick + 1) match.setInput(seat.id, seat.inputs.shift()!.dir);
  }

  private start(highScore: number): void {
    if (this.match) return;
    this.dropAbsent();
    this.lobbyChanged();
    this.match = new Match(
      'multi',
      this.seats.map((s) => ({ id: s.id, ...s.profile })),
      { seed: this.newSeed(), highScore },
    );
    this.matchNo++;
    this.acc = 0;
    this.sentTick = 0;
    this.sentFinal = false;
    for (const s of this.seats) s.inputs = [];
    this.broadcast({ t: 'start', m: this.matchNo });
    this.sendSnapshot(true);
  }

  /** Drops a finished match; the same players are back in the lobby. */
  private backToLobby(): void {
    if (!this.match?.finished) return;
    this.match = null;
    this.dropAbsent();
    this.broadcast({ t: 'reset', m: this.matchNo });
    this.lobbyChanged();
  }

  private lobbyChanged(): void {
    const players: LobbyPlayer[] = this.seats.map((s) => ({ id: s.id, isHost: s.id === this.ownerId, ...s.profile }));
    this.broadcast({ t: 'lobby', players });
  }

  private sendSnapshot(reliable: boolean, to: Seat[] = this.seats): void {
    const match = this.match!;
    this.sentTick = match.tick;
    // The big part is the same for everybody, so it is only serialised once.
    const shared = JSON.stringify(match.snapshot());
    for (const s of to) {
      const own = { t: 'snap', m: this.matchNo, ack: s.ack, you: captureSelf(match, s.id) } satisfies Partial<ServerMsg>;
      const json = `${JSON.stringify(own).slice(0, -1)},"s":${shared}}`;
      if (reliable) s.conn?.send(json);
      else s.conn?.sendFast(json);
    }
  }

  private broadcast(msg: ServerMsg): void {
    const json = JSON.stringify(msg);
    for (const s of this.seats) s.conn?.send(json);
  }

  private welcome(seat: Seat): void {
    const m = this.match ? this.matchNo : 0;
    seat.conn?.send(JSON.stringify({ t: 'welcome', id: seat.id, code: this.code, token: seat.token, m } satisfies ServerMsg));
  }
}
