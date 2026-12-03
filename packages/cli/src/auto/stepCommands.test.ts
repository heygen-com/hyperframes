import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { libraryVersion } from "./library.js";
import { Refused } from "./refused.js";
import { failureOf, StepUsageError, stepOutput } from "./stepCommands.js";
import { Work } from "./work.js";

describe("stepOutput", () => {
  it("says what place needs before it opens anything", async () => {
    await expect(stepOutput("place", { work: "w", fit: "answer.json" }, () => {})).rejects.toThrow(
      StepUsageError,
    );
    await expect(stepOutput("parts", {}, () => {})).rejects.toThrow("--work is needed");
  });

  it("takes a --work that read did not make for the caller's mistake, not the model's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
    try {
      const work = join(dir, ".hyperframes", "auto");
      mkdirSync(work, { recursive: true });
      await expect(stepOutput("look", { work, project: dir }, () => {})).rejects.toThrow(
        StepUsageError,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a missing --work folder in the project unmade", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
    try {
      const work = join(dir, ".hyperframes", "auto");
      await expect(stepOutput("look", { work, project: dir }, () => {})).rejects.toThrow(
        StepUsageError,
      );
      await expect(Work.open(work, undefined, dir)).rejects.toThrow(/not an Auto work folder/);
      expect(existsSync(join(dir, ".hyperframes"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks the --work folder before looking for its state", async () => {
    const shared = mkdtempSync(join(tmpdir(), "hf-auto-"));
    const temp = process.env.TMPDIR;
    const privateTemp = mkdtempSync(join(tmpdir(), "hf-private-"));
    process.env.TMPDIR = privateTemp;
    try {
      chmodSync(shared, 0o1777);
      await expect(
        stepOutput("look", { work: join(shared, "w"), project: join(shared, "p") }, () => {}),
      ).rejects.toThrow(/outside a private folder/);
    } finally {
      rmSync(privateTemp, { recursive: true, force: true });
      if (temp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = temp;
      rmSync(shared, { recursive: true, force: true });
    }
  });
});

describe("failureOf", () => {
  it("tells a refusal, the caller's mistake and a failure apart", () => {
    expect(failureOf(new Refused("no"), "no")).toEqual({
      ok: false,
      refused: "no",
      error: { code: "refused", message: "no" },
    });
    expect(failureOf(new StepUsageError("x"), "x")).toEqual({
      ok: false,
      error: { code: "usage", message: "x" },
    });
    expect(failureOf(new Error("y"), "y")).toEqual({
      ok: false,
      error: { code: "runtime_error", message: "y" },
    });
  });
});

describe("the library's version", () => {
  it("is read from manifest.json when the work folder is made, kept with it, and null when not given", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-auto-"));
    try {
      const library = join(root, "library");
      mkdirSync(library);
      writeFileSync(
        join(library, "manifest.json"),
        JSON.stringify({ version: "v00007-7cec7be648", serial: 7 }),
      );
      const state = { project: root, library, clip: "c.mp4", run_id: "r" };
      await Work.create(join(root, "work"), state);
      const opened = await Work.open(join(root, "work"), undefined, root);
      expect(opened.state.library_version).toBe("v00007-7cec7be648");
      expect(opened.state.library_serial).toBe(7);
      expect(libraryVersion(join(root, "none"))).toEqual({
        library_version: null,
        library_serial: null,
      });
      writeFileSync(join(library, "manifest.json"), JSON.stringify({ version: 7, serial: "7" }));
      expect(libraryVersion(library)).toEqual({ library_version: null, library_serial: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
