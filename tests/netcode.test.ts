import { describe, expect, it } from 'vitest';
import { GameRoom, type Seat } from '../server/gameRoom.ts';
import { SIM_HZ } from '../src/config.ts';
import { wrappedDist } from '../src/game/movement.ts';
import { DIRS, createRng, type Dir } from '../src/game/types.ts';
import { sanitizeProfile } from '../src/net/protocol.ts';
import { parsePlayerMsg } from '../src/net/gameProtocol.ts';
import { MatchView } from '../src/session/matchView.ts';

interface Net {
  /** One-way delay (ms), extra random delay (ms), share of lost packets. */
  delay: number;
  jitter: number;
  loss: number;
}

/**
 * Two players on a real GameRoom over a simulated network, in virtual time. Both steer
 * randomly. Compares every predicted position with what the server later decides for
 * the same tick.
 */
function play(net: Net, seconds: number, seed = 1) {
  const rng = createRng(seed);
  let now = 0;
  let queue: { at: number; run: () => void }[] = [];
  const later = (run: () => void) => {
    if (rng() >= net.loss) queue.push({ at: now + net.delay + rng() * net.jitter, run });
  };

  const room = new GameRoom('ABCDE', () => seed);
  const players = ['ANA', 'BOB'].map((nick) => {
    const p = {
      seat: null as unknown as Seat,
      view: null as MatchView | null,
      dir: null as Dir | null,
      /** Predicted position per tick, as last calculated. */
      guesses: new Map<number, { x: number; y: number }>(),
      errors: [] as number[],
      jumps: [] as number[],
      shown: null as { x: number; y: number; phase: string } | null,
    };
    const receive = (json: string) => {
      const m = JSON.parse(json);
      if (m.t === 'start') p.view = new MatchView(p.seat.id, m.m, (msg) => later(() => room.message(p.seat, parsePlayerMsg(JSON.parse(JSON.stringify(msg)))!)));
      if (m.t === 'snap') p.view?.onSnapshot(m.s, m.you, m.ack, now);
      if (m.t === 'pong') p.view?.onPong(m.at, now);
    };
    const conn = { send: receive, sendFast: (json: string) => later(() => receive(json)), close: () => {} };
    p.seat = room.join(conn, sanitizeProfile({ nick })) as Seat;
    return p;
  });
  room.advance(0);
  room.message(players[0]!.seat, { t: 'start', highScore: 0 });
  room.match!.players.forEach((p) => (p.lives = 99));

  // Record the server's truth after every tick.
  const truth = new Map<string, { x: number; y: number }>();
  const match = room.match!;
  const step = match.step.bind(match);
  match.step = (dt) => {
    step(dt);
    for (const p of players) {
      const a = p.seat.id === match.pacoId ? match.level.paco : match.level.ghosts[match.ghostOwners.indexOf(p.seat.id)]!;
      if (match.phase === 'playing' && !match.level.outcome) truth.set(`${p.seat.id}:${match.tick}`, { x: a.x, y: a.y });
    }
  };

  for (let frame = 0; frame < seconds * SIM_HZ; frame++) {
    now += 1000 / SIM_HZ;
    room.advance(now);
    const due = queue.filter((q) => q.at <= now).sort((a, b) => a.at - b.at);
    queue = queue.filter((q) => q.at > now);
    for (const q of due) q.run();
    for (const p of players) {
      if (!p.view) continue;
      if (rng() < 0.05) p.dir = DIRS[Math.floor(rng() * 4)]!;
      p.view.setInput(p.dir);
      p.view.update(now);
      const g = p.view.prediction;
      if (g) p.guesses.set(g.tick, { x: g.x, y: g.y });
      const v = p.view.view();
      const me = v && (v.paco.playerId === p.seat.id ? v.paco : v.ghosts.find((q) => q.playerId === p.seat.id));
      const shown = me ? { x: me.x, y: me.y, phase: v!.phase } : null;
      if (shown && p.shown?.phase === 'playing' && shown.phase === 'playing') p.jumps.push(wrappedDist(shown.x, shown.y, p.shown.x, p.shown.y, 28));
      p.shown = shown;
    }
  }
  for (const p of players)
    for (const [tick, g] of p.guesses) {
      const t = truth.get(`${p.seat.id}:${tick}`);
      if (t) p.errors.push(wrappedDist(g.x, g.y, t.x, t.y, 28));
    }
  const errors = players.flatMap((p) => p.errors);
  const jumps = players.flatMap((p) => p.jumps);
  return {
    match,
    players,
    checked: errors.length,
    wrong: errors.filter((e) => e > 0.05).length / errors.length,
    bigJumps: jumps.filter((d) => d > 0.6).length / jumps.length,
  };
}

describe('online netcode', () => {
  it('predicts the own character almost perfectly on a steady connection', () => {
    const r = play({ delay: 40, jitter: 0, loss: 0 }, 60);
    expect(r.checked).toBeGreaterThan(2000);
    expect(r.wrong).toBeLessThan(0.02);
    expect(r.bigJumps).toBeLessThan(0.005);
  });

  it('stays accurate with jitter and packet loss', () => {
    const r = play({ delay: 40, jitter: 25, loss: 0.05 }, 60);
    expect(r.wrong).toBeLessThan(0.1);
    expect(r.bigJumps).toBeLessThan(0.01);
  });

  it('survives a terrible connection', () => {
    const r = play({ delay: 150, jitter: 120, loss: 0.2 }, 60);
    expect(r.wrong).toBeLessThan(0.35);
    expect(r.bigJumps).toBeLessThan(0.03);
  });
});
