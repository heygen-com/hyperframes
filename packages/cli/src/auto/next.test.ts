import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { keptAcrossRounds, nextRound } from "./next.js";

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

  it("refuses a folder whose state.json Auto did not write", async () => {
    const at = project();
    writeFileSync(join(at, "assets", "state.json"), "not json");
    await expect(nextRound({ ...args, work: "assets", project: at }, () => {})).rejects.toThrow(
      /not an Auto work folder/,
    );
    expect(filesOf(join(at, "assets"))).toEqual(["a.png", "state.json"]);
  });
});
