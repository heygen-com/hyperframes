// Numbers on screen come from the speech. A figure the person never said reads as a claim they made, so an effect whose
// point is a figure is not offered when nothing is said with a number in it, and one that only dresses itself with a
// figure hides the parts that show it when that figure was never said.
import { type Json, type JsonObject, isObject, listOf, objectOf } from "./json.js";
import type { Effect } from "./library.js";
import type { Word } from "./words.js";

const UNITS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES: Record<string, number> = {
  hundred: 100,
  thousand: 1e3,
  k: 1e3,
  million: 1e6,
  m: 1e6,
  billion: 1e9,
  b: 1e9,
  bn: 1e9,
};
const DIGITS = /(\d[\d,]*(?:\.\d+)?)(?:\s*(k|m|bn|b|thousand|million|billion)(?![a-z]))?/gi;
/** Numbers too common in plain speech ("no one", "this one") to say that a figure was given. */
const PLAIN = new Set([0, 1]);

interface Hides {
  /** The params whose figure must have been said. */
  slots: string[];
  /** What hides the figures and the charts drawn from them. */
  rules: string[];
}

/** Where an effect shows figures of its own, and what hides them, when it is still worth showing without them; an
 * effect.json can say the same with numbers: { slots, rules }. */
const HIDES: Record<string, Hides> = {
  "chapter-card-stats": {
    slots: ["counter-value", "minutes"],
    rules: ["#lab, #ring, #tm, #today, .bar { visibility: hidden !important; }"],
  },
};

const wordValue = (word: string): number | null => {
  const unit = UNITS.indexOf(word);
  if (unit >= 0) return unit;
  const ten = TENS.indexOf(word);
  return ten >= 2 ? ten * 10 : null;
};

/** A spelled number word's value ("twenty-two" is 22), or null. */
const spokenValue = (word: string): number | null => {
  const values = word.split("-").filter(Boolean).map(wordValue);
  return values.length && values.every((v) => v !== null)
    ? values.reduce<number>((sum, v) => sum + (v ?? 0), 0)
    : null;
};

interface Running {
  total: number;
  part: number;
}

/** The number being said with one more word, or null when the word ends it. */
// fallow-ignore-next-line complexity
function withWord(now: Running | null, word: string): Running | null {
  const value = spokenValue(word);
  if (value !== null) return { total: now?.total ?? 0, part: (now?.part ?? 0) + value };
  if (!now) return null;
  const scale = word.length > 2 ? SCALES[word] : undefined;
  if (scale === 100) return { ...now, part: (now.part || 1) * 100 };
  if (scale) return { total: now.total + (now.part || 1) * scale, part: 0 };
  return word === "and" ? now : null;
}

/** Spelled-out numbers in a run of words, as each value said: "twenty two" is 22, "three hundred" 300. */
function spelled(words: string[]): number[] {
  const found: number[] = [];
  let now: Running | null = null;
  for (const raw of [...words, ""]) {
    const next = withWord(now, raw.toLowerCase().replace(/[^a-z-]/g, ""));
    if (now && !next) found.push(now.total + now.part);
    now = next;
  }
  return found;
}

const readsOf = (m: RegExpMatchArray): number[] => {
  const value = Number((m[1] ?? "").replace(/,/g, ""));
  const scale = SCALES[(m[2] ?? "").toLowerCase()];
  return scale ? [value, value * scale] : [value];
};

/** Each figure written in digits, as read plainly and with its scale ("2.4m" is 2.4 and 2,400,000). */
const figuresIn = (text: string): number[][] => [...text.matchAll(DIGITS)].map(readsOf);

/** Every value the speech says, in digits or in words. */
export function saidNumbers(words: Word[]): Set<number> {
  const text = words.map((w) => w.text).join(" ");
  const said = new Set<number>(figuresIn(text).flat());
  for (const value of spelled(text.split(/\s+/))) said.add(value);
  return said;
}

/** Whether the speech gives any figure at all. */
export const saysANumber = (said: Set<number>): boolean => [...said].some((n) => !PLAIN.has(n));

/** An effect whose point is a figure: it has nothing to show when no figure is said. */
export function needsNumbers(effect: Effect): boolean {
  const own = effect.meta.numbers;
  if (own === "needs") return true;
  if (own === "optional" || hidesOf(effect)) return false;
  return listOf(effect.meta.role).includes("stat");
}

const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 1e-3);

/** The figures in a filled value that the speech never says. */
export function madeUpIn(text: string, said: Set<number>): string[] {
  const all = [...said];
  return [...text.matchAll(DIGITS)].flatMap((m) => {
    const reads = readsOf(m);
    const plain = reads.every((n) => PLAIN.has(n));
    return plain || reads.some((n) => all.some((s) => near(n, s))) ? [] : [m[0].trim()];
  });
}

