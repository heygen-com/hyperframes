import { expect, it } from "vitest";
import { cutoutHolding, gapsOf } from "./gapFill.js";
import { keyWordIn } from "./planFill.js";

it("finds the stretches over ten seconds with no effect, the opening and the end included", () => {
  const rows = [
    { start: 15.4, end: 17.9 },
    { start: 18.8, end: 21.3 },
    { start: 35.8, end: 38.8 },
  ];
  expect(gapsOf(rows, 45)).toEqual([
    [0, 15.4],
    [21.3, 35.8],
  ]);
  expect(gapsOf([{ start: 0, end: 50 }], 60)).toEqual([]);
  expect(gapsOf([], 9)).toEqual([]);
});

it("lands on the stretch's first key word, else its longest word, and not on its last second", () => {
  const words = ["Okay,", "real", "talk.", "I", "posted", "everything", "daily"].map((text, k) => ({
    text,
    start: k,
    end: k + 0.5,
  }));
  expect(keyWordIn(words, [[4, 4]], 0, 7)?.text).toBe("posted");
  expect(keyWordIn(words, [], 0, 7)?.text).toBe("everything");
  expect(keyWordIn(words, [[6, 6]], 0, 6.5)?.text).toBe("everything");
  expect(keyWordIn(words, [], 20, 30)).toBeNull();
});

it("finds a cut-out already made that holds the seconds", () => {
  const names = ["cut-0.4-6.4.mp4", "cutout-15.4-17.933.webm", "cutout-0.4-6.4.webm"];
  expect(cutoutHolding(names, 1, 3.2)).toEqual({ file: "cutout-0.4-6.4.webm", start: 0.4 });
  expect(cutoutHolding(names, 5, 7)).toBeNull();
});
