import { expect, it } from "vitest";
import { cutoutsSpaced, MOST_CUTOUTS } from "./count.js";
import type { Effect } from "./library.js";

const cutting = { needs: ["subject_mask"], slots: ["main_matte"] } as unknown as Effect;
const plain = { needs: [], slots: ["main"] } as unknown as Effect;
const allowed = new Map<string, Effect>([
  ["code-body", cutting],
  ["frame-break", cutting],
  ["punch-in", cutting],
  ["glass-chart", plain],
]);

it("keeps the first cut-outs anywhere in the clip, two in one half minute too, and takes out past the cap", () => {
  const rows = [
    { effect: "frame-break", start: 11 },
    { effect: "code-body", start: 23 },
    { effect: "glass-chart", start: 30 },
    { effect: "code-body", start: 44 },
    { effect: "frame-break", start: 53 },
    { effect: "code-body", start: 70 },
  ];
  const out = cutoutsSpaced(rows, allowed);
  expect(MOST_CUTOUTS).toBe(4);
  expect(out.rows.map((r) => r.start)).toEqual([11, 23, 30, 44, 53]);
  expect(out.gone.map((r) => r.start)).toEqual([70]);
  expect(out.said[0]).toContain("70 s taken out");
});

it("lets the plan's own effects take the cut-outs before a punch-in it was filled with", () => {
  const rows = [
    { effect: "punch-in", start: 5 },
    ...[10, 20, 30, 40].map((start) => ({ effect: "code-body", start })),
  ];
  expect(cutoutsSpaced(rows, allowed).gone).toEqual([{ effect: "punch-in", start: 5 }]);
});
