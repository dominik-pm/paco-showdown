import { describe, expect, it } from 'vitest';
import { GameRoom, type PlayerConn, type Seat } from '../server/gameRoom.ts';
import { parsePlayerMsg } from '../src/net/gameProtocol.ts';
import { sanitizeProfile } from '../src/net/protocol.ts';

type Msg = { t: string; [k: string]: any };

/** Records what the server sends to one player. */
class FakeConn implements PlayerConn {
  reliable: Msg[] = [];
  fast: Msg[] = [];
  closed = false;
  send(json: string) {
    this.reliable.push(JSON.parse(json));
  }
  sendFast(json: string) {
    this.fast.push(JSON.parse(json));
  }
  close() {
    this.closed = true;
  }
  last(t: string): Msg {
    return this.reliable.filter((m) => m.t === t).at(-1)!;
  }
}

function setup(nicks: string[]) {
  const room = new GameRoom('ABCDE', () => 7);
  let now = 0;
  const conns = nicks.map(() => new FakeConn());
  const seats = nicks.map((nick, i) => room.join(conns[i]!, sanitizeProfile({ nick })) as Seat);
  /** Runs the server loop for `sec` seconds. */
  const run = (sec: number) => {
    for (const end = now + sec * 1000; now < end; ) room.advance((now += 1000 / 60));
  };
  run(0.1);
  return { room, conns, seats, run };
}

/** Jumps to the end of the match. */
function finish(room: GameRoom) {
  const m = room.match! as unknown as { phase: string; phaseLeft: number };
  m.phase = 'gameOver';
  m.phaseLeft = 0.001;
}

