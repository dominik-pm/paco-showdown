import { describe, expect, it } from 'vitest';
import { SIM_DT } from '../src/config.ts';
import { MAPS } from '../src/game/maps/index.ts';
import { Match, type DevOptions } from '../src/game/match.ts';
import { Maze } from '../src/game/maze.ts';
import { Predictor, captureSelf } from '../src/game/predict.ts';
import { DIRS, createRng } from '../src/game/types.ts';

const AHEAD = 12;

/** Plays randomly and checks that predicting AHEAD ticks gives what the match then does. */
function compare(dev: DevOptions, who: 'a' | 'b', seconds: number) {
  const setup = (id: string) => ({ id, nick: id, pacSkin: 'classic', ghostSkin: 'blaze' });
  const m = new Match('multi', [setup('a'), setup('b')], { seed: 5, dev: { skipIntro: true, infiniteLives: true, ...dev } });
  const rng = createRng(9);
  const actor = () => (who === m.pacoId ? m.level.paco : m.level.ghosts[m.ghostOwners.indexOf(who)]!);
  const predictor = new Predictor();
  let checked = 0;
  let wrong = 0;
  while (m.tick < seconds * 60) {
    const self = captureSelf(m, who);
    if (self) predictor.reset(JSON.parse(JSON.stringify(m.snapshot())), JSON.parse(JSON.stringify(self)));
    let usable = !!self;
    for (let i = 0; i < AHEAD; i++) {
      const dir = DIRS[Math.floor(rng() * 4)]!;
      if (rng() < 0.2) for (const id of ['a', 'b']) m.setInput(id, dir);
      const input = (m as unknown as { inputs: Map<string, never> }).inputs.get(who) ?? null;
      const events = m.level.freeze;
      m.step(SIM_DT);
      if (self) predictor.step(input);
      // Catches are the server's business; prediction isn't meant to foresee them.
      if (m.level.outcome || m.level.freeze > events || !captureSelf(m, who)) usable = false;
    }
    if (!usable) continue;
    checked++;
    if (Math.hypot(actor().x - predictor.actor.x, actor().y - predictor.actor.y) > 1e-6) wrong++;
  }
  return { checked, wrong, match: m };
}

describe('client prediction', () => {
  it('moves Paco exactly like the match does', () => {
    const r = compare({ invincible: true }, 'a', 120);
    expect(r.checked).toBeGreaterThan(300);
    expect(r.wrong).toBeLessThanOrEqual(1); // the start of a round may be off by one tick
  });

  it('moves Paco-Monster exactly, walls included', () => {
    const r = compare({ invincible: true, monsterNow: true, noGhosts: true }, 'a', 14);
    expect(r.match.level.maze.broken.length).toBeGreaterThan(0);
    expect(r.checked).toBeGreaterThan(30);
    expect(r.wrong).toBeLessThanOrEqual(1);
  });

  it('moves a player ghost like the match does', () => {
    const r = compare({ invincible: true }, 'b', 60);
    expect(r.checked).toBeGreaterThan(100);
    // Power balls eaten by Paco slow the ghost down; nobody can foresee those.
    expect(r.wrong).toBeLessThanOrEqual(6);
  });

  it('has nothing to predict while the player cannot steer', () => {
    const m = new Match('multi', [{ id: 'a', nick: 'A', pacSkin: 'classic', ghostSkin: 'blaze' }], { seed: 1 });
    expect(m.phase).toBe('roleReveal');
    expect(captureSelf(m, 'a')).toBeNull();
    expect(captureSelf(m, 'stranger')).toBeNull();
  });

  it('can take back smashed walls', () => {
    const maze = new Maze(MAPS[0]!);
    const walls = [...maze.tiles.keys()].filter((i) => maze.isSmashable(i % maze.w, (i / maze.w) | 0)).slice(0, 3);
    const tiles = maze.tiles.slice();
    for (const i of walls) maze.smash(i % maze.w, (i / maze.w) | 0);
    maze.resetBroken([walls[0]!]);
    expect(maze.broken).toEqual([walls[0]!]);
    expect(maze.isOpen(walls[0]! % maze.w, (walls[0]! / maze.w) | 0)).toBe(true);
    maze.resetBroken([]);
    expect(maze.tiles).toEqual(tiles);
  });
});
