import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const slow = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
  reads: 0,
  /** Holds the sweep's read of the copy locks, its last wait on the disk before it removes anything. */
  holdLocks: null as { until: Promise<void>; reached: boolean } | null,
  /** The removal of this path fails with a disk error. */
  unremovable: null as string | null,
  /** The removal of this path is refused as a file open elsewhere on Windows is. */
  held: null as string | null,
  /** Another process removes this path just as the sweep unlinks it. */
  goneAtUnlink: null as string | null,
  /** Each removal takes this long; `firedAt`: removals done when a timer queued at the first one ran. */
  unlinkMs: 0,
  unlinks: 0,
  firedAt: -1,
  /** Runs once, at the first pause the sweep takes after its last look at `path` (not its inventory read). */
  afterLastLook: null as {
    path: string;
    folder: string;
    run: () => void;
    reads: number;
    looked: boolean;
    fired: boolean;
  } | null,
  /** Runs once right after `rename(path, stagedPath)` completes. */
  afterRename: null as {
    path: string;
    run: () => void;
    fired: boolean;
  } | null,
  /** Error code to throw from `fs/promises.link` (e.g. `EPERM` on exFAT/FAT32). */
  linkErrorCode: null as string | null,
  /** The stat of this path fails as an unreadable disk does. */
  unreadable: null as string | null,
  blocking: [] as string[],
}));

/** Whether `path` is `target` or its `.evict-<uuid>-<basename>` staged copy in the same directory. */
function matchesTarget(path: string, target: string | null): boolean {
  if (!target) return false;
  return (
    path === target ||
    (basename(path).startsWith(".evict-") && basename(path).endsWith(`-${basename(target)}`))
  );
}

/** What a slow or contended disk does to one blocking removal of `path`. */
function slowUnlink(path: string, rmSyncFn: typeof import("node:fs").rmSync): void {
  if (path === slow.unremovable) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
  if (path === slow.held)
    throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  if (path === slow.goneAtUnlink) rmSyncFn(path, { force: true });
  if (!slow.unlinkMs) return;
  if (slow.unlinks++ === 0) setTimeout(() => (slow.firedAt = slow.unlinks), 0);
  const until = Date.now() + slow.unlinkMs;
  while (Date.now() < until);
}

/** What a slow or contended disk does to one async removal of `path`. */
async function slowUnlinkAsync(
  path: string,
  rmSyncFn: typeof import("node:fs").rmSync,
): Promise<void> {
  if (matchesTarget(path, slow.unremovable))
    throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
  if (matchesTarget(path, slow.held))
    throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  if (matchesTarget(path, slow.goneAtUnlink)) rmSyncFn(path, { force: true });
  if (!slow.unlinkMs) return;
  if (slow.unlinks++ === 0) setTimeout(() => (slow.firedAt = slow.unlinks), 0);
  await new Promise((resolve) => setTimeout(resolve, slow.unlinkMs));
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const names = [
    "readdirSync",
    "readFileSync",
    "statSync",
    "lstatSync",
    "existsSync",
    "unlinkSync",
  ] as const;
  const counted = Object.fromEntries(
    names.map((name) => [
      name,
      (...args: unknown[]) => {
        const path = String(args[0]);
        slow.blocking.push(`${name} ${path}`);
        if (name === "statSync" && path === slow.afterLastLook?.path)
          slow.afterLastLook.looked = true;
        if (name === "unlinkSync") slowUnlink(path, actual.rmSync);
        return (actual[name] as (...a: unknown[]) => unknown)(...args);
      },
    ]),
  );
  return { ...actual, ...counted, default: { ...actual, ...counted } };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
    slow.reads += 1;
    if (slow.gate) await slow.gate;
    if (slow.holdLocks && slow.reads === 2) {
      slow.holdLocks.reached = true;
      await slow.holdLocks.until;
    }
    return actual.readdir(...args);
  }) as typeof actual.readdir;
  const stat = (async (...args: Parameters<typeof actual.stat>) => {
    if (String(args[0]) === slow.unreadable)
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const found = await actual.stat(...args);
    const look = slow.afterLastLook;
    if (look && String(args[0]) === look.path && ++look.reads > 1) look.looked = true;
    return found;
  }) as typeof actual.stat;
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    const found = await actual.lstat(...args);
    if (String(args[0]) === slow.afterLastLook?.folder) firePause();
    return found;
  }) as typeof actual.lstat;
  const rename = (async (...args: Parameters<typeof actual.rename>) => {
    const look = slow.afterLastLook;
    if (look && String(args[0]) === look.path) {
      look.looked = true;
      firePause();
    }
    const result = await actual.rename(...args);
    const afterRename = slow.afterRename;
    if (afterRename && !afterRename.fired && String(args[0]) === afterRename.path) {
      afterRename.fired = true;
      afterRename.run();
    }
    return result;
  }) as typeof actual.rename;
  const link = (async (...args: Parameters<typeof actual.link>) => {
    if (slow.linkErrorCode) {
      throw Object.assign(new Error(`${slow.linkErrorCode}: link unsupported`), {
        code: slow.linkErrorCode,
      });
    }
    return actual.link(...args);
  }) as typeof actual.link;
  const unlink = (async (...args: Parameters<typeof actual.unlink>) => {
    await slowUnlinkAsync(String(args[0]), (await import("node:fs")).rmSync);
    return actual.unlink(...args);
  }) as typeof actual.unlink;
  const fake = { readdir, stat, lstat, rename, link, unlink };
  return { ...actual, ...fake, default: { ...actual, ...fake } };
});

