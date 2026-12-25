// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readLog, saveRecord, writeLog, type HistoryLog } from "./historyLog";

const disk = vi.hoisted(() => ({ room: Infinity }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const writeSync = (fd: number, data: string | Uint8Array) =>
    real.writeSync(fd, Buffer.from(data as string).subarray(0, disk.room));
  return { ...real, writeSync, default: { ...real, writeSync } };
});

const dir = mkdtempSync(join(tmpdir(), "hf-history-log-"));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const entry = (id: string) => ({
  id,
  who: { kind: "person" as const, name: "You" },
  label: id,
  startedAt: 1,
  endedAt: 1,
  files: [],
});

// fails without the fix: half a line stayed and passed for written, and the next entry was glued to it; both were lost.
it("a disk with room for half a line refuses it, and leaves the log whole for the next", async () => {
  const file = join(dir, "log.jsonl");
  const log = { baseline: new Map(), entries: [], pins: new Set() } as unknown as HistoryLog;
  writeLog(file, log);
  saveRecord(file, log, { type: "entry", entry: entry("first") });
  disk.room = 20;
  expect(() => saveRecord(file, log, { type: "entry", entry: entry("half") })).toThrow(
    "The disk is full.",
  );
  disk.room = Infinity;
  saveRecord(file, log, { type: "entry", entry: entry("next") });
  const skipped: number[] = [];
  const read = await readLog(file, (line) => skipped.push(line));
  expect([read?.entries.map(({ id }) => id), skipped]).toEqual([["first", "next"], []]);
});
