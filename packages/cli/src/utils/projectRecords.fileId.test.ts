import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { appendRecord } from "./projectRecords.js";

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

it.each([
  ["writes nothing once another file took the record's name", 2n ** 60n + 1n, "old\n"],
  ["appends to the record it opened", 2n ** 60n, "old\nnew\n"],
])("%s", (_name, atPath, text) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), "hf-record-ids-")));
  onTestFinished(() => rmSync(project, { recursive: true, force: true }));
  const record = join(project, ".hyperframes", "events.jsonl");
  mkdirSync(join(project, ".hyperframes"));
  writeFileSync(record, "old\n");
  disk.atPath = atPath;
  appendRecord(project, "events.jsonl", "new\n");
  expect(readFileSync(record, "utf8")).toBe(text);
});
