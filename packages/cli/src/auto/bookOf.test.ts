import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Placed } from "./plan.js";
import { bookOf } from "./steps.js";
import { Work } from "./work.js";

let root = "";
let work: Work;
let p: Placed;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hf-book-"));
  const dir = join(root, "work");
  mkdirSync(dir);
  mkdirSync(join(root, "library", "looks"), { recursive: true });
  writeFileSync(join(root, "library", "looks", "note.jpg"), "look");
  work = new Work(dir, {
    project: root,
    library: join(root, "library"),
    clip: "clip.mp4",
    run_id: "run",
    library_version: null,
    library_serial: null,
  });
  p = { id: "p1", effect: { id: "note", folder: join(root, "library", "note") } } as Placed;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const imageRead = async (image: string) => {
  await work.write("book-p1.json", { text: "Facts.", image });
  return (await bookOf(work, p)).image;
};

it("keeps the pictures a run makes for an effect, and the effect's own look", async () => {
  const own = [work.file("p1.jpg"), work.file("p1-look.jpg"), join(root, "library/looks/note.jpg")];
  for (const picture of own) expect(await imageRead(picture)).toBe(picture);
});

it.each(["/elsewhere/p1.jpg", "//host/share/p1.jpg", "../p1.jpg"])(
  "a book written as %s still shows this work folder's own picture",
  async (picture) => expect(await imageRead(picture)).toBe(work.file("p1.jpg")),
);

it.each(["/elsewhere/other.jpg", "//host/share/other.jpg", "\\\\host\\share\\other.jpg"])(
  "a book that names %s has no picture",
  async (picture) => expect(await imageRead(picture)).toBeNull(),
);
