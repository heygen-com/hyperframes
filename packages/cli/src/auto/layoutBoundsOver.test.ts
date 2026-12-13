import { expect, it } from "vitest";
import { type Bound, madeOver } from "./layoutBounds.js";

const bound = (selector: string, text: string, left: number, top: number): Bound => {
  const rect = { left, top, right: left + 200, bottom: top + 40 };
  return { selector, text, font: 32, words: rect, box: null, block: selector, blockRect: rect };
};

it("finds a move that puts an effect's words over another effect's on screen then", () => {
  const before = [[bound("#title", "Big news", 40, 40)]];
  const after = [[bound("#title", "Big news", 300, 500)]];
  const others = [[bound("auto-p2 #label", "the gym", 320, 510)]];
  expect(madeOver("p1", before, after, others)).toBe('"Big news" over "the gym"');
});

it("does not count words that were already over each other before the move", () => {
  const before = [[bound("#title", "Big news", 300, 500)]];
  const after = [[bound("#title", "Big news", 310, 500)]];
  const others = [[bound("auto-p2 #label", "the gym", 320, 510)]];
  expect(madeOver("p1", before, after, others)).toBeNull();
});

it("tells apart two effects whose words have the same selector", () => {
  const before = [[bound("#t", "first", 40, 40)]];
  const after = [[bound("#t", "first", 300, 500)]];
  const others = [[bound("auto-p2 #t", "second", 310, 505)]];
  expect(madeOver("p1", before, after, others)).toBe('"first" over "second"');
});

it("still finds a move over the effect's own words", () => {
  const before = [[bound("#a", "one", 40, 40), bound("#b", "two", 300, 500)]];
  const after = [[bound("#a", "one", 300, 500), bound("#b", "two", 300, 500)]];
  expect(madeOver("p1", before, after, [[]])).toBe('"one" over "two"');
});
