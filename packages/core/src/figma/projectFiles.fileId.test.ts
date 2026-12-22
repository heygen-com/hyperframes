import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { appendWithoutFollowing } from "./projectFiles.js";

// The append opens the file, then reads the path again: two ids that round to one number.
const disk = vi.hoisted(() => ({ atPath: 0n }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  type Stats = { ino: number | bigint } | undefined;
  type Read = (target: unknown, options?: { bigint?: boolean }) => Stats;
  const withId =
    (read: Read, id: () => bigint): Read =>
    (target, options) => {
      const stats = read(target, options);
      if (stats) stats.ino = options?.bigint ? id() : Number(id());
      return stats;
    };
  const fstatSync = withId(real.fstatSync as unknown as Read, () => 2n ** 60n);
  const lstatSync = withId(real.lstatSync as unknown as Read, () => disk.atPath);
  return { ...real, fstatSync, lstatSync, default: { ...real, fstatSync, lstatSync } };
});

function logFile() {
  const dir = mkdtempSync(join(tmpdir(), "hf-figma-ids-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "log.jsonl");
  writeFileSync(file, "old\n");
  return file;
}

it("writes nothing once another file took the path it opened", () => {
  const file = logFile();
  disk.atPath = 2n ** 60n + 1n;
  expect(() => appendWithoutFollowing(file, "new\n")).toThrow("nothing was written");
  expect(readFileSync(file, "utf8")).toBe("old\n");
});

it("appends to the file it opened", () => {
  const file = logFile();
  disk.atPath = 2n ** 60n;
  appendWithoutFollowing(file, "new\n");
  expect(readFileSync(file, "utf8")).toBe("old\nnew\n");
});
