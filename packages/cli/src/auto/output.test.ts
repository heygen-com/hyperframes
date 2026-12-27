import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pathArg } from "../utils/shellArg.js";
import { AskError, type Asker, asked } from "./ask.js";
import { findFFmpeg } from "../browser/ffmpeg.js";
import { type Clip, cutPart, keepFramesIn, readOnce, span, wordsOf } from "./clip.js";
import { hasCutout } from "./layout.js";
import { pool } from "./library.js";
import { Mailbox } from "./mailbox.js";
import {
  copyOwn,
  copyRealTree,
  folderIn,
  makeFile,
  workFolder,
  writeOver,
  writeProjectFile,
} from "./output.js";
import type { Placed } from "./plan.js";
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
    process.env.TMPDIR = dir;
    process.env.HOME = join(dir, "home");
    delete process.env.HYPERFRAMES_CACHE_DIR;
    mkdirSync(join(dir, "home"), { mode: 0o700 });
    project = join(dir, "project");
    outside = join(dir, "outside");
    work = join(project, ".hyperframes", "auto");
    for (const folder of [work, outside, join(dir, "library")])
      mkdirSync(folder, { recursive: true });
    writeFileSync(join(outside, "kept.txt"), "kept");
  });
  const env = {
    TMPDIR: process.env.TMPDIR,
    HOME: process.env.HOME,
    HYPERFRAMES_CACHE_DIR: process.env.HYPERFRAMES_CACHE_DIR,
  };
  afterEach(() => {
    for (const [name, value] of Object.entries(env))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(dir, { recursive: true, force: true });
  });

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

  it("a call that failed is not logged into a file sharing its data with one outside", async () => {
    linkSync(join(outside, "kept.txt"), join(work, "asks.jsonl"));
    const asker: Asker = {
      ask: async () => {
        throw new AskError("service_error", "down");
      },
    };
    await expect(
      asked(asker, "r", work, "plan", { job: "plan", parts: [] }, async (given) => given),
    ).rejects.toBeInstanceOf(Refused);
    expect(kept()).toBe("kept");
  });

  it("a plan read back for its check refuses a link at its name", async () => {
    writeFileSync(join(outside, "plan.json"), "{}");
    const made = await Work.create(work, state());
    symlinkSync(join(outside, "plan.json"), join(work, "auto-plan-1.json"));
    await expect(made.checked("auto-plan-1.json", async () => [])).rejects.toBeInstanceOf(Refused);
  });

  it("a dangling link at the kept transcript is replaced, nothing is made at its target", async () => {
    symlinkSync(join(outside, "made.txt"), join(work, "transcript.json"));
    const clip = { path: join(project, "clip.mp4"), sound: true } as Clip;
    const words = await wordsOf(clip, join(work, "transcript.json"), async (_, into) =>
      writeFileSync(join(into, "transcript.json"), '{"words":[{"text":"hi","start":0,"end":1}]}'),
    );
    expect(words.map((w) => w.text)).toEqual(["hi"]);
    expect(existsSync(join(outside, "made.txt"))).toBe(false);
    expect(lstatSync(join(work, "transcript.json")).isSymbolicLink()).toBe(false);
  });

  it("the clip is transcribed into a fresh folder, never through a link at transcribed/", async () => {
    symlinkSync(outside, join(work, "transcribed"));
    const clip = { path: join(project, "clip.mp4"), sound: true } as Clip;
    const said = '{"words":[{"text":"said","start":0,"end":1}]}';
    const words = await wordsOf(clip, join(work, "transcript.json"), async (_, into) =>
      writeFileSync(join(into, "transcript.json"), said),
    );
    expect(words.map((w) => w.text)).toEqual(["said"]);
    expect(existsSync(join(outside, "transcript.json"))).toBe(false);
  });

  it("a transcribed/ folder of the person's own is left as it was", async () => {
    mkdirSync(join(work, "transcribed"));
    writeFileSync(join(work, "transcribed", "mine.txt"), "mine");
    const clip = { path: join(project, "clip.mp4"), sound: true } as Clip;
    const said = '{"words":[{"text":"said","start":0,"end":1}]}';
    const words = await wordsOf(clip, join(work, "transcript.json"), async (_, into) =>
      writeFileSync(join(into, "transcript.json"), said),
    );
    expect(words.map((w) => w.text)).toEqual(["said"]);
    expect(readFileSync(join(work, "transcribed", "mine.txt"), "utf8")).toBe("mine");
    expect(readdirSync(work).filter((f) => f.startsWith(".hf"))).toEqual([]);
  });

  it("a live link at the kept transcript is never read as it", async () => {
    writeFileSync(join(outside, "words.json"), '{"words":[{"text":"outside","start":0,"end":1}]}');
    symlinkSync(join(outside, "words.json"), join(work, "transcript.json"));
    const clip = { path: join(project, "clip.mp4"), sound: true } as Clip;
    const words = await wordsOf(clip, join(work, "transcript.json"), async (_, into) =>
      writeFileSync(join(into, "transcript.json"), '{"words":[{"text":"own","start":0,"end":1}]}'),
    );
    expect(words.map((w) => w.text)).toEqual(["own"]);
  });

  it("a later step refuses a link at the folder's state before reading it", async () => {
    writeFileSync(join(outside, "state.json"), JSON.stringify(state()));
    symlinkSync(join(outside, "state.json"), join(work, "state.json"));
    await expect(Work.open(work)).rejects.toBeInstanceOf(Refused);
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

  // One rule for every folder: the work folder is below the project root, with no link between them.
  /** A link at `linkAt` to the outside folder, with unreadable state at `below` in it; the work folder through it. */
  const linked = (linkAt: string, below: string): string => {
    mkdirSync(join(outside, below), { recursive: true });
    writeFileSync(join(outside, below, "state.json"), "not state");
    symlinkSync(join(outside, below === "" ? "" : below.split("/")[0]!), linkAt);
    return join(linkAt, below.split("/").slice(1).join("/"));
  };
  const folderOf = (at: string, mode: number): string => (mkdirSync(at), chmodSync(at, mode), at);
  const REFUSED: [string, () => string][] = [
    ["the work folder itself", () => (rmSync(work, { recursive: true }), linked(work, "auto"))],
    [
      "its parent",
      () => (
        rmSync(join(project, ".hyperframes"), { recursive: true }),
        linked(join(project, ".hyperframes"), "h/auto")
      ),
    ],
    ["its grandparent", () => linked(join(project, "deep"), "d/x/auto")],
    ["a folder named ..hidden", () => linked(join(project, "..hidden"), "h/auto")],
  ];

  it.each(REFUSED)("a link at %s: resume refuses before reading the state", async (_, plant) => {
    await expect(Work.open(plant(), undefined, project)).rejects.toThrow(/is a link/);
  });

  it.each(REFUSED)(
    "a link at %s: create refuses and writes nothing through it",
    async (_, plant) => {
      await expect(Work.create(plant(), state())).rejects.toThrow(/is a link/);
      const states = readdirSync(outside, { recursive: true }).filter((f) =>
        String(f).endsWith("state.json"),
      );
      for (const f of states)
        expect(readFileSync(join(outside, String(f)), "utf8")).toBe("not state");
    },
  );

  const ACCEPTED: [string, () => [string, string]][] = [
    ["a real folder in the project", () => [work, project]],
    [
      "a project under a link above its root",
      () => {
        mkdirSync(join(dir, "realup", "p", ".hyperframes", "auto"), { recursive: true });
        symlinkSync(join(dir, "realup"), join(dir, "linkup"));
        const linkedProject = join(dir, "linkup", "p");
        return [join(linkedProject, ".hyperframes", "auto"), linkedProject];
      },
    ],
  ];

  it.each(ACCEPTED)("%s is used for create and resume", async (_, place) => {
    const [folder, root] = place();
    await Work.create(folder, { ...state(), project: root });
    expect((await Work.open(folder, undefined, root, state().library)).state.project).toBe(root);
  });

  // Outside the project no folder holds a work folder, however private, on any system.
  const OUTSIDE: [string, () => string][] = [
    ["a folder under /tmp", () => join("/tmp", `${basename(dir)}-shared`, "auto")],
    ["a private folder of the person's", () => join(folderOf(join(dir, "mine"), 0o700), "auto")],
    [
      "the person's own private temp folder",
      () => join((process.env.TMPDIR = folderOf(join(dir, "t"), 0o700)), "auto"),
    ],
    ["Auto's cache folder in the home folder", () => join(dir, "home", ".hyperframes", "auto")],
  ];

  it.each(OUTSIDE)(
    "%s: create and resume refuse it, naming the project's, making nothing",
    async (_, place) => {
      const folder = place();
      const inProject = join(project, ".hyperframes", "auto");
      await expect(Work.create(folder, state())).rejects.toThrow(
        `Leave out --out, or use --out ${pathArg(inProject)}.`,
      );
      await expect(Work.open(folder, undefined, project)).rejects.toThrow(/is outside the project/);
      expect(existsSync(folder)).toBe(false);
    },
  );

  it.each(["linux", "darwin", "win32"])(
    "on %s, a work folder outside the project is refused and the project's own still works",
    async (platform) => {
      const real = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: platform });
      try {
        expect(() => workFolder(project, join(dir, "elsewhere", "auto"))).toThrow(Refused);
        expect((await Work.create(work, state())).dir).toBe(work);
      } finally {
        Object.defineProperty(process, "platform", real);
      }
    },
  );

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

  it("an effect template holding a pipe is refused, and nothing is copied from it", async () => {
    const template = join(dir, "template");
    mkdirSync(template, { recursive: true });
    writeFileSync(join(template, "index.html"), "<p></p>");
    execFileSync("mkfifo", [join(template, "feed.jpg")]);
    const made = join(work, "made", "p1");
    await expect(copyRealTree(template, made)).rejects.toBeInstanceOf(Refused);
    expect(existsSync(join(made, "feed.jpg"))).toBe(false);
  });

  describe("the library offers only effects made of real files", () => {
    const library = () => join(dir, "library");
    const effect = (name: string): string => {
      const folder = join(library(), name);
      mkdirSync(join(folder, "template", "assets"), { recursive: true });
      writeFileSync(join(folder, "effect.json"), "{}");
      writeFileSync(join(folder, "SKILL.md"), "# effect");
      writeFileSync(
        join(folder, "template", "index.html"),
        '<video data-footage-slot="main"></video>',
      );
      return folder;
    };
    const offered = () => pool(library(), { width: 1080, height: 1920 }, true).map((e) => e.id);

    it("an effect of real files is offered", () => {
      effect("real");
      expect(offered()).toEqual(["real"]);
    });

    it.each([
      ["a linked assets folder", "template/assets"],
      ["a link below assets", "template/assets/still.jpg"],
      ["a linked template page", "template/index.html"],
      ["a linked handbook", "SKILL.md"],
    ])("an effect holding %s is not offered, and its target is untouched", (_, at) => {
      effect("real");
      const folder = effect("linked");
      rmSync(join(folder, at), { recursive: true, force: true });
      symlinkSync(join(outside, at.endsWith("assets") ? "" : "kept.txt"), join(folder, at));
      expect(offered()).toEqual(["real"]);
      expect(kept()).toBe("kept");
    });

    it("an effect holding a pipe is not offered", () => {
      effect("real");
      execFileSync("mkfifo", [join(effect("piped"), "template", "assets", "still.jpg")]);
      expect(offered()).toEqual(["real"]);
    });
  });

  it("a made file (an ffmpeg output) replaces a link at its name", async () => {
    symlinkSync(join(outside, "kept.txt"), join(work, "clip.jpg"));
    await makeFile(join(work, "clip.jpg"), async (fresh) => writeFileSync(fresh, "jpeg"));
    expect(kept()).toBe("kept");
    expect(readFileSync(join(work, "clip.jpg"), "utf8")).toBe("jpeg");
  });

  it.each([
    ["a link", (to: string, at: string) => symlinkSync(to, at)],
    ["a file sharing its data", (to: string, at: string) => linkSync(to, at)],
  ])("a cut-out that is %s is not taken as made, and is never copied", async (_, plant) => {
    const made = await Work.create(work, state());
    const p = { start: 1, end: 2.5 } as Placed;
    const cutout = join(work, `cutout-${span(p)}.webm`);
    plant(join(outside, "kept.txt"), cutout);
    expect(hasCutout(made, p)).toBe(false);
    const into = join(work, "made", "p10", "matte.webm");
    mkdirSync(join(work, "made", "p10"), { recursive: true });
    await expect(copyOwn(cutout, into)).rejects.toBeInstanceOf(Refused);
    expect(existsSync(into)).toBe(false);
    expect(kept()).toBe("kept");
  });

  it("a cut-out of Auto's own is taken as made and copied", async () => {
    const made = await Work.create(work, state());
    const p = { start: 1, end: 2.5 } as Placed;
    const cutout = join(work, `cutout-${span(p)}.webm`);
    writeFileSync(cutout, "webm");
    expect(hasCutout(made, p)).toBe(true);
    await copyOwn(cutout, join(work, "matte.webm"));
    expect(readFileSync(join(work, "matte.webm"), "utf8")).toBe("webm");
  });

  it.each(["layout-shots/p10.held.jpg", "loop-shots/p10-1/p10.0.raw.jpg"])(
    "a page picture taken at %s replaces a link there",
    async (name) => {
      const shot = join(work, name);
      mkdirSync(join(shot, ".."), { recursive: true });
      symlinkSync(join(outside, "kept.txt"), shot);
      await writeOver(shot, new Uint8Array([0xff, 0xd8, 0xff]));
      expect(kept()).toBe("kept");
      expect(readFileSync(shot)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    },
  );

  it("a clocks folder that is a link is refused, nothing written beneath it", async () => {
    const made = await Work.create(work, state());
    symlinkSync(outside, join(work, "clocks"));
    await expect(made.startedAt("loop p10")).rejects.toBeInstanceOf(Refused);
    expect(readdirSync(outside)).toEqual(["kept.txt"]);
  });

  it("a frame-cache file that is a link is replaced, its target untouched", async () => {
    const frames = join(work, "frames");
    keepFramesIn(frames);
    try {
      await readOnce(["moment"], async () => ({ made: 1 }));
      const [name = ""] = readdirSync(frames);
      rmSync(join(frames, name));
      symlinkSync(join(outside, "kept.txt"), join(frames, name));
      expect(await readOnce(["moment"], async () => ({ made: 2 }))).toEqual({ made: 2 });
      expect(kept()).toBe("kept");
      expect(readFileSync(join(frames, name), "utf8")).toBe('{"made":2}');
    } finally {
      keepFramesIn(null);
    }
  });

  it("a frames folder that is a link is refused, nothing written beneath it", async () => {
    symlinkSync(outside, join(work, "frames"));
    keepFramesIn(join(work, "frames"));
    try {
      await expect(readOnce(["moment"], async () => 1)).rejects.toBeInstanceOf(Refused);
      expect(readdirSync(outside)).toEqual(["kept.txt"]);
    } finally {
      keepFramesIn(null);
    }
  });

  it("a mailbox needs folder that is a link is refused, nothing written beneath it", async () => {
    mkdirSync(join(work, "mailbox"));
    symlinkSync(outside, join(work, "mailbox", "needs"));
    const box = new Mailbox(join(work, "mailbox"), project);
    await expect(box.need("cutout", "p10", {})).rejects.toBeInstanceOf(Refused);
    expect(readdirSync(outside)).toEqual(["kept.txt"]);
  });

  it.skipIf(!findFFmpeg())(
    "a cut-out trimmed onto a name holding a link replaces the link",
    async () => {
      const source = join(work, "source.webm");
      execFileSync(findFFmpeg() ?? "ffmpeg", [
        ...["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=32x32:r=30:d=1"],
        ...["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", source],
      ]);
      const into = join(work, "cutout-0-0.5.webm");
      symlinkSync(join(outside, "kept.txt"), into);
      await cutPart(source, 0, 0, 0.5, into);
      expect(kept()).toBe("kept");
      expect([...readFileSync(into).subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
    },
    60_000,
  );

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
    expect((await Work.open(work, undefined, project, state().library)).state.project).toBe(
      project,
    );
  });
});
