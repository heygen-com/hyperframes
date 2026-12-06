import { expect, it } from "vitest";
import { picturedOf, type Read, type Seen } from "./filmFrames.js";
import { frameFacts, wholeFacts } from "./lookFacts.js";
import type { Placed } from "./plan.js";

const line = (text: string, x: number, y: number, w = 300, h = 60) => ({
  text,
  x,
  y,
  w,
  h,
  size: h,
  colour: [255, 255, 255, 1] as [number, number, number, number],
});
const read = (lines: Read["lines"], captions: Read["captions"] = []): Read => ({
  lines,
  captions,
  pictures: [],
  width: 1920,
  height: 1080,
});
const stretch = { id: "p3", start: 10, end: 14 };
const times = [9.5, 10, 10.5, 11, 11.5, 12, 12.5, 13, 13.5, 14, 14.5];

it("pictures only the effect's first, middle and last moments when nothing is out of place", () => {
  const reads = times.map(() => read([line("SAVE TIME", 800, 200)]));
  expect([...picturedOf(stretch, times, reads, 3)].sort((a, b) => a - b)).toEqual([1, 5, 8]);
});

it("also pictures the first moment a line is past the frame or on the captions", () => {
  const caption = line("so we saved time", 700, 900, 500, 60);
  const reads = times.map((_, k) =>
    k === 3 ? read([line("SAVE TIME", 1800, 200)]) : read([line("SAVE TIME", 800, 200)]),
  );
  expect(picturedOf(stretch, times, reads, 3).has(3)).toBe(true);
  const onCaptions = times.map((_, k) =>
    k === 6 ? read([line("SAVE TIME", 750, 910)], [caption]) : read([], [caption]),
  );
  expect(picturedOf(stretch, times, onCaptions, 3).has(6)).toBe(true);
});

it("pictures nothing when a look is code's own", () => {
  expect(
    picturedOf(
      stretch,
      times,
      times.map(() => read([])),
      0,
    ).size,
  ).toBe(0);
});

it("says a moment read only from the page without a contrast or a black picture it never measured", () => {
  const p = { start: 10, end: 14, effect: { template: "" } } as unknown as Placed;
  const one: Seen = {
    at: 11,
    file: null,
    lines: [line("SAVE TIME", 800, 200)],
    captions: [],
    pictures: [],
    light: null,
    contrast: null,
    width: 1920,
    height: 1080,
  };
  const said = frameFacts(p, one, 2, null);
  expect(said).toContain("read from the page, not pictured");
  expect(said).not.toMatch(/contrast|BLACK/);
  expect(wholeFacts(p, [one], [], 0.5).join(" ")).not.toContain("black");
});
