import { expect, it } from "vitest";
import { effectsCounted } from "./count.js";
import type { JsonObject } from "./json.js";
import { fewest } from "./plan.js";
import { holeIn } from "./planFill.js";

const row = (effect: string, start: number, series?: string) => ({
  effect,
  start,
  end: start + 2,
  ...(series ? { series } : {}),
});

it("counts a series as one effect, however many items it has", () => {
  const rows = [row("a", 0), row("steps", 15, "steps"), row("steps", 19, "steps"), row("b", 30)];
  expect(effectsCounted(rows)).toBe(3);
});

it("keeps a whole series inside the cap when each of its items alone would break it", () => {
  const rows = [
    row("hook", 0.4),
    row("chart", 8.9),
    row("steps", 15.4, "steps"),
    row("steps", 18.8, "steps"),
    row("steps", 23.3, "steps"),
    row("phone", 29.9),
    row("follow", 39.3),
  ];
  const said: string[] = [];
  expect(fewest(rows, 5, 45, said)).toHaveLength(7);
  expect(said).toEqual([]);
  expect(fewest([...rows, row("extra", 34)], 5, 45, said)).toHaveLength(7);
  expect(said).toHaveLength(1);
});

it("lets code's fills go before the plan's picks, but never opens an empty stretch to do it", () => {
  const plan = [
    row("word-fill", 0.5),
    row("calendar-sticker", 3),
    row("manga", 10.4),
    row("three-step-strip", 15.5),
    row("body-shove-title", 23),
    row("comment-drop", 35),
    row("follow-pill", 40),
  ].map((r) => (r.effect === "three-step-strip" ? { ...r, end: 22.8 } : r));
  const picked = new Set([
    "calendar-sticker",
    "manga",
    "three-step-strip",
    "comment-drop",
    "follow-pill",
  ]);
  const said: string[] = [];
  const kept = fewest(plan, 6, 45, said, picked).map((r) => r.effect);
  expect(kept).toEqual([
    "word-fill",
    "manga",
    "three-step-strip",
    "body-shove-title",
    "comment-drop",
    "follow-pill",
  ]);
});

it("fills a late opening from the clip's start", () => {
  expect(holeIn([row("calendar-sticker", 3), row("follow", 12)], 20)).toEqual([0, 3]);
  expect(holeIn([row("hook", 1), row("follow", 12)], 20)).toBeNull();
});

it("leaves out a plain effect off the point before a striking one or one on the point", () => {
  const plan = [
    row("hook", 0.5),
    row("plain-card", 6),
    row("walk-through-text", 12),
    { ...row("plain-title", 18), point: true },
    row("other-card", 24),
    row("follow", 30),
  ];
  const worth = (r: JsonObject) =>
    (r.point === true ? 2 : 0) + (r.effect === "walk-through-text" ? 1 : 0);
  const said: string[] = [];
  const kept = fewest(plan, 4, 34, said, undefined, worth).map((r) => r.effect);
  expect(kept).toEqual(["hook", "walk-through-text", "plain-title", "follow"]);
});
