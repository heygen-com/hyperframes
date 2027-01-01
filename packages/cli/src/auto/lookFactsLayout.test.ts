import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frameFacts, runInto, wholeFacts } from "./lookFacts.js";
import { lookOf, picturesSaid } from "./fitBook.js";
import type { Effect } from "./library.js";
import type { Placed } from "./plan.js";
import type { Seen } from "./filmFrames.js";

const line = (text: string, x: number, y: number, w: number, h: number) => ({
  text,
  x,
  y,
  w,
  h,
  size: h,
  colour: [255, 255, 255, 1] as [number, number, number, number],
});

it("says which words of the effect run into each other, not letters drawn one by one", () => {
  const lines = [
    line("Call", 100, 100, 200, 60),
    line("Redo", 180, 110, 200, 60),
    line("Done", 900, 100, 200, 60),
  ];
  expect(runInto(lines)).toEqual(['"Call" and "Redo" run into each other']);
  expect(runInto([line("P", 0, 0, 80, 100), line("A", 40, 0, 80, 100)])).toEqual([]);
});

it("says each line's type as a share of the frame's height", () => {
  const p = { start: 46.5, end: 49 } as unknown as Placed;
  const one = {
    at: 47,
    file: "f.jpg",
    lines: [line("PATREON", 700, 30, 520, 65)],
    captions: [],
    pictures: [],
    light: 120,
    contrast: [7],
    width: 1920,
    height: 1080,
  } as unknown as Seen;
  expect(frameFacts(p, one, 0, null)).toContain("65 px type (6% of the frame's height)");
});

it.each([
  ["Japanese", "新しい機能を今日から全員が無料で使えます"],
  ["Chinese", "这个新功能从今天开始对所有人免费开放使用"],
  ["English", "Everyone can use this new feature free from today"],
])("says a %s line leaves before it can be read", (_, text) => {
  const p = { start: 0, end: 2, effect: { template: "" } } as unknown as Placed;
  const shownFor = (frames: number) =>
    Array.from({ length: frames }, (_, k) => ({
      at: k * 0.5,
      lines: [line(text, 0, 0, 900, 60)],
      pictures: [],
      light: 120,
    })) as unknown as Seen[];
  expect(wholeFacts(p, shownFor(4), [], 0.5)).toEqual([
    expect.stringContaining("is on screen about 2 s; reading it takes about"),
  ]);
  expect(wholeFacts({ ...p, end: 6 }, shownFor(12), [], 0.5)).toEqual([]);
});

it("finds the effect's reference picture beside the library and says it is right of the stills", () => {
  const library = mkdtempSync(join(tmpdir(), "library-"));
  mkdirSync(join(library, "looks"));
  writeFileSync(join(library, "looks", "fur-3d-title.jpg"), "");
  const of = (id: string) => ({ id, folder: join(library, id) }) as unknown as Effect;
  expect(lookOf(of("fur-3d-title"))).toBe(join(library, "looks", "fur-3d-title.jpg"));
  expect(lookOf(of("no-picture"))).toBeNull();
  expect(picturesSaid(["46.6", "47.8"], 46.5, true)).toMatch(
    /^The picture is 2 stills of these seconds, left to right, at 0\.1, 1\.3 s from the effect's start, and last, on their right, this effect in its own reference film/,
  );
  expect(picturesSaid(null, 46.5, true)).toMatch(
    /^The picture is this effect in its own reference film/,
  );
  expect(picturesSaid(["46.6"], 46.5, false)).toBe(
    "The picture is 1 stills of these seconds, left to right, at 0.1 s from the effect's start.",
  );
  expect(picturesSaid(null, 46.5, false)).toBeNull();
});
