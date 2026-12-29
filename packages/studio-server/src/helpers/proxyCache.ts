import { randomUUID } from "node:crypto";
import { compareFiles, unchangedFile } from "@hyperframes/core/file-id";
import { link, lstat, readdir, rename, stat, unlink } from "node:fs/promises";
import { type BigIntStats } from "node:fs";
import { dirname, extname, join } from "node:path";
import { PROXY_STILL_EXTENSION, PROXY_VARIANT_CONFIG } from "./mediaCodecMap.js";
import { copyLockOwners, processIsAlive } from "./proxyLock.js";
import { missingAsUndefined } from "./safePath.js";

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024 * 1024;
const DEFAULT_STALE_TEMP_MS = 60 * 60 * 1000;
const DEFAULT_MIN_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const PROXY_EXTENSIONS: ReadonlySet<string> = new Set([
  ...Object.values(PROXY_VARIANT_CONFIG).map(({ extension }) => extension),
  PROXY_STILL_EXTENSION,
]);
const TRANSCODER_PROXY_NAME = /^[0-9a-f]{64}\.\w+$/;
const TRANSCODER_TEMP_NAME =
  /^\.tmp-[0-9a-f-]{36}-(?:\.part-[0-9a-f]{64}-(?:[0-9a-f]{32}-)?\d+|[0-9a-f]{64})\.\w+$/;
const TRANSCODER_PIECE_NAME = /^\.part-([0-9a-f]{64})-([0-9a-f]{32}-)?\d+(\.\w+)$/;
const STAGED_INPUT_NAME = /^\.in-([1-9]\d*)-[0-9a-f-]{36}-[0-9a-f]{64}(?:\..*)?$/;
const EVICT_STAGED_NAME = /^\.evict-[0-9a-f-]{36}-/;
const STALE_PIECE_MS = 60 * 60 * 1000;
const HELD_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
const NO_HARDLINK_CODES: ReadonlySet<string> = new Set(["EPERM", "ENOTSUP", "ENOSYS"]);

export interface ProxyCacheCleanupOptions {
  maxBytes?: number;
  maxIdleMs?: number;
  staleTempMs?: number;
  minSweepIntervalMs?: number;
  protectedPaths?: { has(path: string): boolean };
  now?: number;
  dryRun?: boolean;
}

export interface ProxyCacheCleanupResult {
  removed: string[];
  bytesBefore: number;
  bytesAfter: number;
  skipped: boolean;
}

interface CacheEntry {
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
  changedAt: number;
  found: BigIntStats;
}

type Protected = NonNullable<ProxyCacheCleanupOptions["protectedPaths"]>;

const lastSweepAt = new Map<string, number>();
let sweeping = false;

