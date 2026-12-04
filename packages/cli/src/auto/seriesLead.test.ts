import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Placed } from "./plan.js";
import { askInSeries, inSeries, leadPage, seriesAsked, seriesNote } from "./seriesFit.js";
import type { Work } from "./work.js";

let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));

const placed = (id: string, start: number) =>
  ({ id, start, end: start + 1.5, series: "steps" }) as unknown as Placed;

const workIn = (dir: string) =>
  ({
    state: { project: dir },
    file: (name: string) => join(dir, name),
    json: async (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8")),
    write: async (name: string, value: unknown) =>
      writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value)),
  }) as unknown as Work;

it("reads item 1's finished page from the project, and none before it is placed", async () => {
  root = mkdtempSync(join(tmpdir(), "hf-series-"));
  const work = workIn(root);
  const all = [placed("p9", 9), placed("p2", 2)];
  const lead = inSeries(all, all[0]!)!.lead;
  expect(lead.id).toBe("p2");
  expect(await leadPage(work, lead)).toBeNull();
  mkdirSync(join(root, "compositions"));
  writeFileSync(join(root, "compositions", "auto-p2.html"), "<div>Step 01</div>");
  expect(await leadPage(work, lead)).toBe("<div>Step 01</div>");
});

it("asks a later item with the note on item 1's page, in its book and first part", async () => {
  root = mkdtempSync(join(tmpdir(), "hf-series-"));
  const work = workIn(root);
  writeFileSync(join(root, "book-p9.json"), JSON.stringify({ text: "Facts of p9." }));
  const ask = { parts: [{ text: "Fit this. Facts of p9. Answer." }, { image: "x.jpg" }] };
  writeFileSync(join(root, "fit-ask-2.json"), JSON.stringify(ask));
  const note = "Item 1's file:\n<div>Step 01</div>";

  const file = await seriesAsked(work, placed("p9", 9), join(root, "fit-ask-2.json"), note);

  const asked: { parts: { text?: string }[] } = JSON.parse(readFileSync(file, "utf8"));
  expect(asked.parts).toHaveLength(2);
  expect(asked.parts[0]?.text).toBe(`Fit this. Facts of p9.\n\n${note} Answer.`);
  const book: { text: string } = JSON.parse(readFileSync(join(root, "book-p9.json"), "utf8"));
  expect(book.text).toBe(`Facts of p9.\n\n${note}`);
});

it("asks a later item only once item 1 is finished, with item 1's finished page", async () => {
  root = mkdtempSync(join(tmpdir(), "hf-series-"));
  const work = workIn(root);
  const all = [placed("p2", 2), placed("p9", 9)];
  writeFileSync(join(root, "book-p9.json"), JSON.stringify({ text: "Facts of p9." }));
  writeFileSync(
    join(root, "fit-ask-2.json"),
    JSON.stringify({ parts: [{ text: "Facts of p9." }] }),
  );
  let finish = () => {};
  const finishedBy = new Map([["p2", new Promise<void>((done) => (finish = done))]]);

  let asked = "";
  const asking = askInSeries(work, all, all[1], join(root, "fit-ask-2.json"), finishedBy).then(
    (file) => (asked = file),
  );
  await new Promise((done) => setTimeout(done, 20));
  expect(asked).toBe("");
  mkdirSync(join(root, "compositions"));
  writeFileSync(join(root, "compositions", "auto-p2.html"), "<div>Step 01</div>");
  finish();
  await asking;

  const parts: { parts: { text?: string }[] } = JSON.parse(readFileSync(asked, "utf8"));
  expect(parts.parts[0]?.text).toContain("<div>Step 01</div>");
});

it("asks item 1 and an effect in no series at once, as they were", async () => {
  root = mkdtempSync(join(tmpdir(), "hf-series-"));
  const work = workIn(root);
  const all = [placed("p2", 2), placed("p9", 9)];
  const never = new Map([["p2", new Promise<void>(() => {})]]);
  expect(await askInSeries(work, all, all[0], "ask-1.json", never)).toBe("ask-1.json");
  expect(await askInSeries(work, all, undefined, "ask-3.json", never)).toBe("ask-3.json");
});

it("shows item 1's page up to 80,000 characters, and past that says it is too long", () => {
  const all = [placed("p2", 2), placed("p9", 9)];
  const place = inSeries(all, all[1]!)!;
  const page = (size: number) => `<div>${"x".repeat(size - 11)}</div>`;

  const shown = seriesNote(all[1]!, place, page(80_000));
  expect(shown).toContain(page(80_000));
  expect(shown).toContain("Item 1's file:");

  const left = seriesNote(all[1]!, place, page(80_001));
  expect(left).not.toContain("<div>");
  expect(left).toContain("too long to show here");
  expect(left).toContain("count this one as 2 of the series");
});
