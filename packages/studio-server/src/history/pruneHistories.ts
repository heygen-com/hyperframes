import { terminalFailure } from "@hyperframes/core/terminal-text";
import { randomUUID } from "node:crypto";
import { readdirSync, renameSync, statSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isSafePath } from "../helpers/safePath.js";
import {
  ID_PATH,
  isHistoryId,
  isMountPointHere,
  type ProjectRecord,
  readId,
  readIdOffThread,
  readRecord,
  readRecordOffThread,
  statOffThread,
} from "./historyId.js";
import { readLog, tookOnlyCopy } from "./historyLog.js";
import {
  HistoryBusyError,
  readPlainFile,
  replaceOwnFile,
  takeHistoryOwnership,
} from "./ownerLock.js";
import {
  freeDiskBytesAt,
  lastUsedOffThread,
  pruneHistoryToGlobalCap,
  USE_MARKS,
} from "./globalHistoryCap.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A gone project's history stays this long after its last use, so a moved project reopened in time keeps it. */
export const KEEP_GONE_PROJECT_HISTORY_MS = 14 * DAY_MS;
export const LOW_DISK_FREE_BYTES = 5 * 1024 ** 3;
const PRUNED_PREFIX = ".pruned-";
const LAST_PRUNE_FILE = ".last-prune";

interface PruneOptions {
  now?: number;
  /** Reports what would go, with the same checks, and removes nothing. */
  dryRun?: boolean;
  /** Projects under this folder are scratch: their history goes as soon as they do. */
  tempDir?: string;
  homeDir?: string;
  freeBytes?: () => Promise<number | null>;
  /** One history that could not be checked or removed; the rest are still pruned. */
  onError?: (error: unknown) => void;
  /** Starts no further history after this long; the rest wait for the next run. */
  budgetMs?: number;
}

export interface ProjectHistoryRecord {
  id: string;
  projectDir: string;
  lastUsedMs: number;
}

/** Every history whose project is still in the folder it was recorded for; reads only. */
export function listProjectHistories(historyRoot: string): ProjectHistoryRecord[] {
  return namesIn(historyRoot)
    .filter(isHistoryId)
    .flatMap((id) => {
      const home = join(historyRoot, id);
      const projectDir = readRecord(home)?.dir;
      if (typeof projectDir !== "string" || readId(projectDir) !== id) return [];
      return [{ id, projectDir, lastUsedMs: lastUsed(home) }];
    });
}

