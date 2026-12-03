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
import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AskError, type Asker, asked } from "./ask.js";
import { type Clip, wordsOf } from "./clip.js";
import {
  copyRealTree,
  folderIn,
  makeFile,
  onLocalDisk,
  verifiesOutsideFolders,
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
  // A folder outside the project is taken only where the mode shows it is the person's alone (Linux, local disk).
  const verified = verifiesOutsideFolders() && onLocalDisk(tmpdir());
  const itVerified = it.runIf(verified);
  const here = <T extends [string, ...unknown[]]>(rows: T[]): T[] =>
    rows.filter(
      ([name]) => verified || name.includes("in the project") || name.includes("project under"),
    );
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

  // One rule for every folder: a link is allowed only at or above the trusted base (the project root, or a private
  // folder of the person's holding a folder outside it), never between the base and the work folder.
  /** A link at `linkAt` to the outside folder, with unreadable state at `below` in it; the work folder through it. */
  const linked = (linkAt: string, below: string): string => {
    mkdirSync(join(outside, below), { recursive: true });
    writeFileSync(join(outside, below, "state.json"), "not state");
    symlinkSync(join(outside, below === "" ? "" : below.split("/")[0]!), linkAt);
    return join(linkAt, below.split("/").slice(1).join("/"));
  };
  const folderOf = (at: string, mode: number): string => (mkdirSync(at), chmodSync(at, mode), at);
  /** The temp folder moved to `at`, made with `mode`. */
  const tempAt = (at: string, mode = 0o700): string => (process.env.TMPDIR = folderOf(at, mode));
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
  ];

  it.each(here(REFUSED))(
    "a link at %s: resume refuses before reading the state",
    async (_, plant) => {
      await expect(Work.open(plant(), undefined, project)).rejects.toThrow(/is a link/);
    },
  );

  it.each(here(REFUSED))(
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
    [
      "a folder in Auto's private cache folder",
      () => (tempAt(join(dir, "t")), [join(dir, "home", ".hyperframes", "auto", "r1"), project]),
    ],
    [
      "a folder in a temp folder reached through a link above it (as macOS's /var)",
      () => {
        mkdirSync(join(dir, "realup", "tmp"), { recursive: true, mode: 0o700 });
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

  it.each(here(ACCEPTED))("%s is used for create and resume", async (_, place) => {
    const [folder, root] = place();
    await Work.create(folder, { ...state(), project: root });
    expect((await Work.open(folder, undefined, root)).state.project).toBe(root);
  });

  it.each(["darwin", "win32"])(
    "on %s, a work folder outside the project is refused naming the project's own, which still works",
    async (platform) => {
      const real = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: platform });
      try {
        expect(() => workFolder(project, join(dir, "elsewhere", "auto"))).toThrow(
          join(project, ".hyperframes", "auto"),
        );
        expect((await Work.create(work, state())).dir).toBe(work);
      } finally {
        Object.defineProperty(process, "platform", real);
      }
    },
  );

  itVerified("Auto's private cache folder is made open to the person alone", async () => {
    tempAt(join(dir, "t"));
    await Work.create(join(dir, "home", ".hyperframes", "auto", "r1"), state());
    expect(lstatSync(join(dir, "home", ".hyperframes", "auto")).mode & 0o077).toBe(0);
  });

  itVerified(
    "a temp folder named through a link is used by its real path, the one Auto reads and writes",
    async () => {
      const real = folderOf(join(dir, "real-temp"), 0o700);
      const open = folderOf(join(dir, "open"), 0o777);
      symlinkSync(real, join(open, "temp"));
      process.env.TMPDIR = join(open, "temp");
      const made = await Work.create(join(open, "temp", "r1"), state());
      expect(made.dir).toBe(join(realpathSync(real), "r1"));
      expect((await Work.open(join(open, "temp", "r1"), undefined, project)).dir).toBe(made.dir);
    },
  );

  itVerified(
    "a refused folder, and a work folder in the temp folder, leave the cache folder alone",
    async () => {
      const shared = join("/tmp", `${basename(dir)}-shared`, "auto");
      await expect(Work.create(shared, state())).rejects.toThrow(/outside a private folder/);
      await Work.create(join(dir, "elsewhere", "auto"), state());
      await Work.open(join(dir, "elsewhere", "auto"), undefined, project);
      expect(existsSync(join(dir, "home", ".hyperframes"))).toBe(false);
    },
  );

  itVerified("a cache folder others can read is not taken on resume", async () => {
    tempAt(join(dir, "t"));
    mkdirSync(join(dir, "home", ".hyperframes"), { mode: 0o700 });
    const cache = folderOf(join(dir, "home", ".hyperframes", "auto"), 0o755);
    mkdirSync(join(cache, "r1"));
    await expect(Work.open(join(cache, "r1"), undefined, project)).rejects.toThrow(
      /outside a private folder/,
    );
  });

  itVerified("a named cache folder is the one made, written and reopened", async () => {
    tempAt(join(dir, "t"));
    process.env.HYPERFRAMES_CACHE_DIR = folderOf(join(dir, "named"), 0o700);
    const made = await Work.create(join(dir, "named", "auto", "r1"), state());
    expect(lstatSync(join(dir, "named", "auto")).mode & 0o077).toBe(0);
    expect((await Work.open(made.dir, undefined, project)).dir).toBe(made.dir);
  });

  itVerified(
    "a cache folder that cannot be made where it was found is refused, not swapped for another",
    async () => {
      tempAt(join(dir, "t"));
      process.env.HYPERFRAMES_CACHE_DIR = folderOf(join(dir, "named"), 0o700);
      writeFileSync(join(dir, "named", "auto"), "");
      chmodSync(join(dir, "named", "auto"), 0o600);
      await expect(Work.create(join(dir, "named", "auto", "r1"), state())).rejects.toThrow(
        /outside a private folder/,
      );
      expect(existsSync(join(dir, "home", ".hyperframes", "auto"))).toBe(false);
    },
  );

  itVerified(
    "an unusable HYPERFRAMES_CACHE_DIR does not stop a work folder in the temp folder",
    async () => {
      writeFileSync(join(dir, "cache-file"), "");
      process.env.HYPERFRAMES_CACHE_DIR = join(dir, "cache-file");
      const made = await Work.create(join(dir, "elsewhere", "auto"), state());
      expect((await Work.open(made.dir, undefined, project)).dir).toBe(made.dir);
    },
  );

  it("a temp folder that is not a folder is not a base", () => {
    writeFileSync(join(dir, "temp-file"), "");
    process.env.TMPDIR = join(dir, "temp-file");
    expect(() => workFolder(project, join(dir, "temp-file", "auto"))).toThrow(
      /is outside the project/,
    );
  });

  itVerified(
    "the refusal names Auto's cache folder only when that folder passes the same check",
    () => {
      tempAt(join(dir, "t"));
      mkdirSync(join(dir, "home", ".hyperframes"), { mode: 0o700 });
      const cache = join(dir, "home", ".hyperframes", "auto");
      const refusal = () => {
        try {
          workFolder(project, join(dir, "plain", "auto"));
        } catch (error) {
          return (error as Error).message;
        }
      };
      expect(refusal()).toContain(`or in ${cache}.`);
      chmodSync(join(dir, "home", ".hyperframes"), 0o777);
      expect(refusal()).not.toContain(cache);
      expect(refusal()).toContain(join(project, ".hyperframes", "auto"));
    },
  );

  itVerified("a base path that cannot be looked at is refused plainly, not with its error", () => {
    const temp = tempAt(join(dir, "t"));
    writeFileSync(join(temp, "file"), "");
    let thrown: unknown;
    try {
      workFolder(project, join(temp, "file", "sub", "r1"), { make: true });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Refused);
    expect((thrown as Error).message).toMatch(/outside a private folder of yours/);
  });

  itVerified("a cache folder reached through a link is used by its real path", async () => {
    tempAt(join(dir, "t"));
    folderOf(join(dir, "real"), 0o700);
    symlinkSync(join(dir, "real"), join(dir, "named"));
    process.env.HYPERFRAMES_CACHE_DIR = join(dir, "named");
    const made = await Work.create(join(dir, "named", "auto", "r1"), state());
    expect(made.dir).toBe(join(realpathSync(join(dir, "real")), "auto", "r1"));
    expect((await Work.open(join(dir, "named", "auto", "r1"), undefined, project)).dir).toBe(
      made.dir,
    );
  });

  const setfacl = spawnSync("setfacl", ["--version"]).status === 0;
  it.skipIf(!verified || !setfacl)(
    "a temp folder whose access list names another account is not a base (its mode shows it); defaults alone are fine",
    () => {
      const temp = tempAt(join(dir, "acl"));
      spawnSync("setfacl", ["-d", "-m", "u:nobody:rwx", temp]);
      expect(workFolder(project, join(temp, "auto"))).toBe(join(realpathSync(temp), "auto"));
      spawnSync("setfacl", ["-m", "u:nobody:r-x", temp]);
      expect(() => workFolder(project, join(temp, "auto"))).toThrow(/outside a private folder/);
    },
  );

  it.skipIf(!verified || !setfacl)(
    "a cache folder whose real path runs through a folder another account may write is refused, unmade",
    async () => {
      tempAt(join(dir, "t"));
      const shared = folderOf(join(dir, "shared"), 0o700);
      mkdirSync(join(shared, "inner", "real"), { recursive: true, mode: 0o700 });
      symlinkSync(join(shared, "inner", "real"), join(dir, "named"));
      process.env.HYPERFRAMES_CACHE_DIR = join(dir, "named");
      spawnSync("setfacl", ["-m", "u:nobody:r-x", shared]);
      const made = await Work.create(join(dir, "named", "auto", "r1"), state());
      rmSync(join(shared, "inner", "real", "auto"), { recursive: true });
      expect(made.dir).toBe(join(realpathSync(shared), "inner", "real", "auto", "r1"));
      spawnSync("setfacl", ["-m", "u:nobody:rwx", shared]);
      await expect(Work.create(join(dir, "named", "auto", "r1"), state())).rejects.toThrow(
        /outside a private folder/,
      );
      expect(existsSync(join(shared, "inner", "real", "auto"))).toBe(false);
    },
  );

  // Outside the project, only a folder no other account can open or change holds a work folder.
  const NOT_PRIVATE: [string, () => string][] = [
    ["a folder under /tmp", () => join("/tmp", `${basename(dir)}-shared`, "auto")],
    [
      "a folder in the home folder outside Auto's cache",
      () => (tempAt(join(dir, "t")), join(dir, "home", "runs", "auto")),
    ],
    ["a folder in neither", () => (tempAt(join(dir, "t")), join(dir, "plain", "auto"))],
    ["a temp folder others can read", () => join(tempAt(join(dir, "open"), 0o755), "auto")],
    [
      "a temp folder anyone may write in (as Linux /tmp)",
      () => join(tempAt(join(dir, "s"), 0o1777), "auto"),
    ],
    [
      "a private temp folder in a folder others can write in, so it can be swapped",
      () => join(tempAt(join(folderOf(join(dir, "p"), 0o777), "t")), "auto"),
    ],
  ];

  it.each(NOT_PRIVATE)("%s: create and resume refuse it, making nothing", async (_, place) => {
    const folder = place();
    await expect(Work.create(folder, state())).rejects.toThrow(/is outside the project/);
    await expect(Work.open(folder, undefined, project)).rejects.toThrow(/is outside the project/);
    expect(existsSync(folder)).toBe(false);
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
    expect((await Work.open(work, undefined, project)).state.project).toBe(project);
  });
});
