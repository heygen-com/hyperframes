import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const slow = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
  reads: 0,
  /** Holds the second stat of this path, the check just before a removal. */
  holdRecheck: null as { path: string; until: Promise<void>; seen: number } | null,
}));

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
    return actual.stat(...args);
  }) as typeof actual.stat;
  return { ...actual, default: { ...actual, readdir, stat }, readdir, stat };
});

const { cleanupProxyCache } = await import("./proxyCache.js");
const roots: string[] = [];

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
});
