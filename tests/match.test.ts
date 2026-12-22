import { describe, expect, it } from 'vitest';
import { Match, type PlayerSetup } from '../src/game/match.ts';
import { HEART, PHASE, SCORE, SIM_DT, LIVES_SINGLE, LIVES_MULTI } from '../src/config.ts';
import { decodeBits } from '../src/game/snapshot.ts';
import { MAPS } from '../src/game/maps/index.ts';

const P = (id: string, ghostSkin = 'blaze'): PlayerSetup => ({ id, nick: id.toUpperCase(), pacSkin: 'classic', ghostSkin });

function runUntil(m: Match, pred: () => boolean, max = 60) {
  for (let t = 0; t < max && !pred(); t += SIM_DT) m.step(SIM_DT);
}

function catchPacoBy(m: Match, slot: number) {
  const L = m.level;
  const g = L.ghosts[slot]!;
  g.state = 'active';
  g.frightened = false;
  g.x = L.paco.x;
  g.y = L.paco.y;
  m.step(SIM_DT);
}

describe('Match – single player', () => {
  it('starts with the intro freeze, then plays', () => {
    const m = new Match('single', [P('me')]);
    expect(m.phase).toBe('intro');
    expect(m.snapshot().events.map((e) => e.type)).toContain('intro');
    const x0 = m.level.paco.x;
    m.step(1);
    expect(m.level.paco.x).toBe(x0); // frozen
    runUntil(m, () => m.phase === 'playing');
    expect(m.phase).toBe('playing');
  });

  it('has 3 lives; game over after the last one; dots stay eaten', () => {
    const m = new Match('single', [P('me')]);
    expect(m.players[0]!.lives).toBe(LIVES_SINGLE);
    runUntil(m, () => m.phase === 'playing');
    m.level.maze.dots[5] = 0;
    for (let life = LIVES_SINGLE; life > 0; life--) {
      runUntil(m, () => m.phase === 'playing');
      catchPacoBy(m, 0);
      expect(m.phase).toBe('dying');
      runUntil(m, () => m.phase !== 'dying');
      expect(m.players[0]!.lives).toBe(life - 1);
    }
    expect(m.phase).toBe('gameOver');
    expect(m.level.maze.dots[5]).toBe(0);
  });

  it('advances to the next map when cleared and wraps around', () => {
    const m = new Match('single', [P('me')], { startLevel: MAPS.length });
    runUntil(m, () => m.phase === 'playing');
    m.level.outcome = { type: 'cleared' };
    m.level.step = () => {}; // keep outcome
    m.step(SIM_DT);
    expect(m.phase).toBe('levelComplete');
    runUntil(m, () => m.phase !== 'levelComplete');
    expect(m.levelNum).toBe(MAPS.length + 1);
    expect(m.snapshot().mapIndex).toBe(0);
  });
});

