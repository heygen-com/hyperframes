import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CAPTIONS_SHOWN } from "./captionsShown.js";
import { captionsOff } from "./layout.js";
import { LAYOUT_FILE, outside } from "./layoutKept.js";
import type { Placed } from "./plan.js";
import { onScreen } from "./steps.js";
import type { Work } from "./work.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-kept-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const workIn = (folder: string) =>
  ({
    has: (name: string) => existsSync(join(folder, name)),
    file: (name: string) => join(folder, name),
  }) as unknown as Work;

const placed = (id: string, start: number, end: number) =>
  ({ id, start, end, effect: { id: "not-a-library-effect", meta: {} } }) as unknown as Placed;

it("keeps the captions off the seconds of an effect the layout quieted, and only those", () => {
  writeFileSync(join(dir, LAYOUT_FILE), JSON.stringify({ quiet: ["p1"], styled: {} }));
  const all = [placed("p1", 2, 4), placed("p10", 6, 8)];
  expect(captionsOff(workIn(dir), all)).toEqual([[2, 4]]);
  const said = [
    { start: 1, end: 1.9, text: "before" },
    { start: 3, end: 3.5, text: "under p1" },
    { start: 3.9, end: 4.4, text: "across its end" },
    { start: 6.5, end: 7, text: "under p10" },
  ];
  expect(outside(said, captionsOff(workIn(dir), all)).map((w) => w.text)).toEqual([
    "before",
    "under p10",
  ]);
});

it("gives back the seconds of an effect showing the words said that is not on screen", () => {
  writeFileSync(join(dir, LAYOUT_FILE), JSON.stringify({ quiet: [], styled: {} }));
  const all = [placed("p4", 0.4, 6.4), placed("p154", 15.4, 17.9)];
  expect(captionsOff(workIn(dir), all, ["p4"])).toEqual([[0.4, 6.4]]);
  const shown = [{ p: all[1]!, live: true, notes: [] }];
  expect(captionsOff(workIn(dir), onScreen(shown), ["p4"])).toEqual([]);
});

it("gives way to an effect showing the words said, narrowed to the seconds the film shows them", () => {
  writeFileSync(join(dir, LAYOUT_FILE), JSON.stringify({ quiet: [], styled: {} }));
  const card = placed("p140", 14, 18);
  const plain = placed("p200", 20, 22);
  // Words of its own are not enough: it must be found showing the words said.
  expect(captionsOff(workIn(dir), [card, plain])).toEqual([]);
  expect(captionsOff(workIn(dir), [card, plain], ["p140"])).toEqual([[14, 18]]);
  // Measured on the film: the seconds its frames show the words; null when they never show.
  writeFileSync(join(dir, CAPTIONS_SHOWN), JSON.stringify({ p140: [15, 17.5], p200: null }));
  expect(captionsOff(workIn(dir), [card, plain], ["p140", "p200"])).toEqual([[15, 17.5]]);
  // Not measured: the whole effect.
  writeFileSync(join(dir, CAPTIONS_SHOWN), JSON.stringify({ p140: [15, 17.5] }));
  expect(captionsOff(workIn(dir), [card, plain], ["p140", "p200"])).toEqual([
    [15, 17.5],
    [20, 22],
  ]);
});

it("leaves the captions to an effect's own loop once it chose them", () => {
  const card = placed("p140", 14, 18);
  writeFileSync(join(dir, LAYOUT_FILE), JSON.stringify({ quiet: [], styled: {}, chosen: {} }));
  expect(captionsOff(workIn(dir), [card], ["p140"])).toEqual([[14, 18]]);
  writeFileSync(
    join(dir, LAYOUT_FILE),
    JSON.stringify({ quiet: [], styled: {}, chosen: { p140: "stay" } }),
  );
  expect(captionsOff(workIn(dir), [card], ["p140"])).toEqual([]);
});
