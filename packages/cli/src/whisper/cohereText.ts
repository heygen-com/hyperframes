import type { Word } from "./normalize.js";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function timedWord(word: unknown, minimumStart: number): Word {
  if (!record(word)) throw new Error("Invalid Cohere word timing.");
  const { word: text, start, end } = word;
  if (typeof text !== "string" || !text.trim() || !finite(start) || !finite(end)) {
    throw new Error("Invalid Cohere word timing.");
  }
  if (start < minimumStart || end <= start) throw new Error("Invalid Cohere word timing.");
  return { text, start, end };
}

const unaligned = /^[\p{P}\p{S}\s]$/u;
const missingText = "Cohere word timing does not match the decoded text.";
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

interface TextUnit {
  comparable: string;
  source: string;
}

function sourceUnits(text: string): TextUnit[] {
  return Array.from(graphemes.segment(text)).flatMap(({ segment }) =>
    Array.from(segment.normalize("NFKC"), (comparable, index) => ({
      comparable,
      source: index === 0 ? segment : "",
    })),
  );
}

function matchWord(units: TextUnit[], from: number, word: string): number {
  let offset = from;
  for (const character of word.normalize("NFKC").replace(/\s/gu, "")) {
    while (
      units[offset]?.comparable !== character &&
      unaligned.test(units[offset]?.comparable ?? "")
    )
      offset++;
    if (units[offset++]?.comparable !== character) throw new Error(missingText);
  }
  return offset;
}

function restoreText(text: string, words: Word[]): Word[] {
  const units = sourceUnits(text);
  const restored: Word[] = [];
  let offset = 0;
  for (const word of words) {
    const from = offset;
    offset = matchWord(units, from, word.text);
    const source = units
      .slice(from, offset)
      .map((unit) => unit.source)
      .join("")
      .trim();
    const previous = restored.at(-1);
    if (previous && units[from]?.source === "") {
      previous.text += source;
      previous.end = Math.max(previous.end, word.end);
    } else {
      restored.push({ ...word, text: source });
    }
  }
  const trailing = units.slice(offset);
  if (!trailing.every(({ comparable }) => unaligned.test(comparable))) throw new Error(missingText);
  const last = restored.at(-1);
  if (last)
    last.text += trailing
      .map((unit) => unit.source)
      .join("")
      .trimEnd();
  return restored;
}

function parseSegment(value: unknown, minimumStart: number): Word[] {
  if (!record(value) || typeof value.text !== "string") throw new Error("Invalid Cohere segment.");
  if (!value.text.trim()) return [];
  if (!Array.isArray(value.words) || value.words.length === 0) {
    if ([...value.text].every((character) => unaligned.test(character))) return [];
    throw new Error("Cohere returned speech without native word timing.");
  }
  const words: Word[] = [];
  let start = minimumStart;
  for (const rawWord of value.words) {
    const word = timedWord(rawWord, start);
    words.push(word);
    start = word.start;
  }
  return restoreText(value.text, words);
}

export function cohereWords(output: unknown): Word[] {
  if (!record(output) || !Array.isArray(output.segments)) throw new Error("Invalid Cohere output.");
  const words: Word[] = [];
  for (const segment of output.segments) {
    for (const word of parseSegment(segment, words.at(-1)?.start ?? 0)) words.push(word);
  }
  return words;
}
