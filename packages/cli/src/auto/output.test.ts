import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insideOrRefuse, writeProjectFile } from "./output.js";
import { Refused } from "./refused.js";
import { Work } from "./work.js";

// What Auto writes in its work folder: a link planted at any of these names came with the folder.
const WORK_NAMES = [
  "transcript.json",
  "state.json",
  "clip.jpg",
  "clip.1.jpg",
  "plan-1.jpg",
  "small.mp4",
  "notes.jsonl",
  "asks.jsonl",
  "motion.json",
  "cut-out-p1",
];

describe.skipIf(process.platform === "win32")("Auto never writes through a link", () => {
  let dir: string;
  let project: string;
  let outside: string;
  let work: string;
  const state = () => ({ project, library: join(dir, "library"), clip: "clip.mp4", run_id: "r" });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-auto-links-"));
    project = join(dir, "project");
    outside = join(dir, "outside");
    work = join(project, ".hyperframes", "auto");
    for (const folder of [work, outside, join(dir, "library")])
      mkdirSync(folder, { recursive: true });
    writeFileSync(join(outside, "kept.txt"), "kept");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each(WORK_NAMES)(
    "a link at %s in the work folder is refused, its target untouched",
    async (name) => {
      symlinkSync(
        name.startsWith("cut-out") ? outside : join(outside, "kept.txt"),
        join(work, name),
      );
      await expect(Work.create(work, state())).rejects.toBeInstanceOf(Refused);
      expect(readFileSync(join(outside, "kept.txt"), "utf8")).toBe("kept");
      expect(existsSync(join(outside, "state.json"))).toBe(false);
    },
  );

  it("a dangling link at the kept transcript is refused before anything is copied through it", async () => {
    writeFileSync(join(project, "transcript.json"), '{"words":[]}');
    symlinkSync(join(outside, "made.txt"), join(work, "transcript.json"));
    await expect(Work.create(work, state())).rejects.toThrow(/transcript\.json is a link/);
    expect(existsSync(join(outside, "made.txt"))).toBe(false);
  });

  it("a work folder that is itself a link out of the project is refused", async () => {
    rmSync(work, { recursive: true });
    symlinkSync(outside, work);
    await expect(Work.create(work, state())).rejects.toBeInstanceOf(Refused);
    expect(existsSync(join(outside, "state.json"))).toBe(false);
  });

  it("a later step refuses a link before reading the folder's state", async () => {
    writeFileSync(join(outside, "state.json"), JSON.stringify(state()));
    symlinkSync(join(outside, "state.json"), join(work, "state.json"));
    await expect(Work.open(work)).rejects.toThrow(/state\.json is a link/);
  });

  it("a work folder of real files opens as before", async () => {
    const made = await Work.create(work, state());
    await made.write("plan-ask.json", "{}");
    expect((await Work.open(work)).state.project).toBe(project);
  });

  it("a project file is written over a link at its name, never through it", async () => {
    mkdirSync(join(project, "compositions"));
    const page = join(project, "compositions", "auto-p1.html");
    symlinkSync(join(outside, "kept.txt"), page);
    await writeProjectFile(project, page, "<p>made</p>");
    expect(readFileSync(join(outside, "kept.txt"), "utf8")).toBe("kept");
    expect(lstatSync(page).isSymbolicLink()).toBe(false);
    expect(readFileSync(page, "utf8")).toBe("<p>made</p>");
  });

  it("a project folder that is a link out of the project is refused, for a file or a folder", async () => {
    symlinkSync(outside, join(project, "compositions"));
    await expect(
      writeProjectFile(project, join(project, "compositions", "auto-p1.html"), "<p>made</p>"),
    ).rejects.toBeInstanceOf(Refused);
    expect(existsSync(join(outside, "auto-p1.html"))).toBe(false);
    expect(() => insideOrRefuse(project, join(project, "compositions", "p1"))).toThrow(Refused);
  });
});
