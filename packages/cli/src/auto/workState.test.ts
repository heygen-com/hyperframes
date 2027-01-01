import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stepOutput } from "./stepCommands.js";
import { Work } from "./work.js";

// A work folder that came with someone else's project: its state.json names folders the person never did.
describe("a later step opens a work folder only on folders the caller vouches for", () => {
  let root: string;
  let mine: string;
  let shipped: string;
  let work: string;
  const PAGE = '<html><body><video src="clip.mp4"></video></body></html>';
  const plant = (state: object) =>
    writeFileSync(
      join(work, "state.json"),
      JSON.stringify({ clip: "clip.mp4", run_id: "r", ...state }),
    );

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "hf-auto-state-")));
    mine = join(root, "mine");
    shipped = join(root, "shipped");
    work = join(shipped, ".hyperframes", "auto");
    mkdirSync(mine);
    mkdirSync(join(shipped, ".hyperframes", "effects"), { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(mine, "index.html"), PAGE);
    vi.spyOn(process, "cwd").mockReturnValue(shipped);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["finish", {}],
    ["look", {}],
    ["faults", {}],
    ["cutout", { id: "p1", file: "p1.webm" }],
  ])(
    "auto %s refuses a state naming a sibling project, which it leaves as it was",
    async (step, more) => {
      plant({ project: mine, library: join(mine, "lib") });
      await expect(stepOutput(step as "finish", { work, ...more }, () => {})).rejects.toThrow(
        /--project/,
      );
      expect(readFileSync(join(mine, "index.html"), "utf8")).toBe(PAGE);
    },
  );

  it.each(["-o", "--at=1", "../mine", "mine"])(
    "a project that is not an absolute folder (%s) is refused, never handed on to a child",
    async (project) => {
      plant({ project, library: join(shipped, ".hyperframes", "effects") });
      await expect(Work.open(work)).rejects.toThrow(/--project/);
    },
  );

  it.each([
    ["the project's parent folder", () => ({ project: root, library: join(root, "lib") })],
    ["the filesystem root", () => ({ project: parse(root).root, library: "/usr" })],
  ])("a state naming %s as the project is refused", async (_, named) => {
    plant(named());
    await expect(Work.open(work)).rejects.toThrow(/--project/);
  });

  it.skipIf(process.platform === "win32")(
    "a library inside the project that is a link is refused",
    async () => {
      mkdirSync(join(root, "elsewhere-lib"));
      symlinkSync(join(root, "elsewhere-lib"), join(shipped, "lib"));
      plant({ project: shipped, library: join(shipped, "lib") });
      await expect(Work.open(work)).rejects.toThrow(/is a link/);
    },
  );

  it("takes the library from the state only inside the project, else from --library", async () => {
    const elsewhere = join(root, "elsewhere-lib");
    plant({ project: shipped, library: elsewhere });
    await expect(Work.open(work)).rejects.toThrow(/--library/);
    const named = join(root, "my-lib");
    expect((await Work.open(work, undefined, undefined, named)).state.library).toBe(named);

    const inside = join(shipped, ".hyperframes", "effects");
    plant({ project: shipped, library: inside });
    const opened = await Work.open(work);
    expect(opened.state.project).toBe(shipped);
    expect(opened.state.library).toBe(inside);
  });

  it.each(["../../elsewhere", "/abs/preset", "a/b", "..", ".hidden"])(
    "a style that is not a preset's name (%s) is refused",
    async (style) => {
      plant({ project: shipped, library: join(shipped, ".hyperframes", "effects"), style });
      await expect(Work.open(work)).rejects.toThrow(/preset's name/);
    },
  );

  it("keeps a style that is a preset's name", async () => {
    plant({
      project: shipped,
      library: join(shipped, ".hyperframes", "effects"),
      style: "cobalt-2",
    });
    expect((await Work.open(work)).state.style).toBe("cobalt-2");
  });
});
