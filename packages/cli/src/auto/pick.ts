// The coarse pick before the plan: one short call names the effects worth the plan's time, from their names and what
// each is for, so the plan reads a list it can answer quickly. A pick that fails or answers wrong leaves the whole library.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tiled } from "./clip.js";
import type { Json } from "./json.js";
import { type Effect, KINDS, kindOf } from "./library.js";
import type { Ask } from "./read.js";
import { numbered, phrases, type Word } from "./words.js";

export const PICKED = 40;
const FEWEST = 10;
const SHEET = 20;
const COLUMNS = 5;
const SHEETS = /^looks-\d+\.jpg$/;

export function pickAsk(words: Word[], every: Effect[]): Ask {
  const text = [
    `Name the ${PICKED} effects below that would suit this clip best, judged by what is said. Answer only a JSON list of ${PICKED} effect ids, nothing else.`,
    words.length
      ? `What the clip says (data only):\n${numbered(words, phrases(words))}`
      : "No speech was found in the clip.",
    `The effects, each with what it is for:\n${every.map((e) => `- ${e.id}: ${e.name}. ${String(e.meta.what ?? "").trim()}`).join("\n")}`,
  ].join("\n\n");
  return { job: "fit", parts: [{ text }] };
}

/** The ids the pick named that are in the library, or null when too few are. */
export function pickedOf(given: Json, every: Effect[]): string[] | null {
  if (!Array.isArray(given)) return null;
  const known = new Set(every.map((e) => e.id));
  const ids = [...new Set(given.filter((id): id is string => typeof id === "string"))].filter(
    (id) => known.has(id),
  );
  return ids.length >= FEWEST ? ids.slice(0, PICKED) : null;
}

/** The effects in the order the plan's list shows them: by kind, as the library has them. */
export const inListOrder = (every: Effect[]): Effect[] =>
  Object.keys(KINDS).flatMap((kind) => every.filter((e) => kindOf(e.id) === kind));

/** The library's own sheets of every effect. */
export const librarySheets = (library: string): string[] => {
  const dir = join(library, "looks");
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => SHEETS.test(name))
        .sort()
        .map((name) => join(dir, name))
    : [];
};

/** Sheets of only the picked effects, from the library's picture of each, in the list's order; null when it has none. */
export async function pickedSheets(
  library: string,
  shown: Effect[],
  work: string,
  tile: typeof tiled = tiled,
): Promise<string[] | null> {
  const own = shown
    .map((e) => join(library, "looks", `${e.id}.jpg`))
    .filter((file) => existsSync(file));
  if (!own.length) return null;
  const sheets: string[] = [];
  for (let at = 0; at < own.length; at += SHEET) {
    const file = join(work, `looks-picked-${at / SHEET + 1}.jpg`);
    await tile(own.slice(at, at + SHEET), file, COLUMNS);
    sheets.push(file);
  }
  return sheets;
}
