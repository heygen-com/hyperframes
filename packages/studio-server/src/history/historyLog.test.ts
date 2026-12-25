// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readLog, saveRecord, writeLog, type HistoryLog } from "./historyLog";

const disk = vi.hoisted(() => ({ room: Infinity, logGone: false, locked: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const appendFileSync: typeof real.appendFileSync = (file, data, options) => {
    if (disk.logGone) rmSync(file as string);
    if (disk.room === Infinity) return real.appendFileSync(file, data, options);
    real.appendFileSync(file, String(data).slice(0, disk.room), options);
    throw new Error("The disk is full.");
  };
  const truncateSync: typeof real.truncateSync = (...args) => {
    if (disk.locked) throw new Error("The file is locked.");
    return real.truncateSync(...args);
  };
  const fs = { ...real, appendFileSync, truncateSync };
  return { ...fs, default: fs };
});

const dir = mkdtempSync(join(tmpdir(), "hf-history-log-"));
beforeEach(() => mkdirSync(dir, { recursive: true }));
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
it.each([
  { cut: "cut back", locked: false, unread: [] },
  { cut: "left, the file being locked", locked: true, unread: [3] },
])(
  "half a line a full disk took is $cut, and the next entry is whole",
  async ({ locked, unread }) => {
    const file = join(dir, "log.jsonl");
    const log = { baseline: new Map(), entries: [], pins: new Set() } as unknown as HistoryLog;
    writeLog(file, log);
    saveRecord(file, log, { type: "entry", entry: entry("first") });
    Object.assign(disk, { room: 20, locked });
    expect(() => saveRecord(file, log, { type: "entry", entry: entry("half") })).toThrow(
      "The disk is full.",
    );
    Object.assign(disk, { room: Infinity, locked: false });
    saveRecord(file, log, { type: "entry", entry: entry("next") });
    const skipped: number[] = [];
    const read = await readLog(file, (line) => skipped.push(line));
    expect([read?.entries.map(({ id }) => id), skipped]).toEqual([["first", "next"], unread]);
  },
);

it("a log deleted just before the append is written whole, with its start", async () => {
  const file = join(dir, "log.jsonl");
  const first = entry("first");
  const log = { baseline: new Map([["a.html", "hash"]]), entries: [first], pins: new Set() };
  writeLog(file, log as unknown as HistoryLog);
  disk.logGone = true;
  saveRecord(file, log as unknown as HistoryLog, { type: "entry", entry: first });
  disk.logGone = false;
  const read = await readLog(file, () => undefined);
  expect([read?.baseline.get("a.html"), read?.entries.length]).toEqual(["hash", 1]);
});

// fails without the fix: the first entry after a crash was glued to the half line it left, and lost at the next open.
it.each([
  '{"type":"entry","entry":{"id":"half',
  JSON.stringify({ type: "entry", entry: entry("whole") }),
])("an entry filed after a crash left %s is still there at the next open", async (left) => {
  const file = join(dir, "log.jsonl");
  writeLog(file, { baseline: new Map(), entries: [], pins: new Set() });
  appendFileSync(file, left);
  const reopened = (await readLog(file, () => undefined))!;
  const crashed = reopened.entries.map(({ id }) => id);
  saveRecord(file, reopened, { type: "entry", entry: entry("next") });
  const read = await readLog(file, () => undefined);
  expect(read?.entries.map(({ id }) => id)).toEqual([...crashed, "next"]);
});
