import { lstat, readdir, stat, unlink } from "node:fs/promises";
import type { Stats } from "node:fs";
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
const STALE_PIECE_MS = 60 * 60 * 1000;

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
  ino: number;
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
  return [TRANSCODER_TEMP_NAME, TRANSCODER_PIECE_NAME, STAGED_INPUT_NAME].some((leftover) =>
    leftover.test(name),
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
  const piece = TRANSCODER_PIECE_NAME.exec(entry.name);
  if (!piece) return now - entry.modifiedAt >= staleTempMs;
  const copy = join(dirname(entry.path), `${piece[1]}${piece[3]}`);
  const copyIsRunning = piece[2] !== undefined && protectedPaths.has(copy);
  return !copyIsRunning && Math.abs(now - entry.modifiedAt) >= STALE_PIECE_MS;
}

async function readCacheInventory(
  cacheDir: string,
  ownership: Ownership,
): Promise<{ entries: CacheEntry[]; staleTemps: CacheEntry[] }> {
  const entries: CacheEntry[] = [];
  const staleTemps: CacheEntry[] = [];
  for (const dirent of await readdir(cacheDir, { withFileTypes: true })) {
    if (!dirent.isFile()) continue;
    const path = join(cacheDir, dirent.name);
    const found = await stat(path).catch(missingAsUndefined);
    if (!found) continue;
    const entry = {
      path,
      name: dirent.name,
      size: found.size,
      modifiedAt: found.mtimeMs,
      ino: found.ino,
    };
    if (isLeftoverName(dirent.name)) {
      if (leftoverIsDead(entry, ownership)) staleTemps.push(entry);
    } else if (
      TRANSCODER_PROXY_NAME.test(dirent.name) &&
      PROXY_EXTENSIONS.has(extname(dirent.name))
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

const vanished = (error: unknown): false => (missingAsUndefined(error), false);

const sameFile = (now: Stats | undefined, entry: CacheEntry): boolean =>
  now?.ino === entry.ino && now.size === entry.size && now.mtimeMs === entry.modifiedAt;

const isFree = (entry: CacheEntry, ownership: Ownership): boolean =>
  isLeftoverName(entry.name)
    ? leftoverIsDead(entry, ownership)
    : !ownership.protectedPaths.has(entry.path);

async function removeIfStillFree(
  entry: CacheEntry,
  ownership: Ownership,
  dryRun: boolean,
): Promise<boolean> {
  const lockOwners = STAGED_INPUT_NAME.test(entry.name)
    ? await copyLockOwners(dirname(entry.path))
    : ownership.lockOwners;
  const now = await stat(entry.path).catch(missingAsUndefined);
  if (!sameFile(now, entry) || !isFree(entry, { ...ownership, lockOwners })) return false;
  return dryRun || unlink(entry.path).then(() => true, vanished);
}

async function evictCacheEntries(
  entries: CacheEntry[],
  staleTemps: CacheEntry[],
  { maxIdleMs, maxBytes, dryRun, ownership }: EvictOptions,
): Promise<Omit<ProxyCacheCleanupResult, "skipped">> {
  const bytesBefore = entries.reduce((total, entry) => total + entry.size, 0);
  let bytesAfter = bytesBefore;
  const removed: string[] = [];
  const remove = async (entry: CacheEntry, countsTowardBudget: boolean): Promise<void> => {
    if (!(await removeIfStillFree(entry, ownership, dryRun))) return;
    removed.push(entry.path);
    if (countsTowardBudget) bytesAfter -= entry.size;
  };

  for (const entry of staleTemps) await remove(entry, false);
  const kept: CacheEntry[] = [];
  for (const entry of entries) {
    if (
      !ownership.protectedPaths.has(entry.path) &&
      ownership.now - entry.modifiedAt >= maxIdleMs
    ) {
      await remove(entry, true);
    } else kept.push(entry);
  }
  for (const entry of kept) {
    if (bytesAfter <= maxBytes) break;
    await remove(entry, true);
  }
  return { removed, bytesBefore, bytesAfter };
}

interface EvictOptions {
  maxIdleMs: number;
  maxBytes: number;
  dryRun: boolean;
  ownership: Ownership;
}

/**
 * Opportunistically bounds a project's transparent-proxy cache, at most one
 * sweep at a time. Everything after the rate-limit check runs asynchronously,
 * so a preview request that triggers a sweep never waits on the folder walk.
 * Errors reject so callers can warn without failing a preview.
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
    const found = await lstat(cacheDir).catch(missingAsUndefined);
    if (!found?.isDirectory()) {
      return { removed: [], bytesBefore: 0, bytesAfter: 0, skipped: false };
    }
    const ownership: Ownership = {
      protectedPaths: options.protectedPaths ?? new Set<string>(),
      lockOwners: await copyLockOwners(cacheDir),
      now,
      staleTempMs: options.staleTempMs ?? defaults.staleTempMs,
    };
    const inventory = await readCacheInventory(cacheDir, ownership);
    const evicted = await evictCacheEntries(inventory.entries, inventory.staleTemps, {
      maxIdleMs: options.maxIdleMs ?? defaults.maxIdleMs,
      maxBytes: options.maxBytes ?? defaults.maxBytes,
      dryRun: options.dryRun ?? false,
      ownership,
    });
    return { ...evicted, skipped: false };
  } finally {
    sweeping = false;
  }
}
