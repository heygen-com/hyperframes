import { appendFileSync, constants, mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { retryWindowsHold } from "@hyperframes/core/rename-retry";
import { missingAsUndefined } from "../helpers/safePath.js";

export interface HistoryWho {
  kind: "person" | "agent" | "outside";
  /** Shown in the History list: "You", the agent's name, "Outside". */
  name: string;
}

/** A file's sha256 before and after; null is "did not exist", so a create or delete undoes like any edit. */
export interface HistoryFileChange {
  path: string;
  before: string | null;
  after: string | null;
}

export type HistoryEntrySide = "before" | "after";

export interface HistoryTarget {
  file: string;
  id?: string;
  hfId?: string;
  selector?: string;
  selectorIndex?: number;
  name?: string;
}

export interface HistoryEntry {
  targets?: HistoryTarget[];
  id: string;
  who: HistoryWho;
  label: string;
  startedAt: number;
  endedAt: number;
  files: HistoryFileChange[];
  /** Set on an undo: the entry it reverted. Redo is undoing the undo. */
  undoes?: string;
  /** Set on a restore: the point (an entry id, or START) the files were made equal to. */
  restoredTo?: string;
  keptInPlace?: Record<string, string>;
  wentAheadOf?: string[];
}

/** The point before the first kept entry. */
export const START = "start";

/** Path to hash. */
export type Manifest = Map<string, string>;

export interface HistoryLog {
  baseline: Manifest;
  entries: HistoryEntry[];
  pins: Set<string>;
  keepsLedger?: boolean;
  endsInHalfLine?: boolean;
  baselineLines?: number;
}

export type LogRecord =
  | { type: "baseline"; files: Record<string, string>; keepsLedger?: boolean }
  | { type: "entry"; entry: HistoryEntry }
  | { type: "pin"; id: string; pinned: boolean };

function parseRecord(line: string): LogRecord | null {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** Null only where no log exists: a held log rejects, since a caller would take "none" as leave to start or delete.
 * `onUnreadable` hears of a damaged line; a torn last line (a crash mid-append) is expected and dropped quietly. */
export async function readLog(
  file: string,
  onUnreadable: (line: number) => void,
): Promise<HistoryLog | null> {
  const text = await retryWindowsHold(() => readFile(file, "utf-8")).catch(missingAsUndefined);
  if (text === undefined) return null;
  const log: HistoryLog = { baseline: new Map(), entries: [], pins: new Set() };
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const record = line ? parseRecord(line) : null;
    if (record) applyRecord(log, record);
    else if (line && index < lines.length - 1) onUnreadable(index + 1);
  });
  log.endsInHalfLine = lines.at(-1) !== "";
  return log;
}

function applyRecord(log: HistoryLog, record: LogRecord): void {
  if (record.type === "baseline") {
    log.baselineLines = (log.baselineLines ?? 0) + 1;
    log.baseline = new Map(Object.entries(record.files));
    log.keepsLedger = record.keepsLedger === true;
  } else if (record.type === "entry") {
    const retriedAfterDiskError = log.entries.at(-1)?.id === record.entry.id;
    if (!retriedAfterDiskError) log.entries.push(record.entry);
  } else if (record.pinned) log.pins.add(record.id);
  else log.pins.delete(record.id);
}

/** Whether `file` ends in `text`; false when it cannot be read. */
function endsIn(file: string, text: string): boolean {
  const bytes = Buffer.from(text);
  try {
    return readFileSync(file).subarray(-bytes.length).equals(bytes);
  } catch {
    return false;
  }
}

/** Appends `record`, already applied to `log`; a log file that is gone is written whole, so a restart replays it. */
export function saveRecord(file: string, log: HistoryLog, record: LogRecord): void {
  try {
    // No O_CREAT: an append never creates a log that would lack its baseline. The types know only named flags.
    const flag = (constants.O_WRONLY | constants.O_APPEND) as unknown as string;
    appendFileSync(file, `${log.endsInHalfLine ? "\n" : ""}${JSON.stringify(record)}\n`, { flag });
    log.endsInHalfLine = false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return writeLog(file, log);
    // The error leaves open whether the line landed, as when only the close failed: refused though it did, the step
    // would be filed twice. Without its newline alone a line is still whole.
    const isWhole = endsIn(file, JSON.stringify(record) + "\n");
    log.endsInHalfLine = !isWhole;
    if (!isWhole && !endsIn(file, JSON.stringify(record))) throw error;
  }
  if (record.type === "baseline") log.baselineLines = (log.baselineLines ?? 0) + 1;
}

export function baselineRecord(log: HistoryLog): LogRecord {
  return {
    type: "baseline",
    files: Object.fromEntries(log.baseline),
    ...(log.keepsLedger && { keepsLedger: true }),
  };
}

export function writeLog(file: string, log: HistoryLog): void {
  const records: LogRecord[] = [
    baselineRecord(log),
    ...log.entries.map((entry) => ({ type: "entry" as const, entry })),
    ...[...log.pins].map((id) => ({ type: "pin" as const, id, pinned: true })),
  ];
  mkdirSync(dirname(file), { recursive: true });
  replaceFileAtomically(file, records.map((r) => `${JSON.stringify(r)}\n`).join(""), 0o644);
  log.endsInHalfLine = false;
  log.baselineLines = 1;
}

