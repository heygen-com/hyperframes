import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const slow = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
  reads: 0,
  /** Holds the second stat of this path, the check just before a removal. */
  holdRecheck: null as { path: string; until: Promise<void>; seen: number } | null,
  /** Another process removes this path just as the sweep unlinks it. */
  goneAtUnlink: null as string | null,
  /** The stat of this path fails as an unreadable disk does. */
  unreadable: null as string | null,
  blocking: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const counted = Object.fromEntries(
    (["readdirSync", "readFileSync", "statSync", "lstatSync", "existsSync"] as const).map(
      (name) => [
        name,
        (...args: unknown[]) => {
          slow.blocking.push(`${name} ${String(args[0])}`);
          return (actual[name] as (...a: unknown[]) => unknown)(...args);
        },
      ],
    ),
  );
  return { ...actual, ...counted, default: { ...actual, ...counted } };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
    slow.reads += 1;
    if (slow.gate) await slow.gate;
    return actual.readdir(...args);
  }) as typeof actual.readdir;
  const stat = (async (...args: Parameters<typeof actual.stat>) => {
    const held = slow.holdRecheck;
    if (held && String(args[0]) === held.path && ++held.seen === 2) await held.until;
    if (String(args[0]) === slow.unreadable)
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return actual.stat(...args);
  }) as typeof actual.stat;
  const unlink = (async (...args: Parameters<typeof actual.unlink>) => {
    if (String(args[0]) === slow.goneAtUnlink) await actual.rm(args[0], { force: true });
    return actual.unlink(...args);
  }) as typeof actual.unlink;
  const fake = { readdir, stat, unlink };
  return { ...actual, ...fake, default: { ...actual, ...fake } };
});

const { cleanupProxyCache } = await import("./proxyCache.js");
const roots: string[] = [];

const DAY = 24 * 60 * 60 * 1000;
const hex = (seed: string, length = 64) =>
  createHash("sha256").update(seed).digest("hex").slice(0, length);

/** An old file named `name` in `cache`, last changed `age` ms before `now`. */
function oldFile(cache: string, name: string, now: number, age = 40 * DAY, bytes = 4): string {
  const path = join(cache, name);
  writeFileSync(path, Buffer.alloc(bytes));
  utimesSync(path, new Date(now - age), new Date(now - age));
  return path;
}

/** Holds the sweep's last check of `path` until the returned release runs. */
function holdLastCheck(path: string): () => void {
  let release = () => {};
  slow.holdRecheck = { path, until: new Promise((resolve) => (release = resolve)), seen: 0 };
  return release;
}

function cacheWithOldProxy(now: number): { cache: string; old: string } {
  const root = mkdtempSync(join(tmpdir(), "hf-proxy-cache-slow-"));
  roots.push(root);
  const cache = join(root, ".transcode-cache");
  mkdirSync(cache);
  const old = join(cache, `${createHash("sha256").update(root).digest("hex")}.mp4`);
  writeFileSync(old, Buffer.alloc(4));
  const at = new Date(now - 40 * 24 * 60 * 60 * 1000);
  utimesSync(old, at, at);
  return { cache, old };
}

