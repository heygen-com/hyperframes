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
  own_fonts: string[];
  moved: Record<string, Spot>;
  /** What each effect's own loop chose for the captions over its seconds; code does not move those again. */
  chosen?: Record<string, Captions>;
}

export type Captions = "stay" | "low" | "off";
export const CAPTIONS: Captions[] = ["stay", "low", "off"];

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

const SELECTOR_CHAR = /[\w \t#.:*>+~,()[\]=-]|[\u0080-\uffff]/;
const STRING_CHAR = /[^"\\\n\r\f<>]/;
const NEWLINE = /[\n\r\f]/;
const DECLARATION = /^\s*[a-z-]+\s*:[-\w .%!]*$/i;

/** Where the quoted text from `at` ends, past its closing quote; -1 when it holds a newline or an angle bracket. */
function stringEnd(text: string, at: number): number {
  for (let k = at + 1; k < text.length; k += 1) {
    const char = text[k] ?? "";
    if (char === '"') return k + 1;
    if (char === "\\") k += NEWLINE.test(text[k + 1] ?? "\n") ? text.length : 1;
    else if (!STRING_CHAR.test(char)) return -1;
  }
  return -1;
}

function tokenEnd(text: string, at: number): number {
  const char = text[at] ?? "";
  if (char === "\\") return NEWLINE.test(text[at + 1] ?? "\n") ? -1 : at + 2;
  if (char === '"') return stringEnd(text, at);
  return SELECTOR_CHAR.test(char) ? at + 1 : -1;
}

const DEPTH: Record<string, number> = { "(": 1, "[": 1, ")": -1, "]": -1 };

/** Names, ids, classes, quoted attribute values and combinators only: nothing that ends a rule, string or style. */
export function plainSelector(selector: string): boolean {
  if (selector.includes("<")) return false;
  let depth = 0;
  for (let k = 0; k < selector.length; ) {
    const next = tokenEnd(selector, k);
    if (next < 0) return false;
    if (next === k + 1) depth += DEPTH[selector[k] ?? ""] ?? 0;
    if (depth < 0) return false;
    k = next;
  }
  return depth === 0 && selector.trim() !== "";
}

/** A rule code writes: a plain selector and declarations of plain values, `#x { zoom: 0.8; }`. */
function fixRule(rule: string): boolean {
  const open = rule.indexOf("{");
  const body = rule.trimEnd();
  if (open < 0 || !body.endsWith("}")) return false;
  const declarations = body.slice(open + 1, -1).split(";");
  return (
    plainSelector(rule.slice(0, open)) &&
    declarations.at(-1)?.trim() === "" &&
    declarations.slice(0, -1).every((one) => DECLARATION.test(one))
  );
}

/** The page with the rules code writes appended to its last style, so they win over the template's own. */
export function withRules(page: string, rules: string[]): string {
  const kept = rules.filter(fixRule);
  if (!kept.length) return page;
  const at = page.lastIndexOf("</style>");
  if (at < 0) return page;
  return `${page.slice(0, at)}\n${kept.join("\n")}\n${page.slice(at)}`;
}
