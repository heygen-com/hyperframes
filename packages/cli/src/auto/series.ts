// A series the pick found (step one, two, three) that the plan took up is placed on every one of its items: an item with
// nothing of the series on its seconds is said back to the plan, for the plan to place. Code only finds which.
import { isObject, type JsonObject, listOf } from "./json.js";
import type { Moment } from "./pick.js";
import type { Word } from "./words.js";

const spansOf = (at: string): [number, number][] =>
  at
    .split(",")
    .map((one) => one.trim().split("-").map(Number))
    .filter(
      (pair): pair is [number, number] =>
        pair.length === 2 && pair.every(Number.isFinite) && pair[1]! > pair[0]!,
    );

const over = (row: JsonObject, from: number, to: number) =>
  Number(row.start) < to && Number(row.end) > from;

export function seriesLeft(given: JsonObject, moments: Moment[], words: Word[]): string[] {
  const rows = listOf(given.placements).filter(isObject);
  const out: string[] = [];
  for (const moment of moments) {
    const items = spansOf(moment.at);
    if (!moment.series || items.length < 2) continue;
    const first = rows.find((row) => row.series && items.some(([a, b]) => over(row, a, b)));
    if (!first) continue;
    for (const [a, b] of items) {
      if (rows.some((row) => row.series === first.series && over(row, a, b))) continue;
      const said = words
        .filter((w) => w.end > a && w.start < b)
        .map((w) => w.text)
        .join(" ");
      out.push(
        `series "${String(first.series)}" leaves out ${a}-${b} s ("${said.slice(0, 80)}"), one of its items the pick found: place its effect there too`,
      );
    }
  }
  return out;
}
