import { expect, it } from "vitest";
import type { JsonObject } from "./json.js";
import { spansOf } from "./nextPick.js";
import type { Effect } from "./library.js";
import { fittedRow, heldSpans, retakeRows, standsIn } from "./retake.js";

const moments = [
  {
    at: "35.6-39.2",
    says: "a phone, a quiet corner",
    ids: ["purple-label-chips", "typed-receipt", "phone-orbit"],
  },
  {
    at: "18.3-20.8, 21.4-23.9",
    says: "first, second",
    ids: ["numbered-action-cards"],
    series: "three things",
  },
  { at: "28.0-30.8", says: "post it", ids: ["prompt-box-send"] },
];
const spares: JsonObject[] = [
  { effect: "day-night", start: 31.3, end: 34, params: { from: "morning" } },
  { effect: "comment-drop", start: 40, end: 42.9 },
  { effect: "tilted-question", start: 15.6, end: 18.3 },
];

it("reads a moment's seconds, one span or several", () => {
  expect(spansOf("18.3-20.8, 21.4-23.9")).toEqual([
    { start: 18.3, end: 20.8 },
    { start: 21.4, end: 23.9 },
  ]);
});

it("tries the pick's other effects over the moment's seconds first, then the plan's spares in the free stretch", () => {
  const rows = retakeRows(
    { effect: "purple-label-chips", start: 35.6, end: 39.3 },
    { start: 30.8, end: 43.6 },
    moments,
    spares,
    new Set(["purple-label-chips", "follow-pill"]),
  );
  expect(rows.map((r) => r.effect)).toEqual([
    "typed-receipt",
    "phone-orbit",
    "day-night",
    "comment-drop",
  ]);
  expect(rows[0]).toMatchObject({ start: 35.6, end: 39.3, params: {} });
  expect(rows[2]).toMatchObject({ start: 31.3, end: 34, params: { from: "morning" } });
});

it("tries a series item's effects after the rest, and never one already tried", () => {
  const rows = retakeRows(
    { effect: "tilted-question", start: 21.5, end: 24 },
    { start: 21.5, end: 26 },
    moments,
    spares,
    new Set(["tilted-question"]),
  );
  expect(rows).toEqual([
    { effect: "numbered-action-cards", start: 21.5, end: 24, params: {}, slots: {} },
  ]);
});

it("tries the gone effect again from its moment's start when it began after the words that carry it", () => {
  const follow = [
    { at: "39.3-44.6", says: "follow along", ids: ["follow-pill", "calendar-sticker"] },
  ];
  const rows = retakeRows(
    { effect: "follow-pill", start: 40.2, end: 43.8 },
    { start: 35, end: 44.9 },
    follow,
    [],
    new Set(["follow-pill"]),
  );
  expect(rows.map((r) => [r.effect, r.start, r.end])).toEqual([
    ["follow-pill", 39.3, 44.6],
    ["calendar-sticker", 39.3, 44.6],
  ]);
});

it("moves a row off a taken start and keeps it within the effect's lengths and the free stretch", () => {
  const row = { effect: "calendar-sticker", start: 40.2, end: 44.6 };
  const free = { start: 35, end: 44.9 };
  expect(fittedRow(row, { min: 2, max: 4 }, free, new Set(["p402"]))).toMatchObject({
    end: expect.closeTo(44.3, 5),
    start: expect.closeTo(40.3, 5),
  });
  expect(fittedRow(row, { min: 2, max: 4 }, { start: 35, end: 41.5 }, new Set())).toBeNull();
});

it("keeps a part still being fitted holding its seconds, and frees what is gone or left out", () => {
  const live = [{ id: "p30", start: 3, end: 6.5 }];
  const rows = [
    { id: "p30", start: 3, end: 6 },
    { id: "p80", start: 8, end: 11 },
    { id: "p120", start: 12, end: 15 },
    { id: "p160", start: 16, end: 18 },
  ];
  expect(heldSpans(live, rows, new Set(["p120", "p160"]))).toEqual([
    { start: 3, end: 6.5 },
    { start: 8, end: 11 },
  ]);
});

it("never retakes with a cut-out, finger or takeover effect, which no plan check refuses there", () => {
  const one = (id: string, slots = ["main"], meta = {}) =>
    ({ id, slots, meta, min: 1.5, max: 4 }) as unknown as Effect;
  expect(standsIn(one("glass-chart"))).toBe(true);
  expect(standsIn(one("headline-wall"))).toBe(false);
  expect(standsIn(one("finger-count", ["main"], { follows: { a: { of: "index" } } }))).toBe(false);
  expect(standsIn(one("outline", ["main", "main_matte"]))).toBe(false);
});
