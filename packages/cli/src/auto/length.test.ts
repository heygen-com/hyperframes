import { describe, expect, it } from "vitest";
import { compose } from "./compose.js";
import { lastsWithin, onGrid } from "./grid.js";
import type { Effect } from "./library.js";
import { mended } from "./plan.js";
import { placements } from "./placements.js";
import { Refused } from "./refused.js";
import type { Work } from "./work.js";

const fixed = (id: string, seconds: number): Effect => ({
  id,
  name: id,
  folder: "",
  meta: {},
  skill: "",
  template: "",
  slots: [],
  needs: [],
  min: seconds,
  usual: seconds,
  max: seconds,
});
const stickers = fixed("tilted-word-stickers", 4.134);
const question = fixed("tilted-question", 2.734);

const workOf = (seconds: number) =>
  ({
    clip: async () => ({ path: "c.mp4", seconds, width: 1920, height: 1080 }),
    words: async () => [],
    effects: async () =>
      new Map([
        [stickers.id, stickers],
        [question.id, question],
      ]),
    shots: async () => [],
    styles: async () => [],
    preset: null,
  }) as unknown as Work;

const spans = async (rows: { effect: string; start: number; end: number }[], seconds = 83) =>
  (await placements({ placements: rows }, workOf(seconds))).made.map((p) => [p.start, p.end]);

describe("an effect of one fixed length, on the 30 fps grid", () => {
  it("takes a length the grid can only make a frame's rounding apart", async () => {
    expect(
      await spans([
        { effect: question.id, start: 0.1, end: 2.834 },
        { effect: stickers.id, start: 18.6, end: 22.734 },
      ]),
    ).toEqual([
      [0.1, 2.833],
      [18.6, 22.733],
    ]);
    expect(lastsWithin(4.133, 4.134, 4.134)).toBe(true);
    expect(lastsWithin(4.1, 4.134, 4.134)).toBe(false);
    expect(lastsWithin(4.167, 4.134, 4.134)).toBe(false);
  });

  it("holds a span that is only the wrong length to the effect's, and refuses one that cannot be", async () => {
    expect(await spans([{ effect: stickers.id, start: 10, end: 16 }])).toEqual([[10, 14.133]]);
    expect(await spans([{ effect: stickers.id, start: 17, end: 19.5 }], 20)).toEqual([
      [15.367, 19.5],
    ]);
    const thrown = await spans([{ effect: stickers.id, start: 0, end: 2 }], 3).catch(
      (err: unknown) => err,
    );
    expect(thrown).toBeInstanceOf(Refused);
    expect(String((thrown as Error).message)).toContain("runs on 4.134 to 4.134 s");
  });

  it("mends a plan onto the grid at the effect's length in frames", () => {
    const { given } = mended(
      { placements: [{ effect: stickers.id, start: 18.61, end: 21 }] },
      {
        allowed: new Map([[stickers.id, stickers]]),
        words: [],
        seconds: 83,
        most: 10,
        again: 60,
        fingers: () => false,
        shots: [],
      },
    );
    const [row] = given.placements as { start: number; end: number }[];
    expect(row!.start).toBe(onGrid(row!.start));
    expect(row!.end).toBe(onGrid(row!.end));
    expect(lastsWithin(row!.end - row!.start, 4.134, 4.134)).toBe(true);
  });

  it("composes a span a frame's rounding off the effect's length, and not one a frame short", () => {
    const fixedRun = { ...stickers, meta: { duration_s: { min: 4.134, max: 4.134 } } };
    const clip = (seconds: number) => ({
      path: "c.mp4",
      seconds,
      width: 1920,
      height: 1080,
      sourceIn: 0,
    });
    expect(() => compose(fixedRun, clip(4.133))).toThrow("has no composition root");
    expect(() => compose(fixedRun, clip(4.1))).toThrow("runs on 4.134 to 4.134 s");
  });
});
