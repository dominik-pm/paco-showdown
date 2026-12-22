import type { Snapshot } from '../game/snapshot.ts';

/** True when both snapshots show the same maze with the same Paco (so positions can be blended). */
export function sameScene(a: Snapshot, b: Snapshot): boolean {
  return a.mapIndex === b.mapIndex && a.level === b.level && a.paco.playerId === b.paco.playerId;
}

/** State between snapshots `a` (t = 0) and `b` (t = 1). Only positions are blended. */
export function interpolate(a: Snapshot | null, b: Snapshot, t: number): Snapshot {
  if (!a || t >= 1 || !sameScene(a, b)) return b;
  // A jump of more than 2 tiles is a tunnel or a respawn, not a movement.
  const lerp = (p: number, q: number) => (Math.abs(q - p) > 2 ? q : p + (q - p) * t);
  return {
    ...b,
    paco: { ...b.paco, x: lerp(a.paco.x, b.paco.x), y: lerp(a.paco.y, b.paco.y), chomp: lerp(a.paco.chomp, b.paco.chomp) },
    ghosts: b.ghosts.map((g, i) => {
      const pg = a.ghosts[i];
      return pg ? { ...g, x: lerp(pg.x, g.x), y: lerp(pg.y, g.y) } : g;
    }),
  };
}
