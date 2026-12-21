// @vitest-environment node
// FAT and exFAT drives, and some network drives, report file id 0 for every file: undo still works there.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openProjectHistory } from "./projectHistory";

const { disk, zeroId } = vi.hoisted(() => {
  const disk = { withoutIds: "" };
  const zeroId = <T>(path: unknown, stats: T): T => {
    const at = String(path);
    if (disk.withoutIds && at.startsWith(disk.withoutIds) && stats && typeof stats === "object") {
      const ino = (stats as { ino: number | bigint }).ino;
      (stats as { ino: number | bigint }).ino = typeof ino === "bigint" ? 0n : 0;
    }
    return stats;
  };
  return { disk, zeroId };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((path: never, options?: never) =>
    zeroId(path, real.lstatSync(path, options))) as typeof real.lstatSync;
  const statSync = ((path: never, options?: never) =>
    zeroId(path, real.statSync(path, options))) as typeof real.statSync;
  return { ...real, lstatSync, statSync, default: { ...real, lstatSync, statSync } };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (path: never, options?: never) =>
    zeroId(path, await real.lstat(path, options))) as typeof real.lstat;
  const stat = (async (path: never, options?: never) =>
    zeroId(path, await real.stat(path, options))) as typeof real.stat;
  return { ...real, lstat, stat, default: { ...real, lstat, stat } };
});

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  disk.withoutIds = "";
  for (const step of cleanup.splice(0).reverse()) await step();
});

it("undoes and redoes an edit on a disk that reports file id 0 for every file", async () => {
  const projectDir = realpathSync.native(mkdtempSync(join(tmpdir(), "hf-history-no-ids-")));
  const historyRoot = mkdtempSync(join(tmpdir(), "hf-history-root-"));
  cleanup.push(() => rmSync(projectDir, { recursive: true, force: true }));
  cleanup.push(() => rmSync(historyRoot, { recursive: true, force: true }));
  writeFileSync(join(projectDir, "index.html"), "before");
  disk.withoutIds = projectDir;
  const history = await openProjectHistory({ projectDir, historyRoot });
  cleanup.push(() => history.close());
  writeFileSync(join(projectDir, "index.html"), "after");
  await history.claim({ kind: "person", name: "You" }, "Edited", ["index.html"]);

  expect(await history.step("back", { kind: "person", name: "You" })).toMatchObject({ ok: true });
  expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("before");
  expect(await history.step("forward", { kind: "person", name: "You" })).toMatchObject({
    ok: true,
  });
  expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("after");
});
