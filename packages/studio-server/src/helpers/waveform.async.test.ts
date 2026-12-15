// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WAVEFORM_CACHE_LIMITS, writeWaveformCache } from "./waveform.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempCachePath(name = "entry.json"): { dir: string; cacheDir: string; cachePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "hf-waveform-async-"));
  dirs.push(dir);
  const cacheDir = join(dir, ".waveform-cache");
  return { dir, cacheDir, cachePath: join(cacheDir, name) };
}

describe("writeWaveformCache async and bounded slow-folder behavior", () => {
  // fails without the fix: writeWaveformCache runs synchronously on the event loop and ignores slow async ops.
  it("runs off the event loop so ticks continue while a slow folder waits on rename", async () => {
    const { cachePath } = tempCachePath();
    let releaseRename: (() => void) | undefined;
    let renameEntered: (() => void) | undefined;
    const renameStarted = new Promise<void>((resolve) => {
      renameEntered = resolve;
    });
    const slowOps = {
      ...fsp,
      rename: async (from: string, to: string) => {
        renameEntered?.();
        await new Promise<void>((resolve) => {
          releaseRename = resolve;
        });
        await fsp.rename(from, to);
      },
    };

    const pending = writeWaveformCache(cachePath, [0.25, 0.75], WAVEFORM_CACHE_LIMITS, {
      ops: slowOps,
      timeoutMs: 2_000,
    });
    expect(pending).toBeInstanceOf(Promise);

    await renameStarted;
    let ticks = 0;
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        ticks += 1;
        resolve();
      });
    });
    expect(ticks).toBe(1);

    releaseRename?.();
    await pending;
    expect(JSON.parse(readFileSync(cachePath, "utf8"))).toEqual([0.25, 0.75]);
  });

  // fails without the fix: a hung external drive holds the caller indefinitely instead of failing at the bound.
  it("fails within timeoutMs on a hung folder and still cleans up staging when the drive wakes", async () => {
    const { cacheDir, cachePath } = tempCachePath();
    let releaseWrite: (() => void) | undefined;
    let writeEntered: (() => void) | undefined;
    const writeStarted = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    const hungOps = {
      ...fsp,
      writeFile: async (
        path: string,
        data: string,
        options?: Parameters<typeof fsp.writeFile>[2],
      ) => {
        writeEntered?.();
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        await fsp.writeFile(path, data, options);
      },
    };

    const write = writeWaveformCache(cachePath, [0.5], WAVEFORM_CACHE_LIMITS, {
      ops: hungOps,
      timeoutMs: 30,
    });
    expect(write).toBeInstanceOf(Promise);
    await writeStarted;
    await expect(write).rejects.toThrow(/timed out/i);

    releaseWrite?.();
    await vi.waitFor(() => {
      const remaining = readdirSync(cacheDir);
      expect(remaining.filter((name) => name.startsWith(".waveform-"))).toEqual([]);
    });
  });

  // fails without the fix: concurrent writes on a wedged folder pile up fs calls instead of capping per folder.
  it("caps a wedged cache folder to one in-flight write and resumes once it clears", async () => {
    const { cacheDir } = tempCachePath();
    let releaseFirst: (() => void) | undefined;
    let firstEntered: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    const mkdtempSpy = vi.fn(async (prefix: string) => fsp.mkdtemp(prefix));
    const wedgedOps = {
      ...fsp,
      mkdtemp: mkdtempSpy,
      rename: async (from: string, to: string) => {
        if (!releaseFirst) {
          firstEntered?.();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        await fsp.rename(from, to);
      },
    };

    const first = writeWaveformCache(join(cacheDir, "a.json"), [0.1], WAVEFORM_CACHE_LIMITS, {
      ops: wedgedOps,
      timeoutMs: 30,
    });
    expect(first).toBeInstanceOf(Promise);
    await firstStarted;
    await expect(first).rejects.toThrow(/timed out/i);

    // While the first write is still wedged on this folder, additional cache writes bail without touching the drive.
    await expect(
      writeWaveformCache(join(cacheDir, "b.json"), [0.2], WAVEFORM_CACHE_LIMITS, {
        ops: wedgedOps,
        timeoutMs: 30,
      }),
    ).rejects.toThrow(/busy|timed out/i);
    expect(mkdtempSpy).toHaveBeenCalledTimes(1);

    releaseFirst?.();
    await vi.waitFor(async () => {
      await writeWaveformCache(join(cacheDir, "c.json"), [0.3], WAVEFORM_CACHE_LIMITS, {
        ops: fsp,
        timeoutMs: 2_000,
      });
      expect(JSON.parse(readFileSync(join(cacheDir, "c.json"), "utf8"))).toEqual([0.3]);
    });
  });
});