function positiveEnvNumber(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function proxyCacheCleanupDefaults(): Required<
  Pick<ProxyCacheCleanupOptions, "maxBytes" | "maxIdleMs" | "staleTempMs" | "minSweepIntervalMs">
> {
  return {
    maxBytes: positiveEnvNumber("HYPERFRAMES_PROXY_CACHE_MAX_BYTES", DEFAULT_MAX_BYTES),
    maxIdleMs: positiveEnvNumber("HYPERFRAMES_PROXY_CACHE_MAX_IDLE_DAYS", 30) * 24 * 60 * 60 * 1000,
    staleTempMs: positiveEnvNumber("HYPERFRAMES_PROXY_CACHE_STALE_TEMP_MS", DEFAULT_STALE_TEMP_MS),
    minSweepIntervalMs: positiveEnvNumber(
      "HYPERFRAMES_PROXY_CACHE_SWEEP_INTERVAL_MS",
      DEFAULT_MIN_SWEEP_INTERVAL_MS,
    ),
  };
}

function shouldSkipSweep(cacheDir: string, now: number, minSweepIntervalMs: number): boolean {
  const previousSweep = lastSweepAt.get(cacheDir);
  if (previousSweep !== undefined && now - previousSweep < minSweepIntervalMs) return true;
  lastSweepAt.set(cacheDir, now);
  return false;
}

function isLeftoverName(name: string): boolean {
  return [TRANSCODER_TEMP_NAME, TRANSCODER_PIECE_NAME, STAGED_INPUT_NAME, EVICT_STAGED_NAME].some(
    (leftover) => leftover.test(name),
  );
}

interface Ownership {
  protectedPaths: Protected;
  lockOwners: ReadonlySet<number>;
  now: number;
  staleTempMs: number;
}

/** Whether a leftover belongs to no live copy: the same test runs at inventory and just before removal. */
function stagedIsDead(
  owner: number,
  entry: CacheEntry,
  { protectedPaths, lockOwners }: Ownership,
): boolean {
  if (owner === process.pid ? protectedPaths.has(entry.path) : processIsAlive(owner)) return false;
  return !(lockOwners.has(owner) && processIsAlive(owner));
}

function leftoverIsDead(entry: CacheEntry, ownership: Ownership): boolean {
  const { protectedPaths, now, staleTempMs } = ownership;
  if (protectedPaths.has(entry.path)) return false;
  const staged = STAGED_INPUT_NAME.exec(entry.name);
  if (staged && now - entry.modifiedAt >= staleTempMs)
    return stagedIsDead(Number(staged[1]), entry, ownership);
  if (EVICT_STAGED_NAME.test(entry.name)) return now - entry.changedAt >= staleTempMs;
  const piece = TRANSCODER_PIECE_NAME.exec(entry.name);
  if (!piece) return now - entry.modifiedAt >= staleTempMs;
  const copy = join(dirname(entry.path), `${piece[1]}${piece[3]}`);
  const copyIsRunning = piece[2] !== undefined && protectedPaths.has(copy);
  return !copyIsRunning && Math.abs(now - entry.modifiedAt) >= STALE_PIECE_MS;
}

async function readCacheFiles(cacheDir: string): Promise<CacheEntry[]> {
  const files: CacheEntry[] = [];
  for (const dirent of await readdir(cacheDir, { withFileTypes: true })) {
    if (!dirent.isFile()) continue;
    const path = join(cacheDir, dirent.name);
    const found = await stat(path, { bigint: true }).catch(missingAsUndefined);
    if (!found) continue;
    files.push({
      path,
      name: dirent.name,
      size: Number(found.size),
      modifiedAt: Number(found.mtimeMs),
      changedAt: Number(found.ctimeMs),
      found,
    });
  }
  return files;
}

const isAgedStagedInput = (entry: CacheEntry, now: number, staleTempMs: number): boolean =>
  STAGED_INPUT_NAME.test(entry.name) && now - entry.modifiedAt >= staleTempMs;

function sortCacheFiles(
  files: CacheEntry[],
  ownership: Ownership,
): { entries: CacheEntry[]; staleTemps: CacheEntry[] } {
  const entries: CacheEntry[] = [];
  const staleTemps: CacheEntry[] = [];
  for (const entry of files) {
    if (isLeftoverName(entry.name)) {
      if (leftoverIsDead(entry, ownership)) staleTemps.push(entry);
    } else if (
      TRANSCODER_PROXY_NAME.test(entry.name) &&
      PROXY_EXTENSIONS.has(extname(entry.name))
    ) {
      entries.push(entry);
    }
  }
  const oldestFirst = (a: CacheEntry, b: CacheEntry): number =>
    a.modifiedAt - b.modifiedAt || a.path.localeCompare(b.path);
  entries.sort(oldestFirst);
  staleTemps.sort(oldestFirst);
  return { entries, staleTemps };
}

const isFree = (entry: CacheEntry, ownership: Ownership): boolean =>
  isLeftoverName(entry.name)
    ? leftoverIsDead(entry, ownership)
    : !ownership.protectedPaths.has(entry.path);

type Outcome = "removed" | "kept" | "gone" | "moved";
type Folder = { path: string; found: BigIntStats };

const isSameFolder = async ({ path, found }: Folder): Promise<boolean> => {
  const now = await lstat(path, { bigint: true }).catch(missingAsUndefined);
  return !!now?.isDirectory() && compareFiles(now, found) !== "different";
};

async function unlinkStagedOnRestore(stagedPath: string): Promise<void> {
  try {
    await unlink(stagedPath);
  } catch (error) {
    if (HELD_CODES.has((error as NodeJS.ErrnoException).code ?? "")) return;
    missingAsUndefined(error);
  }
}

async function restoreWithoutOverwrite(stagedPath: string, targetPath: string): Promise<void> {
  try {
    await link(stagedPath, targetPath);
    await unlinkStagedOnRestore(stagedPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST") {
      await unlinkStagedOnRestore(stagedPath);
      return;
    }
    if (NO_HARDLINK_CODES.has(code)) {
      if (await lstat(targetPath).catch(missingAsUndefined)) {
        await unlinkStagedOnRestore(stagedPath);
      } else {
        await rename(stagedPath, targetPath).catch(missingAsUndefined);
      }
      return;
    }
    if (missingAsUndefined(error) === undefined) return;
    throw error;
  }
}

async function dryRunOutcome(
  entry: CacheEntry,
  ownership: Ownership,
  folder: Folder,
): Promise<Outcome> {
  const now = await stat(entry.path, { bigint: true }).catch(missingAsUndefined);
  if (!now) return (await isSameFolder(folder)) ? "gone" : "moved";
  if (!unchangedFile(now, entry.found) || !isFree(entry, ownership)) return "kept";
  return "removed";
}

async function stageForRemoval(
  entry: CacheEntry,
  stagedPath: string,
  folder: Folder,
): Promise<Outcome | null> {
  try {
    await rename(entry.path, stagedPath);
    return null;
  } catch (error) {
    if (HELD_CODES.has((error as NodeJS.ErrnoException).code ?? "")) return "kept";
    missingAsUndefined(error);
    return (await isSameFolder(folder)) ? "gone" : "moved";
  }
}

async function verifyStagedEntry(
  entry: CacheEntry,
  stagedPath: string,
  ownership: Ownership,
  folder: Folder,
): Promise<Outcome | null> {
  let folderMatches: boolean;
  let now: BigIntStats | undefined;
  try {
    [folderMatches, now] = await Promise.all([
      isSameFolder(folder),
      stat(stagedPath, { bigint: true }).catch(missingAsUndefined),
    ]);
  } catch (error) {
    await restoreWithoutOverwrite(stagedPath, entry.path).catch(() => {});
    throw error;
  }
  if (!now) return folderMatches ? "gone" : "moved";
  if (!folderMatches || !unchangedFile(now, entry.found) || !isFree(entry, ownership)) {
    await restoreWithoutOverwrite(stagedPath, entry.path);
    return folderMatches ? "kept" : "moved";
  }
  return null;
}

async function unlinkStagedEntry(stagedPath: string, targetPath: string): Promise<Outcome> {
  try {
    await unlink(stagedPath);
    return "removed";
  } catch (error) {
    if (HELD_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
      await restoreWithoutOverwrite(stagedPath, targetPath).catch(() => {});
      return "kept";
    }
    try {
      missingAsUndefined(error);
      return "gone";
    } catch (rethrow) {
      await restoreWithoutOverwrite(stagedPath, targetPath).catch(() => {});
      throw rethrow;
    }
  }
}

/** Rename to a unique name inside the checked folder, verify, then unlink or restore without overwriting. */
async function removeIfStillFree(
  entry: CacheEntry,
  ownership: Ownership,
  { dryRun, folder }: Pick<EvictOptions, "dryRun" | "folder">,
): Promise<Outcome> {
  if (!isFree(entry, ownership)) return "kept";
  if (!(await isSameFolder(folder))) return "moved";
  if (dryRun) return dryRunOutcome(entry, ownership, folder);

  const stagedPath = join(folder.path, `.evict-${randomUUID()}-${entry.name}`);
  const staged = await stageForRemoval(entry, stagedPath, folder);
  if (staged) return staged;

  const verified = await verifyStagedEntry(entry, stagedPath, ownership, folder);
  if (verified) return verified;

  return unlinkStagedEntry(stagedPath, entry.path);
}

async function evictCacheEntries(
  entries: CacheEntry[],
  staleTemps: CacheEntry[],
  { maxIdleMs, maxBytes, ownership, ...removal }: EvictOptions,
): Promise<Omit<ProxyCacheCleanupResult, "skipped">> {
  const bytesBefore = entries.reduce((total, entry) => total + entry.size, 0);
  let bytesAfter = bytesBefore;
  const removed: string[] = [];
  let moved = false;
  const remove = async (entry: CacheEntry, countsTowardBudget: boolean): Promise<void> => {
    await new Promise((turn) => setImmediate(turn));
    const outcome = moved ? "moved" : await removeIfStillFree(entry, ownership, removal);
    moved = outcome === "moved";
    if (outcome === "removed") removed.push(entry.path);
    if ((outcome === "removed" || outcome === "gone") && countsTowardBudget)
      bytesAfter -= entry.size;
  };

  for (const entry of staleTemps) await remove(entry, false);
  const kept: CacheEntry[] = [];
  for (const entry of entries) {
    if (ownership.now - entry.modifiedAt >= maxIdleMs) await remove(entry, true);
    else kept.push(entry);
  }
  for (const entry of kept) {
    if (moved || bytesAfter <= maxBytes) break;
    await remove(entry, true);
  }
  return { removed, bytesBefore, bytesAfter };
}

interface EvictOptions {
  maxIdleMs: number;
  maxBytes: number;
  dryRun: boolean;
  ownership: Ownership;
  /** The folder the sweep checked; nothing is removed once another one is at its path. */
  folder: Folder;
}

/**
 * Opportunistically bounds a project's transparent-proxy cache, at most one
 * sweep at a time. The folder is read and swept asynchronously; each candidate
 * is renamed to a unique staged name before verifying and unlinking it, and
 * never removed once `protectedPaths` holds it. Errors reject so callers can
 * warn without failing a preview.
 */
export async function cleanupProxyCache(
  cacheDir: string,
  options: ProxyCacheCleanupOptions = {},
): Promise<ProxyCacheCleanupResult> {
  const defaults = proxyCacheCleanupDefaults();
  const now = options.now ?? Date.now();
  const minSweepIntervalMs = options.minSweepIntervalMs ?? defaults.minSweepIntervalMs;
  if (sweeping || shouldSkipSweep(cacheDir, now, minSweepIntervalMs)) {
    return { removed: [], bytesBefore: 0, bytesAfter: 0, skipped: true };
  }
  sweeping = true;
  try {
    const found = await lstat(cacheDir, { bigint: true }).catch(missingAsUndefined);
    if (!found?.isDirectory()) {
      return { removed: [], bytesBefore: 0, bytesAfter: 0, skipped: false };
    }
    const staleTempMs = options.staleTempMs ?? defaults.staleTempMs;
    const folder = { path: cacheDir, found };
    const files = await readCacheFiles(cacheDir).catch(async (error: unknown) => {
      if (await isSameFolder(folder)) throw error;
      return null;
    });
    if (!files) return { removed: [], bytesBefore: 0, bytesAfter: 0, skipped: false };
    let lockOwners: ReadonlySet<number> = new Set<number>();
    if (files.some((file) => isAgedStagedInput(file, now, staleTempMs))) {
      const owners = await copyLockOwners(cacheDir).catch(async (error: unknown) => {
        if (await isSameFolder(folder)) throw error;
        return null;
      });
      if (!owners) return { removed: [], bytesBefore: 0, bytesAfter: 0, skipped: false };
      lockOwners = owners;
    }
    const ownership: Ownership = {
      protectedPaths: options.protectedPaths ?? new Set<string>(),
      lockOwners,
      now: now,
      staleTempMs,
    };
    const { entries, staleTemps } = sortCacheFiles(files, ownership);
    const evicted = await evictCacheEntries(entries, staleTemps, {
      maxIdleMs: options.maxIdleMs ?? defaults.maxIdleMs,
      maxBytes: options.maxBytes ?? defaults.maxBytes,
      dryRun: options.dryRun ?? false,
      ownership,
      folder,
    });
    return { ...evicted, skipped: false };
  } finally {
    sweeping = false;
  }
}
