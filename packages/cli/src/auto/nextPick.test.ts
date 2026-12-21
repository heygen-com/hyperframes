import { expect, it } from "vitest";
import { keptBest, type Looped } from "./effectLoop.js";
import type { Effect } from "./library.js";
import { nextPicks } from "./nextPick.js";
import { mended } from "./plan.js";
import { filledPlan } from "./planFill.js";

const effect = (id: string, min: number, usual: number, slots = ["main"]): Effect =>
  ({ id, min, usual, max: 6, slots, meta: {} }) as unknown as Effect;
const allowed = new Map(
  [
    effect("glass-chart", 2, 3),
    effect("counter-tile-grid", 2, 3),
    effect("rolling-stat-card", 2, 3),
    effect("outline", 1.5, 3, ["main", "main_matte"]),
    effect("punch-in", 0.3, 2.2, ["main", "main_matte"]),
  ].map((e) => [e.id, e]),
);
const moments = [
  {
    at: "36.8-39.0",
    says: "eleven",
    ids: ["glass-chart", "counter-tile-grid", "rolling-stat-card"],
  },
];

it("offers the pick's other effects for a moment, in its order, on the moment's seconds", () => {
  const rows = nextPicks(
    { start: 37, end: 38 },
    { start: 30, end: 45 },
    moments,
    allowed,
    (r) => r.effect !== "glass-chart",
  );
  expect(rows).toEqual([
    { effect: "counter-tile-grid", start: 36.8, end: 39 },
    { effect: "rolling-stat-card", start: 36.8, end: 39 },
  ]);
  expect(
    nextPicks({ start: 50, end: 52 }, { start: 45, end: 60 }, moments, allowed, () => true),
  ).toEqual([]);
});

// fails without the fix: a second glass-chart inside a minute was dropped, leaving its line on the point empty.
it("puts the pick's next effect where mending drops one, and keeps it on the point", () => {
  const { given, said } = mended(
    {
      placements: [
        { effect: "glass-chart", start: 5.6, end: 8.2 },
        { effect: "glass-chart", start: 36.8, end: 39, point: true },
      ],
    },
    {
      allowed,
      words: [],
      seconds: 72,
      most: 12,
      again: 60,
      fingers: () => false,
      shots: [],
      moments,
    },
  );
  expect(given.placements).toContainEqual({
    effect: "counter-tile-grid",
    start: 36.8,
    end: 39,
    point: true,
  });
  expect(said[0]).toContain("counter-tile-grid in its place");
});

// fails without the fix: the stretch got a 0.47 s title on one word, too short to read.
it("fills an empty stretch with the pick's effect for it before any title, and never a title under 1.5 s", () => {
  const words = Array.from({ length: 72 }, (_, k) => ({ text: `w${k}`, start: k, end: k + 0.5 }));
  const fill = {
    allowed: new Map([
      ...allowed,
      ["flash-title", { ...effect("flash-title", 0.3, 0.47), max: 0.5 } as Effect],
    ]),
    words,
    seconds: 72,
    shots: [],
    shown: ["flash-title"],
    moments,
  };
  const given = {
    key: [[38, 38]],
    placements: [
      { effect: "outline", start: 0.5, end: 3.9 },
      { effect: "outline", start: 47.4, end: 51 },
    ],
  };
  const { given: right } = filledPlan(given, fill);
  const added = (right.placements as { effect: string }[]).map((r) => r.effect);
  expect(added).toContain("glass-chart");
  expect(added).not.toContain("flash-title");
});

it("puts back the version with the fewest faults when a loop fails or ends worse, and lets a pass take it off", async () => {
  let back = 0;
  const best = { faults: 0, back: async () => void (back += 1) };
  const out = (ended: Looped["ended"]): Looped => ({ id: "p269", rounds: [], ended });
  expect((await keptBest(out("skip"), best, 3)).ended).toBe("skip");
  expect((await keptBest(out("failed"), best, Number.NaN)).ended).toBe("kept");
  expect((await keptBest(out("rounds"), best, 2)).ended).toBe("kept");
  expect((await keptBest(out("rounds"), best, Number.NaN)).ended).toBe("rounds");
  expect((await keptBest(out("done"), best, 0)).ended).toBe("done");
  expect((await keptBest(out("skip"), null, 3)).ended).toBe("skip");
  expect(back).toBe(2);
});

it("never stands in a finger effect for one dropped, and the fill gives a title instead", () => {
  const finger = (id: string) =>
    ({ ...effect(id, 1.5, 3), meta: { follows: { a: { of: "index" } } } }) as unknown as Effect;
  const hands = new Map([
    ...allowed,
    ["finger-count", finger("finger-count")],
    ["finger-wave", finger("finger-wave")],
  ]);
  const handMoments = [
    { at: "36.8-39.0", says: "eleven", ids: ["finger-count", "finger-wave", "glass-chart"] },
  ];
  const { given } = mended(
    { placements: [{ effect: "finger-count", start: 36.8, end: 39 }] },
    {
      allowed: hands,
      words: [],
      seconds: 72,
      most: 12,
      again: 60,
      fingers: (e) => e.id === "finger-count",
      shots: [],
      moments: handMoments,
    },
  );
  expect((given.placements as { effect: string }[]).map((r) => r.effect)).toEqual(["glass-chart"]);
  const words = Array.from({ length: 72 }, (_, k) => ({ text: `w${k}`, start: k, end: k + 0.5 }));
  const { given: right } = filledPlan(
    { key: [[38, 38]], placements: [] },
    {
      allowed: new Map([...hands, ["flash-title", effect("flash-title", 1.5, 2)]]),
      words,
      seconds: 72,
      shots: [],
      shown: ["flash-title"],
      moments: [{ at: "36.8-39.0", says: "eleven", ids: ["finger-count"] }],
    },
  );
  expect((right.placements as { effect: string }[]).map((r) => r.effect)).not.toContain(
    "finger-count",
  );
});
