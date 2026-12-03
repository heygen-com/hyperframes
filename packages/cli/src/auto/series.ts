// A series the pick found (step one, two, three) that the plan placed is shown whole: an item the plan left out gets
// the series' own effect, for as long as the series' first, on that item's seconds.
import { isObject, type JsonObject, listOf } from "./json.js";
import type { Moment } from "./pick.js";

const GAP = 0.1;

const spansOf = (at: string): [number, number][] =>
  at
    .split(",")
    .map((one) => one.trim().split("-").map(Number))
    .filter((pair): pair is [number, number] => pair.length === 2 && pair.every(Number.isFinite) && pair[1]! > pair[0]!);

const over = (row: JsonObject, from: number, to: number) => Number(row.start) < to && Number(row.end) > from;

/** The plan with each placed series' missing items added, and what was added. */
export function seriesFilled(given: JsonObject, moments: Moment[]): { given: JsonObject; said: string[] } {
  let rows = listOf(given.placements).filter(isObject);
  const said: string[] = [];
  for (const moment of moments) {
    const items = spansOf(moment.at);
    if (!moment.series || items.length < 2) continue;
    const first = rows.find((row) => row.series && items.some(([a, b]) => over(row, a, b)));
    if (!first) continue;
    const long = Number(first.end) - Number(first.start);
    for (const [a, b] of items) {
      if (rows.some((row) => over(row, a, b) && row.series === first.series)) continue;
      const next = rows.filter((row) => Number(row.start) > a).map((row) => Number(row.start));
      const end = Math.min(a + long, Math.min(...next, Infinity) - GAP);
      if (end - a < Math.min(long, b - a) * 0.6 || rows.some((row) => over(row, a, end))) continue;
      rows = [...rows, { effect: first.effect, start: a, end: Number(end.toFixed(3)), series: first.series }].sort(
        (x, y) => Number(x.start) - Number(y.start),
      );
      said.push(`${String(first.effect)} at ${a} s added: the series "${String(first.series)}" left this item out`);
    }
  }
  return { given: { ...given, placements: rows }, said };
}
