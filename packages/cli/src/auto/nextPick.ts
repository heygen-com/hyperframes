// What stands in where an effect has to go: the next effect the pick named for those seconds, before anything code makes.
import { onGrid } from "./grid.js";
import type { JsonObject } from "./json.js";
import type { Effect } from "./library.js";
import type { Moment } from "./pick.js";

export interface Span {
  start: number;
  end: number;
}

export const spansOf = (at: string): Span[] =>
  at.split(",").flatMap((one) => {
    const found = /([\d.]+)\s*-\s*([\d.]+)/.exec(one);
    return found ? [{ start: Number(found[1]), end: Number(found[2]) }] : [];
  });

export const overlaps = (a: Span, b: Span) => a.start < b.end - 1e-3 && b.start < a.end - 1e-3;

/** The pick's effects for the seconds of `at`, in its order, each on its moment's seconds within its own lengths and
 * inside `free`; only those `ok` takes. */
export function nextPicks(
  at: Span,
  free: Span,
  moments: Moment[],
  allowed: Map<string, Effect>,
  ok: (row: JsonObject, effect: Effect) => boolean,
): JsonObject[] {
  const seen = new Set<string>();
  return moments.flatMap((m) => {
    const span = spansOf(m.at).find((one) => overlaps(one, at));
    if (!span) return [];
    const start = onGrid(Math.max(free.start, span.start));
    return m.ids.flatMap((id) => {
      const effect = allowed.get(id);
      if (!effect || seen.has(id)) return [];
      const end = onGrid(
        Math.min(free.end, start + Math.min(effect.max, Math.max(effect.min, span.end - start))),
      );
      const row = { effect: id, start, end };
      if (end - start < effect.min - 1e-3 || !ok(row, effect)) return [];
      seen.add(id);
      return [row];
    });
  });
}
