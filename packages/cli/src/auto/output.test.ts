import {
  existsSync,
  linkSync,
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
import { type Clip, wordsOf } from "./clip.js";
import { copyRealTree, folderIn, makeFile, writeProjectFile } from "./output.js";
import { Refused } from "./refused.js";
import { Work } from "./work.js";

// Files Auto writes in its work folder; a link planted at any of them came with the folder.
const WORK_NAMES = ["state.json", "plan-ask.json", "motion.json", "looked.json", "here.json"];

describe.skipIf(process.platform === "win32")("Auto never writes through a link", () => {
  let dir: string;
  let project: string;
  let outside: string;
  let work: string;
  const kept = () => readFileSync(join(outside, "kept.txt"), "utf8");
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
    "a link at %s is replaced by Auto's own file, its target untouched",
    async (name) => {
      symlinkSync(join(outside, "kept.txt"), join(work, name));
      const made = await Work.create(work, state());
      await made.write(name, "{}");
      expect(kept()).toBe("kept");
      expect(lstatSync(join(work, name)).isSymbolicLink()).toBe(false);
    },
  );

  it("a file sharing its data with one outside is replaced on write and refused for a log", async () => {
    linkSync(join(outside, "kept.txt"), join(work, "motion.json"));
    linkSync(join(outside, "kept.txt"), join(work, "notes.jsonl"));
    const made = await Work.create(work, state());
    expect(made.has("motion.json")).toBe(false);
    await made.write("motion.json", "{}");
    await expect(made.noted({ k: "note" })).rejects.toBeInstanceOf(Refused);
    expect(kept()).toBe("kept");
  });

  it("a dangling link at the kept transcript is replaced, nothing is made at its target", async () => {
    writeFileSync(join(project, "transcript.json"), '{"words":[{"text":"hi","start":0,"end":1}]}');
    symlinkSync(join(outside, "made.txt"), join(work, "transcript.json"));
    const clip = { path: join(project, "clip.mp4"), sound: true } as Clip;
    const words = await wordsOf(project, clip, join(work, "transcript.json"), async () => {});
    expect(words.map((w) => w.text)).toEqual(["hi"]);
    expect(existsSync(join(outside, "made.txt"))).toBe(false);
    expect(lstatSync(join(work, "transcript.json")).isSymbolicLink()).toBe(false);
  });

  it("a live link at the kept transcript is never read as it", async () => {
    writeFileSync(join(outside, "words.json"), '{"words":[{"text":"outside","start":0,"end":1}]}');
    writeFileSync(join(project, "transcript.json"), '{"words":[{"text":"own","start":0,"end":1}]}');
    symlinkSync(join(outside, "words.json"), join(work, "transcript.json"));
    const clip = { path: join(project, "clip.mp4"), sound: true } as Clip;
    const words = await wordsOf(project, clip, join(work, "transcript.json"), async () => {});
    expect(words.map((w) => w.text)).toEqual(["own"]);
  });

  it("a later step refuses a link at the folder's state before reading it", async () => {
    writeFileSync(join(outside, "state.json"), JSON.stringify(state()));
    symlinkSync(join(outside, "state.json"), join(work, "state.json"));
    await expect(Work.open(work)).rejects.toBeInstanceOf(Refused);
  });

  it("a later step refuses a work folder reached through a linked folder before reading its state", async () => {
    rmSync(join(project, ".hyperframes"), { recursive: true });
    mkdirSync(join(outside, "auto"));
    // Unreadable as state: a step that read it before checking the folder would fail on the read instead.
    writeFileSync(join(outside, "auto", "state.json"), "not state");
    symlinkSync(outside, join(project, ".hyperframes"));
    await expect(Work.open(work, undefined, project)).rejects.toThrow(/is a link/);
  });

  it("a work folder whose folder name starts with two dots is still checked as inside the project", async () => {
    mkdirSync(join(outside, "auto"));
    writeFileSync(join(outside, "auto", "state.json"), "not state");
    symlinkSync(outside, join(project, "..hidden"));
    await expect(Work.open(join(project, "..hidden", "auto"), undefined, project)).rejects.toThrow(
      /is a link/,
    );
  });

  it("a work folder outside the project that is itself a link is refused before its state is read", async () => {
    mkdirSync(join(outside, "auto"));
    writeFileSync(join(outside, "auto", "state.json"), "not state");
    symlinkSync(join(outside, "auto"), join(dir, "elsewhere"));
    await expect(Work.open(join(dir, "elsewhere"), undefined, project)).rejects.toThrow(
      /is a link/,
    );
    await expect(Work.create(join(dir, "elsewhere"), state())).rejects.toThrow(/is a link/);
  });

  it("the effect published into the project refuses a staged folder holding a link", async () => {
    const staged = join(work, "made", "p1");
    mkdirSync(staged, { recursive: true });
    writeFileSync(join(staged, "index.html"), "<p></p>");
    symlinkSync(join(outside, "kept.txt"), join(staged, "still.jpg"));
    const published = join(project, "effects", "p1");
    await expect(
      copyRealTree(staged, published, (src) => src === join(staged, "index.html")),
    ).rejects.toBeInstanceOf(Refused);
    expect(existsSync(join(published, "still.jpg"))).toBe(false);
  });

  it("a work folder that is itself a link out of the project is refused", async () => {
    rmSync(work, { recursive: true });
    symlinkSync(outside, work);
    await expect(Work.create(work, state())).rejects.toBeInstanceOf(Refused);
    expect(existsSync(join(outside, "state.json"))).toBe(false);
  });

  it("a folder Auto writes into or clears is refused when it is a link", () => {
    symlinkSync(outside, join(work, "made"));
    expect(() => folderIn(work, join(work, "made"))).toThrow(Refused);
  });

  it("an effect template holding a link is refused, so its copy holds only real files", async () => {
    const template = join(dir, "template");
    mkdirSync(join(template, "assets"), { recursive: true });
    writeFileSync(join(template, "index.html"), "<p></p>");
    symlinkSync(join(outside, "kept.txt"), join(template, "assets", "still.jpg"));
    await expect(copyRealTree(template, join(work, "made", "p1"))).rejects.toBeInstanceOf(Refused);
  });

  it("a made file (an ffmpeg output) replaces a link at its name", async () => {
    symlinkSync(join(outside, "kept.txt"), join(work, "clip.jpg"));
    await makeFile(join(work, "clip.jpg"), async (fresh) => writeFileSync(fresh, "jpeg"));
    expect(kept()).toBe("kept");
    expect(readFileSync(join(work, "clip.jpg"), "utf8")).toBe("jpeg");
  });

  it("a project file replaces a link at its name and is refused under a linked folder", async () => {
    mkdirSync(join(project, "compositions"));
    const page = join(project, "compositions", "auto-p1.html");
    symlinkSync(join(outside, "kept.txt"), page);
    await writeProjectFile(project, page, "<p>made</p>");
    expect(kept()).toBe("kept");
    expect(readFileSync(page, "utf8")).toBe("<p>made</p>");
    rmSync(join(project, "compositions"), { recursive: true });
    symlinkSync(outside, join(project, "compositions"));
    await expect(writeProjectFile(project, page, "<p>made</p>")).rejects.toBeInstanceOf(Refused);
    expect(existsSync(join(outside, "auto-p1.html"))).toBe(false);
  });

  it("a work folder of real files opens as before", async () => {
    const made = await Work.create(work, state());
    await made.write("plan-ask.json", "{}");
    await made.noted({ k: "note" });
    expect((await Work.open(work)).state.project).toBe(project);
  });
});