afterEach(() => {
  slow.gate = null;
  slow.reads = 0;
  slow.holdRecheck = null;
  slow.goneAtUnlink = null;
  slow.unreadable = null;
  slow.blocking = [];
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("cleanupProxyCache on a slow disk", () => {
  it("runs one sweep at a time: another asked while one waits on the disk is skipped", async () => {
    const now = 1_800_000_000_000;
    const first = cacheWithOldProxy(now);
    const second = cacheWithOldProxy(now);
    let release = () => {};
    slow.gate = new Promise((resolve) => (release = resolve));
    const options = { now, maxIdleMs: 1, minSweepIntervalMs: 0 };

    const waiting = cleanupProxyCache(first.cache, options);
    await vi.waitFor(() => expect(slow.reads).toBe(1));
    const meanwhile = await cleanupProxyCache(second.cache, options);
    release();

    expect(meanwhile.skipped).toBe(true);
    expect(slow.reads).toBe(1);
    expect((await waiting).removed).toEqual([first.old]);
    expect((await cleanupProxyCache(second.cache, options)).removed).toEqual([second.old]);
  });

  it("keeps a file touched after the sweep read the folder", async () => {
    const now = 1_800_000_000_000;
    const { cache, old } = cacheWithOldProxy(now);
    let release = () => {};
    slow.holdRecheck = { path: old, until: new Promise((resolve) => (release = resolve)), seen: 0 };

    const sweep = cleanupProxyCache(cache, { now, maxIdleMs: 1, minSweepIntervalMs: 0 });
    await vi.waitFor(() => expect(slow.holdRecheck?.seen).toBe(2));
    const touched = new Date(now);
    utimesSync(old, touched, touched);
    release();

    expect((await sweep).removed).toEqual([]);
  });

  // fails without the fix: the claim was read before the last stat, so a claim made during it was missed.
  it("keeps a proxy claimed while the sweep checks it one last time", async () => {
    const now = 1_800_000_000_000;
    const { cache, old } = cacheWithOldProxy(now);
    const claimed = new Set<string>();
    const release = holdLastCheck(old);

    const sweep = cleanupProxyCache(cache, {
      now,
      maxIdleMs: 1,
      minSweepIntervalMs: 0,
      protectedPaths: claimed,
    });
    await vi.waitFor(() => expect(slow.holdRecheck?.seen).toBe(2));
    claimed.add(old);
    release();

    expect((await sweep).removed).toEqual([]);
  });

  // fails without the fix: removal checked only the piece's own path, not the copy it belongs to.
  it("keeps a piece whose copy is claimed after the sweep read the folder", async () => {
    const now = 1_800_000_000_000;
    const { cache } = cacheWithOldProxy(now);
    const output = join(cache, `${hex("output")}.mp4`);
    const piece = oldFile(
      cache,
      `.part-${hex("output")}-${hex("version", 32)}-0.mp4`,
      now,
      2 * 60 * 60 * 1000,
    );
    const claimed = new Set<string>();
    const release = holdLastCheck(piece);

    const sweep = cleanupProxyCache(cache, { now, minSweepIntervalMs: 0, protectedPaths: claimed });
    await vi.waitFor(() => expect(slow.holdRecheck?.seen).toBe(2));
    claimed.add(output);
    release();

    expect((await sweep).removed).not.toContain(piece);
  });

  // fails without the fix: the last check compared only the time, so a new file with the old time was removed.
  it("keeps a file replaced after the folder was read, even with the old time and size", async () => {
    const now = 1_800_000_000_000;
    const { cache, old } = cacheWithOldProxy(now);
    const release = holdLastCheck(old);

    const sweep = cleanupProxyCache(cache, { now, maxIdleMs: 1, minSweepIntervalMs: 0 });
    await vi.waitFor(() => expect(slow.holdRecheck?.seen).toBe(2));
    const replacement = oldFile(cache, ".replacement", now);
    renameSync(replacement, old);
    release();

    expect((await sweep).removed).toEqual([]);
  });

  // fails without the fix: the unlink's missing-file error ended the sweep before the next file.
  it("goes on past a file another process removes at the same moment", async () => {
    const now = 1_800_000_000_000;
    const { cache, old } = cacheWithOldProxy(now);
    const later = oldFile(cache, `${hex("later")}.mp4`, now, 39 * DAY);
    slow.goneAtUnlink = old;

    const swept = await cleanupProxyCache(cache, { now, maxIdleMs: 1, minSweepIntervalMs: 0 });

    expect(swept.removed).toEqual([later]);
  });

  // fails without the fix: every stat error read as a missing file, so a failing disk looked like a clean sweep.
  it("fails when a file cannot be read, rather than reporting a clean sweep", async () => {
    const now = 1_800_000_000_000;
    const { cache, old } = cacheWithOldProxy(now);
    slow.unreadable = old;

    await expect(
      cleanupProxyCache(cache, { now, maxIdleMs: 1, minSweepIntervalMs: 0 }),
    ).rejects.toThrow(/EACCES/);
  });

  // fails without the fix: the copy-lock check and the link check read the disk with blocking calls.
  it("reads the folder, its locks and its links with no blocking call", async () => {
    const now = 1_800_000_000_000;
    const { cache } = cacheWithOldProxy(now);
    const staged = oldFile(
      cache,
      `.in-${process.pid}-${randomUUID()}-${hex("input")}.mov`,
      now,
      2 * 60 * 60 * 1000,
    );
    writeFileSync(join(cache, `.lock-${hex("other")}.mp4`), String(process.pid + 1));
    slow.blocking = [];

    const swept = await cleanupProxyCache(cache, {
      now,
      minSweepIntervalMs: 0,
      staleTempMs: 60_000,
    });

    expect(swept.removed).toContain(staged);
    expect(slow.blocking).toEqual([]);
  });
});
