// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readLog, saveRecord, writeLog, type HistoryLog } from "./historyLog";

const disk = vi.hoisted(() => ({ room: Infinity, logGone: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const appendFileSync: typeof real.appendFileSync = (file, data, options) => {
    if (disk.logGone) rmSync(file as string);
    if (disk.room === Infinity) return real.appendFileSync(file, data, options);
    real.appendFileSync(file, String(data).slice(0, disk.room), options);
    throw new Error("The disk is full.");
  };
  const fs = { ...real, appendFileSync };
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
  { took: "nothing", room: 0, unread: [] },
  { took: "half the line", room: 20, unread: [3] },
])(
  "a full disk took $took: the refused entry and the next are each read once",
  async ({ room, unread }) => {
    const file = join(dir, "log.jsonl");
    const log = { baseline: new Map(), entries: [], pins: new Set() } as unknown as HistoryLog;
    writeLog(file, log);
    saveRecord(file, log, { type: "entry", entry: entry("first") });
    disk.room = room;
    expect(() => saveRecord(file, log, { type: "entry", entry: entry("half") })).toThrow(
      "The disk is full.",
    );
    disk.room = Infinity;
    saveRecord(file, log, { type: "entry", entry: entry("half") });
    saveRecord(file, log, { type: "entry", entry: entry("next") });
    const skipped: number[] = [];
    const read = await readLog(file, (line) => skipped.push(line));
    expect([read?.entries.map(({ id }) => id), skipped]).toEqual([
      ["first", "half", "next"],
      unread,
    ]);
  },
);

// fails without the fix: the entry was refused although its line stood in the log, and was there at the next open.
it.each([
  { landed: "the whole line", short: 0 },
  { landed: "all but its newline", short: 1 },
])("an append that fails after $landed landed has saved the entry", async ({ short }) => {
  const file = join(dir, "log.jsonl");
  const log = { baseline: new Map(), entries: [], pins: new Set() } as unknown as HistoryLog;
  writeLog(file, log);
  const record = { type: "entry" as const, entry: entry("landed") };
  disk.room = JSON.stringify(record).length + 1 - short;
  try {
    saveRecord(file, log, record);
  } finally {
    disk.room = Infinity;
  }
  saveRecord(file, log, { type: "entry", entry: entry("next") });
  const skipped: number[] = [];
  const read = await readLog(file, (line) => skipped.push(line));
  expect([read?.entries.map(({ id }) => id), skipped]).toEqual([["landed", "next"], []]);
});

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
