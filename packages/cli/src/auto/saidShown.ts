// An effect that shows the words being said: captions under it would only say them again, so they give way for its
// seconds. One rule, in code: more than half of the words the effect shows are words said in its seconds.
import { defaultsOf } from "./defaults.js";
import { anyWords, mergedInto, sampleTexts } from "./fit.js";
import type { JsonObject } from "./json.js";
import { pageTexts } from "./pageText.js";
import type { Word } from "./words.js";

/** How an effect's note tells the captions give way to its words. */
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

/** The words a composed page shows, each once: its elements' own text and the words its script is given (the values
 * over its defaults), a name turned off left out. A word split over several spans is still one word here. */
export function wordsOnScreen(page: string, values: JsonObject): string[] {
  const texts = [
    ...pageTexts(page)
      .filter((one) => values[one.key] !== null && !offScreen(page, one.key))
      .map((one) => one.text),
    ...sampleTexts(mergedInto(defaultsOf(page) ?? {}, values), anyWords).map(([, text]) => text),
  ];
  return [...new Set(texts.flatMap(wordsOf))];
}

/** The note when more than half of the words the effect shows are said in its seconds, else null. Measured against
 * the words shown, not the words said: a title of two said words gives way however long the sentence around it. */
export function saidShown(
  shown: string[],
  words: Word[],
  p: { start: number; end: number },
): string | null {
  if (!shown.length) return null;
  const said = new Set(
    words.filter((w) => w.end > p.start && w.start < p.end).flatMap((w) => wordsOf(w.text)),
  );
  const same = shown.filter((word) => said.has(word));
  return same.length * 2 > shown.length
    ? `${SAID_SHOWN}${same.length} of the ${shown.length} words it shows are said in its seconds`
    : null;
}

/** The effects the captions give way to for showing the words said, and why, from their notes. */
export const saidOff = (live: { p: { id: string }; notes: string[] }[]): Record<string, string> =>
  Object.fromEntries(
    live.flatMap(({ p, notes }) => {
      const note = notes.find((one) => one.startsWith(SAID_SHOWN));
      return note ? [[p.id, note.slice(SAID_SHOWN.length)]] : [];
    }),
  );
