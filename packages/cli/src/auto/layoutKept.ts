import { readFileSync } from "node:fs";
import { isObject, listOf, objectOf } from "./json.js";
import type { Work } from "./work.js";

/** The stretches filled after an effect was taken off, and why. */
export const FILLED_FILE = "filled.json";
export const LAYOUT_FILE = "layout.json";

export interface KeptLayout {
  /** Effects the captions keep off. */
  quiet: string[];
  /** CSS rules added to an effect's own page: an occluder hidden, text made smaller. */
  styled: Record<string, string[]>;
  /** Effects that keep their template's own fonts. */
  own_fonts: string[];
  /** Effects whose words the captions moved off, and where to. */
  moved: Record<string, Spot>;
  /** What each effect's own loop chose for the captions over its seconds; code does not move those again. */
  chosen?: Record<string, Captions>;
}

/** Over an effect's seconds the captions stay where they run, go to the bottom of the frame, or are off. */
export type Captions = "stay" | "low" | "off";
export const CAPTIONS: Captions[] = ["stay", "low", "off"];

/** Where captions go to keep off an effect's words: the top of the frame, or its bottom. */
export type Spot = "high" | "low";
export const SPOTS: Spot[] = ["low"];

/** The captions' middle at a spot, as a part of the frame's height. */
export const spotY = (spot: Spot): number => (spot === "high" ? 0.1 : 0.9);

const spotsOf = (given: unknown): Record<string, Spot> =>
  Object.fromEntries(
    Object.entries(objectOf(given)).filter(
      (pair): pair is [string, Spot] => pair[1] === "high" || pair[1] === "low",
    ),
  );

const chosenOf = (given: unknown): Record<string, Captions> =>
  Object.fromEntries(
    Object.entries(objectOf(given)).filter((pair): pair is [string, Captions] =>
      (CAPTIONS as unknown[]).includes(pair[1]),
    ),
  );

export function keptLayout(work: Work): KeptLayout {
  if (!work.has(LAYOUT_FILE))
    return { quiet: [], styled: {}, own_fonts: [], moved: {}, chosen: {} };
  const kept = objectOf(JSON.parse(readFileSync(work.file(LAYOUT_FILE), "utf8")));
  const styled = isObject(kept.styled) ? kept.styled : {};
  return {
    quiet: listOf(kept.quiet).map(String),
    own_fonts: listOf(kept.own_fonts).map(String),
    moved: spotsOf(kept.moved),
    chosen: chosenOf(kept.chosen),
    styled: Object.fromEntries(
      Object.entries(styled).map(([id, rules]) => [id, listOf(rules).map(String)]),
    ),
  };
}

export const quietSpans = (
  work: Work,
  all: { id: string; start: number; end: number }[],
): [number, number][] => {
  const quiet = new Set(keptLayout(work).quiet);
  return all.filter((p) => quiet.has(p.id)).map((p) => [p.start, p.end]);
};

export const outside = <T extends { start?: unknown; end?: unknown }>(
  said: T[],
  spans: [number, number][],
): T[] =>
  said.filter(
    (w) => !spans.some(([from, to]) => Number(w.start) < to && Number(w.end ?? w.start) > from),
  );

/** The page with the rules appended to its last style, so they win over the template's own. */
export function withRules(page: string, rules: string[]): string {
  if (!rules.length) return page;
  const at = page.lastIndexOf("</style>");
  if (at < 0) return page;
  return `${page.slice(0, at)}\n${rules.join("\n")}\n${page.slice(at)}`;
}
