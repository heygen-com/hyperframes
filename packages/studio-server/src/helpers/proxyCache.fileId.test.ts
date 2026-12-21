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
  const read = real.stat as unknown as (...args: Parameters<Read>) => Promise<Stats>;
  const stat = async (...[path, options]: Parameters<Read>) =>
    withId(await read(path, options), options, 2n ** 60n);
  return { ...real, stat, default: { ...real, stat } };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const read = real.statSync as unknown as Read;
  const statSync: Read = (path, options) =>
    withId(
      read(path, options),
      options,
      String(path) === replaced.path ? 2n ** 60n + 1n : 2n ** 60n,
    );
  return { ...real, statSync, default: { ...real, statSync } };
});

it("keeps a file that replaced an expired one under an id that rounds to the same number", async () => {
  const root = mkdtempSync(join(tmpdir(), "hf-proxy-cache-ids-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, ".transcode-cache");
  mkdirSync(cache);
  const copy = (name: string) =>
    join(cache, `${createHash("sha256").update(name).digest("hex")}.mp4`);
  const [kept, expired] = [copy("replaced"), copy("untouched")];
  replaced.path = kept;
  const now = Date.now();
  const longAgo = new Date(now - 40 * 24 * 60 * 60 * 1000);
  for (const file of [kept, expired]) {
    writeFileSync(file, "copy");
    utimesSync(file, longAgo, longAgo);
  }

  const swept = await cleanupProxyCache(cache, { now, minSweepIntervalMs: 0, maxIdleMs: 1 });

  expect(swept).toMatchObject({ skipped: false, removed: [expired] });
  expect(existsSync(kept)).toBe(true);
});
