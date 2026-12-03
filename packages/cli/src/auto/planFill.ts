// A plan that leaves more than ten seconds with no effect is filled in code, not sent back to the model: a punch-in on
// the stretch's key word while the clip has fewer than two, else a title the plan model was shown, on that word.
import { onGrid } from "./grid.js";
import { isObject, type JsonObject, listOf } from "./json.js";
import { type Effect, isKind, TITLES } from "./library.js";
import { EMPTY_SECONDS, emptied } from "./plan.js";
import { CARD_MOST, coversPerson } from "./scene.js";
import type { Word } from "./words.js";

const PUNCH = "punch-in";
const PUNCHES = 2;
const PUNCH_SECONDS = 2.2;
const LEAD = 0.3;
// The opening is filled from its first seconds, as a plan must open by then.
const OPENS_BY = 1.5;
const FILLS = 6;

/** The word to land on: the first key word said in the stretch, else its longest word. */
export function keyWordIn(words: Word[], key: number[][], from: number, to: number): Word | null {
  const inside = words
    .map((w, k) => ({ w, k }))
    .filter(({ w }) => w.start >= from + LEAD && w.start <= to - 1);
  const keyed = inside.find(({ k }) => key.some(([a = -1, b = a]) => k >= a && k <= b));
  if (keyed) return keyed.w;
  return inside.reduce<Word | null>(
    (best, { w }) => (!best || w.text.length > best.text.length ? w : best),
    null,
  );
}

/** The effect ids a plan ask lists, in its order. */
export const shownIn = (text: string): string[] =>
  [...text.matchAll(/^- ([\w-]+) \(/gm)].map((m) => m[1] ?? "");

export interface Fill {
  allowed: Map<string, Effect>;
  words: Word[];
  seconds: number;
  shots: number[];
  /** The effects in the order a title is looked for: those the plan model was shown first. */
  shown: string[];
}

const spans = (rows: JsonObject[]) =>
  rows.map((r) => ({ start: Number(r.start), end: Number(r.end) }));

/** `start` to as near `end` as no shot cut comes between, or null when that leaves less than `min`. */
function beforeCut(start: number, end: number, min: number, shots: number[]): number | null {
  const cut = shots.find((t) => t > start + 0.1 && t < end - 0.1);
  const to = onGrid(cut ?? end);
  return to - start >= min - 1e-6 ? to : null;
}

function titleFor(
  start: number,
  to: number,
  rows: JsonObject[],
  fill: Fill,
): { effect: Effect; end: number } | null {
  const used = new Set(rows.map((r) => String(r.effect)));
  for (const id of fill.shown) {
    const effect = fill.allowed.get(id);
    if (!effect || used.has(id) || !isKind(id, TITLES)) continue;
    const end = beforeCut(start, Math.min(to, start + effect.usual), effect.min, fill.shots);
    if (end !== null) return { effect, end };
  }
  return null;
}

/** One row for the empty stretch `from` to `to`, and why; null when nothing fits it. */
// fallow-ignore-next-line complexity
function rowFor(
  from: number,
  to: number,
  rows: JsonObject[],
  key: number[][],
  fill: Fill,
): { row: JsonObject; said: string } | null {
  const opening = from < 1e-3;
  const word =
    keyWordIn(fill.words, key, from, opening ? Math.min(to, OPENS_BY + 2) : to) ??
    (opening ? (fill.words.find((w) => w.start < to) ?? null) : null);
  if (!word) return null;
  const start = onGrid(
    Math.max(from, opening ? Math.min(word.start - LEAD, OPENS_BY) : word.start - LEAD),
  );
  const gap = `${from} to ${to} s had no effect`;
  const punches = rows.filter((r) => r.effect === PUNCH).length;
  const punch = fill.allowed.get(PUNCH);
  const end =
    punch &&
    punches < PUNCHES &&
    beforeCut(start, Math.min(to, start + PUNCH_SECONDS), punch.min, fill.shots);
  if (end)
    return {
      row: { effect: PUNCH, start, end, slots: {} },
      said: `${gap}: a punch-in on "${word.text}" at ${start} s`,
    };
  const title = titleFor(start, to, rows, fill);
  return title
    ? {
        row: { effect: title.effect.id, start, end: title.end, slots: {} },
        said: `${gap}: the ${title.effect.id} title on "${word.text}" at ${start} s`,
      }
    : null;
}

/** The plan with each stretch over ten seconds that has no effect filled, and what was added. */
export function filledPlan(given: JsonObject, fill: Fill): { given: JsonObject; said: string[] } {
  const key = listOf(given.key).map((k) => listOf(k).map(Number));
  let rows = listOf(given.placements).filter(isObject);
  const said: string[] = [];
  for (
    let hole = emptied(spans(rows), fill.seconds, EMPTY_SECONDS), n = 0;
    hole && n < FILLS;
    n += 1
  ) {
    const made = rowFor(hole[0], hole[1], rows, key, fill);
    if (!made) break;
    rows = [...rows, made.row].sort((a, b) => Number(a.start) - Number(b.start));
    said.push(made.said);
    hole = emptied(spans(rows), fill.seconds, EMPTY_SECONDS);
  }
  return { given: { ...given, placements: rows }, said };
}

/** The plan with each card that hides the person cut to its longest; one that cannot be that short is taken out, for
 * the empty stretch to be filled. */
export function cardsCapped(
  given: JsonObject,
  allowed: Map<string, Effect>,
): { given: JsonObject; said: string[] } {
  const said: string[] = [];
  const rows = listOf(given.placements)
    .filter(isObject)
    .flatMap((row) => {
      const effect = allowed.get(String(row.effect));
      const [start, end] = [Number(row.start), Number(row.end)];
      if (!effect || !coversPerson(effect) || end - start <= CARD_MOST + 1e-6) return [row];
      if (effect.min > CARD_MOST) {
        said.push(`${effect.id} hides the person for ${effect.min} s at least: taken out`);
        return [];
      }
      said.push(`${effect.id} hides the person: cut from ${end - start} s to ${CARD_MOST} s`);
      return [{ ...row, end: onGrid(start + CARD_MOST) }];
    });
  return { given: { ...given, placements: rows }, said };
}