describe('game server room', () => {
  it('seats players, makes the first one the owner and shares the lobby', () => {
    const { room, conns, seats } = setup(['ANA', 'BOB']);
    expect(room.ownerId).toBe(seats[0]!.id);
    expect(conns[1]!.last('welcome')).toMatchObject({ id: seats[1]!.id, code: 'ABCDE' });
    expect(conns[0]!.last('lobby').players).toMatchObject([
      { nick: 'ANA', isHost: true },
      { nick: 'BOB', isHost: false },
    ]);
    for (const nick of ['C', 'D', 'E']) room.join(new FakeConn(), sanitizeProfile({ nick }));
    expect(room.join(new FakeConn(), sanitizeProfile({}))).toBe('Room is full');
  });

  it('only the owner can start, and nobody can join a running match', () => {
    const { room, conns, seats } = setup(['ANA', 'BOB']);
    room.message(seats[1]!, { t: 'start', highScore: 0 });
    expect(room.match).toBeNull();
    room.message(seats[0]!, { t: 'start', highScore: 500 });
    expect(conns[1]!.last('start').m).toBe(1);
    expect(conns[1]!.last('snap').s).toMatchObject({ mode: 'multi', phase: 'roleReveal', highScore: 500 });
    expect(room.join(new FakeConn(), sanitizeProfile({}))).toBe('Game already started');
  });

  it('runs the match in real time and sends 30 snapshots per second', () => {
    const { room, conns, seats, run } = setup(['ANA', 'BOB']);
    room.message(seats[0]!, { t: 'start', highScore: 0 });
    run(1);
    expect(Math.abs(room.match!.tick - 60)).toBeLessThanOrEqual(1);
    expect(Math.abs(conns[1]!.fast.length - 30)).toBeLessThanOrEqual(1);
  });

  it('applies the inputs of every player on the server', () => {
    const { room, seats, run } = setup(['ANA', 'BOB']);
    room.message(seats[0]!, { t: 'start', highScore: 0 });
    room.message(seats[0]!, { t: 'input', m: 1, changes: [{ seq: 1, tick: 1, dir: 'right' }] });
    run(8);
    expect(room.match!.phase).toBe('playing');
    expect(room.match!.snapshot().paco.dir).not.toBe('left');
  });

  it('applies an input exactly on its tick, once, and confirms it', () => {
    const { room, conns, seats, run } = setup(['ANA', 'BOB']);
    room.message(seats[0]!, { t: 'start', highScore: 0 });
    const applied: [number, string | null][] = [];
    const set = room.match!.setInput.bind(room.match);
    room.match!.setInput = (id, dir) => {
      applied.push([room.match!.tick + 1, dir]);
      set(id, dir);
    };
    const changes = [
      { seq: 1, tick: 20, dir: 'up' as const },
      { seq: 2, tick: 25, dir: 'left' as const },
    ];
    room.message(seats[1]!, { t: 'input', m: 1, changes });
    room.message(seats[1]!, { t: 'input', m: 1, changes }); // repeated until confirmed
    room.message(seats[1]!, { t: 'input', m: 0, changes: [{ seq: 9, tick: 1, dir: 'down' }] }); // old match
    run(1);
    expect(applied).toEqual([
      [20, 'up'],
      [25, 'left'],
    ]);
    expect(conns[1]!.fast.at(-1)!.ack).toBe(2);
    expect(conns[0]!.fast.at(-1)!.ack).toBe(0);
    // Late: applied on the next tick. Absurdly early: limited.
    const now = room.match!.tick;
    room.message(seats[1]!, { t: 'input', m: 1, changes: [{ seq: 3, tick: 1, dir: 'down' }] });
    room.message(seats[1]!, { t: 'input', m: 1, changes: [{ seq: 4, tick: 1e9, dir: 'up' }] });
    run(1.1);
    expect(applied.slice(2)).toEqual([
      [now + 1, 'down'],
      [now + 60, 'up'],
    ]);
  });

  it('gives each player the exact state of their own character only', () => {
    const { room, conns, seats, run } = setup(['ANA', 'BOB']);
    room.message(seats[0]!, { t: 'start', highScore: 0 });
    run(1);
    expect(conns[0]!.fast.at(-1)!.you).toBeNull(); // role reveal: nobody can move
    run(9);
    expect(room.match!.phase).toBe('playing');
    expect(conns[0]!.fast.at(-1)!.you).toMatchObject({ slot: -1 });
    expect(conns[1]!.fast.at(-1)!.you).toMatchObject({ slot: 0 });
    expect(conns[1]!.fast.at(-1)!.s).toEqual(conns[0]!.fast.at(-1)!.s);
  });

  it('keeps the match going when the owner leaves', () => {
    const { room, conns, seats, run } = setup(['ANA', 'BOB', 'CY']);
    room.message(seats[0]!, { t: 'start', highScore: 0 });
    run(1);
    room.message(seats[0]!, { t: 'leave' });
    expect(conns[0]!.closed).toBe(true);
    expect(room.ownerId).toBe(seats[1]!.id);
    expect(conns[2]!.last('lobby').players[0]).toMatchObject({ nick: 'BOB', isHost: true });
    expect(room.match!.pacoId).toBe(seats[1]!.id);
    const tick = room.match!.tick;
    run(1);
    expect(room.match!.tick).toBeGreaterThan(tick);
  });

  it('sends the final snapshot reliably, then the owner reopens the lobby', () => {
    const { room, conns, seats, run } = setup(['ANA', 'BOB']);
    room.message(seats[0]!, { t: 'start', highScore: 0 });
    room.message(seats[0]!, { t: 'toLobby' });
    expect(room.match).not.toBeNull(); // only a finished match can be closed
    finish(room);
    run(0.1);
    expect(conns[1]!.last('snap').s).toMatchObject({ phase: 'gameOver', phaseLeft: 0 });
    const sent = conns[1]!.fast.length;
    run(1);
    expect(conns[1]!.fast.length).toBe(sent); // nothing more to say
    room.message(seats[1]!, { t: 'toLobby' });
    expect(room.match).not.toBeNull();
    room.message(seats[0]!, { t: 'toLobby' });
    expect(room.match).toBeNull();
    expect(conns[1]!.last('reset').m).toBe(1);
    room.message(seats[0]!, { t: 'start', highScore: 0 });
    expect(conns[1]!.last('start').m).toBe(2);
  });
});

