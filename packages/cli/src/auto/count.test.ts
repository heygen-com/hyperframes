import { expect, it } from "vitest";
import { countFor, cutoutsSpaced, mostFor, MOST_CUTOUTS, worthIn } from "./count.js";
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

it("keeps a cut-out on a line the video is about over an earlier one", () => {
  const rows = [
    ...[10, 20, 30, 40].map((start) => ({ effect: "code-body", start })),
    { effect: "frame-break", start: 50, point: true },
  ];
  expect(cutoutsSpaced(rows, allowed).gone).toEqual([{ effect: "code-body", start: 40 }]);
});

it("ranks a row on the point above a striking one, and a striking one above a plain one", () => {
  const worth = worthIn(allowed);
  expect(worth({ effect: "glass-chart", point: true })).toBeGreaterThan(
    worth({ effect: "code-body" }),
  );
  expect(worth({ effect: "code-body" })).toBeGreaterThan(worth({ effect: "glass-chart" }));
  expect(worth({ effect: "punch-in" })).toBe(worth({ effect: "glass-chart" }));
});

// fails without the fix: a minute carried six or seven effects, one about every nine seconds.
it("puts about one effect every four seconds on a clip, twenty a minute at most", () => {
  // Talk at an even 2.5 words a second, in short sentences, no shot cuts: the usual rate.
  const talk = (seconds: number) =>
    Array.from({ length: seconds * 2.5 }, (_, k) => ({
      text: k % 5 === 4 ? "word." : "word",
      start: k * 0.4,
      end: k * 0.4 + 0.3,
    }));
  expect(countFor(talk(60), [], 60)).toBe(15);
  expect(countFor(talk(30), [], 30)).toBe(8);
  expect(mostFor(60)).toBe(20);
});
