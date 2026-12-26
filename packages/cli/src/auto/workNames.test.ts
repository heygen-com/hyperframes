import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { partsOfWork } from "./parts.js";
import { placeStep } from "./steps.js";
import { Work } from "./work.js";

const PAGE = "<html><body>theirs</body></html>";

let root = "";
let project = "";
let dir = "";
let other = "";
let work: Work;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "hf-auto-names-")));
  project = join(root, "project");
  dir = join(project, ".hyperframes", "auto");
  other = join(root, "other");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(project, ".hyperframes", "effects"));
  mkdirSync(other);
  writeFileSync(join(other, "index.html"), PAGE);
  work = new Work(dir, {
    project,
    library: join(project, ".hyperframes", "effects"),
    clip: "clip.mp4",
    run_id: "r",
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const OUT = [
  "../../../other/index.html",
  "/elsewhere/index.html",
  "..",
  "",
  "edit-p1/../../x.html",
];

describe("the work folder's own files", () => {
  it.each(OUT)("file, write and has refuse %j", async (name) => {
    expect(() => work.file(name)).toThrow(/not a file inside the work folder/);
    expect(() => work.has(name)).toThrow(/not a file inside the work folder/);
    await expect(work.write(name, "<html>mine</html>")).rejects.toThrow(
      /not a file inside the work folder/,
    );
    expect(readFileSync(join(other, "index.html"), "utf8")).toBe(PAGE);
  });

  it("takes names inside the folder", async () => {
    await work.write("edit-p12.html", "<html></html>");
    expect(work.has("edit-p12.html")).toBe(true);
    expect(work.file("clocks/loop-p12.txt")).toBe(join(dir, "clocks", "loop-p12.txt"));
  });
});

describe("row ids in parts.json", () => {
  const plant = (id: string) =>
    writeFileSync(
      join(dir, "parts.json"),
      JSON.stringify([[{ id, effect: "fx", start: 1, end: 2, said: "" }]]),
    );

  it("keeps the ids Auto writes", async () => {
    plant("p10");
    expect((await partsOfWork(work))[0]?.[0]?.id).toBe("p10");
  });

  it.each([
    "/../../../../other/index",
    "p1/../../../../other/index",
    "..",
    "p1\\..\\x",
    "C:p1",
    "q1",
  ])("refuses %j", async (id) => {
    plant(id);
    await expect(partsOfWork(work)).rejects.toThrow(/did not write/);
  });

  it.each([
    ["without --again", null],
    ["with --again", "/../../../../other/index"],
  ])("auto place %s refuses a row id that leads out, and writes nothing", async (_, again) => {
    const id = "/../../../../other/index";
    plant(id);
    const fit = join(root, "fit.json");
    writeFileSync(fit, JSON.stringify({ params: {}, edits: [] }));
    const before = readdirSync(dir).sort();
    await expect(placeStep(work, fit, again ? null : 1, false, again)).rejects.toThrow(
      /did not write/,
    );
    expect(readFileSync(join(other, "index.html"), "utf8")).toBe(PAGE);
    expect(readdirSync(other)).toEqual(["index.html"]);
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(existsSync(join(root, "edit-.html"))).toBe(false);
  });
});
