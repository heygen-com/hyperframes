import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { cleanupProxyCache } from "./proxyCache.js";

// The sweep lists a file through fs/promises and checks it again through fs: two ids that round to one number.
type Stats = { ino: number | bigint } | undefined;
type Read = (path: unknown, options?: { bigint?: boolean }) => Stats;
const replaced = vi.hoisted(() => ({ path: "" }));
const withId = vi.hoisted(() => (stats: Stats, options: { bigint?: boolean } = {}, id: bigint) => {
  if (stats) stats.ino = options.bigint ? id : Number(id);
  return stats;
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  type ReadLater = (...args: Parameters<Read>) => Promise<Stats>;
  const listed =
    (read: ReadLater): ReadLater =>
    async (path, options) =>
      withId(await read(path, options), options, 2n ** 60n);
  const stat = listed(real.stat as unknown as ReadLater);
  const lstat = listed(real.lstat as unknown as ReadLater);
  return { ...real, stat, lstat, default: { ...real, stat, lstat } };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const checked =
    (read: Read): Read =>
    (path, options) =>
      withId(
        read(path, options),
        options,
        String(path) === replaced.path ? 2n ** 60n + 1n : 2n ** 60n,
      );
  const statSync = checked(real.statSync as unknown as Read);
  const lstatSync = checked(real.lstatSync as unknown as Read);
  return { ...real, statSync, lstatSync, default: { ...real, statSync, lstatSync } };
});

const now = Date.now();

function expiredCopies(...names: string[]) {
  const root = mkdtempSync(join(tmpdir(), "hf-proxy-cache-ids-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, ".transcode-cache");
  mkdirSync(cache);
  const longAgo = new Date(now - 40 * 24 * 60 * 60 * 1000);
  const files = names.map((name) => {
    const file = join(cache, `${createHash("sha256").update(name).digest("hex")}.mp4`);
    writeFileSync(file, "copy");
    utimesSync(file, longAgo, longAgo);
    return file;
  });
  return { cache, files };
}
const sweep = (cache: string) =>
  cleanupProxyCache(cache, { now, minSweepIntervalMs: 0, maxIdleMs: 1 });

it("keeps a file that replaced an expired one under an id that rounds to the same number", async () => {
  const { cache, files } = expiredCopies("replaced", "untouched");
  replaced.path = files[0]!;
  expect(await sweep(cache)).toMatchObject({ skipped: false, removed: [files[1]] });
  expect(existsSync(files[0]!)).toBe(true);
});

it("removes nothing once another folder took the cache's place", async () => {
  const { cache, files } = expiredCopies("a");
  replaced.path = cache;
  expect(await sweep(cache)).toMatchObject({ removed: [] });
  expect(existsSync(files[0]!)).toBe(true);
});
