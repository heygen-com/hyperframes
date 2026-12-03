import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Effect } from "./library.js";
import { librarySheets, PICKED, pickAsk, pickedOf, pickedSheets } from "./pick.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-pick-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const effect = (id: string, what = `${id} for a list`): Effect =>
  ({ id, name: id.toUpperCase(), meta: { what } }) as unknown as Effect;
const every = Array.from({ length: 60 }, (_, k) => effect(`e${k}`));

it("asks for the ids alone, from the words and each effect's name and use, with no pictures", () => {
  const ask = pickAsk(
    [{ text: "Hello", start: 0, end: 0.5 }],
    [effect("glass-chart", "Shows a number")],
  );
  expect(ask.job).toBe("fit");
  expect(ask.parts).toHaveLength(1);
  const text = ask.parts[0]?.text ?? "";
  expect(text).toContain(`JSON list of ${PICKED} effect ids`);
  expect(text).toContain("[0]Hello");
  expect(text).toContain("- glass-chart: GLASS-CHART. Shows a number");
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
