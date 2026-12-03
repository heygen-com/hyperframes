import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { privateCacheFolder, privateCacheProblem } from "./privateCacheFolder.js";

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-private-cache-"));
  homes.push(dir);
  vi.stubEnv("HOME", dir);
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", "");
  return dir;
}

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "privateCacheFolder",
  () => {
    // fails without the fix: the ownership check threw ENOTDIR for a path under the file, so `catalog` and the
    // local model's status crashed instead of saying what is wrong.
    it("names a file sitting where ~/.hyperframes should be, and gives no folder for it", () => {
      const dir = home();
      const file = join(dir, ".hyperframes");
      writeFileSync(file, "not a folder", { mode: 0o644 });
      expect(privateCacheFolder("models")).toBeUndefined();
      expect(privateCacheFolder("models", { create: true })).toBeUndefined();
      expect(privateCacheProblem("models")).toBe(
        `${file} is a file, not a folder. Move it aside to turn this on.`,
      );
    });

    it("has no problem with a private ~/.hyperframes folder", () => {
      const dir = home();
      mkdirSync(join(dir, ".hyperframes"), { mode: 0o700 });
      expect(privateCacheProblem("models")).toBeUndefined();
      expect(privateCacheFolder("models")?.dir).toBe(join(dir, ".hyperframes", "models"));
    });
  },
);
