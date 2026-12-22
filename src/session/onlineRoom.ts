import { NETCODE } from '../config.ts';
import type { Snapshot } from '../game/snapshot.ts';
import type { Dir } from '../game/types.ts';
import type { GameLink } from '../net/gameLink.ts';
import { GAME_PROTOCOL_VERSION, parseServerMsg, type PlayerMsg } from '../net/gameProtocol.ts';
import type { LobbyPlayer, Profile } from '../net/protocol.ts';
import { MatchView } from './matchView.ts';
import type { GameSession } from './types.ts';

/** The server answers a hello at once; if it doesn't, the connection is no good. */
const HELLO_TIMEOUT_MS = 5_000;

/**
 * A multiplayer room on the game server, as one player sees it: lobby, inputs, snapshots.
 * The owner of the room uses the same class as everybody else. A broken connection is
 * replaced in the background; the server keeps the player's place meanwhile.
 */
export class OnlineRoom implements GameSession {
  readonly mode = 'multi' as const;
  myId = '';
  code = '';
  players: LobbyPlayer[] = [];
  started = false;
  closed = false;
  onLobbyChange: (players: LobbyPlayer[]) => void = () => {};
  onStart: () => void = () => {};
  onClosed: (reason: string) => void = () => {};
  /** The owner closed the finished match and the room is back in lobby mode. */
  onReset: () => void = () => {};
  /** The connection broke and a new attempt starts (called for every attempt). */
  onReconnecting: () => void = () => {};
  onReconnected: () => void = () => {};
  /** Proves that this place in the room is ours. */
  token = '';
  private readonly connect: () => Promise<GameLink>;
  private link: GameLink;
  /** The server has let us in on the current connection. */
  private ready = false;
  private reconnectUntil = 0;
  private attempt = 0;
  /** Milliseconds of play without a snapshot. */
  private silence = 0;
  private lastUpdate = 0;
  private profile: Profile;
  private match: MatchView | null = null;
  /** Current match number, and the last one that was closed by a reset. */
  private matchNo = 0;
  private endedNo = 0;
  private entered: { resolve: () => void; reject: (e: Error) => void } | null = null;

  private constructor(connect: () => Promise<GameLink>, link: GameLink, profile: Profile) {
    this.connect = connect;
    this.link = link;
    this.profile = { ...profile };
  }

  /**
   * Joins room `code` (with the `token` of an earlier visit: takes that place again), or
   * creates a new room without one. Rejects with a readable Error.
   */
  static async enter(connect: () => Promise<GameLink>, profile: Profile, code = '', token = ''): Promise<OnlineRoom> {
    const room = new OnlineRoom(connect, await connect(), profile);
    room.code = code;
    room.token = token;
    await new Promise<void>((resolve, reject) => {
      room.entered = { resolve, reject };
      room.sayHello();
    });
    return room;
  }

  /** True for the player who may start matches and return the room to the lobby. */
  get isOwner(): boolean {
    return this.players.some((p) => p.isHost && p.id === this.myId);
  }

  /** What carries the connection: WebRTC, or the WebSocket if WebRTC is blocked. */
  get via(): GameLink['via'] {
    return this.link.via;
  }

  get over(): boolean {
    return !!this.match?.over;
  }

  // ---------------------------------------------------------------- owner actions

  start(highScore: number): void {
    this.send({ t: 'start', highScore });
  }

  backToLobby(): void {
    this.send({ t: 'toLobby' });
  }

  // ---------------------------------------------------------------- player actions

  /** Changes nickname/skins; during a match it is kept for the next lobby. */
  updateProfile(profile: Profile): void {
    this.profile = { ...profile };
    if (!this.started) this.send({ t: 'profile', profile });
  }

  setInput(dir: Dir | null): void {
    this.match?.setInput(dir);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.send({ t: 'leave' });
    // Give the goodbye a moment to get out.
    const { link } = this;
    setTimeout(() => link.close(), 100);
  }

  // ---------------------------------------------------------------- game loop

