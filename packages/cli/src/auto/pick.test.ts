import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Json, JsonObject } from "./json.js";
import type { Effect } from "./library.js";
import {
  librarySheets,
  momentsOf,
  momentsText,
  PICKED,
  pickAsk,
  pickedOf,
  pickedSheets,
} from "./pick.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-pick-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const effect = (id: string, what = `${id} for a list`): Effect =>
  ({ id, name: id.toUpperCase(), meta: { what } }) as unknown as Effect;
const every = Array.from({ length: 60 }, (_, k) => effect(`e${k}`));

it("asks for moments and series from the words and each effect's name, look and roles, with no pictures", () => {
  const chart = {
    ...effect("glass-chart", "Shows a number"),
    meta: { what: "Shows a number", role: ["stat"] },
  } as unknown as Effect;
  const ask = pickAsk([{ text: "Hello", start: 0, end: 0.5 }], [chart]);
  expect(ask.job).toBe("fit");
  expect(ask.parts).toHaveLength(1);
  const text = ask.parts[0]?.text ?? "";
  expect(text).toContain(`At most ${PICKED} effects in all`);
  expect(text).toContain('"series": "<name>"');
  expect(text).toContain("[0]Hello");
  expect(text).toContain("- glass-chart: GLASS-CHART. Shows a number For: stat.");
});

it("shows the library in a new order each time it is asked", () => {
  const order = (random: () => number) =>
    (pickAsk([], every, random).parts[0]?.text ?? "").match(/^- (e\d+):/gm);
  let n = 0;
  const first = order(() => 0.99);
  const second = order(() => (n = (n * 7 + 3) % 11) / 11);
  expect(first).toHaveLength(every.length);
  expect(second).not.toEqual(first);
});

it("takes the ids of the moments the pick found, in order, a series' seconds kept together", () => {
  // Typed one by one: in one array literal, those without a series get `series?: undefined`.
  const steps: JsonObject = {
    series: "steps",
    at: ["15.4-18.3", "18.8-22.7"],
    says: "step one, two",
    ids: ["e3", "nope"],
  };
  const talk: JsonObject = { at: "0.4-2.5", says: "real talk", ids: ["e1", "e3"] };
  const none: JsonObject = { at: "5-6", says: "nothing fits", ids: ["gone"] };
  const given: Json[] = [steps, talk, none];
  expect(momentsOf(given, every)).toEqual([
    { series: "steps", at: "15.4-18.3, 18.8-22.7", says: "step one, two", ids: ["e3"] },
    { at: "0.4-2.5", says: "real talk", ids: ["e1", "e3"] },
  ]);
  const many = Array.from(
    { length: 4 },
    (_, k): JsonObject => ({
      at: `${k}-${k + 1}`,
      says: "",
      ids: every.slice(k * 3, k * 3 + 3).map((e) => e.id),
    }),
  );
  expect(pickedOf(many, every)).toEqual(every.slice(0, 12).map((e) => e.id));
  expect(momentsText(momentsOf(given, every))).toContain(
    '- series "steps" at 15.4-18.3, 18.8-22.7 "step one, two": e3',
  );
  expect(momentsText([])).toBe("");
});

it("takes the named ids the library has, and gives the whole library back for an answer too thin or not a list", () => {
  const named = [...every.slice(0, 45).map((e) => e.id), "nope", "e1", 7];
  expect(pickedOf(named, every)).toEqual(every.slice(0, PICKED).map((e) => e.id));
  expect(
    pickedOf(
      every.slice(0, 9).map((e) => e.id),
      every,
    ),
  ).toBeNull();
  expect(pickedOf({ ids: ["e1"] }, every)).toBeNull();
});

it("makes sheets of the picked effects that have a picture, in the list's order, and none when there is no picture", async () => {
  const library = join(dir, "library");
  mkdirSync(join(library, "looks"), { recursive: true });
  const made: { files: string[]; file: string; columns: number }[] = [];
  const tile = async (files: string[], file: string, columns: number) => {
    made.push({ files, file, columns });
  };
  expect(await pickedSheets(library, every.slice(0, 3), dir, tile)).toBeNull();
  const shown = every.slice(0, 26);
  for (const e of shown.filter((_, k) => k !== 1))
    writeFileSync(join(library, "looks", `${e.id}.jpg`), "");
  writeFileSync(join(library, "looks", "looks-1.jpg"), "");
  const sheets = await pickedSheets(library, shown, dir, tile);
  expect(sheets).toEqual([join(dir, "looks-picked-1.jpg"), join(dir, "looks-picked-2.jpg")]);
  expect(made.map((one) => [one.files.length, one.columns])).toEqual([
    [20, 5],
    [5, 5],
  ]);
  expect(made[0]?.files.slice(0, 2)).toEqual([
    join(library, "looks", "e0.jpg"),
    join(library, "looks", "e2.jpg"),
  ]);
  expect(librarySheets(library)).toEqual([join(library, "looks", "looks-1.jpg")]);
});
