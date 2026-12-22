import { SIM_HZ } from '../config.ts';
import type { Snapshot } from '../game/snapshot.ts';

/** State between snapshots `a` and `b`, `since` seconds after `a`. Only positions are blended. */
export function interpolate(a: Snapshot | null, b: Snapshot, since: number): Snapshot {
  if (!a || a.mapIndex !== b.mapIndex || a.level !== b.level || a.paco.playerId !== b.paco.playerId) return b;
  const interval = Math.max(1, b.tick - a.tick) / SIM_HZ;
  const t = Math.min(1, since / interval);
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