function namesIn(historyRoot: string): string[] {
  try {
    return readdirSync(historyRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export interface PrunedHistory {
  id: string;
  projectDir: string;
  bytes: number;
}

/** Removes the histories whose project is gone and that no live process holds. */
export async function pruneGoneProjectHistories(
  historyRoot: string,
  options: PruneOptions = {},
): Promise<PrunedHistory[]> {
  return (await pruneWithin(historyRoot, options)).pruned;
}

async function pruneWithin(
  historyRoot: string,
  {
    now = Date.now(),
    dryRun = false,
    tempDir = tmpdir(),
    homeDir = homedir(),
    freeBytes,
    onError = (error) =>
      console.warn("[history] could not prune a history:", terminalFailure(error)),
    budgetMs = Infinity,
    measure = true,
    stopped = () => false,
  }: PruneOptions & { measure?: boolean; stopped?: () => boolean },
): Promise<{ pruned: PrunedHistory[]; finished: boolean }> {
  const started = performance.now();
  const free = await (freeBytes ? freeBytes() : freeDiskBytesAt(historyRoot));
  const lowDisk = free !== null && free < LOW_DISK_FREE_BYTES;
  const names = namesIn(historyRoot);
  const pruned: PrunedHistory[] = [];
  for (const name of names) {
    if (stopped() || performance.now() - started >= budgetMs) return { pruned, finished: false };
    try {
      const gone = await pruneEntry(historyRoot, name, {
        now,
        dryRun,
        tempDir,
        homeDir,
        lowDisk,
        measure,
      });
      if (gone) pruned.push(gone);
    } catch (error) {
      onError(error);
    }
  }
  return { pruned, finished: true };
}

async function pruneEntry(historyRoot: string, name: string, run: PruneRun) {
  if (name.startsWith(PRUNED_PREFIX)) {
    if (!run.dryRun) await rm(join(historyRoot, name), { recursive: true, force: true });
    return null;
  }
  return isHistoryId(name) ? pruneOne(historyRoot, name, run) : null;
}

type PruneRun = {
  now: number;
  dryRun: boolean;
  tempDir: string;
  homeDir: string;
  lowDisk: boolean;
  measure: boolean;
};

async function pruneOne(
  historyRoot: string,
  id: string,
  run: PruneRun,
): Promise<PrunedHistory | null> {
  const home = join(historyRoot, id);
  if ((await abandonedProject(home, id, run)) === null) return null;
  const release = await takeUnlessBusy(home);
  if (!release) return null;
  let taken: { projectDir: string; trash: string | null } | null;
  try {
    taken = await recheckAndMoveAway(historyRoot, id, run);
  } catch (error) {
    await release();
    throw error;
  }
  if (!taken?.trash) await release();
  if (!taken) return null;
  const bytes = await clearAway(taken.trash, home, run.measure);
  return { id, projectDir: taken.projectDir, bytes };
}

/** Removes the moved-away history, if any; its size when asked, measured first. */
async function clearAway(trash: string | null, home: string, measure: boolean): Promise<number> {
  const bytes = measure ? await bytesIn(trash ?? home) : 0;
  if (trash) await rm(trash, { recursive: true, force: true });
  return bytes;
}

async function takeUnlessBusy(home: string): Promise<(() => Promise<void>) | null> {
  try {
    return await takeHistoryOwnership(home, 0);
  } catch (error) {
    if (error instanceof HistoryBusyError) return null;
    throw error;
  }
}

async function recheckAndMoveAway(historyRoot: string, id: string, run: PruneRun) {
  const home = join(historyRoot, id);
  // Re-read under the lock: an open that recorded this project again meanwhile keeps it.
  const projectDir = await abandonedProject(home, id, run);
  if (projectDir === null) return null;
  if (run.dryRun) return { projectDir, trash: null };
  // One rename takes the lock along, so an interrupted delete leaves a `.pruned-` folder the next run finishes.
  const trash = join(historyRoot, `${PRUNED_PREFIX}${id}-${randomUUID()}`);
  renameSync(home, trash);
  return { projectDir, trash };
}

async function holdsNoOnlyCopy(home: string): Promise<boolean> {
  const file = join(home, "log.jsonl");
  const log = await readLog(file, () => {});
  if (log) return !tookOnlyCopy(log, () => true);
  const isMissing = (error: NodeJS.ErrnoException) => error.code === "ENOENT";
  return lstat(file).then(() => false, isMissing);
}

/** The folder a history was recorded for, when that project is gone; null while it may still need its history. Its
 * folder is read off the thread: a project not opened in weeks may sit on a slow, cloud or unmounted disk. */
async function abandonedProject(home: string, id: string, run: PruneRun): Promise<string | null> {
  const record = await readRecordOffThread(home);
  const dir = record?.dir;
  if (!record || typeof dir !== "string") return null;
  if (
    !(run.lowDisk && (await holdsNoOnlyCopy(home))) &&
    run.now - (await lastUsedOffThread(home)) < KEEP_GONE_PROJECT_HISTORY_MS &&
    !isSafePath(run.tempDir, dir)
  )
    return null;
  return (await projectGone(dir, id, record, run)) ? dir : null;
}

async function projectGone(
  dir: string,
  id: string,
  record: ProjectRecord,
  run: PruneRun,
): Promise<boolean> {
  if (!(await statOffThread(join(dir, ID_PATH)))) return diskStillHere(dir, record, run);
  // An id file this version cannot read is refused, never replaced, so its history is still the project's.
  const there = await readIdOffThread(dir);
  return there !== null && there !== id;
}

/** A project without its id is gone only if the disk that held it is here: an unmounted drive or share keeps it. */
async function diskStillHere(
  dir: string,
  record: ProjectRecord,
  { tempDir, homeDir }: PruneRun,
): Promise<boolean> {
  if (typeof record.mount === "string") {
    return isMountPointHere(record.mount);
  }
  let at = dir;
  let stat = await statOffThread(at);
  while (!stat) {
    if (dirname(at) === at) return false;
    at = dirname(at);
    stat = await statOffThread(at);
  }
  if (typeof record.dev === "number") {
    if (stat.dev === record.dev) return true;
    if (at === dir) return false;
    if (isSafePath(tempDir, dir)) return true;
    return onHomeDisk(dir, at, stat.dev, homeDir);
  }
  // Recorded before `dev`: a missing folder may sit on an unmounted disk, so only an emptied folder or temp counts.
  return at === dir || isSafePath(tempDir, at);
}

async function onHomeDisk(
  dir: string,
  ancestor: string,
  ancestorDev: number,
  homeDir: string,
): Promise<boolean> {
  if (dirname(homeDir) === homeDir || !isSafePath(homeDir, dir)) return false;
  if ((await statOffThread(homeDir))?.dev !== ancestorDev) return false;
  return hasEntriesOffThread(ancestor);
}

async function hasEntriesOffThread(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}

function lastUsed(home: string): number {
  const mtime = (file: string) =>
    statSync(join(home, file), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return Math.max(...USE_MARKS.map(mtime));
}

async function bytesIn(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    total += entry.isDirectory() ? await bytesIn(path) : (await lstat(path)).size;
  }
  return total;
}

async function prunedWithinADay(stamp: string, now: number): Promise<boolean> {
  try {
    const last = Number((await readPlainFile(stamp)) ?? "");
    return last <= now && now - last < DAY_MS;
  } catch {
    return false;
  }
}

const endRunningPrune = new Map<string, () => Promise<void>>();

/** Prunes `historyRoot` in the background until one run finishes a day, whichever process opens a history first. */
export function pruneGoneProjectHistoriesDaily(
  historyRoot: string,
  now: number,
  { onError, budgetMs }: Pick<PruneOptions, "onError" | "budgetMs"> = {},
): () => Promise<void> {
  const running = endRunningPrune.get(historyRoot);
  if (running) return running;
  const stamp = join(historyRoot, LAST_PRUNE_FILE);
  let stopped = false;
  let started = false;
  const forget = () => {
    if (endRunningPrune.get(historyRoot) === end) endRunningPrune.delete(historyRoot);
  };
  const done = new Promise<void>((resolve) => setImmediate(resolve))
    .then(() => {
      if (stopped) return true;
      started = true;
      return prunedWithinADay(stamp, now);
    })
    .then(async (recent) => {
      if (recent) return;
      const started = performance.now();
      const run = { now, onError, budgetMs, measure: false, stopped: () => stopped };
      const { finished } = await pruneWithin(historyRoot, run);
      if (!finished) return;
      const left =
        budgetMs === undefined ? Infinity : Math.max(0, budgetMs - (performance.now() - started));
      const capped = await pruneHistoryToGlobalCap(historyRoot, {
        now,
        onError,
        budgetMs: left,
        stopped: () => stopped,
      });
      if (capped.finished) await replaceOwnFile(stamp, String(now));
    })
    .catch((error) => onError?.(error))
    .finally(forget);
  const end = () => {
    stopped = true;
    if (started) return done;
    forget();
    return Promise.resolve();
  };
  endRunningPrune.set(historyRoot, end);
  return end;
}
