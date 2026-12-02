// @vitest-environment node
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireWindowsReadLock } from "./windowsReadLock.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-win-read-lock-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
  vi.doUnmock("./windowsReadLock.js");
  vi.doUnmock("node:fs/promises");
});

describe("verified input binding on Windows and error paths", () => {
  // fails without the fix: Node's ordinary Windows open allows write/delete sharing so the staged path can be swapped.
  it.runIf(process.platform === "win32")(
    "blocks writes, unlinks, renames, and parent folder swaps while allowing reads on Windows",
    async () => {
      const root = tempDir();
      const cacheDir = join(root, ".transcode-cache");
      const backupDir = join(root, ".transcode-cache-backup");
      mkdirSync(cacheDir, { recursive: true });
      const staged = join(cacheDir, ".in-verified.mp4");
      writeFileSync(staged, "verified-bytes");

      const lock = await acquireWindowsReadLock(staged);
      expect(lock).not.toBeNull();
      expect(lock!.isHeld()).toBe(true);
      try {
        expect(readFileSync(staged, "utf8")).toBe("verified-bytes");
        expect(() => writeFileSync(staged, "imposter-bytes")).toThrow();
        expect(() => unlinkSync(staged)).toThrow();
        expect(() => renameSync(staged, join(cacheDir, "moved.mp4"))).toThrow();
        expect(() => renameSync(cacheDir, backupDir)).toThrow();
      } finally {
        await lock!.release();
      }
      expect(lock!.isHeld()).toBe(false);
      unlinkSync(staged);
    },
    30_000,
  );

  // fails without the fix: Windows fell back to an unlocked pathname when binding was unavailable.
  it("fails closed on win32 when the read lock cannot be acquired or drops", async () => {
    const dir = tempDir();
    const src = join(dir, "clip.mp4");
    const copy = join(dir, ".in-1.mp4");
    writeFileSync(src, "verified-bytes");
    const origPlatform = process.platform;
    let held = true;
    const release = vi.fn(async () => {
      held = false;
    });
    const acquire = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ isHeld: () => held, release });
    vi.doMock("./windowsReadLock.js", () => ({ acquireWindowsReadLock: acquire }));
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
      const checked = sourceVersion(statSync(src, { bigint: true }));
      const blocked = await copyCheckedSource(src, checked, copy, new AbortController().signal);
      expect(blocked).toBeNull();

      const copy2 = join(dir, ".in-2.mp4");
      const staged = await copyCheckedSource(src, checked, copy2, new AbortController().signal);
      expect(staged).not.toBeNull();
      try {
        expect(await staged!.openBoundInput()).toMatchObject({ path: copy2 });
        held = false;
        expect(await staged!.isStill()).toBe(false);
        expect(await staged!.openBoundInput()).toBeNull();
      } finally {
        await staged!.close();
      }
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
    }
  });

  // fails without the fix: a freshly opened bound descriptor leaked if its identity stat rejected.
  it.skipIf(process.platform === "win32")(
    "closes the freshly opened bound descriptor when its identity stat rejects",
    async () => {
      const dir = tempDir();
      const src = join(dir, "clip.mp4");
      const copy = join(dir, ".in-stat-fail.mp4");
      writeFileSync(src, "verified-bytes");
      const closeSpy = vi.fn(async () => {});
      vi.doMock("node:fs/promises", async (importOriginal) => {
        const real = await importOriginal<typeof import("node:fs/promises")>();
        let openCount = 0;
        return {
          ...real,
          open: async (...args: Parameters<typeof real.open>) => {
            openCount += 1;
            // 1: source, 2: staged copy, 3: bound descriptor inside openBoundInput.
            if (openCount === 3) {
              return {
                fd: 99,
                stat: async () => {
                  throw new Error("EIO");
                },
                close: closeSpy,
              } as unknown as Awaited<ReturnType<typeof real.open>>;
            }
            return real.open(...args);
          },
        };
      });
      const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
      const checked = sourceVersion(statSync(src, { bigint: true }));
      const staged = await copyCheckedSource(src, checked, copy, new AbortController().signal);
      expect(staged).not.toBeNull();
      try {
        await expect(staged!.openBoundInput()).rejects.toThrow("EIO");
        expect(closeSpy).toHaveBeenCalledTimes(1);
      } finally {
        await staged!.close();
      }
    },
  );
});
