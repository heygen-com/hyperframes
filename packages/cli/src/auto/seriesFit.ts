// A series is one thing said again, so it looks like one thing: its first item is fitted on its own, and each item after
// it is asked only once that one is finished, with its file to match and its own place in the series to number.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { objectOf } from "./json.js";
import type { Placed } from "./plan.js";
import type { Work } from "./work.js";

export interface InSeries {
  lead: Placed;
  /** This item's place in the series, from 1, and how many there are. */
  k: number;
  n: number;
  items: Placed[];
}

/** Where `p` stands in its series by time; null for an effect in none. */
export function inSeries(all: Placed[], p: Placed): InSeries | null {
  if (!p.series) return null;
  const items = all.filter((one) => one.series === p.series).sort((a, b) => a.start - b.start);
  const k = items.findIndex((one) => one.id === p.id) + 1;
  if (k < 1 || items.length < 2) return null;
  return { lead: items[0]!, k, n: items.length, items };
}

const at = (s: number) => Number(s.toFixed(2));

/** What the item is told of its series, with the first item's finished file when it was placed. */
export function seriesNote(p: Placed, place: InSeries, leadPage: string | null): string {
  const list = place.items
    .map(
      (one, i) =>
        `${i + 1}. ${at(one.start)}-${at(one.end)} s${one.id === p.id ? " (this one)" : ""}`,
    )
    .join("; ");
  const head = `This effect is item ${place.k} of ${place.n} in the series "${p.series}" (${list}): one thing said ${place.n} times, so the viewer must see the same thing again.`;
  if (!leadPage)
    return `${head} Item 1 was not placed. Count this one as ${place.k} of the series wherever the effect shows a number or a step.`;
  return `${head} Item 1 is finished; its file is below. Make this one its twin: the same layout, place, colours, fonts, sizes and motion, the same way of writing the number (if item 1 shows "01", this one shows "0${place.k}"). Change only what this item's own words say, and its number in the series, ${place.k}.\nItem 1's file:\n${leadPage}`;
}

/** The finished page of the series' first item, as the project has it; null when it was not placed. */
export async function leadPage(work: Work, lead: Placed): Promise<string | null> {
  const file = join(work.state.project, "compositions", `auto-${lead.id}.html`);
  return existsSync(file) ? readFile(file, "utf8") : null;
}

/** The item's book and first ask with the series note added; the ask file, rewritten. */
export async function seriesAsked(
  work: Work,
  p: Placed,
  askFile: string,
  note: string,
): Promise<string> {
  const bookName = `book-${p.id}.json`;
  const book = objectOf(await work.json(bookName).catch(() => ({})));
  const facts = typeof book.text === "string" ? book.text : "";
  const told = `${facts}\n\n${note}`;
  const ask = objectOf(JSON.parse(await readFile(askFile, "utf8")));
  const parts = Array.isArray(ask.parts) ? [...ask.parts] : [];
  // A page with nothing of its own to say is placed unasked, series or not.
  if (!parts.length) return askFile;
  await work.write(bookName, { ...book, text: told });
  const first = objectOf(parts[0]);
  if (typeof first.text === "string" && facts && first.text.includes(facts))
    parts[0] = { ...first, text: first.text.replace(facts, () => told) };
  else parts.unshift({ text: note });
  const name = basename(askFile);
  await work.write(name, JSON.stringify({ ...ask, parts }));
  return work.file(name);
}
