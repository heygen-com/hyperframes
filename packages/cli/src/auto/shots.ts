import { onGrid } from "./grid.js";

const ON_END = 0.1;

export const cutInside = (shots: number[], from: number, to: number): number | undefined =>
  shots.find((t) => t > from + ON_END && t < to - ON_END);

/** Each shot as [start, end], the clip's own seconds from its first frame to its last. */
export function shotsOf(shots: number[], seconds: number): [number, number][] {
  const bounds = [0, ...shots.filter((t) => t > 0 && t < seconds), seconds];
  return bounds.slice(0, -1).map((start, k) => [start, bounds[k + 1]!]);
}

/** `from` to `to` kept inside one shot: as it is with no cut inside, else moved or cut short into the shot that held
 * most of it, as long as the effect may run; null when no shot it touches is long enough. */
export function inOneShot(
  from: number,
  to: number,
  length: { min: number; max: number },
  shots: number[],
  seconds: number,
): [number, number] | null {
  if (cutInside(shots, from, to) === undefined) return [from, to];
  const held = shotsOf(shots, seconds)
    .map(([start, end]) => ({ start, end, over: Math.min(end, to) - Math.max(start, from) }))
    .filter((shot) => shot.over > 0)
    .sort((a, b) => b.over - a.over);
  for (const shot of held) {
    const run = Math.min(Math.max(to - from, length.min), length.max, shot.end - shot.start);
    if (run < length.min - 1e-3) continue;
    const start = onGrid(Math.min(Math.max(from, shot.start), shot.end - run));
    const end = onGrid(start + run);
    if (cutInside(shots, start, end) === undefined) return [start, end];
  }
  return null;
}