describe('Match – multiplayer', () => {
  it('shows the role reveal for 3s before each round, humans fill ghost slots', () => {
    const m = new Match('multi', [P('a'), P('b', 'count'), P('c', 'count')]);
    expect(m.phase).toBe('roleReveal');
    expect(m.phaseLeft).toBeCloseTo(PHASE.roleRevealTime);
    expect(m.pacoId).toBe('a');
    expect(m.ghostOwners).toEqual(['b', 'c', null, null]);
    expect(m.players.every((p) => p.lives === LIVES_MULTI)).toBe(true);
    const s = m.snapshot();
    expect(s.players.find((p) => p.id === 'b')!.slot).toBe(0);
    expect(s.ghosts[0]!.skin).toBe('count');
    expect(s.ghosts[1]!.skin).toBe('count');
    expect(new Set(s.ghosts.slice(2).map((g) => g.skin)).has('count')).toBe(false);
    runUntil(m, () => m.phase !== 'roleReveal');
    expect(m.phase).toBe('intro');
  });

  it('ghost player who catches Paco gets 1000; Paco passes to the next player in order', () => {
    const m = new Match('multi', [P('a'), P('b'), P('c')]);
    runUntil(m, () => m.phase === 'playing');
    catchPacoBy(m, 1); // slot 1 = player c
    expect(m.player('c')!.score).toBe(SCORE.catchPaco);
    runUntil(m, () => m.phase !== 'dying');
    expect(m.player('a')!.lives).toBe(LIVES_MULTI - 1);
    expect(m.pacoId).toBe('b'); // the rotation, not the catcher
    expect(m.phase).toBe('roleReveal');
    expect(m.ghostOwners).toEqual(['a', 'c', null, null]);
  });

  it('Paco rotates top to bottom: nobody plays Paco twice before everyone played once', () => {
    const m = new Match('multi', [P('a'), P('b'), P('c'), P('d')], { dev: { skipIntro: true } });
    const order: string[] = [];
    for (let i = 0; i < 8 && m.phase !== 'gameOver'; i++) {
      runUntil(m, () => m.phase === 'playing');
      order.push(m.pacoId);
      // Always caught by the last ghost slot's owner (a human, when there is one).
      const slot = m.ghostOwners.findIndex((o) => o === 'd');
      catchPacoBy(m, slot >= 0 ? slot : 0);
      runUntil(m, () => m.phase !== 'dying');
    }
    expect(order).toEqual(['a', 'b', 'c', 'd', 'a', 'b', 'c', 'd']);
  });

  it('a Paco who disconnects mid-turn does not push anyone ahead of the queue', () => {
    const m = new Match('multi', [P('a'), P('b'), P('c')], { dev: { skipIntro: true } });
    runUntil(m, () => m.phase === 'playing');
    m.disconnect('a');
    expect(m.pacoId).toBe('b');
    runUntil(m, () => m.phase === 'playing');
    catchPacoBy(m, 0);
    runUntil(m, () => m.phase !== 'dying');
    expect(m.pacoId).toBe('c');
  });

  it('AI catch rotates Paco to the next player; game ends when everyone is out of lives', () => {
    const m = new Match('multi', [P('a'), P('b')]);
    const order: string[] = [];
    for (let i = 0; i < 10 && m.phase !== 'gameOver'; i++) {
      runUntil(m, () => m.phase === 'playing');
      order.push(m.pacoId);
      catchPacoBy(m, 3); // AI slot
      runUntil(m, () => m.phase !== 'dying');
    }
    expect(order).toEqual(['a', 'b', 'a', 'b']);
    expect(m.phase).toBe('gameOver');
  });

  it('a disconnected ghost becomes AI; a disconnected Paco hands over without losing lives', () => {
    const m = new Match('multi', [P('a'), P('b'), P('c')]);
    m.disconnect('b');
    expect(m.ghostOwners).toEqual(['c', null, null, null]);
    m.disconnect('a');
    expect(m.pacoId).toBe('c');
    expect(m.player('a')!.lives).toBe(LIVES_MULTI);
  });
});

describe('Snapshot', () => {
  it('round-trips through JSON and encodes dots', () => {
    const m = new Match('single', [P('me')]);
    const s = JSON.parse(JSON.stringify(m.snapshot()));
    const bits = decodeBits(s.dots, m.level.maze.w * m.level.maze.h);
    expect(bits.reduce((a: number, b: number) => a + b, 0)).toBe(m.level.dotsTotal);
    expect(s.ghosts).toHaveLength(4);
  });
});

