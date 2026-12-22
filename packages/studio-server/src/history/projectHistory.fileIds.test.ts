// @vitest-environment node
// Undo on disks whose file ids are hard to read: FAT, exFAT and some network drives report id 0 for every file, and
// Windows ids pass 2^53, where a JS number rounds neighbouring ids to one.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openProjectHistory } from "./projectHistory";

const { disk, withId } = vi.hoisted(() => {
  const disk = {
    withoutIds: "",
    large: "",
    id: 0n,
    beforePlacing: undefined as (() => void) | undefined,
  };
  const withId = <T>(path: unknown, stats: T): T => {
    const at = String(path);
    const id =
      disk.withoutIds && at.startsWith(disk.withoutIds) ? 0n : at === disk.large && disk.id;
    if (typeof id === "bigint" && stats && typeof stats === "object") {
      const read = stats as { ino: number | bigint };
      read.ino = typeof read.ino === "bigint" ? id : Number(id);
    }
    return stats;
  };
  return { disk, withId };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((path: never, options?: never) =>
    withId(path, real.lstatSync(path, options))) as typeof real.lstatSync;
  const statSync = ((path: never, options?: never) =>
    withId(path, real.statSync(path, options))) as typeof real.statSync;
  return { ...real, lstatSync, statSync, default: { ...real, lstatSync, statSync } };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (path: never, options?: never) => {
    if (String(path).endsWith(".tmp")) disk.beforePlacing?.();
    return withId(path, await real.lstat(path, options));
  }) as typeof real.lstat;
  const stat = (async (path: never, options?: never) =>
    withId(path, await real.stat(path, options))) as typeof real.stat;
  return { ...real, lstat, stat, default: { ...real, lstat, stat } };
});

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  disk.withoutIds = disk.large = "";
  disk.beforePlacing = undefined;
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

it("keeps a file that took the edited one's place under an id that rounds to the same number", async () => {
  const projectDir = realpathSync.native(mkdtempSync(join(tmpdir(), "hf-history-large-ids-")));
  const historyRoot = mkdtempSync(join(tmpdir(), "hf-history-root-"));
  cleanup.push(() => rmSync(projectDir, { recursive: true, force: true }));
  cleanup.push(() => rmSync(historyRoot, { recursive: true, force: true }));
  const page = join(projectDir, "index.html");
  writeFileSync(page, "before");
  disk.large = page;
  disk.id = 2n ** 60n;
  const history = await openProjectHistory({ projectDir, historyRoot });
  cleanup.push(() => history.close());
  writeFileSync(page, "after");
  await history.claim({ kind: "person", name: "You" }, "Edited", ["index.html"]);
  disk.beforePlacing = () => void (disk.id = 2n ** 60n + 1n);

  expect(await history.step("back", { kind: "person", name: "You" })).toMatchObject({ ok: false });
  expect(readFileSync(page, "utf-8")).toBe("after");
});
