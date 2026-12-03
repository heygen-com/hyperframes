// What the layout check finds put right in code before the fit is asked again: text a little past its own box but
// still in the frame is only noted, text past the frame is moved back in, a face cut off by the frame it is shown in is
// slid back into it, and text still out is made smaller, twice.
import type { LayoutOverflow } from "../utils/layoutAudit.js";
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
  | "asked the fit"
  | "taken off";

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
function moveOf(one: Finding): string | null {
  if (!one.frame || !one.over) return null;
  const { left = 0, right = 0, top = 0, bottom = 0 } = one.over;
  if ((left > 0 && right > 0) || (top > 0 && bottom > 0)) return null;
  const by = (minus: number, plus: number) =>
    plus > 0 ? Math.round(plus + EDGE) : minus > 0 ? -Math.round(minus + EDGE) : 0;
  const x = by(right, left);
  const y = by(bottom, top);
  return x || y ? `translate: ${x}px ${y}px;` : null;
}

function ruleOf(one: Finding, round: number): [string, How] {
  const move = round === 1 ? moveOf(one) : null;
  if (move) return [`${one.selector} { ${move} }`, "moved"];
  const size = round === 1 ? SMALLER : SMALLEST;
  return [`${one.selector} { zoom: ${size}; }`, round === 1 ? "shrunk 0.8" : "shrunk 0.65"];
}

/**
 * The CSS for code's `round` (1 or 2) at the findings still out, with what it did; null when code has nothing to try:
 * over the face, nothing it can select, or both rounds spent. Round 1 moves what is past the frame, slides a picture
 * whose frame cuts off the face, and makes the rest 0.8 of its size; round 2 makes text still out 0.65.
 */
function codeFix(found: Finding[], round: number): { rules: string[]; how: How[] } | null {
  if (round > 2) return null;
  const at = found.filter((one) => one.code === "out_of_place" && one.selector);
  const framed =
    round === 1 ? found.filter((one) => one.code === "face_cut" && one.rules?.length) : [];
  if (at.length + framed.length < found.length || !found.length) return null;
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
export function coded(book: FixBook, id: string, out: Finding[], round: number): boolean {
  const code = codeFix(out, round);
  if (!code) return false;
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
