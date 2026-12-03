// What the layout check finds put right in code before the fit is asked again: text a little past its own box but
// still in the frame is only noted, text past the frame is moved back in, a face cut off by the frame it is shown in is
// slid back into it, words drawn over other words or a picture of the same effect are moved clear of them, and what is
// still wrong is made smaller, twice; when it is still wrong at its smallest and the effect wears the video's fonts, it
// gets the template's own fonts back.
import type { LayoutOverflow } from "../utils/layoutAudit.js";
import type { JsonObject } from "./json.js";
import type { Finding } from "./layoutCheck.js";

const SMALLER = 0.8;
const SMALLEST = 0.65;
// Room left between moved text and the frame's edge.
const EDGE = 24;

export type How =
  | "noted"
  | "moved"
  | "reframed"
  | "shrunk 0.8"
  | "shrunk 0.65"
  | "own fonts"
  | "asked the fit"
  | "taken off";

/** The last round code can try: the template's own fonts. */
export const FONT_ROUND = 3;

export interface Fixed {
  problem: string;
  tried: How[];
  outcome: "fixed" | "noted" | "taken off" | "waiting";
}

/** Where a layout keeps what code did: the effects' rules, and for each effect found wrong what was tried. */
export interface FixBook {
  styled: { [id: string]: string[] };
  shrunk?: string[];
  noted?: { [id: string]: string[] };
  fixes?: { [id: string]: Fixed };
  /** Effects given back the template's own fonts, keeping the video's colours. */
  own_fonts?: string[];
}

const isFontKey = (key: string) =>
  /font|family/i.test(key) &&
  !/size|weight|style|track|case|spac|scale|colou?r|feature|stretch/i.test(key);

/** The font params the effect was given in place of its template's own. */
export const swappedFonts = (params: JsonObject, defaults: JsonObject | null): string[] =>
  Object.keys(params).filter(
    (key) => isFontKey(key) && typeof params[key] === "string" && params[key] !== defaults?.[key],
  );

/** The params with each swapped font back to the template's own: its default, or none so its sheet's applies. */
export function ownFonts(params: JsonObject, defaults: JsonObject | null): JsonObject {
  const back = { ...params };
  for (const key of swappedFonts(params, defaults)) {
    const own = defaults?.[key];
    if (own === undefined) delete back[key];
    else back[key] = own;
  }
  return back;
}

export const said = (found: Finding[]) =>
  found.map((one) => (one.text ? `"${one.text}" ${one.kind}` : one.kind)).join("; ");

const most = (over: LayoutOverflow | undefined) =>
  Math.max(0, ...Object.values(over ?? {}).map(Number));

/** Text past its own box by under half a line and still all in the frame reads well: noted, not fixed. */
const onlyNoted = (one: Finding): boolean =>
  one.code === "out_of_place" &&
  !one.frame &&
  one.inFrame === true &&
  (one.line ?? 0) > 0 &&
  most(one.over) <= (one.line ?? 0) / 2;

/** The findings to fix, and those only noted. */
export function sorted(found: Finding[]): { out: Finding[]; noted: Finding[] } {
  const noted = found.filter(onlyNoted);
  return { out: found.filter((one) => !noted.includes(one)), noted };
}

/** What is still to fix for `id`; what is only noted is written down, and an effect with nothing left is closed. */
export function stillOut(book: FixBook, id: string, all: Finding[]): Finding[] {
  const { out, noted } = sorted(all);
  const fixes = (book.fixes ??= {});
  const fixed = (fixes[id] ??= { problem: said(all), tried: [], outcome: "waiting" });
  if (noted.length) {
    book.noted = { ...book.noted, [id]: noted.map((one) => said([one])) };
    if (!fixed.tried.includes("noted")) fixed.tried.push("noted");
  }
  if (!out.length) fixed.outcome = fixed.tried.some((how) => how !== "noted") ? "fixed" : "noted";
  return out;
}

/** The move back into the frame, or null where it is past both sides of one axis or no amount is known. */
// fallow-ignore-next-line complexity
function moveOf(one: Finding): string | null {
  if (one.code === "overlap")
    return one.move ? `translate: ${one.move.x}px ${one.move.y}px;` : null;
  if (!one.frame || !one.over) return null;
  const { left = 0, right = 0, top = 0, bottom = 0 } = one.over;
  if ((left > 0 && right > 0) || (top > 0 && bottom > 0)) return null;
  const by = (minus: number, plus: number) =>
    plus > 0 ? Math.round(plus + EDGE) : minus > 0 ? -Math.round(minus + EDGE) : 0;
  const x = by(right, left);
  const y = by(bottom, top);
  return x || y ? `translate: ${x}px ${y}px;` : null;
}