const hidesOf = (effect: Effect): Hides | undefined => {
  const own = objectOf(isObject(effect.meta.numbers) ? effect.meta.numbers : null);
  const rules = listOf(own.rules).map(String);
  return rules.length ? { slots: listOf(own.slots).map(String), rules } : HIDES[effect.id];
};

/** The rules that hide an effect's figures and charts, when a figure it shows was never said; and what that was. */
export function figuresHidden(
  effect: Effect,
  params: JsonObject,
  said: Set<number>,
): { rules: string[]; note: string } | null {
  const hides = hidesOf(effect);
  if (!hides) return null;
  const made = hides.slots.flatMap((name) => {
    const given = params[name];
    // A series that runs up to a figure shows its last value.
    const value = Array.isArray(given) ? given.at(-1) : given;
    return typeof value === "string" || typeof value === "number"
      ? madeUpIn(String(value), said)
      : [];
  });
  return made.length
    ? { rules: hides.rules, note: `its figures are hidden: ${made.join(", ")} is never said` }
    : null;
}

/** The plan with each effect that needs a figure taken out, when the speech gives none. */
export function numbersKept(
  given: JsonObject,
  allowed: Map<string, Effect>,
  said: Set<number>,
): { given: JsonObject; said: string[] } {
  if (saysANumber(said)) return { given, said: [] };
  const told: string[] = [];
  const placements = listOf(given.placements).filter((row) => {
    const effect = allowed.get(String(objectOf(row).effect));
    if (!effect || !needsNumbers(effect)) return true;
    told.push(`${effect.id} shows a figure and none is said: taken out`);
    return false;
  });
  return { given: { ...given, placements }, said: told };
}

/** Names that hold a figure the template counts or scales by itself, not one the person states. */
const NOT_STATED = /(^|-)(axis|tick|year|rank|index|chapter|item|tag|from|prev)(-|$)/;
/** One figure written across several values, read as the one it shows. */
const JOINED: Record<string, string[]> = {
  "rolling-stat-card": ["number-lead", "tens-to", "units-to"],
};
export const UNSAID = "it shows a figure the speech never says";

/** The values that state an effect's figures: its own text slots, less what it counts or scales by itself. */
const statedIn = (effect: Effect): string[] =>
  listOf(effect.meta.text_slots)
    .map(String)
    .filter((slot) => !/[[.]/.test(slot))
    .map((slot) => slot.split(/[ (]/)[0] ?? "")
    .filter((name) => name && !NOT_STATED.test(name));

/** What a value shows: null when the fit turned it off, undefined when it is not a text. */
const shownAs = (raw: Json | undefined, value: Json | undefined): string | null | undefined =>
  raw === null
    ? null
    : typeof value === "string" || typeof value === "number"
      ? String(value)
      : undefined;

/** A row's values and words, as one set of names. */
const valuesOf = (row: Json): JsonObject => {
  const one = objectOf(row);
  return { ...objectOf(one.params), ...objectOf(one.slots) };
};

/** The figures an effect whose point is a figure was given that the speech never says, or turned off for want of
 * one; only the values the fit gave are read, not the template's own. */
export function figuresUnsaid(
  effect: Effect,
  answer: Json,
  filled: Json,
  said: Set<number>,
): string[] {
  if (!needsNumbers(effect)) return [];
  const given = valuesOf(answer);
  const named = new Set(Object.keys(given).map((name) => name.split(".")[0] ?? name));
  const values = valuesOf(filled);
  const shown = (name: string) => shownAs(given[name], values[name] ?? given[name]);
  const joined = JOINED[effect.id] ?? [];
  const looks: [string, string | null | undefined][] = statedIn(effect)
    .filter((name) => named.has(name) && !joined.includes(name))
    .map((name) => [name, shown(name)]);
  if (joined.some((name) => named.has(name))) {
    const parts = joined.map(shown);
    looks.push([
      joined.join(" "),
      parts.includes(null)
        ? null
        : parts.every((part) => part !== undefined)
          ? parts.join("")
          : undefined,
    ]);
  }
  return looks.flatMap(([name, text]) =>
    text === null ? [`nothing said for ${name}`] : text === undefined ? [] : madeUpIn(text, said),
  );
}

/** Each row of a fit's answer whose figures were never said, by id, with what it shows. */
export function rowsUnsaid(
  rows: { id: string; effect: Effect | undefined; answer: Json; filled: Json }[],
  said: Set<number>,
): Map<string, string[]> {
  return new Map(
    rows.flatMap(({ id, effect, answer, filled }) => {
      const found = effect ? figuresUnsaid(effect, answer, filled, said) : [];
      return found.length ? [[id, found] as [string, string[]]] : [];
    }),
  );
}