function applyEntry(manifest: Manifest, entry: HistoryEntry, side: HistoryEntrySide): void {
  for (const file of entry.files) {
    const hash = file[side];
    if (hash === null) manifest.delete(file.path);
    else manifest.set(file.path, hash);
  }
}

/** The files as they were right after `point`. Null when that point is no longer kept. */
export function manifestAt(log: HistoryLog, point: string): Manifest | null {
  return point === START ? new Map(log.baseline) : manifestAround(log, point, "after");
}

/** Entry `id`'s own files as it found (`before`) or left (`after`) them; the rest as earlier entries left them. */
export function manifestAround(
  log: HistoryLog,
  id: string,
  side: HistoryEntrySide,
): Manifest | null {
  const manifest = new Map(log.baseline);
  for (const entry of log.entries) {
    applyEntry(manifest, entry, entry.id === id ? side : "after");
    if (entry.id === id) return manifest;
  }
  return null;
}

/** Entries currently reverted: an undo that is itself in effect reverts its target. */
export function undoneIds(entries: readonly HistoryEntry[]): Set<string> {
  const undone = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.undoes && !undone.has(entry.id)) undone.add(entry.undoes);
  }
  return undone;
}

export const stepPaths = (entry: HistoryEntry): string[] => [
  ...new Set([...entry.files.map((file) => file.path), ...Object.keys(entry.keptInPlace ?? {})]),
];

const WRITTEN_AS_TEXT = /\.(html|css|js|mjs|cjs|ts|tsx|jsx|json|jsonl|md|txt|srt|vtt)$/i;

export function standingFiles(log: HistoryLog): Manifest {
  const manifest = new Map(log.baseline);
  for (const entry of log.entries) applyEntry(manifest, entry, "after");
  return manifest;
}

/** Whether an undo, redo or restore in effect took out a file the folder does not hold: its only copy is here. */
export function tookOnlyCopy(log: HistoryLog, among: (entry: HistoryEntry) => boolean): boolean {
  const undone = undoneIds(log.entries);
  const tookOut = log.entries.filter(
    (entry) => among(entry) && (entry.restoredTo !== undefined || entry.undoes !== undefined),
  );
  if (!tookOut.length) return false;
  const inFolder = new Set(standingFiles(log).values());
  const isWrittenBack = (id: string, path: string, before: string) =>
    log.entries.some(
      (entry) =>
        entry.undoes === id &&
        !undone.has(entry.id) &&
        entry.files.some((f) => f.path === path && f.after === before),
    );
  return tookOut.some(({ id, files }) =>
    files.some(
      ({ path, before, after }) =>
        before !== null &&
        !inFolder.has(before) &&
        (after === null || !WRITTEN_AS_TEXT.test(path)) &&
        !(undone.has(id) && isWrittenBack(id, path, before)),
    ),
  );
}

/**
 * What Cmd+Z (back) or Cmd+Shift+Z (forward) reverts for `mine`. Back: the newest change `mine` owns that is still
 * in effect. Forward: the newest of `mine`'s undos still in effect, while `mine` has made no change since.
 */
export function stepTarget(
  entries: readonly HistoryEntry[],
  direction: "back" | "forward",
  mine: (entry: HistoryEntry) => boolean,
): HistoryEntry | undefined {
  const undone = undoneIds(entries);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const owns = ownerOf(entries, byId, mine);
  const newestFirst = [...entries].reverse();
  if (direction === "back")
    return newestFirst.find((entry) => !entry.undoes && !undone.has(entry.id) && owns(entry));
  for (const entry of newestFirst) {
    if (!entry.undoes) {
      if (owns(entry)) return undefined;
      continue;
    }
    const target = byId.get(entry.undoes);
    if (mine(entry) && !undone.has(entry.id) && target && !target.undoes) return entry;
  }
  return undefined;
}

/** A change is yours to step over if you made it, or your redo is what brought it back. */
function ownerOf(
  entries: readonly HistoryEntry[],
  byId: ReadonlyMap<string, HistoryEntry>,
  mine: (entry: HistoryEntry) => boolean,
): (entry: HistoryEntry) => boolean {
  const redoneBy = new Map<string, HistoryEntry>();
  for (const entry of entries) {
    const target = entry.undoes ? byId.get(entry.undoes) : undefined;
    if (target?.undoes) redoneBy.set(target.undoes, entry);
  }
  return (entry) => mine(entry) || mine(redoneBy.get(entry.id) ?? entry);
}

/**
 * Folds the oldest entry into the baseline unless it is pinned or holds an only copy; returns whether it did.
 * ponytail: either therefore holds everything after it; per-point snapshots would lift that.
 */
export function foldOldest(log: HistoryLog): boolean {
  const oldest = log.entries[0];
  if (!oldest || log.pins.has(oldest.id)) return false;
  if (tookOnlyCopy(log, (entry) => entry === oldest || entry.undoes === oldest.id)) return false;
  applyEntry(log.baseline, oldest, "after");
  log.entries.shift();
  return true;
}

/** Every hash a kept point can still need. */
export function referencedHashes(log: HistoryLog, current: Manifest): Set<string> {
  const keep = new Set([...log.baseline.values(), ...current.values()]);
  for (const entry of log.entries)
    for (const file of entry.files) {
      if (file.before) keep.add(file.before);
      if (file.after) keep.add(file.after);
    }
  return keep;
}
