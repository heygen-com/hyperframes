// How many effects a clip carries, and how many of them wait on a cut-out. Six or seven a minute reads as busy without
// crowding; quick talk and shot cuts carry more, one long sentence fewer. A cut-out goes to HeyGen and the run waits
// for it, so one in each half minute is what still comes back inside the wait.
import { type JsonObject } from "./json.js";
import type { Effect } from "./library.js";
import type { Word } from "./words.js";

export const A_MINUTE = { least: 5, usual: 6.5, most: 8 } as const;
const QUICK_WORDS_A_SECOND = 2.5;
const SENTENCE_PAUSE = 0.8;
const LONG_SENTENCE = 8;
const CUTS_A_MINUTE = 4;
const SWING = 0.75;
export const CUTOUT_WINDOW = 30;
const PUNCH = "punch-in";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const forSeconds = (rate: number, seconds: number) =>
  Math.max(1, Math.round((rate * seconds) / 60));

/** The clip's sentences as spans: a sentence closes on its own stop or on a pause. */
export function sentencesOf(words: Word[]): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let from: number | null = null;
  let last = 0;
  for (const word of words) {
    if (from !== null && word.start - last >= SENTENCE_PAUSE) {
      out.push({ start: from, end: last });
      from = null;
    }
    from ??= word.start;
    last = word.end;
    if (/[.?!。？！]$/.test(word.text.trimEnd())) {
      out.push({ start: from, end: last });
      from = null;
    }
  }
  if (from !== null) out.push({ start: from, end: last });
  return out;
}

/** Effects a minute for this clip, between five and eight. */
export function rateFor(words: Word[], shots: number[], seconds: number): number {
  if (seconds <= 0) return A_MINUTE.usual;
  const quick = clamp(
    (words.length / seconds - QUICK_WORDS_A_SECOND) / QUICK_WORDS_A_SECOND,
    -1,
    1,
  );
  const cuts = Math.min(1, (shots.length * 60) / seconds / CUTS_A_MINUTE);
  const long =
    sentencesOf(words)
      .map((s) => s.end - s.start)
      .filter((d) => d > LONG_SENTENCE)
      .reduce((a, b) => a + b, 0) / seconds;
  return clamp(
    A_MINUTE.usual + SWING * quick + SWING * cuts - 2 * SWING * long,
    A_MINUTE.least,
    A_MINUTE.most,
  );
}

export const countFor = (words: Word[], shots: number[], seconds: number): number =>
  forSeconds(rateFor(words, shots, seconds), seconds);
export const mostFor = (seconds: number): number => forSeconds(A_MINUTE.most, seconds);
export const leastFor = (seconds: number): number => forSeconds(A_MINUTE.least, seconds);

export const needsCutout = (effect: Effect | undefined): boolean =>
  !!effect?.slots.includes("main_matte");

/** The rows with at most one effect needing a cut-out in each half minute, the earliest kept; what goes is returned,
 * for its place to be filled. */
export function cutoutsSpaced(
  rows: JsonObject[],
  allowed: Map<string, Effect>,
): { rows: JsonObject[]; gone: JsonObject[]; said: string[] } {
  const taken = new Map<number, JsonObject>();
  const ranked = rows
    .filter((r) => needsCutout(allowed.get(String(r.effect))))
    .sort((a, b) => Number(a.start) - Number(b.start));
  // The plan's own effects take a half minute's one cut-out before a punch-in the plan was filled with.
  for (const row of [...ranked].sort(
    (a, b) => Number(a.effect === "punch-in") - Number(b.effect === "punch-in"),
  )) {
    const window = Math.floor(Number(row.start) / CUTOUT_WINDOW);
    if (!taken.has(window)) taken.set(window, row);
  }
  const kept = new Set(taken.values());
  const gone = ranked.filter((r) => !kept.has(r));
  return {
    rows: rows.filter((r) => !gone.includes(r)),
    gone,
    said: gone.map((r) => {
      const window = Math.floor(Number(r.start) / CUTOUT_WINDOW) * CUTOUT_WINDOW;
      return `${String(r.effect)} at ${String(r.start)} s taken out: ${String(taken.get(window / CUTOUT_WINDOW)?.effect)} already needs the one cut-out of ${window} to ${window + CUTOUT_WINDOW} s`;
    }),
  };
}

export type FillKind = "title" | "punch";

/** The kind a fill at `at` should be: never the kind of the fill or effect next to it, a title first. */
export function fillKindAt(
  around: { effect: string; start: number; title: boolean }[],
  at: number,
): FillKind {
  const sorted = [...around].sort((a, b) => a.start - b.start);
  const before = sorted.filter((r) => r.start < at).at(-1);
  const after = sorted.find((r) => r.start >= at);
  const kindOf = (r?: { effect: string; title: boolean }): FillKind | null =>
    !r ? null : r.effect === PUNCH ? "punch" : r.title ? "title" : null;
  const near = [kindOf(before), kindOf(after)];
  if (near.includes("title") && !near.includes("punch")) return "punch";
  return "title";
}
