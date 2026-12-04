import { expect, it } from "vitest";
import type { JsonObject } from "./json.js";
import { retakeRows, spansOf } from "./retake.js";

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

it("tries the pick's other effects for the gone moment first, then the plan's spares in the free stretch", () => {
  const rows = retakeRows(
    { start: 35.6, end: 39.3 },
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

it("never takes a series item's effects or one already tried in the video", () => {
  const rows = retakeRows(
    { start: 21.5, end: 24 },
    { start: 21.5, end: 26 },
    moments,
    spares,
    new Set(["typed-receipt"]),
  );
  expect(rows).toEqual([]);
});