describe('per-player progress (multiplayer)', () => {
  const players = ['a', 'b', 'c'].map((id) => ({ id, nick: id, pacSkin: 'classic', ghostSkin: 'blaze' }));

  it('each Paco keeps their own dots and level', () => {
    const m = new Match('multi', players, { seed: 3, dev: { skipIntro: true } });
    // A (Paco) eats some dots on level 1.
    for (let i = 0; i < 400 && m.phase !== 'playing'; i++) m.step(1 / 60);
    const levelA = m.level;
    levelA.maze.dots.fill(0);
    levelA.maze.dots[levelA.maze.idx(levelA.maze.pacoSpawn.x, levelA.maze.pacoSpawn.y)] = 1;
    const dotsA = levelA.dotsLeft;
    m.levelNum = 4; // pretend A reached level 4
    // Ghost catches A -> B becomes Paco with a fresh level 1.
    m.level.ghosts[0]!.state = 'active';
    m.level.ghosts[0]!.x = m.level.paco.x;
    m.level.ghosts[0]!.y = m.level.paco.y;
    for (let i = 0; i < 600 && m.pacoId === 'a'; i++) m.step(1 / 60);
    expect(m.pacoId).not.toBe('a');
    expect(m.level).not.toBe(levelA);
    expect(m.levelNum).toBe(1);
    expect(m.level.dotsLeft).toBe(m.level.dotsTotal);
    expect(m.snapshot().players.find((p) => p.id === 'a')!.level).toBe(4);
    // Rotate back to A: their level and dots are restored.
    m.disconnect(m.pacoId);
    m.disconnect(m.pacoId === 'a' ? 'c' : m.pacoId);
    expect(m.pacoId).toBe('a');
    expect(m.level).toBe(levelA);
    expect(m.levelNum).toBe(4);
    expect(m.level.dotsLeft).toBe(dotsA);
  });

  it('lives are counted per player', () => {
    const m = new Match('multi', players, { seed: 3, dev: { skipIntro: true } });
    for (let i = 0; i < 400 && m.phase !== 'playing'; i++) m.step(1 / 60);
    const first = m.pacoId;
    const g = m.level.ghosts[0]!;
    g.state = 'active';
    g.x = m.level.paco.x;
    g.y = m.level.paco.y;
    for (let i = 0; i < 600 && m.pacoId === first; i++) m.step(1 / 60);
    const lives = Object.fromEntries(m.players.map((p) => [p.id, p.lives]));
    expect(lives[first]).toBe(LIVES_MULTI - 1);
    expect(Object.values(lives).filter((l) => l === LIVES_MULTI)).toHaveLength(2);
  });
});
describe('Match – Paco-Monster heart', () => {
  function eatAllAsMonster(m: Match) {
    runUntil(m, () => m.phase === 'playing');
    m.level.startMonster();
    for (const g of m.level.ghosts) {
      Object.assign(g, { state: 'active', x: m.level.paco.x, y: m.level.paco.y });
      m.level.freeze = 0;
      m.step(SIM_DT);
    }
  }

  it('a full heart gives the Paco an extra life and a longer celebration', () => {
    const m = new Match('single', [P('me')]);
    expect(m.snapshot().heart).toBe(-1);
    runUntil(m, () => m.phase === 'playing');
    m.level.startMonster();
    expect(m.snapshot().heart).toBe(0);
    eatAllAsMonster(m);
    const s = m.snapshot();
    expect(s.heart).toBe(HEART.pieces);
    expect(s.heartAnim).toBeGreaterThanOrEqual(0);
    expect(s.events.map((e) => e.type)).toContain('heartFull');
    expect(m.players[0]!.lives).toBe(LIVES_SINGLE + 1);
    expect(m.phase).toBe('levelComplete');
    expect(m.phaseTotal).toBe(HEART.celebrateTime);
    runUntil(m, () => m.phase !== 'levelComplete');
    expect(m.levelNum).toBe(2);
    expect(m.snapshot().heart).toBe(-1);
    expect(m.snapshot().heartAnim).toBe(-1);
  });

  it('multiplayer: the heart is in the shared snapshot and the life goes to the Paco', () => {
    const m = new Match('multi', [P('a'), P('b', 'frost')]);
    eatAllAsMonster(m);
    expect(m.snapshot().heart).toBe(HEART.pieces);
    expect(m.player('a')!.lives).toBe(LIVES_MULTI + 1);
    expect(m.player('b')!.lives).toBe(LIVES_MULTI);
  });
});

describe('reconnecting to a multiplayer match', () => {
  const setup = (id: string) => ({ id, nick: id.toUpperCase(), pacSkin: 'classic', ghostSkin: 'blaze' });

  it('a returning ghost player takes over an AI ghost and nobody else changes ghosts', () => {
    const m = new Match('multi', ['a', 'b', 'c'].map(setup), { seed: 3 });
    expect(m.ghostOwners).toEqual(['b', 'c', null, null]);
    m.disconnect('b');
    expect(m.ghostOwners).toEqual(['c', null, null, null]);
    m.reconnect('b');
    m.reconnect('b');
    expect(m.ghostOwners).toEqual(['c', 'b', null, null]);
    expect(m.level.ghosts.map((g) => g.human)).toEqual([true, true, false, false]);
    expect(m.player('b')!.connected).toBe(true);
  });

  it('a returning Paco comes back as a ghost and is in the rotation again', () => {
    const m = new Match('multi', ['a', 'b'].map(setup), { seed: 3 });
    m.disconnect('a');
    expect(m.pacoId).toBe('b');
    m.reconnect('a');
    expect(m.ghostOwners[0]).toBe('a');
    expect(m.player('a')!.lives).toBe(2);
    m.disconnect('b');
    expect(m.pacoId).toBe('a');
  });
});