function firePause(): void {
  const look = slow.afterLastLook;
  if (!look?.looked || look.fired) return;
  look.fired = true;
  look.run();
}

const realSetImmediate = globalThis.setImmediate;
/** The sweep's own turns between files are pauses too. */
function pauseAtSweepTurns(): void {
  vi.spyOn(globalThis, "setImmediate").mockImplementation(((
    callback: () => void,
    ...rest: unknown[]
  ) => {
    if (new Error().stack?.includes("evictCacheEntries")) firePause();
    return realSetImmediate(callback, ...rest);
  }) as typeof setImmediate);
}

const { cleanupProxyCache } = await import("./proxyCache.js");
const roots: string[] = [];

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const TWO_HOURS = 2 * 60 * 60 * 1000;
const DEAD_PID = 2 ** 22 + 7;
const hex = (seed: string, length = 64) =>
  createHash("sha256").update(seed).digest("hex").slice(0, length);

/** An old file named `name` in `cache`, last changed `age` ms before NOW. */
function oldFile(cache: string, name: string, age = 40 * DAY, bytes = 4): string {
  const path = join(cache, name);
  writeFileSync(path, Buffer.alloc(bytes));
  utimesSync(path, new Date(NOW - age), new Date(NOW - age));
  return path;
}

function cacheWithOldProxy(): { cache: string; old: string } {
  const root = mkdtempSync(join(tmpdir(), "hf-proxy-cache-slow-"));
  roots.push(root);
  const cache = join(root, ".transcode-cache");
  mkdirSync(cache);
  return { cache, old: oldFile(cache, `${hex(root)}.mp4`) };
}

/** Holds the sweep at its lock read, its last wait before removals, which an aged staged input makes it do. */
function holdLockRead(cache: string): () => void {
  oldFile(cache, `.in-${DEAD_PID}-${randomUUID()}-${hex("staged")}.mov`, TWO_HOURS);
  let release = () => {};
  slow.holdLocks = { until: new Promise((resolve) => (release = resolve)), reached: false };
  return release;
}

const idleSweep = { now: NOW, maxIdleMs: 1, minSweepIntervalMs: 0 };

