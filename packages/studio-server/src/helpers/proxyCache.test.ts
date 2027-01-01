import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupProxyCache } from "./proxyCache.js";

const tempDirs: string[] = [];

function cacheDir(): string {
  const root = mkdtempSync(join(tmpdir(), "hf-proxy-cache-"));
  tempDirs.push(root);
  const cache = join(root, ".transcode-cache");
  mkdirSync(cache);
  return cache;
}

/** A proxy path named the way the transcoder names one. */
const proxy = (cache: string, label: string, extension = ".mp4") =>
  join(cache, `${createHash("sha256").update(label).digest("hex")}${extension}`);

function writeEntry(path: string, bytes: number, modifiedAt: number): void {
  writeFileSync(path, Buffer.alloc(bytes));
  const date = new Date(modifiedAt);
  utimesSync(path, date, date);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("cleanupProxyCache", () => {
  // fails without the fix: the sweep reads every lock, and one it cannot read ends the whole sweep.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a lock nobody can read stops no removal that does not depend on it",
    async () => {
      const cache = cacheDir();
      const now = Date.now();
      const longAgo = now - 40 * 24 * 60 * 60 * 1000;
      const deadPid = 2 ** 22 + 7;
      const staged = join(cache, `.in-${deadPid}-${randomUUID()}-${"a".repeat(64)}.mov`);
      const expired = proxy(cache, "expired");
      writeEntry(staged, 4, longAgo);
      writeEntry(expired, 4, longAgo);
      const unreadable = join(cache, `.lock-${basename(proxy(cache, "other"))}`);
      writeFileSync(unreadable, "12345");
      chmodSync(unreadable, 0);

      await cleanupProxyCache(cache, { now, minSweepIntervalMs: 0 });

      expect(existsSync(staged)).toBe(false);
      expect(existsSync(expired)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "removes nothing from the folder a linked .transcode-cache points at",
    async () => {
      const project = mkdtempSync(join(tmpdir(), "hf-proxy-cache-project-"));
      const outside = mkdtempSync(join(tmpdir(), "hf-proxy-cache-outside-"));
      tempDirs.push(project, outside);
      const now = 1_800_000_000_000;
      const theirs = proxy(outside, "someone-elses-file");
      writeEntry(theirs, 4, now - 31 * 24 * 60 * 60 * 1000);
      symlinkSync(outside, join(project, ".transcode-cache"));

      const result = await cleanupProxyCache(join(project, ".transcode-cache"), {
        now,
        maxBytes: Number.POSITIVE_INFINITY,
        maxIdleMs: 60 * 60 * 1000,
        minSweepIntervalMs: 0,
      });

      expect(result.removed).toEqual([]);
      expect(existsSync(theirs)).toBe(true);
    },
  );

  it("removes idle and oldest entries until the cache is within its byte budget", async () => {
    const cache = cacheDir();
    const now = 1_800_000_000_000;
    const expired = proxy(cache, "expired");
    const oldest = proxy(cache, "oldest");
    const newest = proxy(cache, "newest");
    writeEntry(expired, 4, now - 31 * 24 * 60 * 60 * 1000);
    writeEntry(oldest, 6, now - 3_000);
    writeEntry(newest, 6, now - 1_000);

    const result = await cleanupProxyCache(cache, {
      now,
      maxBytes: 8,
      maxIdleMs: 30 * 24 * 60 * 60 * 1000,
      minSweepIntervalMs: 0,
    });

    expect(result.removed).toEqual([expired, oldest]);
    expect(result.bytesAfter).toBe(6);
    expect(existsSync(expired)).toBe(false);
    expect(existsSync(oldest)).toBe(false);
    expect(existsSync(newest)).toBe(true);
  });

  // Fails without the fix: the first copy the system would not let go rejected the whole cleanup, so nothing after it
  // in the folder was looked at, and the same error came back on every sweep.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a copy the system won't let go of and finishes the sweep",
    async () => {
      const cache = cacheDir();
      const now = 1_800_000_000_000;
      const idle = now - 31 * 24 * 60 * 60 * 1000;
      const first = proxy(cache, "first");
      const second = proxy(cache, "second");
      writeEntry(first, 4, idle);
      writeEntry(second, 4, idle);
      chmodSync(cache, 0o555);
      try {
        const result = await cleanupProxyCache(cache, {
          now,
          maxIdleMs: 30 * 24 * 60 * 60 * 1000,
          minSweepIntervalMs: 0,
        });
        expect(result.removed).toEqual([]);
        expect(result.bytesAfter).toBe(8);
      } finally {
        chmodSync(cache, 0o755);
      }
      expect(existsSync(first)).toBe(true);
      expect(existsSync(second)).toBe(true);
    },
  );

  it("counts the cached still frames toward the budget and sweeps them with the copies", async () => {
    const cache = cacheDir();
    const now = 1_800_000_000_000;
    const oldStill = proxy(cache, "old-still", ".jpg");
    const copy = proxy(cache, "copy");
    writeEntry(oldStill, 6, now - 3_000);
    writeEntry(copy, 6, now - 1_000);

    const result = await cleanupProxyCache(cache, {
      now,
      maxBytes: 8,
      maxIdleMs: 30 * 24 * 60 * 60 * 1000,
      minSweepIntervalMs: 0,
    });

    expect(result.removed).toEqual([oldStill]);
    expect(existsSync(oldStill)).toBe(false);
    expect(existsSync(copy)).toBe(true);
  });

  it("reports the same removals in a dry run and removes nothing", async () => {
    const cache = cacheDir();
    const now = 1_800_000_000_000;
    const idle = proxy(cache, "idle");
    const older = proxy(cache, "older");
    const recent = proxy(cache, "recent");
    writeEntry(idle, 4, now - 2 * 60 * 60 * 1000);
    writeEntry(older, 3, now - 10_000);
    writeEntry(recent, 6, now - 1_000);
    const options = { now, maxBytes: 7, maxIdleMs: 60 * 60 * 1000, minSweepIntervalMs: 0 };

    const planned = await cleanupProxyCache(cache, { ...options, dryRun: true });
    expect(existsSync(idle)).toBe(true);
    expect(await cleanupProxyCache(cache, options)).toEqual(planned);
    expect(planned).toMatchObject({ removed: [idle, older], bytesBefore: 13, bytesAfter: 6 });
    expect(existsSync(idle)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });

  it("counts and evicts WebM proxies alongside MP4 proxies", async () => {
    const cache = cacheDir();
    const now = 1_800_000_000_000;
    const webm = proxy(cache, "alpha", ".webm");
    const mp4 = proxy(cache, "opaque");
    writeEntry(webm, 6, now - 2_000);
    writeEntry(mp4, 6, now - 1_000);

    const result = await cleanupProxyCache(cache, {
      now,
      maxBytes: 6,
      maxIdleMs: 10_000,
      minSweepIntervalMs: 0,
    });

    expect(result.bytesBefore).toBe(12);
    expect(result.removed).toEqual([webm]);
    expect(result.bytesAfter).toBe(6);
  });

  it("preserves in-flight entries and removes stale temporary files", async () => {
    const cache = cacheDir();
    const now = 1_800_000_000_000;
    const inFlight = proxy(cache, "active");
    const staleTemp = join(cache, `.tmp-${randomUUID()}-${basename(inFlight)}`);
    writeEntry(inFlight, 12, now - 40 * 24 * 60 * 60 * 1000);
    writeEntry(staleTemp, 3, now - 2 * 60 * 60 * 1000);

    const result = await cleanupProxyCache(cache, {
      now,
      maxBytes: 1,
      maxIdleMs: 30 * 24 * 60 * 60 * 1000,
      staleTempMs: 60 * 60 * 1000,
      minSweepIntervalMs: 0,
      protectedPaths: new Set([inFlight]),
    });

    expect(result.removed).toEqual([staleTemp]);
    expect(result.bytesAfter).toBe(12);
    expect(existsSync(inFlight)).toBe(true);
  });

  it("sweeps stale pieces of a stopped long copy, but not while its copy runs or within the hour", async () => {
    const cache = cacheDir();
    const now = 1_800_000_000_000;
    const hour = 60 * 60 * 1000;
    const key = basename(proxy(cache, "long"), ".mp4");
    const runningKey = basename(proxy(cache, "running"), ".mp4");
    const tag = "0123456789abcdef".repeat(2);
    const stalePiece = join(cache, `.part-${key}-${tag}-0.mp4`);
    const stalePieceTemp = join(cache, `.tmp-${randomUUID()}-.part-${key}-${tag}-1.mp4`);
    const untaggedPiece = join(cache, `.part-${key}-3.mp4`);
    const freshPiece = join(cache, `.part-${key}-${tag}-2.mp4`);
    const runningPiece = join(cache, `.part-${runningKey}-${tag}-0.mp4`);
    writeEntry(stalePiece, 3, now - 2 * hour);
    writeEntry(untaggedPiece, 3, now - 2 * hour);
    writeEntry(stalePieceTemp, 3, now - 2 * hour);
    writeEntry(freshPiece, 3, now - 11 * 60 * 1000);
    writeEntry(runningPiece, 3, now - 2 * hour);

    const result = await cleanupProxyCache(cache, {
      now,
      staleTempMs: 10 * 60 * 1000,
      minSweepIntervalMs: 0,
      protectedPaths: new Set([join(cache, `${runningKey}.mp4`)]),
    });

    expect(result.removed.sort()).toEqual([stalePiece, stalePieceTemp, untaggedPiece].sort());
    expect(existsSync(freshPiece)).toBe(true);
    expect(existsSync(runningPiece)).toBe(true);
  });

  it("sweeps old-style pieces even while that copy runs, and pieces dated in the future", async () => {
    const cache = cacheDir();
    const now = 1_800_000_000_000;
    const hour = 60 * 60 * 1000;
    const runningKey = basename(proxy(cache, "running"), ".mp4");
    const stoppedKey = basename(proxy(cache, "stopped"), ".mp4");
    const tag = "0123456789abcdef".repeat(2);
    const untagged = join(cache, `.part-${runningKey}-0.mp4`);
    const ownPiece = join(cache, `.part-${runningKey}-${tag}-1.mp4`);
    const futureDated = join(cache, `.part-${stoppedKey}-${tag}-0.mp4`);
    writeEntry(untagged, 3, now - 2 * hour);
    writeEntry(ownPiece, 3, now - 2 * hour);
    writeEntry(futureDated, 3, now + 365 * 24 * hour);

    const result = await cleanupProxyCache(cache, {
      now,
      staleTempMs: 10 * 60 * 1000,
      minSweepIntervalMs: 0,
      protectedPaths: new Set([join(cache, `${runningKey}.mp4`)]),
    });

    expect(result.removed.sort()).toEqual([futureDated, untagged].sort());
    expect(existsSync(ownPiece)).toBe(true);
  });

  it("never removes a file the transcoder did not name, even from an idle cache over budget", async () => {
    const cache = cacheDir();
    const now = 1_800_000_000_000;
    const userFiles = [join(cache, "holiday.mp4"), join(cache, ".tmp-notes.mp4")];
    for (const path of userFiles) writeEntry(path, 4, now - 40 * 24 * 60 * 60 * 1000);

    const result = await cleanupProxyCache(cache, {
      now,
      maxBytes: 0,
      maxIdleMs: 1,
      staleTempMs: 1,
      minSweepIntervalMs: 0,
    });

    expect(result.removed).toEqual([]);
    for (const path of userFiles) expect(existsSync(path)).toBe(true);
  });

  it("returns to its caller before it reads or removes anything in the folder", async () => {
    const cache = cacheDir();
    const now = 1_800_000_000_000;
    const old = proxy(cache, "old");
    writeEntry(old, 4, now - 40 * 24 * 60 * 60 * 1000);

    const sweep = cleanupProxyCache(cache, { now, maxIdleMs: 1, minSweepIntervalMs: 0 });
    expect(existsSync(old)).toBe(true);

    expect((await sweep).removed).toEqual([old]);
    expect(existsSync(old)).toBe(false);
  });

  it("rate-limits repeated directory sweeps", async () => {
    const cache = cacheDir();
    const path = proxy(cache, "entry");
    writeEntry(path, 2, 1_000);

    const first = await cleanupProxyCache(cache, {
      now: 2_000,
      maxBytes: 10,
      maxIdleMs: 10_000,
      minSweepIntervalMs: 5_000,
    });
    const second = await cleanupProxyCache(cache, {
      now: 3_000,
      maxBytes: 1,
      maxIdleMs: 10_000,
      minSweepIntervalMs: 5_000,
    });

    expect(first.skipped).toBe(false);
    expect(second.skipped).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  it("keeps recently staged .evict leftovers and sweeps aged ones by ctime", async () => {
    const cache = cacheDir();
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const stagedEvict = join(cache, `.evict-${randomUUID()}-${basename(proxy(cache, "evict"))}`);
    writeEntry(stagedEvict, 4, now - 40 * 24 * hour);

    const first = await cleanupProxyCache(cache, {
      now,
      staleTempMs: hour,
      minSweepIntervalMs: 0,
    });
    expect(first.removed).toEqual([]);
    expect(existsSync(stagedEvict)).toBe(true);

    const second = await cleanupProxyCache(cache, {
      now: now + 2 * hour,
      staleTempMs: hour,
      minSweepIntervalMs: 0,
    });
    expect(second.removed).toEqual([stagedEvict]);
    expect(existsSync(stagedEvict)).toBe(false);
  });
});
