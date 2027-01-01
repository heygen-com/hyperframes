import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { retryWindowsHold } from "@hyperframes/core/rename-retry";
import { terminalFailure } from "@hyperframes/core/terminal-text";
import { lstat, readdir, readFile, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { isHistoryId, statOffThread } from "./historyId.js";
import {
  foldOldest,
  manifestAt,
  readLog,
  referencedHashes,
  writeLog,
  type HistoryLog,
} from "./historyLog.js";
import { HistoryBusyError, takeHistoryOwnership } from "./ownerLock.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const GLOBAL_HISTORY_CAP_BYTES = 10 * 1024 ** 3;
export const GLOBAL_HISTORY_FREE_SHARE = 0.25;

export const USE_MARKS = ["project.json", "log.jsonl"] as const;
const BLOB_HASH = /^[0-9a-f]{64}$/;

export interface GlobalCapOptions {
  now?: number;
  dryRun?: boolean;
  capBytes?: number;
  freeBytes?: () => Promise<number | null>;
  onError?: (error: unknown) => void;
  budgetMs?: number;
  stopped?: () => boolean;
}

export interface TrimmedHistory {
  id: string;
  freedBytes: number;
  foldedEntries: number;
}

export interface GlobalCapResult {
  totalBefore: number;
  totalAfter: number;
  capBytes: number;
  trimmed: TrimmedHistory[];
  finished: boolean;
}

interface StoredFile {
  path: string;
  size: number;
  inoKey: string;
}

/** Global history cap: never more than 10 GB or 25% of free disk, whichever is smaller. */
export function computeGlobalHistoryCap(freeBytes: number | null): number {
  if (freeBytes === null || !Number.isFinite(freeBytes)) return GLOBAL_HISTORY_CAP_BYTES;
  const clamped = Math.max(0, freeBytes);
  return Math.min(GLOBAL_HISTORY_CAP_BYTES, Math.floor(clamped * GLOBAL_HISTORY_FREE_SHARE));
}

/** Available bytes for non-privileged users on the filesystem holding `dir`; null if unreadable. */
export async function freeDiskBytesAt(dir: string): Promise<number | null> {
  try {
    const info = await statfs(dir);
    return Number(info.bavail) * Number(info.bsize);
  } catch {
    return null;
  }
}

async function listEntries(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

const inodeKey = (info: { nlink: bigint; ino: bigint; dev: bigint }) =>
  info.nlink > 1n && info.ino !== 0n ? `${info.dev}:${info.ino}` : "";

function accountMeasuredFile(
  info: { size: bigint; nlink: bigint; ino: bigint; dev: bigint },
  inodeRefs: Map<string, number>,
): number {
  const key = inodeKey(info);
  if (!key) return Number(info.size);
  const prev = inodeRefs.get(key) ?? 0;
  inodeRefs.set(key, prev + 1);
  return prev === 0 ? Number(info.size) : 0;
}

/** Measures deduped bytes under `root` and tracks multi-link inode refcounts so hard-linked blobs count once. */
async function measureHistoryRoot(root: string): Promise<{
  totalBytes: number;
  inodeRefs: Map<string, number>;
}> {
  let totalBytes = 0;
  const inodeRefs = new Map<string, number>();
  const left = [root];
  while (left.length) {
    const current = left.pop()!;
    const info = await lstat(current, { bigint: true }).catch(() => null);
    if (!info) continue;
    if (info.isDirectory()) {
      for (const entry of await listEntries(current)) left.push(join(current, entry.name));
    } else if (info.isFile()) {
      totalBytes += accountMeasuredFile(info, inodeRefs);
    }
  }
  return { totalBytes, inodeRefs };
}

export async function lastUsedOffThread(home: string): Promise<number> {
  const mtime = async (file: string) => (await statOffThread(join(home, file)))?.mtimeMs ?? 0;
  return Math.max(...(await Promise.all(USE_MARKS.map(mtime))));
}

async function collectShardFiles(
  shardDir: string,
  byHash: Map<string, StoredFile[]>,
): Promise<void> {
  for (const item of await listEntries(shardDir)) {
    if (!BLOB_HASH.test(item.name)) continue;
    const path = join(shardDir, item.name);
    const info = await lstat(path, { bigint: true }).catch(() => null);
    if (!info?.isFile()) continue;
    const list = byHash.get(item.name) ?? [];
    list.push({ path, size: Number(info.size), inoKey: inodeKey(info) });
    byHash.set(item.name, list);
  }
}

async function storedFilesIn(home: string): Promise<Map<string, StoredFile[]>> {
  const byHash = new Map<string, StoredFile[]>();
  for (const store of ["blobs", "aside"]) {
    const root = join(home, store);
    for (const shard of await listEntries(root)) {
      if (shard.isDirectory()) await collectShardFiles(join(root, shard.name), byHash);
    }
  }
  return byHash;
}

function collectUnreferenced(
  stored: Map<string, StoredFile[]>,
  keep: ReadonlySet<string>,
  inodeRefs: Map<string, number>,
): { freed: number; paths: string[] } {
  let freed = 0;
  const paths: string[] = [];
  for (const [hash, files] of [...stored.entries()]) {
    if (keep.has(hash)) continue;
    for (const file of files) {
      paths.push(file.path);
      if (!file.inoKey) {
        freed += file.size;
      } else {
        const left = (inodeRefs.get(file.inoKey) ?? 1) - 1;
        inodeRefs.set(file.inoKey, left);
        if (left <= 0) freed += file.size;
      }
    }
    stored.delete(hash);
  }
  return { freed, paths };
}

async function takeLockOrNull(home: string): Promise<(() => Promise<void>) | null> {
  try {
    return await takeHistoryOwnership(home, 0);
  } catch (error) {
    if (error instanceof HistoryBusyError) return null;
    throw error;
  }
}

async function trimOneHistory(
  home: string,
  cutoff: number,
  remaining: number,
  capBytes: number,
  inodeRefs: Map<string, number>,
  dryRun: boolean,
): Promise<{ freedBytes: number; foldedEntries: number } | null> {
  const release = await takeLockOrNull(home);
  if (!release) return null;
  try {
    if ((await lastUsedOffThread(home)) > cutoff) return null;
    const log = await readLog(join(home, "log.jsonl"), () => {});
    if (!log) return null;
    const stored = await storedFilesIn(home);
    const current = log.entries.length
      ? (manifestAt(log, log.entries.at(-1)!.id) ?? log.baseline)
      : log.baseline;
    return await foldUntilWithinCap(
      home,
      cutoff,
      log,
      current,
      stored,
      remaining,
      capBytes,
      inodeRefs,
      dryRun,
    );
  } finally {
    await release();
  }
}

async function persistFoldAndUnlink(
  home: string,
  cutoff: number,
  log: HistoryLog,
  foldedEntries: number,
  toDelete: readonly string[],
  dryRun: boolean,
): Promise<boolean> {
  if (dryRun) return true;
  if (foldedEntries > 0) {
    const file = join(home, "log.jsonl");
    const original = await retryWindowsHold(() => readFile(file));
    writeLog(file, log);

    // An open marks project.json before waiting for ownership. Our own write just changed log.jsonl.
    let stillUnused = false;
    try {
      const project = await statOffThread(join(home, "project.json"));
      stillUnused = (project?.mtimeMs ?? 0) <= cutoff;
    } finally {
      if (!stillUnused) replaceFileAtomically(file, original, 0o644);
    }
    if (!stillUnused) return false;
  }
  for (const path of toDelete) await rm(path, { force: true });
  return true;
}

async function foldUntilWithinCap(
  home: string,
  cutoff: number,
  log: HistoryLog,
  current: Map<string, string>,
  stored: Map<string, StoredFile[]>,
  remaining: number,
  capBytes: number,
  inodeRefs: Map<string, number>,
  dryRun: boolean,
): Promise<{ freedBytes: number; foldedEntries: number } | null> {
  const nextRefs = new Map(inodeRefs);
  const initial = collectUnreferenced(stored, referencedHashes(log, current), nextRefs);
  let freedBytes = initial.freed;
  const toDelete = [...initial.paths];
  let foldedEntries = 0;
  while (remaining - freedBytes > capBytes && log.entries.length > 1 && foldOldest(log)) {
    foldedEntries += 1;
    const step = collectUnreferenced(stored, referencedHashes(log, current), nextRefs);
    freedBytes += step.freed;
    toDelete.push(...step.paths);
  }
  if (freedBytes === 0 && foldedEntries === 0) return null;
  if ((await lastUsedOffThread(home)) > cutoff) return null;
  if (!(await persistFoldAndUnlink(home, cutoff, log, foldedEntries, toDelete, dryRun)))
    return null;
  for (const [key, count] of nextRefs) inodeRefs.set(key, count);
  return { freedBytes, foldedEntries };
}

async function rankedCandidates(historyRoot: string, cutoff: number) {
  const ids = (await listEntries(historyRoot))
    .filter((entry) => entry.isDirectory() && isHistoryId(entry.name))
    .map((entry) => entry.name);
  const dated = await Promise.all(
    ids.map(async (id) => ({ id, lastUsed: await lastUsedOffThread(join(historyRoot, id)) })),
  );
  // Never touch a project opened today; oldest unused projects are trimmed first.
  return dated.filter((item) => item.lastUsed <= cutoff).sort((a, b) => a.lastUsed - b.lastUsed);
}

/** Enforces the global history cap across `historyRoot` by folding oldest versions of stale projects first, never
 * dropping the newest version of any project and never touching projects opened today. */
export async function pruneHistoryToGlobalCap(
  historyRoot: string,
  {
    now = Date.now(),
    dryRun = false,
    capBytes: explicitCap,
    freeBytes,
    onError = (error) => console.warn("[history] could not cap history:", terminalFailure(error)),
    budgetMs = Infinity,
    stopped = () => false,
  }: GlobalCapOptions = {},
): Promise<GlobalCapResult> {
  const started = performance.now();
  if (stopped() || budgetMs <= 0)
    return { totalBefore: 0, totalAfter: 0, capBytes: 0, trimmed: [], finished: false };
  const capBytes =
    explicitCap ??
    computeGlobalHistoryCap(await (freeBytes ? freeBytes() : freeDiskBytesAt(historyRoot)));
  const { totalBytes: totalBefore, inodeRefs } = await measureHistoryRoot(historyRoot);
  if (totalBefore <= capBytes)
    return { totalBefore, totalAfter: totalBefore, capBytes, trimmed: [], finished: true };

  const cutoff = now - DAY_MS;
  const candidates = await rankedCandidates(historyRoot, cutoff);
  let remaining = totalBefore;
  const trimmed: TrimmedHistory[] = [];
  for (const { id } of candidates) {
    if (remaining <= capBytes) break;
    if (stopped() || performance.now() - started >= budgetMs)
      return { totalBefore, totalAfter: remaining, capBytes, trimmed, finished: false };
    try {
      const result = await trimOneHistory(
        join(historyRoot, id),
        cutoff,
        remaining,
        capBytes,
        inodeRefs,
        dryRun,
      );
      if (result) {
        remaining = Math.max(0, remaining - result.freedBytes);
        trimmed.push({ id, ...result });
      }
    } catch (error) {
      onError(error);
    }
  }
  return { totalBefore, totalAfter: remaining, capBytes, trimmed, finished: true };
}
