import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AskError, type Asker, asked } from "./ask.js";
import { type Clip, wordsOf } from "./clip.js";
import {
  copyRealTree,
  folderIn,
  madeAlone,
  makeFile,
  workFolder,
  writeProjectFile,
} from "./output.js";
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
      mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(outside, "kept.txt"), "kept");
  });
  const env = { TMPDIR: process.env.TMPDIR, HOME: process.env.HOME };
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
    writeFileSync(join(project, "transcript.json"), '{"words":[{"text":"hi","start":0,"end":1}]}');
    symlinkSync(join(outside, "made.txt"), join(work, "transcript.json"));
    const clip = { path: join(project, "clip.mp4"), sound: true } as Clip;
    const words = await wordsOf(project, clip, join(work, "transcript.json"), async () => {});
    expect(words.map((w) => w.text)).toEqual(["hi"]);
    expect(existsSync(join(outside, "made.txt"))).toBe(false);
    expect(lstatSync(join(work, "transcript.json")).isSymbolicLink()).toBe(false);
  });

  it("the clip is transcribed into a fresh folder, never through a link at transcribed/", async () => {
    symlinkSync(outside, join(work, "transcribed"));
    const clip = { path: join(project, "clip.mp4"), sound: true } as Clip;
    const said = '{"words":[{"text":"said","start":0,"end":1}]}';
    const words = await wordsOf(project, clip, join(work, "transcript.json"), async (_, into) =>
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
    const words = await wordsOf(project, clip, join(work, "transcript.json"), async (_, into) =>
      writeFileSync(join(into, "transcript.json"), said),
    );
    expect(words.map((w) => w.text)).toEqual(["said"]);
    expect(readFileSync(join(work, "transcribed", "mine.txt"), "utf8")).toBe("mine");
    expect(readdirSync(work).filter((f) => f.startsWith(".hf"))).toEqual([]);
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

  // One rule for every folder: a link is allowed only at or above the trusted base (the project root, or the temp or
  // home folder holding a folder outside it), never between the base and the work folder.
  /** A link at `linkAt` to the outside folder, with unreadable state at `below` in it; the work folder through it. */
  const linked = (linkAt: string, below: string): string => {
    mkdirSync(join(outside, below), { recursive: true });
    writeFileSync(join(outside, below, "state.json"), "not state");
    symlinkSync(join(outside, below === "" ? "" : below.split("/")[0]!), linkAt);
    return join(linkAt, below.split("/").slice(1).join("/"));
  };
  /** `name` in a folder that neither the temp nor the home folder holds, on its real path (macOS's /var is a link). */
  const unheld = (name: string): string => {
    const real = realpathSync(dir);
    process.env.TMPDIR = join(real, "tmp");
    process.env.HOME = join(real, "home");
    return join(real, name);
  };
  const REFUSED: [string, () => string][] = [
    [
      "the work folder itself, in the project",
      () => (rmSync(work, { recursive: true }), linked(work, "auto")),
    ],
    [
      "its parent, in the project",
      () => (
        rmSync(join(project, ".hyperframes"), { recursive: true }),
        linked(join(project, ".hyperframes"), "h/auto")
      ),
    ],
    ["its grandparent, in the project", () => linked(join(project, "deep"), "d/x/auto")],
    ["a folder named ..hidden, in the project", () => linked(join(project, "..hidden"), "h/auto")],
    ["the work folder itself, outside the project", () => linked(join(dir, "elsewhere"), "auto")],
    ["its parent, outside the project", () => linked(join(dir, "elsewhere"), "e/auto")],
    ["its grandparent, outside the project", () => linked(join(dir, "far"), "f/x/auto")],
    ["its parent, outside the project, temp and home", () => linked(unheld("away"), "a/auto")],
    [
      "its grandparent, outside the project, temp and home",
      () => linked(unheld("away"), "a/x/auto"),
    ],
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
    ["a real folder outside the project", () => [join(dir, "elsewhere", "auto"), project]],
    ["a real folder outside the project, temp and home", () => [unheld("plain/auto"), project]],
    [
      "a folder in a temp folder reached through a link above it (as macOS's /var)",
      () => {
        mkdirSync(join(dir, "realup", "tmp"), { recursive: true });
        symlinkSync(join(dir, "realup"), join(dir, "linkup"));
        process.env.TMPDIR = join(dir, "linkup", "tmp");
        return [join(dir, "linkup", "tmp", "hf", "auto"), project];
      },
    ],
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
    expect((await Work.open(folder, undefined, root)).state.project).toBe(root);
  });

  it("a folder under the system temp folder is used when that folder is a link (as macOS's /tmp)", () => {
    mkdirSync(join(dir, "private", "tmp"), { recursive: true });
    const systemTemp = unheld("system-tmp");
    symlinkSync(join(dir, "private", "tmp"), systemTemp);
    const folder = join(systemTemp, "x", "auto");
    expect(workFolder(project, folder, { systemTemp: [systemTemp] })).toBe(folder);
  });

  it("a link below the system temp folder is still refused", () => {
    const systemTemp = unheld("system-tmp");
    mkdirSync(systemTemp);
    const folder = linked(join(systemTemp, "x"), "x/auto");
    expect(() => workFolder(project, folder, { systemTemp: [systemTemp] })).toThrow(/is a link/);
  });

  /** A folder of `mode` that neither the temp nor the home folder holds, given to Auto as the system temp folder. */
  const base = (mode = 0o1777): [string, { systemTemp: string[] }] => {
    const systemTemp = unheld("system-tmp");
    mkdirSync(systemTemp);
    chmodSync(systemTemp, mode);
    return [systemTemp, { systemTemp: [systemTemp] }];
  };
  const folderOf = (at: string, mode: number): string => (mkdirSync(at), chmodSync(at, mode), at);

  it("under a shared folder, a folder anyone may write in is refused", () => {
    const [shared, bases] = base();
    const folder = join(folderOf(join(shared, "x"), 0o777), "auto");
    expect(() => workFolder(project, folder, bases)).toThrow(/not yours alone/);
  });

  it.each([
    ["anyone may write in", 0o1777],
    ["is sticky", 0o1755],
  ])(
    "below a folder inside the base that %s, a folder anyone may write in is refused",
    (_, mode) => {
      const [plain, bases] = base(0o755);
      const open = folderOf(join(plain, "open"), mode);
      const folder = join(folderOf(join(open, "x"), 0o777), "auto");
      expect(() => workFolder(project, folder, bases)).toThrow(/not yours alone/);
    },
  );

  it("under a shared folder, the person's own folder holds a private work folder Auto makes", () => {
    const [shared, bases] = base();
    const folder = join(folderOf(join(shared, "mine"), 0o755), "auto");
    const umask = process.umask(0o002);
    try {
      expect(workFolder(project, folder, { ...bases, make: true })).toBe(folder);
    } finally {
      process.umask(umask);
    }
    expect(lstatSync(folder).mode & 0o777).toBe(0o700);
  });

  it("under a shared folder, a folder Auto made on an earlier run is used again", () => {
    const [shared, bases] = base();
    const folder = join(shared, "made", "auto");
    workFolder(project, folder, { ...bases, make: true });
    expect(workFolder(project, folder, { ...bases, make: true })).toBe(folder);
    expect(workFolder(project, folder, bases)).toBe(folder);
  });

  it("a folder that appears while Auto makes it is refused, never taken over", () => {
    const [shared] = base();
    expect(() => madeAlone(folderOf(join(shared, "theirs"), 0o700))).toThrow(/appeared/);
  });

  it("under a shared folder, resume refuses a work folder others can read", () => {
    const [shared, bases] = base();
    const folder = folderOf(join(folderOf(join(shared, "w"), 0o755), "auto"), 0o755);
    expect(() => workFolder(project, folder, bases)).toThrow(/not yours alone/);
  });

  it("a work folder under /tmp on this Mac is used", async (context) => {
    if (!lstatSync("/tmp", { throwIfNoEntry: false })?.isSymbolicLink()) return context.skip();
    const folder = mkdtempSync("/tmp/hf-auto-");
    try {
      unheld("x");
      await Work.create(join(folder, "auto"), state());
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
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

  it("a new work folder in the project is made private, and an older open one still resumes", async () => {
    const fresh = join(project, "fresh", "auto");
    await Work.create(fresh, state());
    expect(lstatSync(fresh).mode & 0o777).toBe(0o700);
    chmodSync(work, 0o755);
    await Work.create(work, state());
    expect((await Work.open(work, undefined, project)).state.project).toBe(project);
  });

  it("a work folder of real files opens as before", async () => {
    const made = await Work.create(work, state());
    await made.write("plan-ask.json", "{}");
    await made.noted({ k: "note" });
    expect((await Work.open(work)).state.project).toBe(project);
  });
});
