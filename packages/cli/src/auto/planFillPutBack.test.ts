import { expect, it } from "vitest";
import type { Effect } from "./library.js";
import { cutoutsPaced } from "./planFill.js";

const effect = (id: string, min: number, max: number, slots = ["main"]): Effect =>
  ({ id, min, usual: min, max, slots, meta: {} }) as unknown as Effect;
const allowed = new Map(
  [
    effect("pop-out", 1, 4, ["main", "main_matte"]),
    effect("glass-chart", 2, 3),
    effect("glass-title", 1.5, 3),
    effect("outline", 1, 3),
  ].map((e) => [e.id, e]),
);
const words = Array.from({ length: 44 }, (_, k) => ({ text: `w${k}`, start: k, end: k + 0.5 }));
const cut = (start: number) => ({ effect: "pop-out", start, end: start + 2 });

// fails without the fix: the fifth cut-out's put-back took the moment at 37 s, leaving 24 to 37 s empty, and the plan
// check refused the run's own plan on every attempt.
it("puts a title where a cut-out is taken out when the moment picked there starts too late to close the stretch", () => {
  const given = {
    key: [],
    placements: [
      { effect: "glass-title", start: 0.4, end: 3 },
      ...[10, 14, 18, 22, 26].map(cut),
      { effect: "glass-title", start: 40, end: 42 },
    ],
  };
  const fill = {
    allowed,
    words,
    seconds: 44,
    shots: [],
    shown: ["glass-title", "outline"],
    moments: [{ at: "37-39", says: "w37", ids: ["glass-chart"] }],
  };
  const { given: right, said } = cutoutsPaced(given, fill);
  const rows = (right.placements as { effect: string; start: number; end: number }[]).sort(
    (a, b) => a.start - b.start,
  );
  expect(rows.filter((r) => r.effect === "pop-out")).toHaveLength(4);
  expect(rows.some((r) => r.effect === "glass-chart")).toBe(false);
  const gaps = rows.slice(1).map((r, k) => r.start - rows[k]!.end);
  expect(Math.max(...gaps)).toBeLessThanOrEqual(10);
  expect(said.some((line) => line.startsWith("26 to") && line.includes("in its place"))).toBe(true);
});
