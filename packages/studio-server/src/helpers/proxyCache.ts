import { readdir, stat, unlink } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { PROXY_STILL_EXTENSION, PROXY_VARIANT_CONFIG } from "./mediaCodecMap.js";
import { holdsACopyLock, processIsAlive } from "./proxyLock.js";
import { isLinkFreeWithinProject } from "./safePath.js";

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
  size: number;
  modifiedAt: number;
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

function leftoverIsDead(
  cacheDir: string,
  name: string,
  modifiedAt: number,
  protectedPaths: Protected,
  now: number,
  staleTempMs: number,
): boolean {
  const staged = STAGED_INPUT_NAME.exec(name);
  if (staged && now - modifiedAt >= staleTempMs) {
    const owner = Number(staged[1]);
    if (owner === process.pid ? protectedPaths.has(join(cacheDir, name)) : processIsAlive(owner))
      return false;
    return !holdsACopyLock(cacheDir, owner);
  }
  const piece = TRANSCODER_PIECE_NAME.exec(name);
  if (!piece) return now - modifiedAt >= staleTempMs;
  const taggedForThisVersion = piece[2] !== undefined;
  const copyIsRunning =
    taggedForThisVersion && protectedPaths.has(join(cacheDir, `${piece[1]}${piece[3]}`));
  const ageEvenIfFutureDated = Math.abs(now - modifiedAt);
  return !copyIsRunning && ageEvenIfFutureDated >= STALE_PIECE_MS;
}

async function readCacheInventory(
  cacheDir: string,
  protectedPaths: Protected,
  now: number,
  staleTempMs: number,
): Promise<{ entries: CacheEntry[]; staleTemps: CacheEntry[] }> {
  const entries: CacheEntry[] = [];
  const staleTemps: CacheEntry[] = [];
  for (const dirent of await readdir(cacheDir, { withFileTypes: true })) {
    if (!dirent.isFile()) continue;
    const path = join(cacheDir, dirent.name);
    const found = await stat(path).catch(() => undefined);
    if (!found) continue;
    const entry = { path, size: found.size, modifiedAt: found.mtimeMs };
    if (isLeftoverName(dirent.name)) {
      if (leftoverIsDead(cacheDir, dirent.name, found.mtimeMs, protectedPaths, now, staleTempMs)) {
        staleTemps.push(entry);
      }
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

async function stillStale(entry: CacheEntry, protectedPaths: Protected): Promise<boolean> {
  if (protectedPaths.has(entry.path)) return false;
  const now = await stat(entry.path).catch(() => undefined);
  return now?.mtimeMs === entry.modifiedAt;
}

async function evictCacheEntries(
  entries: CacheEntry[],
  staleTemps: CacheEntry[],
  { now, maxIdleMs, maxBytes, dryRun, protectedPaths }: EvictOptions,
): Promise<Omit<ProxyCacheCleanupResult, "skipped">> {
  const bytesBefore = entries.reduce((total, entry) => total + entry.size, 0);
  let bytesAfter = bytesBefore;
  const removed: string[] = [];
  const remove = async (entry: CacheEntry, countsTowardBudget: boolean): Promise<void> => {
    if (!(await stillStale(entry, protectedPaths))) return;
    if (!dryRun) await unlink(entry.path);
    removed.push(entry.path);
    if (countsTowardBudget) bytesAfter -= entry.size;
  };

  for (const entry of staleTemps) await remove(entry, false);
  const kept: CacheEntry[] = [];
  for (const entry of entries) {
    if (!protectedPaths.has(entry.path) && now - entry.modifiedAt >= maxIdleMs) {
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
  now: number;
  maxIdleMs: number;
  maxBytes: number;
  dryRun: boolean;
  protectedPaths: Protected;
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
    const found = await stat(cacheDir).catch(() => undefined);
    if (!found || !isLinkFreeWithinProject(dirname(cacheDir), cacheDir)) {
      return { removed: [], bytesBefore: 0, bytesAfter: 0, skipped: false };
    }
    const protectedPaths = options.protectedPaths ?? new Set<string>();
    const staleTempMs = options.staleTempMs ?? defaults.staleTempMs;
    const inventory = await readCacheInventory(cacheDir, protectedPaths, now, staleTempMs);
    const evicted = await evictCacheEntries(inventory.entries, inventory.staleTemps, {
      now,
      maxIdleMs: options.maxIdleMs ?? defaults.maxIdleMs,
      maxBytes: options.maxBytes ?? defaults.maxBytes,
      dryRun: options.dryRun ?? false,
      protectedPaths,
    });
    return { ...evicted, skipped: false };
  } finally {
    sweeping = false;
  }
}
