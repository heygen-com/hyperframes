import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

    it("names ~/.hyperframes when it is a link to a file", () => {
      const dir = home();
      const target = join(dir, "elsewhere");
      writeFileSync(target, "not a folder", { mode: 0o644 });
      symlinkSync(target, join(dir, ".hyperframes"));
      expect(privateCacheFolder("models")).toBeUndefined();
      expect(privateCacheProblem("models")).toBe(
        `${join(dir, ".hyperframes")} is a file, not a folder. Move it aside to turn this on.`,
      );
    });

    it("follows ~/.hyperframes when it is a link to a private folder", () => {
      const dir = home();
      const target = join(dir, "real-cache");
      mkdirSync(target, { mode: 0o700 });
      symlinkSync(target, join(dir, ".hyperframes"));
      expect(privateCacheProblem("models")).toBeUndefined();
    });

    it("has no problem with a private ~/.hyperframes folder", () => {
      const dir = home();
      mkdirSync(join(dir, ".hyperframes"), { mode: 0o700 });
      expect(privateCacheProblem("models")).toBeUndefined();
      expect(privateCacheFolder("models")?.dir).toBe(join(dir, ".hyperframes", "models"));
    });
  },
);