describe('losing the connection', () => {
  const lose = (room: GameRoom, seat: Seat) => room.lost(seat, seat.conn!);

  it('keeps a short dropout invisible to the match', () => {
    const { room, conns, seats, run } = setup(['ANA', 'BOB']);
    room.message(seats[0]!, { t: 'start', highScore: 0 });
    run(1);
    lose(room, seats[0]!);
    run(2);
    const back = new FakeConn();
    expect(room.resume(back, conns[0]!.last('welcome').token)).toBe(seats[0]!);
    expect(back.last('welcome')).toMatchObject({ id: seats[0]!.id, m: 1 });
    expect(back.last('snap').s.players.every((p: { connected: boolean }) => p.connected)).toBe(true);
    expect(room.match!.pacoId).toBe(seats[0]!.id);
    expect(room.ownerId).toBe(seats[0]!.id);
  });

  it('lets an AI step in after a while and gives the player a ghost when they return', () => {
    const { room, conns, seats, run } = setup(['ANA', 'BOB', 'CY']);
    room.message(seats[0]!, { t: 'start', highScore: 0 });
    run(1);
    lose(room, seats[0]!);
    run(4);
    expect(room.match!.player(seats[0]!.id)!.connected).toBe(false);
    expect(room.match!.pacoId).toBe(seats[1]!.id);
    expect(room.ownerId).toBe(seats[1]!.id);
    room.resume(new FakeConn(), conns[0]!.last('welcome').token);
    expect(room.match!.ghostOwners.slice(0, 3)).toEqual([seats[2]!.id, seats[0]!.id, null]);
    expect(room.ownerId).toBe(seats[1]!.id);
  });

  it('pauses while nobody is connected and closes the room in the end', () => {
    const { room, seats, run } = setup(['ANA']);
    room.message(seats[0]!, { t: 'start', highScore: 0 });
    run(1);
    lose(room, seats[0]!);
    const tick = room.match!.tick;
    run(60);
    expect(room.match!.tick).toBe(tick);
    expect(room.empty).toBe(false);
    run(65);
    expect(room.empty).toBe(true);
  });

  it('a second window takes over; the first one is told and can do no harm', () => {
    const { room, conns, seats, run } = setup(['ANA', 'BOB']);
    const second = new FakeConn();
    room.resume(second, conns[0]!.last('welcome').token);
    expect(conns[0]!.last('end').reason).toContain('another window');
    expect(conns[0]!.closed).toBe(true);
    room.lost(seats[0]!, conns[0]!);
    expect(seats[0]!.conn).toBe(second);
    expect(room.resume(new FakeConn(), 'wrong')).toBeNull();
    lose(room, seats[0]!);
    run(1);
    room.message(seats[1]!, { t: 'start', highScore: 0 }); // not the owner
    expect(room.match).toBeNull();
  });
});

describe('game protocol', () => {
  it('rejects junk and sanitises what players send', () => {
    for (const junk of [null, 1, {}, { t: 'nope' }, { t: 'input', m: 1, changes: [{ seq: 1, tick: 2, dir: 'sideways' }] }, { t: 'input', m: 1, changes: Array(33).fill({ seq: 1, tick: 2, dir: 'up' }) }, { t: 'hello' }, { t: 'profile' }])
      expect(parsePlayerMsg(junk)).toBeNull();
    expect(parsePlayerMsg({ t: 'start', highScore: 'x' })).toEqual({ t: 'start', highScore: 0 });
    expect(parsePlayerMsg({ t: 'start', highScore: 1e99 })).toEqual({ t: 'start', highScore: 1e8 });
    expect(parsePlayerMsg({ t: 'hello', v: 1, code: 'abcde', profile: { nick: '<b>' } })).toMatchObject({ code: 'ABCDE', profile: { nick: 'B' } });
  });
});
