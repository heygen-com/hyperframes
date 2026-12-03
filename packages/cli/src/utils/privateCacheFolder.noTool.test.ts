import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ran: string[] = [];
const refuse = (name: string) => () => {
  ran.push(name);
  throw new Error(`${name} was called`);
};
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: refuse("spawnSync"),
  execFileSync: refuse("execFileSync"),
  execSync: refuse("execSync"),
}));
const { privateCacheFolder, privateCacheProblem } = await import("./privateCacheFolder.js");
const { onLocalDisk, workFolder } = await import("../auto/output.js");

// Folders are judged by owner and mode alone: no program's output (getfacl, ls) is read, so none can be misread.
describe.runIf(process.platform === "linux" && onLocalDisk(tmpdir()))(
  "deciding a private folder runs no program",
  () => {
    let home: string;
    const saved = {
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      HYPERFRAMES_CACHE_DIR: process.env.HYPERFRAMES_CACHE_DIR,
    };
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "hf-no-tool-"));
      process.env.HOME = home;
      delete process.env.HYPERFRAMES_CACHE_DIR;
      mkdirSync(join(home, "temp"), { mode: 0o700 });
      mkdirSync(join(home, "project"));
      process.env.TMPDIR = join(home, "temp");
      ran.length = 0;
    });
    afterEach(() => {
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      rmSync(home, { recursive: true, force: true });
    });

    it("for caches and for Auto's folders outside the project", () => {
      const project = join(home, "project");
      expect(privateCacheFolder("catalog", { create: true })?.dir).toBe(
        join(home, ".hyperframes", "catalog"),
      );
      expect(privateCacheProblem("catalog")).toBeUndefined();
      expect(workFolder(project, join(home, "temp", "r1"), { make: true })).toBe(
        join(home, "temp", "r1"),
      );
      expect(workFolder(project, join(home, ".hyperframes", "auto", "r1"), { make: true })).toBe(
        join(home, ".hyperframes", "auto", "r1"),
      );
      expect(ran).toEqual([]);
    });
  },
);
