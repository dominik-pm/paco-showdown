import type { Snapshot } from '../game/snapshot.ts';
import type { Dir } from '../game/types.ts';
import type { GameLink } from '../net/gameLink.ts';
import { GAME_PROTOCOL_VERSION, parseServerMsg, type PlayerMsg } from '../net/gameProtocol.ts';
import type { LobbyPlayer, Profile } from '../net/protocol.ts';
import { MatchView } from './matchView.ts';
import type { GameSession } from './types.ts';

/**
 * A multiplayer room on the game server, as one player sees it: lobby, inputs, snapshots.
 * The owner of the room uses the same class as everybody else.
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
  private readonly link: GameLink;
  private profile: Profile;
  private match: MatchView | null = null;
  /** Current match number, and the last one that was closed by a reset. */
  private matchNo = 0;
  private endedNo = 0;
  private entered: { resolve: () => void; reject: (e: Error) => void } | null = null;

  private constructor(link: GameLink, profile: Profile) {
    this.link = link;
    this.profile = { ...profile };
    link.onMessage = (raw) => this.handle(raw);
    link.onLost = () => this.close('Connection to game server lost');
  }

  /** Joins room `code`, or creates a new room without one. Rejects with a readable Error. */
  static async enter(connect: () => Promise<GameLink>, profile: Profile, code?: string): Promise<OnlineRoom> {
    const room = new OnlineRoom(await connect(), profile);
    await new Promise<void>((resolve, reject) => {
      room.entered = { resolve, reject };
      room.send({ t: 'hello', v: GAME_PROTOCOL_VERSION, profile, ...(code ? { code } : {}) });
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
    setTimeout(() => this.link.close(), 100);
  }

  // ---------------------------------------------------------------- game loop

  /** Uses real time instead of the frame's dt, because the server's clock doesn't pause either. */
  update(): void {
    this.match?.update(performance.now());
  }

  view(): Snapshot | null {
    return this.match?.view() ?? null;
  }

  // ---------------------------------------------------------------- internals

  private send(m: PlayerMsg): void {
    this.link.send(m);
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
    switch (m.t) {
      case 'welcome':
        this.myId = m.id;
        this.code = m.code;
        break;
      case 'lobby':
        this.players = m.players;
        this.entered?.resolve();
        this.entered = null;
        this.onLobbyChange(m.players);
        break;
      case 'start':
        this.beginMatch(m.m);
        break;
      case 'reset':
        this.endedNo = m.m;
        this.started = false;
        this.match = null;
        // Send whatever look was picked while the podium was showing.
        this.send({ t: 'profile', profile: this.profile });
        this.onReset();
        break;
      case 'snap':
        // Snapshots may overtake `start` or arrive after `reset`.
        if (m.m < this.matchNo || m.m <= this.endedNo) return;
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

  private beginMatch(no: number): void {
    if (no <= this.matchNo) return;
    this.matchNo = no;
    this.match = new MatchView(this.myId, no, (msg) => this.link.sendFast(msg));
    this.started = true;
    this.onStart();
  }
}
