import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frameFacts, runInto } from "./lookFacts.js";
import { lookOf } from "./fitBook.js";
import { picturesOf } from "./steps.js";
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

it("finds the effect's reference picture beside the library and sends it after the stills", () => {
  const library = mkdtempSync(join(tmpdir(), "library-"));
  mkdirSync(join(library, "looks"));
  writeFileSync(join(library, "looks", "fur-3d-title.jpg"), "");
  const of = (id: string) => ({ id, folder: join(library, id) }) as unknown as Effect;
  expect(lookOf(of("fur-3d-title"))).toBe(join(library, "looks", "fur-3d-title.jpg"));
  expect(lookOf(of("no-picture"))).toBeNull();
  expect(picturesOf({ text: "", image: "stills.jpg", look: "look.jpg" })).toEqual([
    "stills.jpg",
    "look.jpg",
  ]);
  expect(picturesOf({ text: "", image: null, look: "look.jpg" })).toEqual(["look.jpg"]);
});