/** The move clear of the words or picture it is drawn over, or null where none stays in the frame. */
const offOf = (one: Finding): string | null =>
  one.move ? `translate: ${one.move.x}px ${one.move.y}px;` : null;

function ruleOf(one: Finding, round: number): [string, How] {
  const move =
    round !== 1
      ? null
      : one.code === "overlap" || one.code === "covered"
        ? offOf(one)
        : moveOf(one);
  if (move) return [`${one.selector} { ${move} }`, "moved"];
  const size = round === 1 ? SMALLER : SMALLEST;
  return [`${one.selector} { zoom: ${size}; }`, round === 1 ? "shrunk 0.8" : "shrunk 0.65"];
}

/**
 * The CSS for code's `round` (1 or 2) at the findings still out, with what it did; null when code has nothing to try:
 * over the face, nothing it can select, or every round spent. Round 1 moves what is past the frame or over other
 * words, slides a picture whose frame cuts off the face, and makes the rest 0.8 of its size; round 2 makes everything
 * still wrong 0.65; round 3 gives the template's own fonts back to an effect that wears the video's.
 */
function codeFix(
  found: Finding[],
  round: number,
  swapped: boolean,
): { rules: string[]; how: How[] } | null {
  if (round > FONT_ROUND || (round === FONT_ROUND && !swapped)) return null;
  // Words the person covers are moved once, never made smaller: still covered, the effect comes off.
  if (found.some((one) => one.code === "covered" && (round !== 1 || !one.move))) return null;
  const at = found.filter(
    (one) =>
      (one.code === "out_of_place" || one.code === "overlap" || one.code === "covered") &&
      one.selector,
  );
  const framed =
    round === 1 ? found.filter((one) => one.code === "face_cut" && one.rules?.length) : [];
  if (at.length + framed.length < found.length || !found.length) return null;
  if (round === FONT_ROUND) return at.length ? { rules: [], how: ["own fonts"] } : null;
  const made: [string, How][] = [
    ...at.map((one) => ruleOf(one, round)),
    ...framed.flatMap((one) => (one.rules ?? []).map((rule): [string, How] => [rule, "reframed"])),
  ];
  return {
    rules: [...new Set(made.map(([rule]) => rule))],
    how: [...new Set(made.map(([, how]) => how))],
  };
}

/** The effect's rules with `added`, a later size or move for the same element in place of an earlier one. */
function withFix(rules: string[], added: string[]): string[] {
  const keyOf = (rule: string) => {
    const [, selector = "", property = ""] = /^(.*?) \{ ([\w-]+):/.exec(rule) ?? [];
    return ["zoom", "translate", "object-position"].includes(property)
      ? `${selector}\n${property}`
      : rule;
  };
  const taken = new Set(added.map(keyOf));
  return [...rules.filter((rule) => !taken.has(keyOf(rule))), ...added];
}

/** Code's `round` written into the effect's rules; false when code has nothing to try. */
/** Code's `round` for `id`; `swapped`: whether it wears fonts in place of its template's own. */
export function coded(
  book: FixBook,
  id: string,
  out: Finding[],
  round: number,
  swapped = false,
): boolean {
  const code = codeFix(out, round, swapped);
  if (!code) return false;
  if (round === FONT_ROUND) book.own_fonts = [...new Set([...(book.own_fonts ?? []), id])];
  book.styled[id] = withFix(book.styled[id] ?? [], code.rules);
  book.fixes?.[id]?.tried.push(...code.how);
  book.shrunk = [...new Set([...(book.shrunk ?? []), id])];
  return true;
}

export function takenOff(book: FixBook, id: string): void {
  const fixed = book.fixes?.[id];
  if (!fixed) return;
  fixed.tried.push("taken off");
  fixed.outcome = "taken off";
}

/** Words drawn over the effect's own words or pictures, or covered by the person, are not the fit's to answer: what
 * code cannot clear comes off. */
export const onlyOverlaps = (found: Finding[]): boolean =>
  found.length > 0 && found.every((one) => one.code === "overlap" || one.code === "covered");