  /** Uses real time instead of the frame's dt, because the server's clock doesn't pause either. */
  update(): void {
    const now = performance.now();
    this.silence += Math.min(100, now - this.lastUpdate);
    this.lastUpdate = now;
    this.match?.update(now);
    if (this.ready && this.match && !this.match.over && this.silence > NETCODE.silence * 1000) {
      this.link.close();
      this.reconnect();
    }
  }

  view(): Snapshot | null {
    return this.match?.view() ?? null;
  }

  // ---------------------------------------------------------------- internals

  private send(m: PlayerMsg): void {
    this.link.send(m);
  }

  private sayHello(): void {
    const { link, profile, code, token } = this;
    this.ready = false;
    link.onMessage = (raw) => this.link === link && this.handle(raw);
    link.onLost = () => {
      if (this.link !== link || this.closed) return;
      if (this.entered) this.close('Connection to game server lost');
      else this.reconnect();
    };
    setTimeout(() => {
      if (this.ready || this.link !== link || this.closed) return;
      link.close();
      link.onLost();
    }, HELLO_TIMEOUT_MS);
    this.send({ t: 'hello', v: GAME_PROTOCOL_VERSION, profile, ...(code ? { code } : {}), ...(token ? { token } : {}) });
  }

  private reconnect(): void {
    if (this.closed) return;
    const now = performance.now();
    if (this.ready) {
      this.ready = false;
      this.reconnectUntil = now + NETCODE.reconnectTime * 1000;
      this.attempt = 0;
    } else if (now > this.reconnectUntil) return this.close('Connection to game server lost');
    this.onReconnecting();
    const wait = this.attempt++ ? Math.min(3000, 250 * 2 ** this.attempt) : 0;
    setTimeout(() => {
      if (this.closed) return;
      this.connect().then(
        (link) => {
          if (this.closed) return link.close();
          this.link = link;
          this.sayHello();
        },
        () => this.reconnect(),
      );
    }, wait);
  }

  private close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.link.close();
    if (this.entered) {
      this.entered.reject(new Error(reason));
      this.entered = null;
    } else this.onClosed(reason);
  }

  private handle(raw: unknown): void {
    if (this.closed) return;
    const m = parseServerMsg(raw);
    if (!m) return;
    // Snapshots may overtake the greeting.
    if (!this.ready && m.t !== 'welcome' && m.t !== 'lobby' && m.t !== 'end') return;
    switch (m.t) {
      case 'welcome': {
        const samePlayer = this.myId === m.id;
        this.myId = m.id;
        this.code = m.code;
        this.token = m.token;
        this.silence = 0;
        if (this.started) {
          if (samePlayer && m.m === this.matchNo) this.match?.resync();
          else this.endMatch(this.matchNo); // it was closed while we were away
        } else if (!m.m && !this.entered) this.send({ t: 'profile', profile: this.profile });
        break;
      }
      case 'lobby':
        this.players = m.players;
        if (!this.ready) {
          this.ready = true;
          if (this.entered) this.entered.resolve();
          else this.onReconnected();
          this.entered = null;
        }
        this.onLobbyChange(m.players);
        break;
      case 'start':
        this.beginMatch(m.m);
        break;
      case 'reset':
        this.endMatch(m.m);
        break;
      case 'snap':
        // Snapshots may overtake `start` or arrive after `reset`.
        if (m.m < this.matchNo || m.m <= this.endedNo) return;
        this.silence = 0;
        this.beginMatch(m.m);
        this.match!.onSnapshot(m.s, m.you, m.ack, performance.now());
        break;
      case 'pong':
        this.match?.onPong(m.at, performance.now());
        break;
      case 'end':
        this.close(m.reason);
        break;
    }
  }

  private endMatch(no: number): void {
    this.endedNo = no;
    this.started = false;
    this.match = null;
    // Send whatever look was picked while the podium was showing.
    this.send({ t: 'profile', profile: this.profile });
    this.onReset();
  }

  private beginMatch(no: number): void {
    if (no <= this.matchNo) return;
    this.matchNo = no;
    this.match = new MatchView(this.myId, no, (msg) => this.link.sendFast(msg));
    this.started = true;
    this.onStart();
  }
}
