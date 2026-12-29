import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { cleanupProxyCache } from "./proxyCache.js";

// The sweep lists a file, then checks it again after staging it: two ids that round to one number.
type Stats = { ino: number | bigint } | undefined;
type Read = (path: unknown, options?: { bigint?: boolean }) => Promise<Stats>;
const replaced = vi.hoisted(() => ({ path: "", reads: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  // The replaced path reads as another file once the sweep has listed it. A file is checked under its
  // staged name, `.evict-<uuid>-<name>`, and the cache folder under its own path.
  const isCheck = (path: string): boolean => {
    if (!replaced.path) return false;
    if (path === replaced.path) return replaced.reads++ > 0;
    return basename(path).startsWith(".evict-") && path.endsWith(basename(replaced.path));
  };
  const faked =
    (read: Read): Read =>
    async (path, options) => {
      const stats = await read(path, options);
      const id = isCheck(String(path)) ? 2n ** 60n + 1n : 2n ** 60n;
      if (stats) stats.ino = options?.bigint ? id : Number(id);
      return stats;
    };
  const stat = faked(real.stat as unknown as Read);
  const lstat = faked(real.lstat as unknown as Read);
  return { ...real, stat, lstat, default: { ...real, stat, lstat } };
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
  Object.assign(replaced, { path: files[0]!, reads: 0 });
  expect(await sweep(cache)).toMatchObject({ skipped: false, removed: [files[1]] });
  expect(existsSync(files[0]!)).toBe(true);
});

it("removes nothing once another folder took the cache's place", async () => {
  const { cache, files } = expiredCopies("a");
  Object.assign(replaced, { path: cache, reads: 0 });
  expect(await sweep(cache)).toMatchObject({ removed: [] });
  expect(existsSync(files[0]!)).toBe(true);
});
