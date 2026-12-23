import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pathArg } from "../utils/shellArg.js";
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
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
    try {
      await expect(
        stepOutput("look", { work: join(dir, "w"), project: join(dir, "p") }, () => {}),
      ).rejects.toThrow(/is outside the project/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a work folder outside the project", () => {
  const refusal = async (attempt: () => Promise<unknown>) =>
    attempt().then(
      () => "",
      (error: Error) => error.message,
    );
  const inside = (root: string) => join(root, ".hyperframes", "auto");

  it("names --out for a new run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
    const elsewhere = mkdtempSync(join(tmpdir(), "hf-elsewhere-"));
    try {
      const state = { project: dir, library: join(dir, "lib"), clip: "c.mp4", run_id: "r" };
      const message = await refusal(() => Work.create(join(elsewhere, "work"), state));
      expect(message).toContain(`Leave out --out, or use --out ${pathArg(inside(dir))}.`);
      expect(message).not.toContain("--work");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("names --project for a step given no --project, run outside the work folder's project", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
    try {
      mkdirSync(inside(dir), { recursive: true });
      const message = await refusal(() => stepOutput("look", { work: inside(dir) }, () => {}));
      expect(message).toContain("Pass --project with the project folder that holds it.");
      expect(message).not.toContain("--out");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names --work for a step whose --work is outside the --project given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
    try {
      const project = join(dir, "p");
      mkdirSync(project);
      const message = await refusal(() =>
        stepOutput("look", { work: join(dir, "w"), project }, () => {}),
      );
      expect(message).toContain(`Use --work ${pathArg(inside(project))}.`);
      expect(message).not.toContain("--out");
    } finally {
      rmSync(dir, { recursive: true, force: true });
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
