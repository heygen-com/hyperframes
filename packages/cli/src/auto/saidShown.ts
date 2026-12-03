// An effect that shows the words being said has the captions give way: over half the words said are words it shows.
import { defaultsOf } from "./defaults.js";
import { anyWords, mergedInto, sampleTexts } from "./fit.js";
import type { JsonObject } from "./json.js";
import { pageTexts } from "./pageText.js";
import type { Word } from "./words.js";

export const SAID_SHOWN = "the captions give way: ";

/** A text's words, lower case, without their marks: "What's" and "what’s" are one word, "60-second" two. */
const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/&#x27;|&#39;|&apos;|[’‘`]/g, "'")
    .replace(/&[#\w]+;/g, " ")
    .match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? [];

/** Whether the element named `key` is kept off screen: hidden by compose, or there only to load a font. */
const offScreen = (page: string, key: string): boolean => {
  const name = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tag = new RegExp(`<[a-z][\\w-]*\\b[^>]*\\s(?:id|data-slot)="${name}"[^>]*>`, "i").exec(
    page,
  );
  return /\sdata-hidden-text\b|\saria-hidden="true"/.test(tag?.[0] ?? "");
};

/** The words a composed page shows, each once: its own text and its script's values over defaults, bar names turned off. */
export function wordsOnScreen(page: string, values: JsonObject): string[] {
  const texts = [
    ...pageTexts(page)
      .filter((one) => values[one.key] !== null && !offScreen(page, one.key))
      .map((one) => one.text),
    ...sampleTexts(mergedInto(defaultsOf(page) ?? {}, values), anyWords).map(([, text]) => text),
  ];
  return [...new Set(texts.flatMap(wordsOf))];
}

/** The note when over half the words said in the effect's seconds are words it shows, else null. */
export function saidShown(
  shown: string[],
  words: Word[],
  p: { start: number; end: number },
): string | null {
  const on = new Set(shown);
  const said = [
    ...new Set(
      words.filter((w) => w.end > p.start && w.start < p.end).flatMap((w) => wordsOf(w.text)),
    ),
  ];
  if (!on.size || !said.length) return null;
  const same = said.filter((word) => on.has(word));
  return same.length * 2 > said.length
    ? `${SAID_SHOWN}${same.length} of the ${said.length} words said in its seconds are on it`
    : null;
}

export const saidOff = (live: { p: { id: string }; notes: string[] }[]): Record<string, string> =>
  Object.fromEntries(
    live.flatMap(({ p, notes }) => {
      const note = notes.find((one) => one.startsWith(SAID_SHOWN));
      return note ? [[p.id, note.slice(SAID_SHOWN.length)]] : [];
    }),
  );
