// What a fit's answer still leaves of the template's own: a sentence of its page nobody set, a figure its script counts
// to by itself, the same words on every use of a series. Each is hidden where the effect still says something without
// it, and the effect is taken off where it does not.
import { isObject, type Json, type JsonObject, listOf } from "./json.js";
import { madeUpIn, needsNumbers, UNSAID } from "./numbers.js";
import { mainText, pageLeft, pageTexts, shownWords } from "./pageText.js";
import type { Placed } from "./plan.js";

const OWN_WORDS = "it still shows the template's own words";
const REPEATED = "it shows the same words as";

/** What to do with one effect: the names of the page to hide, or why it is taken off. */
export interface Kept {
  hide: string[];
  out: string | null;
}

const valuesOf = (p: Placed): JsonObject => ({ ...p.slots, ...p.params });

/** The page's sentences still the template's own: hidden, or the effect taken off when its main words are one. */
export function ownWordsLeft(p: Placed): Kept {
  const left = pageLeft(p.effect.template, valuesOf(p));
  if (!left.length) return { hide: [], out: null };
  const main = mainText(p.effect.template, listOf(p.effect.meta.text_slots).map(String));
  return left.some((one) => one.key === main)
    ? { hide: [], out: `${OWN_WORDS}: "${left.find((one) => one.key === main)?.text}"` }
    : { hide: left.map((one) => one.key), out: null };
}

const numberIn = (template: string, name: string): number | null => {
  const m = new RegExp(`\\b${name}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`).exec(template);
  return m ? Number(m[1]) : null;
};
const listIn = (template: string, name: string): number[] | null => {
  const m = new RegExp(`\\b${name}\\s*:\\s*\\[([^\\]]*)\\]`).exec(template);
  return m
    ? (m[1] ?? "")
        .split(",")
        .filter((x) => x.trim())
        .map(Number)
    : null;
};
const asNumbers = (value: Json | undefined): number[] | null =>
  Array.isArray(value) ? value.map(Number) : null;

/** The figure a template's script counts to by itself, from a first value up one a step, by the end of its seconds. */
export function countedTo(p: Placed): number | null {
  const t = p.effect.template;
  const steps = asNumbers(p.params.counterFrames) ?? listIn(t, "counterFrames");
  if (!steps?.length) return null;
  const from = Number(p.params.counterFrom ?? numberIn(t, "counterFrom") ?? 0);
  const fps = Number(p.params.fps ?? numberIn(t, "fps") ?? 30);
  const seconds = p.end - p.start;
  const shown = steps.filter((frame) => frame / fps <= seconds + 1e-6).length;
  return shown ? from + shown - 1 : null;
}

/** A figure the template's script counts to that the speech never says: the effect taken off when the figure is its
 * point, its figures hidden when they only dress it. */
export function countedLeft(p: Placed, said: Set<number>): Kept {
  const to = countedTo(p);
  if (to === null || !madeUpIn(String(to), said).length) return { hide: [], out: null };
  if (needsNumbers(p.effect)) return { hide: [], out: `${UNSAID}: it counts to ${to}` };
  return {
    hide: pageTexts(p.effect.template)
      .filter((one) => /^[\d.,\s%+-]+$/.test(one.text))
      .map((one) => one.key),
    out: null,
  };
}

/** The uses of a series after the first that show the same words as one before them. */
export function seriesRepeats(placed: Placed[]): Map<string, string> {
  const seen = new Map<string, string>();
  const out = new Map<string, string>();
  for (const p of [...placed].sort((a, b) => a.start - b.start)) {
    if (!p.series) continue;
    const words = shownWords(p.effect.template, valuesOf(p));
    if (!words) continue;
    const key = `${p.effect.id}\n${p.series}\n${words}`;
    const first = seen.get(key);
    if (first) out.set(p.id, `${REPEATED} ${first}, the first of its series`);
    else seen.set(key, p.id);
  }
  return out;
}

/** The rows with the named page words of each effect turned off. */
export function hiddenIn(
  made: JsonObject[],
  placed: Placed[],
  hide: Map<string, string[]>,
): JsonObject[] {
  return made.map((row) => {
    const p = placed.find(
      (one) => one.effect.id === row.effect && Math.abs(one.start - Number(row.start)) < 0.05,
    );
    const names = p ? hide.get(p.id) : undefined;
    if (!names?.length) return row;
    const slots = isObject(row.slots) ? { ...row.slots } : {};
    for (const name of names) slots[name] = null;
    return { ...row, slots };
  });
}

/** Whether a taken-off effect's seconds are to be filled. */
export const filledAfter = (reason: string): boolean =>
  [UNSAID, OWN_WORDS, REPEATED].some((head) => reason.startsWith(head));
