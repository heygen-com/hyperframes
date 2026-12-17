// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildWaveformCacheKey,
  readCachedPeaks,
  scheduleWaveformCacheWrite,
  WAVEFORM_CACHE_LIMITS,
  writeWaveformCache,
} from "./waveform.js";
import { registerPeakRoutes } from "../routes/peaks.js";
import { stubAdapter } from "../routes/stubAdapter.test-helpers.js";

const dirs: string[] = [];
// Timeouts pass only when a test moves the clock, so a slow machine cannot end a write early.
beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempCachePath(name = "entry.json"): { dir: string; cacheDir: string; cachePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "hf-waveform-async-"));
  dirs.push(dir);
  const cacheDir = join(dir, ".waveform-cache");
  return { dir, cacheDir, cachePath: join(cacheDir, name) };
}

function tracking(): { track: (done: Promise<void>) => void; settled: () => Promise<unknown> } {
  const tracked: Promise<void>[] = [];
  return { track: (done) => tracked.push(done), settled: () => Promise.all(tracked) };
}

describe("writeWaveformCache async, bounded, and safe slow-folder behavior", () => {
  // fails without the fix: writeWaveformCache ran synchronously on the event loop.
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

  // fails on 94f578f8: timed-out job still called rename and readdir eviction after writeFile woke up.
  it("stops before publish and eviction after timeout, cleaning only its own staging dir", async () => {
    const { cacheDir, cachePath } = tempCachePath();
    let releaseWrite: (() => void) | undefined;
    let writeEntered: (() => void) | undefined;
    const writeStarted = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    const renameSpy = vi.fn(fsp.rename);
    const readdirSpy = vi.fn(fsp.readdir);
    const hungOps = {
      ...fsp,
      rename: renameSpy,
      readdir: readdirSpy,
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

    const { track, settled } = tracking();
    const write = writeWaveformCache(cachePath, [0.5], WAVEFORM_CACHE_LIMITS, {
      ops: hungOps,
      timeoutMs: 30,
      track,
    });
    expect(write).toBeInstanceOf(Promise);
    await writeStarted;
    vi.advanceTimersByTime(30);
    await expect(write).rejects.toThrow(/timed out/i);

    releaseWrite?.();
    await settled();
    expect(readdirSync(cacheDir).filter((name) => name.startsWith(".waveform-"))).toEqual([]);
    expect(renameSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();
  });

  // fails on 94f578f8: cacheDir was checked once, so late write still renamed into and pruned a replacement dir.
  it("refuses to publish or prune when the cache directory is replaced mid-write", async () => {
    const { dir, cacheDir, cachePath } = tempCachePath("new.json");
    let releaseWrite: (() => void) | undefined;
    let writeEntered: (() => void) | undefined;
    const writeStarted = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    const slowOps = {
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

    const write = writeWaveformCache(
      cachePath,
      [0.5],
      { entries: 1, bytes: 1_000 },
      {
        ops: slowOps,
        timeoutMs: 2_000,
      },
    );
    await writeStarted;

    const movedOld = join(dir, ".waveform-cache-old");
    renameSync(cacheDir, movedOld);
    mkdirSync(cacheDir, { mode: 0o700 });
    writeFileSync(join(cacheDir, "keep-1.json"), "[1]");
    writeFileSync(join(cacheDir, "keep-2.json"), "[2]");

    releaseWrite?.();
    await expect(write).rejects.toThrow(/replaced|directory/i);
    expect(readdirSync(cacheDir).sort()).toEqual(["keep-1.json", "keep-2.json"]);
  });

  // fails on 94f578f8: failed publication still ran dropEntriesPastCacheLimit in finally.
  it("does not prune existing cache entries when publication fails", async () => {
    const { cacheDir, cachePath } = tempCachePath("newest.json");
    mkdirSync(cacheDir, { mode: 0o700 });
    writeFileSync(join(cacheDir, "a.json"), "[0.1]");
    writeFileSync(join(cacheDir, "b.json"), "[0.2]");

    const failRenameOps = {
      ...fsp,
      rename: async () => {
        throw new Error("rename failed");
      },
    };
    await expect(
      writeWaveformCache(cachePath, [0.9], { entries: 1, bytes: 1_000 }, { ops: failRenameOps }),
    ).rejects.toThrow("rename failed");
    expect(readdirSync(cacheDir).sort()).toEqual(["a.json", "b.json"]);
  });

  // fails on 94f578f8: concurrent writes on a wedged folder or across distinct slow folders saturated the shared pool.
  it("caps wedged writes per folder and across distinct folders, resuming once cleared", async () => {
    const folderA = tempCachePath("a.json");
    const folderB = tempCachePath("b.json");
    const folderC = tempCachePath("c.json");
    const releases: Array<() => void> = [];
    const mkdtempSpy = vi.fn(async (prefix: string) => fsp.mkdtemp(prefix));

    function makeWedgedOps() {
      let entered: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const ops = {
        ...fsp,
        mkdtemp: mkdtempSpy,
        writeFile: async (
          path: string,
          data: string,
          options?: Parameters<typeof fsp.writeFile>[2],
        ) => {
          entered?.();
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
          await fsp.writeFile(path, data, options);
        },
      };
      return { ops, started };
    }

    const wedgeA = makeWedgedOps();
    const wedgeB = makeWedgedOps();
    const { track, settled } = tracking();
    const first = writeWaveformCache(folderA.cachePath, [0.1], WAVEFORM_CACHE_LIMITS, {
      ops: wedgeA.ops,
      timeoutMs: 30,
      track,
    });
    const second = writeWaveformCache(folderB.cachePath, [0.2], WAVEFORM_CACHE_LIMITS, {
      ops: wedgeB.ops,
      timeoutMs: 30,
      track,
    });
    await Promise.all([wedgeA.started, wedgeB.started]);
    vi.advanceTimersByTime(30);
    await Promise.all([
      expect(first).rejects.toThrow(/timed out/i),
      expect(second).rejects.toThrow(/timed out/i),
    ]);

    // Same folder bails without starting another op.
    await expect(
      writeWaveformCache(join(folderA.cacheDir, "a2.json"), [0.1], WAVEFORM_CACHE_LIMITS, {
        ops: wedgeA.ops,
        timeoutMs: 30,
      }),
    ).rejects.toThrow(/busy|timed out/i);
    // Distinct 3rd folder also bails while the global budget (2) is held by wedged work.
    await expect(
      writeWaveformCache(folderC.cachePath, [0.3], WAVEFORM_CACHE_LIMITS, {
        ops: { ...fsp, mkdtemp: mkdtempSpy },
        timeoutMs: 30,
      }),
    ).rejects.toThrow(/busy/i);
    expect(mkdtempSpy).toHaveBeenCalledTimes(2);

    for (const release of releases) release();
    await settled();
    await writeWaveformCache(folderC.cachePath, [0.3], WAVEFORM_CACHE_LIMITS, {
      ops: fsp,
      timeoutMs: 2_000,
    });
    expect(JSON.parse(readFileSync(folderC.cachePath, "utf8"))).toEqual([0.3]);
  });

  // fails on 94f578f8: parallel same-key writes serialized and ran two full publications instead of coalescing.
  it("coalesces parallel writes for the same cache path into one publication", async () => {
    const { cachePath } = tempCachePath("same.json");
    let releaseWrite: (() => void) | undefined;
    let writeEntered: (() => void) | undefined;
    const writeStarted = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    const mkdtempSpy = vi.fn(async (prefix: string) => fsp.mkdtemp(prefix));
    const slowOps = {
      ...fsp,
      mkdtemp: mkdtempSpy,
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

    const p1 = writeWaveformCache(cachePath, [0.4], WAVEFORM_CACHE_LIMITS, {
      ops: slowOps,
      timeoutMs: 2_000,
    });
    await writeStarted;
    const p2 = writeWaveformCache(cachePath, [0.4], WAVEFORM_CACHE_LIMITS, {
      ops: slowOps,
      timeoutMs: 2_000,
    });
    releaseWrite?.();
    await Promise.all([p1, p2]);
    expect(mkdtempSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(cachePath, "utf8"))).toEqual([0.4]);
  });

  // fails on 94f578f8: readCachedPeaks awaited utimes before returning cached peaks.
  it("returns cached peaks without waiting on a slow utimes touch", async () => {
    const { dir, cacheDir } = tempCachePath();
    mkdirSync(cacheDir, { mode: 0o700 });
    writeFileSync(join(dir, "audio.wav"), "audio");
    const cachePath = join(
      cacheDir,
      buildWaveformCacheKey("audio.wav", statSync(join(dir, "audio.wav"))),
    );
    writeFileSync(cachePath, "[0.1,0.9]");

    let releaseUtimes: (() => void) | undefined;
    const hungUtimes = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseUtimes = resolve;
        }),
    );

    const peaks = await readCachedPeaks(dir, cachePath, { utimes: hungUtimes });
    expect(peaks).toEqual([0.1, 0.9]);
    expect(hungUtimes).toHaveBeenCalledTimes(1);
    releaseUtimes?.();
  });

  // fails on 94f578f8: peaks route awaited writeWaveformCache before returning decoded bins.
  it("serves peaks route immediately while cache publication runs in the background", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-peaks-bg-"));
    dirs.push(dir);
    writeFileSync(join(dir, "talk.mp4"), "video");
    const cacheDir = join(dir, ".waveform-cache");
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
    const app = new Hono();
    const { track, settled } = tracking();
    registerPeakRoutes(app, stubAdapter(dir), async () => [0.2, 0.8], { ops: slowOps, track });

    const res = await app.request("http://localhost/projects/p/peaks/talk.mp4");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ binSeconds: 0.05, bins: [0.2, 0.8] });

    await renameStarted;
    expect(readdirSync(cacheDir).some((n) => n.startsWith(".waveform-"))).toBe(true);
    releaseRename?.();
    await settled();
    const files = readdirSync(cacheDir);
    expect(files.some((n) => n.endsWith(".json"))).toBe(true);
    expect(files.some((n) => n.startsWith(".waveform-"))).toBe(false);
  });

  // fails on c7f60ef3: cancellation was checked before awaiting lstat, so a slow final identity read still renamed.
  it("does not publish when the timeout expires during the final directory identity check", async () => {
    const { cacheDir, cachePath } = tempCachePath("late-id.json");
    let lstatCalls = 0;
    let releaseLstat: (() => void) | undefined;
    let lstatEntered: (() => void) | undefined;
    const lstatStarted = new Promise<void>((resolve) => {
      lstatEntered = resolve;
    });
    const renameSpy = vi.fn(fsp.rename);
    const slowIdOps = {
      ...fsp,
      rename: renameSpy,
      lstat: async (path: Parameters<typeof fsp.lstat>[0]) => {
        lstatCalls += 1;
        if (lstatCalls === 3) {
          lstatEntered?.();
          await new Promise<void>((resolve) => {
            releaseLstat = resolve;
          });
        }
        return fsp.lstat(path);
      },
    };

    const { track, settled } = tracking();
    const write = writeWaveformCache(cachePath, [0.5], WAVEFORM_CACHE_LIMITS, {
      ops: slowIdOps,
      timeoutMs: 30,
      track,
    });
    await lstatStarted;
    vi.advanceTimersByTime(30);
    await expect(write).rejects.toThrow(/timed out/i);

    // A timer can fire just before the monotonic deadline. Only the abort can stop rename then.
    const now = vi.spyOn(performance, "now").mockReturnValue(29);
    try {
      releaseLstat?.();
      await settled();
    } finally {
      now.mockRestore();
    }
    expect(readdirSync(cacheDir).filter((n) => n.startsWith(".waveform-"))).toEqual([]);
    expect(renameSpy).not.toHaveBeenCalled();
  });

  // fails on c7f60ef3: sameCacheDirectory treated two zero inodes as equal instead of failing closed.
  it("fails closed when directory inode identity cannot be established (ino === 0)", async () => {
    const { cachePath } = tempCachePath("zero-ino.json");
    const renameSpy = vi.fn(fsp.rename);
    const zeroInoOps = {
      ...fsp,
      rename: renameSpy,
      lstat: async (path: Parameters<typeof fsp.lstat>[0]) => {
        const stats = await fsp.lstat(path);
        return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ino: 0 });
      },
    };

    await expect(
      writeWaveformCache(cachePath, [0.5], WAVEFORM_CACHE_LIMITS, { ops: zeroInoOps }),
    ).rejects.toThrow(/directory|identity/i);
    expect(renameSpy).not.toHaveBeenCalled();
  });

  // fails on c7f60ef3: cache-hit utimes bypassed the shared I/O cap and deduplication.
  it("bounds and deduplicates background cache-hit utimes touches under the shared I/O budget", async () => {
    const mkEntry = (label: string) => {
      const { dir, cacheDir } = tempCachePath();
      mkdirSync(cacheDir, { mode: 0o700 });
      writeFileSync(join(dir, `${label}.wav`), "audio");
      const cachePath = join(
        cacheDir,
        buildWaveformCacheKey(`${label}.wav`, statSync(join(dir, `${label}.wav`))),
      );
      writeFileSync(cachePath, "[0.5]");
      return { dir, cachePath };
    };
    const e1 = mkEntry("one");
    const e2 = mkEntry("two");
    const e3 = mkEntry("three");
    const releases: Array<() => void> = [];
    const hungUtimes = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        }),
    );

    try {
      await readCachedPeaks(e1.dir, e1.cachePath, { utimes: hungUtimes });
      await readCachedPeaks(e1.dir, e1.cachePath, { utimes: hungUtimes });
      await readCachedPeaks(e2.dir, e2.cachePath, { utimes: hungUtimes });
      await readCachedPeaks(e3.dir, e3.cachePath, { utimes: hungUtimes });
      expect(hungUtimes).toHaveBeenCalledTimes(2);
    } finally {
      for (const release of releases) release();
    }
  });

  // fails on 7dc1de99: when the monotonic deadline passes before the timer runs, rename still ran.
  it("does not publish when the monotonic deadline elapses before the timeout callback runs", async () => {
    const { cacheDir, cachePath } = tempCachePath("late-clock.json");
    let now = 1_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    let wroteFile = false;
    const renameSpy = vi.fn(fsp.rename);
    const lateClockOps = {
      ...fsp,
      rename: renameSpy,
      writeFile: async (...args: Parameters<typeof fsp.writeFile>) => {
        await fsp.writeFile(...args);
        wroteFile = true;
      },
      lstat: async (path: Parameters<typeof fsp.lstat>[0]) => {
        const stats = await fsp.lstat(path);
        // Simulate event-loop delay: final identity read returns past the 5_000 ms deadline before the timer fires.
        if (wroteFile) now += 5_075;
        return stats;
      },
    };
    let tracked: Promise<void> | undefined;
    try {
      await expect(
        writeWaveformCache(cachePath, [0.5], WAVEFORM_CACHE_LIMITS, {
          ops: lateClockOps,
          timeoutMs: 5_000,
          track: (done) => {
            tracked = done;
          },
        }),
      ).rejects.toThrow(/timed out/i);
      await tracked;
      expect(renameSpy).not.toHaveBeenCalled();
      expect(readdirSync(cacheDir).filter((n) => n.startsWith(".waveform-"))).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  // fails on 7dc1de99: scheduleWaveformCacheWrite tracks the timeout-raced promise, not underlying cleanup.
  it("tracks underlying background cleanup after a scheduled write times out", async () => {
    const { cachePath } = tempCachePath("track-after-timeout.json");
    let releaseWrite!: () => void;
    let writeEntered!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    let cleanupFinished = false;
    const tracked: Promise<void>[] = [];

    scheduleWaveformCacheWrite(cachePath, [0.5], {
      timeoutMs: 20,
      track: (done) => tracked.push(done),
      ops: {
        ...fsp,
        writeFile: async (...args) => {
          await new Promise<void>((resolve) => {
            releaseWrite = resolve;
            writeEntered();
          });
          return fsp.writeFile(...args);
        },
        rm: async (...args) => {
          await fsp.rm(...args);
          cleanupFinished = true;
        },
      },
    });

    try {
      await writeStarted;
      vi.advanceTimersByTime(20);
      await expect(
        writeWaveformCache(cachePath, [0.5], WAVEFORM_CACHE_LIMITS, { ops: fsp }),
      ).rejects.toThrow(/busy/i);
      let settledEarly = false;
      void Promise.all(tracked).then(() => {
        settledEarly = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(settledEarly).toBe(false);

      releaseWrite();
      await Promise.all(tracked);
      expect(cleanupFinished).toBe(true);
    } finally {
      releaseWrite?.();
    }
  });

  // fails on 5ae66c28: advancing the clock after the async identity check still started rename past deadline.
  it("never starts rename after deadline when the clock advances after the identity read", async () => {
    const { cacheDir, cachePath } = tempCachePath("microtask-gap.json");
    let now = 1_000;
    const deadline = now + 5_000;
    let wroteFile = false;
    let scheduledAdvance = false;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => {
      if (wroteFile && !scheduledAdvance) {
        scheduledAdvance = true;
        queueMicrotask(() => {
          now += 5_075;
        });
      }
      return now;
    });
    let renameStartedAt: number | undefined;
    const ops = {
      ...fsp,
      writeFile: async (...args: Parameters<typeof fsp.writeFile>) => {
        await fsp.writeFile(...args);
        wroteFile = true;
      },
      rename: async (...args: Parameters<typeof fsp.rename>) => {
        renameStartedAt = now;
        return fsp.rename(...args);
      },
    };
    let tracked: Promise<void> | undefined;
    try {
      await expect(
        writeWaveformCache(cachePath, [0.5], WAVEFORM_CACHE_LIMITS, {
          ops,
          timeoutMs: 5_000,
          track: (done) => {
            tracked = done;
          },
        }),
      ).rejects.toThrow(/timed out/i);
      await tracked;
      if (renameStartedAt !== undefined) expect(renameStartedAt).toBeLessThan(deadline);
      expect(readdirSync(cacheDir).filter((n) => n.startsWith(".waveform-"))).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  // fails on 5ae66c28: JSON.stringify ran after the deadline check, so writeFile still started past deadline.
  it("serializes peaks before the final writeFile deadline check so slow serialization cannot start writeFile", async () => {
    const { cacheDir, cachePath } = tempCachePath("serialize-past-deadline.json");
    let now = 1_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    const writeFileSpy = vi.fn(fsp.writeFile);
    const renameSpy = vi.fn(fsp.rename);
    const slowPeaks = [
      {
        toJSON() {
          now += 5_075;
          return 0.5;
        },
      } as unknown as number,
    ];
    let tracked: Promise<void> | undefined;
    try {
      await expect(
        writeWaveformCache(cachePath, slowPeaks, WAVEFORM_CACHE_LIMITS, {
          ops: { ...fsp, writeFile: writeFileSpy, rename: renameSpy },
          timeoutMs: 5_000,
          track: (done) => {
            tracked = done;
          },
        }),
      ).rejects.toThrow(/timed out/i);
      await tracked;
      expect(writeFileSpy).not.toHaveBeenCalled();
      expect(renameSpy).not.toHaveBeenCalled();
      expect(readdirSync(cacheDir).filter((n) => n.startsWith(".waveform-"))).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  // fails on 5ae66c28: an already-submitted rename finishing after deadline before the timer ran resolved ok.
  it("rejects primary and coalesced callers when a submitted rename finishes after their deadlines", async () => {
    const { cacheDir, cachePath } = tempCachePath("late-rename-finish.json");
    let now = 1_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    let releaseRename!: () => void;
    let renameEntered!: () => void;
    const renameStarted = new Promise<void>((resolve) => {
      renameEntered = resolve;
    });
    const ops = {
      ...fsp,
      rename: async (...args: Parameters<typeof fsp.rename>) => {
        await new Promise<void>((resolve) => {
          releaseRename = resolve;
          renameEntered();
        });
        now += 5_075;
        return fsp.rename(...args);
      },
    };
    let tracked: Promise<void> | undefined;
    try {
      const primary = writeWaveformCache(cachePath, [0.5], WAVEFORM_CACHE_LIMITS, {
        ops,
        timeoutMs: 5_000,
        track: (done) => {
          tracked = done;
        },
      });
      await renameStarted;
      const joiner = writeWaveformCache(cachePath, [0.5], WAVEFORM_CACHE_LIMITS, {
        ops,
        timeoutMs: 2_000,
      });
      releaseRename();
      await expect(primary).rejects.toThrow(/timed out/i);
      await expect(joiner).rejects.toThrow(/timed out/i);
      await tracked;
      expect(readdirSync(cacheDir).filter((n) => n.startsWith(".waveform-"))).toEqual([]);
      // Verify the late-settling write released its slot cleanly without leaking wedgedGlobalWrites.
      await expect(
        writeWaveformCache(join(cacheDir, "next.json"), [0.25], WAVEFORM_CACHE_LIMITS, {
          ops: fsp,
          timeoutMs: 5_000,
        }),
      ).resolves.toBeUndefined();
    } finally {
      releaseRename?.();
      nowSpy.mockRestore();
    }
  });

  // fails on 5ae66c28: a shorter-deadline coalesced joiner resolved late or could disturb the shared write.
  it("times out a shorter-deadline coalesced joiner while letting the primary succeed without wedging the slot", async () => {
    const { cacheDir, cachePath } = tempCachePath("joiner-timeout-primary-ok.json");
    let releaseRename!: () => void;
    let renameEntered!: () => void;
    const renameStarted = new Promise<void>((resolve) => {
      renameEntered = resolve;
    });
    const ops = {
      ...fsp,
      rename: async (...args: Parameters<typeof fsp.rename>) => {
        await new Promise<void>((resolve) => {
          releaseRename = resolve;
          renameEntered();
        });
        return fsp.rename(...args);
      },
    };
    let tracked: Promise<void> | undefined;
    try {
      const primary = writeWaveformCache(cachePath, [0.5], WAVEFORM_CACHE_LIMITS, {
        ops,
        timeoutMs: 5_000,
        track: (done) => {
          tracked = done;
        },
      });
      await renameStarted;
      // The joiner times out while the primary's rename is still in flight.
      const joiner = writeWaveformCache(cachePath, [0.5], WAVEFORM_CACHE_LIMITS, {
        ops,
        timeoutMs: 20,
      });
      vi.advanceTimersByTime(20);
      await expect(joiner).rejects.toThrow(/timed out/i);

      releaseRename();
      await expect(primary).resolves.toBeUndefined();
      await tracked;
      expect(JSON.parse(readFileSync(cachePath, "utf-8"))).toEqual([0.5]);
      // Confirm the folder slot is not wedged after the joiner timed out.
      await expect(
        writeWaveformCache(join(cacheDir, "after-joiner.json"), [0.75], WAVEFORM_CACHE_LIMITS, {
          ops: fsp,
          timeoutMs: 5_000,
        }),
      ).resolves.toBeUndefined();
    } finally {
      releaseRename?.();
    }
  });
});
