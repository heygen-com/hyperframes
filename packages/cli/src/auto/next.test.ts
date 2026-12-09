import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Mailbox } from "./mailbox.js";
import { keptAcrossRounds, nextRound, roundOptions } from "./next.js";

describe("keptAcrossRounds", () => {
  it("keeps the run's inputs, the mailbox and what is made from the clip alone", () => {
    for (const name of [
      "state.json",
      "transcript.json",
      "next.json",
      "base-index.html",
      "mailbox",
      "motion.json",
      "hands-5.5-9.7.json",
      "small.mp4",
      "cuts.json",
      "cutout-5.5-9.7.webm",
      "clocks",
    ])
      expect(keptAcrossRounds(name), name).toBe(true);
  });

  it("makes everything an answer led to again, so the last round is a whole run", () => {
    for (const name of [
      "plan.json",
      "fit-1.json",
      "parts.json",
      "layout.json",
      "mended.json",
      "asks.jsonl",
      "cut-out-p55",
      "report.json",
      "hands-x.json",
    ])
      expect(keptAcrossRounds(name), name).toBe(false);
  });
});

describe("nextRound's work folder", () => {
  let root = "";
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const project = () => {
    root = mkdtempSync(join(tmpdir(), "hf-next-"));
    const at = join(root, "project");
    mkdirSync(join(at, "assets"), { recursive: true });
    mkdirSync(join(at, "compositions"));
    writeFileSync(join(at, "index.html"), "<html></html>");
    writeFileSync(join(at, "hyperframes.json"), "{}");
    writeFileSync(join(at, "assets", "a.png"), "png");
    writeFileSync(join(root, "beside.txt"), "kept");
    return at;
  };
  const filesOf = (at: string) => readdirSync(at).sort();
  const args = { clip: "c.mp4", library: "/lib", runId: "r1", untilMs: 300 };

  it.each([".", "..", ""])(
    "refuses --work %j and leaves the project's files in place",
    async (work) => {
      const at = project();
      const before = filesOf(at);
      await expect(nextRound({ ...args, work, project: at }, () => {})).rejects.toThrow();
      expect(filesOf(at)).toEqual(before);
      expect(existsSync(join(at, "assets", "a.png"))).toBe(true);
      expect(existsSync(join(root, "beside.txt"))).toBe(true);
    },
  );

  it("refuses a folder of the project's own files rather than begin a run in it", async () => {
    const at = project();
    await expect(nextRound({ ...args, work: "assets", project: at }, () => {})).rejects.toThrow(
      /did not make/,
    );
    expect(filesOf(join(at, "assets"))).toEqual(["a.png"]);
  });

  it("refuses --work naming a file, and leaves it", async () => {
    const at = project();
    await expect(nextRound({ ...args, work: "index.html", project: at }, () => {})).rejects.toThrow(
      /is a file/,
    );
    expect(existsSync(join(at, "index.html"))).toBe(true);
  });

  it("refuses the project itself even when it holds a state.json of another run", async () => {
    const at = project();
    writeFileSync(join(at, "state.json"), JSON.stringify({ run_id: "r0" }));
    const before = filesOf(at);
    await expect(nextRound({ ...args, work: ".", project: at }, () => {})).rejects.toThrow(
      /project itself/,
    );
    expect(filesOf(at)).toEqual(before);
  });

  it("refuses a folder whose state.json names no run, and keeps its files", async () => {
    const at = project();
    writeFileSync(join(at, "compositions", "c.html"), "<div></div>");
    writeFileSync(join(at, "compositions", "state.json"), "{}");
    await expect(
      nextRound({ ...args, work: "compositions", project: at }, () => {}),
    ).rejects.toThrow(/not a folder Auto made/);
    expect(filesOf(join(at, "compositions"))).toEqual(["c.html", "state.json"]);
  });

  it("refuses a folder whose state.json names another run but holds a user's file", async () => {
    const at = project();
    writeFileSync(join(at, "compositions", "c.html"), "<div></div>");
    writeFileSync(join(at, "compositions", "state.json"), JSON.stringify({ run_id: "zz" }));
    await expect(
      nextRound({ ...args, work: "compositions", project: at }, () => {}),
    ).rejects.toThrow(/not a folder Auto made/);
    expect(filesOf(join(at, "compositions"))).toEqual(["c.html", "state.json"]);
  });

  it("refuses assets holding a picture and a state.json of its own", async () => {
    const at = project();
    writeFileSync(join(at, "assets", "state.json"), JSON.stringify({ version: 1 }));
    await expect(nextRound({ ...args, work: "assets", project: at }, () => {})).rejects.toThrow(
      /not a folder Auto made/,
    );
    expect(filesOf(join(at, "assets"))).toEqual(["a.png", "state.json"]);
  });

  it("refuses an Auto folder of another run that also holds a file Auto never writes", async () => {
    const at = project();
    const dir = join(at, ".hyperframes", "auto");
    mkdirSync(dir, { recursive: true });
    const state = { project: at, library: "/lib", clip: "c.mp4", run_id: "r0" };
    writeFileSync(join(dir, "state.json"), JSON.stringify(state));
    writeFileSync(join(dir, "next.json"), JSON.stringify({ note: "", project: at }));
    writeFileSync(join(dir, "notes.txt"), "mine");
    await expect(
      nextRound({ ...args, work: ".hyperframes/auto", project: at }, () => {}),
    ).rejects.toThrow(/not a folder Auto made/);
    expect(filesOf(dir)).toEqual(["next.json", "notes.txt", "state.json"]);
  });

  it("begins again in a folder a first round left before it wrote its state", async () => {
    const at = project();
    const dir = join(at, ".hyperframes", "auto");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "transcript.json"), '{"words":[]}');
    writeFileSync(join(dir, "base-index.html"), "<html></html>");
    writeFileSync(join(dir, "next.json"), JSON.stringify({ note: "", project: at }));
    const failed = nextRound(
      { ...args, work: ".hyperframes/auto", project: at, transcript: "missing.json" },
      () => {},
    );
    await expect(failed).rejects.toThrow(/ENOENT|no such file/);
    expect(filesOf(dir)).toEqual([]);
    expect(filesOf(at)).toContain("index.html");
  });

  it("refuses a folder of Auto-like names that no first round of this project wrote", async () => {
    const at = project();
    const dir = join(at, "renders");
    mkdirSync(join(dir, "frames"), { recursive: true });
    writeFileSync(join(dir, "frames", "0001.png"), "png");
    writeFileSync(join(dir, "report.json"), "{}");
    writeFileSync(join(dir, "start.md"), "# mine");
    await expect(nextRound({ ...args, work: "renders", project: at }, () => {})).rejects.toThrow(
      /did not make/,
    );
    expect(filesOf(dir)).toEqual(["frames", "report.json", "start.md"]);
    expect(filesOf(join(dir, "frames"))).toEqual(["0001.png"]);
  });

  it("refuses a cut-short setup whose input names another project", async () => {
    const at = project();
    const dir = join(at, ".hyperframes", "auto");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "next.json"), JSON.stringify({ note: "", project: "/elsewhere" }));
    writeFileSync(join(dir, "transcript.json"), '{"words":[]}');
    await expect(
      nextRound({ ...args, work: ".hyperframes/auto", project: at }, () => {}),
    ).rejects.toThrow(/did not make/);
    expect(filesOf(dir)).toEqual(["next.json", "transcript.json"]);
  });

  const autoFolder = (at: string, state: Record<string, string>, input = at) => {
    const dir = join(at, ".hyperframes", "auto");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), JSON.stringify(state));
    writeFileSync(join(dir, "next.json"), JSON.stringify({ note: "", project: input }));
    return dir;
  };
  const round = (at: string) =>
    nextRound(
      { ...args, work: ".hyperframes/auto", project: at, transcript: "missing.json" },
      () => {},
    );

  it.each(["project", "library", "clip", "run_id"])(
    "refuses a folder whose state has no %s, and keeps its files",
    async (key) => {
      const at = project();
      const state: Record<string, string> = { project: at, library: "/lib", clip: "c.mp4" };
      state.run_id = "r0";
      delete state[key];
      const dir = autoFolder(at, state);
      await expect(round(at)).rejects.toThrow(/not a folder Auto made/);
      expect(filesOf(dir)).toEqual(["next.json", "state.json"]);
    },
  );

  it("refuses a begun folder whose input names another project, and keeps its files", async () => {
    const at = project();
    const state = { project: at, library: "/lib", clip: "c.mp4", run_id: "r0" };
    const dir = autoFolder(at, state, "/elsewhere");
    await expect(round(at)).rejects.toThrow(/not a folder Auto made/);
    expect(filesOf(dir)).toEqual(["next.json", "state.json"]);
  });

  it("begins a new run in a folder holding the stills a killed round left half made", async () => {
    const at = project();
    const state = { project: at, library: "/lib", clip: "c.mp4", run_id: "r0" };
    const dir = autoFolder(at, state);
    writeFileSync(join(dir, ".hf0123456789ab.0.jpg"), "jpg");
    writeFileSync(join(dir, ".hf0123456789ab.1.jpg"), "jpg");
    await expect(round(at)).rejects.toThrow(/ENOENT|no such file/);
    expect(existsSync(join(dir, ".hf0123456789ab.0.jpg"))).toBe(false);
  });

  it("refuses a cut-short setup that also holds a name a later step writes", async () => {
    const at = project();
    const dir = join(at, ".hyperframes", "auto");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "next.json"), JSON.stringify({ note: "", project: at }));
    writeFileSync(join(dir, "transcript.json"), '{"words":[]}');
    writeFileSync(join(dir, "start.md"), "# mine");
    await expect(round(at)).rejects.toThrow(/did not make/);
    expect(filesOf(dir)).toEqual(["next.json", "start.md", "transcript.json"]);
  });

  it("refuses a folder whose state.json Auto did not write", async () => {
    const at = project();
    writeFileSync(join(at, "assets", "state.json"), "not json");
    await expect(nextRound({ ...args, work: "assets", project: at }, () => {})).rejects.toThrow(
      /not a folder Auto made/,
    );
    expect(filesOf(join(at, "assets"))).toEqual(["a.png", "state.json"]);
  });
});

describe("roundOptions", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("sends a round's cut-outs to the server's mailbox even when the run asks the Auto service itself", () => {
    vi.stubEnv("HF_AUTO_API_URL", "https://gw.test/v1/hf-gateway");
    const root = mkdtempSync(join(tmpdir(), "hf-next-opts-"));
    try {
      const mailbox = new Mailbox(join(root, "mailbox"), root, false);
      expect(roundOptions(undefined, mailbox)).toEqual({ note: "", layoutCheck: true, mailbox });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
