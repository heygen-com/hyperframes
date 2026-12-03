import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { captionsOff } from "./layout.js";
import { LAYOUT_FILE, outside } from "./layoutKept.js";
import type { Placed } from "./plan.js";
import { stayingOf } from "./steps.js";
import type { Work } from "./work.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-kept-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const workIn = (folder: string) =>
  ({
    has: (name: string) => name === LAYOUT_FILE,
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

it("gives the captions back the seconds of an effect with its own words once it is taken off", () => {
  writeFileSync(join(dir, LAYOUT_FILE), JSON.stringify({ quiet: [], styled: {} }));
  const wall = {
    ...placed("p4", 0.4, 6.4),
    effect: { id: "wall-behind", meta: {} },
  } as unknown as Placed;
  const all = [wall, placed("p154", 15.4, 17.9)];
  expect(captionsOff(workIn(dir), all)).toEqual([[0.4, 6.4]]);
  const here = { notes: { p154: [] }, left_out: { p4: "it does not fit the frame" } };
  expect(captionsOff(workIn(dir), stayingOf(all, here))).toEqual([]);
});

it("gives way to an effect with words of its own as soon as it is planned", () => {
  writeFileSync(join(dir, LAYOUT_FILE), JSON.stringify({ quiet: [], styled: {} }));
  const card = {
    ...placed("p140", 14, 18),
    effect: { id: "not-a-library-effect", meta: { text_slots: ["title"] } },
  } as unknown as Placed;
  const plain = {
    ...placed("p200", 20, 22),
    effect: { id: "not-a-library-effect", meta: { text_slots: [] } },
  } as unknown as Placed;
  expect(captionsOff(workIn(dir), [card, plain])).toEqual([[14, 18]]);
});