afterEach(() => {
  slow.gate = null;
  slow.reads = 0;
  slow.holdLocks = null;
  slow.goneAtUnlink = null;
  slow.unremovable = null;
  slow.held = null;
  slow.unlinkMs = 0;
  slow.unlinks = 0;
  slow.firedAt = -1;
  slow.unreadable = null;
  slow.afterLastLook = null;
  slow.afterRename = null;
  slow.linkErrorCode = null;
  vi.restoreAllMocks();
  slow.blocking = [];
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("cleanupProxyCache on a slow disk", () => {
  it("runs one sweep at a time: another asked while one waits on the disk is skipped", async () => {
    const first = cacheWithOldProxy();
    const second = cacheWithOldProxy();
    let release = () => {};
    slow.gate = new Promise((resolve) => (release = resolve));

    const waiting = cleanupProxyCache(first.cache, idleSweep);
    await vi.waitFor(() => expect(slow.reads).toBe(1));
    const meanwhile = await cleanupProxyCache(second.cache, idleSweep);
    release();

    expect(meanwhile.skipped).toBe(true);
    expect(slow.reads).toBe(1);
    expect((await waiting).removed).toEqual([first.old]);
    expect((await cleanupProxyCache(second.cache, idleSweep)).removed).toEqual([second.old]);
  });

  it("keeps a file touched after the sweep read the folder", async () => {
    const { cache, old } = cacheWithOldProxy();
    const release = holdLockRead(cache);

    const sweep = cleanupProxyCache(cache, idleSweep);
    await vi.waitFor(() => expect(slow.holdLocks?.reached).toBe(true));
    utimesSync(old, new Date(NOW), new Date(NOW));
    release();

    expect((await sweep).removed).not.toContain(old);
  });

  it("keeps a piece whose copy is claimed after the sweep read the folder", async () => {
    const { cache } = cacheWithOldProxy();
    const output = join(cache, `${hex("output")}.mp4`);
    const piece = oldFile(cache, `.part-${hex("output")}-${hex("version", 32)}-0.mp4`, TWO_HOURS);
    const claimed = new Set<string>();
    const release = holdLockRead(cache);

    const sweep = cleanupProxyCache(cache, {
      now: NOW,
      minSweepIntervalMs: 0,
      protectedPaths: claimed,
    });
    await vi.waitFor(() => expect(slow.holdLocks?.reached).toBe(true));
    claimed.add(output);
    release();

    expect((await sweep).removed).not.toContain(piece);
  });

  // fails without the fix: a last check of the time alone removes a new file that carries the old time.
  it("keeps a file replaced after the folder was read, even with the old time and size", async () => {
    const { cache, old } = cacheWithOldProxy();
    const release = holdLockRead(cache);

    const sweep = cleanupProxyCache(cache, idleSweep);
    await vi.waitFor(() => expect(slow.holdLocks?.reached).toBe(true));
    renameSync(oldFile(cache, ".replacement"), old);
    release();

    expect((await sweep).removed).not.toContain(old);
  });

  // fails without the fix: a missing file at removal ended the sweep before the next file.
  it("goes on past a file another process removes at the same moment", async () => {
    const { cache, old } = cacheWithOldProxy();
    const later = oldFile(cache, `${hex("later")}.mp4`, 39 * DAY);
    slow.goneAtUnlink = old;

    expect((await cleanupProxyCache(cache, idleSweep)).removed).toEqual([later]);
  });

  // fails without the fix: every stat error read as a missing file, so a failing disk looked like a clean sweep.
  it("fails when a file cannot be read, rather than reporting a clean sweep", async () => {
    const { cache, old } = cacheWithOldProxy();
    slow.unreadable = old;

    await expect(cleanupProxyCache(cache, idleSweep)).rejects.toThrow(/EACCES/);
  });

  // fails without the fix: the copy-lock check and the link check read the disk with blocking calls.
  it("walks the folder, reads its locks, and removes files with no blocking call", async () => {
    const { cache } = cacheWithOldProxy();
    const staged = oldFile(
      cache,
      `.in-${process.pid}-${randomUUID()}-${hex("input")}.mov`,
      TWO_HOURS,
    );
    writeFileSync(join(cache, `.lock-${hex("other")}.mp4`), String(process.pid + 1));
    slow.blocking = [];

    const swept = await cleanupProxyCache(cache, {
      now: NOW,
      minSweepIntervalMs: 0,
      staleTempMs: 60_000,
    });

    expect(swept.removed).toContain(staged);
    expect(slow.blocking).toEqual([]);
  });

  // fails without the fix: every sweep read every lock marker, and a folder among them failed it.
  it("an ordinary eviction reads no lock, and a stray lock folder stops nothing", async () => {
    const { cache, old } = cacheWithOldProxy();
    mkdirSync(join(cache, `.lock-${hex("stray")}.mp4`));

    expect((await cleanupProxyCache(cache, idleSweep)).removed).toEqual([old]);
    expect(slow.reads).toBe(1);
  });

  // fails without the fix: each staged input re-read every lock before its removal.
  it("reads the locks once for a sweep, however many staged inputs it removes", async () => {
    const { cache } = cacheWithOldProxy();
    for (const n of [1, 2, 3])
      oldFile(cache, `.in-${DEAD_PID}-${randomUUID()}-${hex(`in${n}`)}.mov`, TWO_HOURS);
    mkdirSync(join(cache, `.lock-${hex("stray")}.mp4`));
    writeFileSync(join(cache, `.lock-${hex("other")}.mp4`), String(DEAD_PID + 1));

    const swept = await cleanupProxyCache(cache, {
      now: NOW,
      minSweepIntervalMs: 0,
      staleTempMs: 60_000,
    });

    expect(swept.removed.filter((path) => path.includes(".in-"))).toHaveLength(3);
    expect(slow.reads).toBe(2);
  });

  // fails without the fix: all removals ran in one turn, so a timer queued at the first waited for the last.
  it("serves other work between removals, however many there are", async () => {
    const { cache } = cacheWithOldProxy();
    for (let n = 0; n < 44; n += 1) oldFile(cache, `${hex(`stale${n}`)}.mp4`);
    slow.unlinkMs = 10;

    const swept = await cleanupProxyCache(cache, idleSweep);

    expect(swept.removed).toHaveLength(45);
    expect(slow.firedAt).toBeGreaterThan(0);
    expect(slow.firedAt).toBeLessThan(45);
  });

  // fails without the fix: a file gone before its removal still counted, so a fresh proxy went to make up for it.
  it("counts a file that vanished before its removal as gone from the budget", async () => {
    const { cache } = cacheWithOldProxy();
    const big = oldFile(cache, `${hex("big")}.mp4`, DAY, 100);
    const fresh = oldFile(cache, `${hex("fresh")}.mp4`, 0, 2);
    const release = holdLockRead(cache);

    const sweep = cleanupProxyCache(cache, { now: NOW, minSweepIntervalMs: 0, maxBytes: 50 });
    await vi.waitFor(() => expect(slow.holdLocks?.reached).toBe(true));
    rmSync(big);
    release();
    const swept = await sweep;

    expect(swept.removed).not.toContain(fresh);
    expect(existsSync(fresh)).toBe(true);
    expect(swept.bytesAfter).toBe(2);
  });

  // fails without the fix: a failed removal rejected a note nobody waited on, so it went unhandled.
  it("a removal that fails rejects the sweep alone, with no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", note);
    try {
      const { cache, old } = cacheWithOldProxy();
      slow.unremovable = old;

      await expect(cleanupProxyCache(cache, idleSweep)).rejects.toThrow(/EIO/);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(existsSync(old)).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", note);
    }
  });

  // fails without the fix: the copy the system would not let go of rejected the sweep, so the next one stayed too.
  it("keeps a copy that is held open and still removes the next one", async () => {
    const { cache, old } = cacheWithOldProxy();
    const next = oldFile(cache, `${hex("next")}.mp4`);
    slow.held = old;

    const swept = await cleanupProxyCache(cache, idleSweep);

    expect(existsSync(old)).toBe(true);
    expect(existsSync(next)).toBe(false);
    expect(swept.removed).toEqual([next]);
  });

  it("stops when another folder takes the cache's place while it reads", async () => {
    const { cache, old } = cacheWithOldProxy();
    const other = cacheWithOldProxy();
    let release = () => {};
    slow.gate = new Promise((resolve) => (release = resolve));

    const sweep = cleanupProxyCache(cache, idleSweep);
    await vi.waitFor(() => expect(slow.reads).toBeGreaterThan(0));
    renameSync(cache, `${cache}-checked`);
    renameSync(other.cache, cache);
    const replacement = join(cache, basename(other.old));
    release();
    await sweep;

    expect(existsSync(replacement)).toBe(true);
    expect(existsSync(join(`${cache}-checked`, basename(old)))).toBe(true);
  });

  // fails without the fix: the file is checked, the sweep pauses, and the file swapped in meanwhile is removed.
  it("keeps a fresh file put in an expired file's place after the sweep's last look at it", async () => {
    const { cache, old } = cacheWithOldProxy();
    pauseAtSweepTurns();
    const swapFile = () => {
      rmSync(old);
      writeFileSync(old, "fresh");
    };
    const look = { path: old, folder: cache, reads: 0, looked: false, fired: false, run: swapFile };
    slow.afterLastLook = look;

    await cleanupProxyCache(cache, idleSweep);

    expect(look.fired).toBe(true);
    expect(existsSync(old)).toBe(true);
  });

  // fails without the fix: the folder is checked, the sweep pauses, and a file in the folder swapped in is removed.
  it("removes nothing from a folder put in the cache's place after the sweep's last look", async () => {
    const { cache, old } = cacheWithOldProxy();
    const other = `${cache}-other`;
    mkdirSync(other);
    oldFile(other, basename(old));
    pauseAtSweepTurns();
    const swapFolder = () => {
      renameSync(cache, `${cache}-checked`);
      renameSync(other, cache);
    };
    const look = {
      path: old,
      folder: cache,
      reads: 0,
      looked: false,
      fired: false,
      run: swapFolder,
    };
    slow.afterLastLook = look;

    await cleanupProxyCache(cache, idleSweep);

    expect(look.fired).toBe(true);
    expect(existsSync(join(cache, basename(old)))).toBe(true);
    expect(existsSync(join(`${cache}-checked`, basename(old)))).toBe(true);
  });

  it("restores a file claimed after staging even when hard links are unsupported", async () => {
    const { cache, old } = cacheWithOldProxy();
    const claimed = new Set<string>();
    slow.linkErrorCode = "EPERM";
    slow.afterRename = {
      path: old,
      fired: false,
      run: () => {
        claimed.add(old);
      },
    };

    const swept = await cleanupProxyCache(cache, {
      ...idleSweep,
      protectedPaths: claimed,
    });

    expect(swept.removed).toEqual([]);
    expect(existsSync(old)).toBe(true);
  });

  it("keeps a newer replacement written before restore when hard links are unsupported", async () => {
    const { cache, old } = cacheWithOldProxy();
    const claimed = new Set<string>();
    slow.linkErrorCode = "ENOTSUP";
    slow.afterRename = {
      path: old,
      fired: false,
      run: () => {
        claimed.add(old);
        writeFileSync(old, "replacement");
      },
    };

    const swept = await cleanupProxyCache(cache, {
      ...idleSweep,
      protectedPaths: claimed,
    });

    expect(swept.removed).toEqual([]);
    expect(readFileSync(old, "utf8")).toBe("replacement");
  });

  it("does not block a 20 ms timer while a slow removal takes 250 ms", async () => {
    const { cache, old } = cacheWithOldProxy();
    slow.unlinkMs = 250;

    let timerElapsedMs = -1;
    const startedAt = Date.now();
    const timer = new Promise<void>((resolve) =>
      setTimeout(() => {
        timerElapsedMs = Date.now() - startedAt;
        resolve();
      }, 20),
    );

    const swept = await Promise.all([cleanupProxyCache(cache, idleSweep), timer]);

    expect(swept[0].removed).toEqual([old]);
    expect(timerElapsedMs).toBeGreaterThanOrEqual(0);
    expect(timerElapsedMs).toBeLessThan(150);
  });

  it("stops quietly when the cache folder is renamed while copy locks are read", async () => {
    const { cache, old } = cacheWithOldProxy();
    const release = holdLockRead(cache);

    const sweep = cleanupProxyCache(cache, idleSweep);
    await vi.waitFor(() => expect(slow.holdLocks?.reached).toBe(true));
    renameSync(cache, `${cache}-renamed`);
    release();

    const swept = await sweep;
    expect(swept.removed).toEqual([]);
    expect(existsSync(join(`${cache}-renamed`, basename(old)))).toBe(true);
  });
});
