/**
 * Content-Addressed Extraction Cache
 *
 * Video frame extraction is the single most expensive phase of a render
 * after capture. Repeat renders of the same composition (preview → final,
 * studio iteration) re-extract identical frames from the same source file,
 * burning ffmpeg time that adds no value. This module keys extracted frame
 * bundles on the (path, mtime, size, mediaStart, duration, fps, format,
 * optional transform)
 * tuple so re-renders resolve to a pre-extracted directory instead of
 * re-invoking ffmpeg.
 *
 * ### Scheme
 *
 * - The key is the SHA-256 of a stable JSON encoding of the tuple above.
 * - Cache entries live under `<rootDir>/<SCHEMA_PREFIX><key[0..16]>/` so
 *   `ls` output and tracing logs stay short. Truncation to 16 hex chars
 *   leaves 64 bits of entropy — collision risk at cache scale is negligible.
 * - Frames are extracted into a `<entry>.partial-<pid>-<random>/` dir that
 *   `mkdtemp` creates for that one writer. Once all frames are written and
 *   their count is the writer's own, the partial dir receives the `.hf-complete`
 *   sentinel and is atomically renamed to the final key dir. Concurrent
 *   same-key writers may duplicate ffmpeg work, but readers only ever serve
 *   complete entries.
 * - The sentinel mtime is touched on hits and used as the cache's LRU clock.
 *   `gcExtractionCache` evicts by that mtime and also clears old partial dirs
 *   left behind by crashed writers.
 *
 * ### Versioning
 *
 * `SCHEMA_PREFIX` bumps when the cache-contents invariant changes (e.g.
 * extraction format, frame layout). Old entries under the previous prefix
 * become inert and can be gc'd by the caller.
 */

import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { createStagingDir } from "@hyperframes/core/atomic-file";
import { renameWithRetry } from "@hyperframes/core/rename-retry";
import { basename, dirname, join } from "node:path";
import { defaultExtractCacheDir } from "../config.js";
import type { VideoMetadata } from "../utils/ffprobe.js";
import { FRAME_FILENAME_PREFIX, framePathsFromDirectory } from "./extractedFrameIndex.js";
import { ownerRecordState, processOwnerRecord } from "../utils/processOwner.js";

/** Filename prefix for extracted frames. Shared with the extractor. */
export { FRAME_FILENAME_PREFIX } from "./extractedFrameIndex.js";

/** Sentinel filename written after a cache entry is fully populated. */
export const COMPLETE_SENTINEL = ".hf-complete";

/** Marker file stamped after each GC sweep; drives the staleness fallback. */
export const GC_MARKER = ".hf-last-gc";

/**
 * `root` when it may hold cache entries, else undefined. The default root sits in the shared temp directory, so it
 * is used only as a real directory this user owns, closed to every other user.
 */
export function privateCacheRoot(root: string, uid = process.getuid?.()): string | undefined {
  if (uid === undefined || root !== defaultExtractCacheDir()) return root;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== uid) return undefined;
  if ((stat.mode & 0o077) !== 0) chmodSync(root, 0o700);
  return root;
}

/**
 * Current schema version. Bump it whenever extraction writes different frames for the same key,
 * or warm entries keep serving the old frames across a deploy. Each bump's commit says why.
 */
export const SCHEMA_PREFIX = "hfcache-v12-";

/** Truncated hex chars of SHA-256 used for the entry directory name. */
const KEY_HEX_CHARS = 16;

export type CacheFrameFormat = "jpg" | "png";

export interface CacheKeyInput {
  /** Absolute path to the source video file. Part of the key so moved files
   *  re-extract rather than match by (size, mtime) alone. */
  videoPath: string;
  /** Source file modification time in ms (floored). Invalidates the key on edit. */
  mtimeMs: number;
  /** Source file size in bytes. Invalidates the key on content change. */
  size: number;
  /** Seconds into source the composition starts reading (video.mediaStart). */
  mediaStart: number;
  /** Seconds of source the composition uses. Infinity is normalized to -1
   *  so callers that pass an unresolved "natural duration" still produce a
   *  stable key across invocations. */
  duration: number;
  /** Exact target output frame-rate argument (for example `30000/1001`). */
  fps: string;
  /** Output image format. */
  format: CacheFrameFormat;
  /** Optional source transform applied during extraction. */
  transform?: string;
  /** SHA-256 of the source bytes, in place of path and mtime (downloaded media gets new ones each render). */
  contentSha256?: string;
}

export interface CacheEntry {
  /** Absolute path to the cache entry directory. */
  dir: string;
  /** Full 64-char SHA-256 hex digest (parent of the truncated key). */
  keyHash: string;
}

export interface CacheLookup {
  /** Cache entry information — always returned even on a miss so the caller
   *  can derive a partial dir and publish it after extraction. */
  entry: CacheEntry;
  /** True when the entry exists AND carries the completion sentinel. */
  hit: boolean;
}

export interface CachePublishResult {
  dir: string;
  published: boolean;
}

export async function readContentSha256(
  path: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    return hash.digest("hex");
  } catch {
    return null;
  }
}

/**
 * Read `(mtimeMs, size)` for a path. Returns `null` if the file is missing —
 * callers should skip the cache path for that entry so the extractor surfaces
 * the real file-not-found error. Returning a zero-stat sentinel would let two
 * missing files share the same `(0, 0)` tuple and pollute the cache with an
 * orphaned entry.
 */
export function readKeyStat(videoPath: string): { mtimeMs: number; size: number } | null {
  try {
    const stat = statSync(videoPath);
    return { mtimeMs: Math.floor(stat.mtimeMs), size: stat.size };
  } catch {
    return null;
  }
}

function canonicalKeyBlob(input: CacheKeyInput): string {
  const durationForKey = Number.isFinite(input.duration) ? input.duration : -1;
  // Identity first, so keys of path-keyed entries stay byte-identical.
  const identity: Record<string, string | number> =
    input.contentSha256 !== undefined
      ? { c: input.contentSha256 }
      : { p: input.videoPath, m: input.mtimeMs };
  const blob: Record<string, string | number> = {
    ...identity,
    s: input.size,
    ms: input.mediaStart,
    d: durationForKey,
    f: input.fps,
    fmt: input.format,
  };
  if (input.transform !== undefined) blob.t = input.transform;
  return JSON.stringify(blob);
}

/**
 * Compute the SHA-256 hex digest for a cache key input.
 */
export function computeCacheKey(input: CacheKeyInput): string {
  return createHash("sha256").update(canonicalKeyBlob(input)).digest("hex");
}

/**
 * Derive the truncated cache-entry directory name from a full key hash.
 * Exposed so tests and the entry dir resolver share one truncation rule.
 */
export function cacheEntryDirName(keyHash: string): string {
  return SCHEMA_PREFIX + keyHash.slice(0, KEY_HEX_CHARS);
}

/**
 * Whether a sentineled entry directory still holds at least one frame file.
 *
 * The sentinel records that extraction finished, not that the frames survived.
 * Any per-file cleanup that empties the directory leaves the sentinel behind,
 * and the entry then rehydrates as a hit with zero frames. Deliberately
 * format-agnostic: a hit must be usable whatever extension the frames carry.
 */
function hasFrameFiles(dir: string): boolean {
  try {
    return readdirSync(dir).some((file) => file.startsWith(FRAME_FILENAME_PREFIX));
  } catch {
    // Unreadable entry directory: treat as a miss and re-extract.
    return false;
  }
}

/**
 * Look up a cache entry by key input. Returns the resolved entry path plus a
 * `hit` flag. On miss, callers should extract frames into a
 * `partialCacheEntryDir(entry)` directory and publish it with
 * `publishCacheEntry` once extraction succeeds.
 *
 * An entry only counts as a hit when it carries the completion sentinel AND
 * still has frames to serve. Without the second condition an emptied entry
 * keeps rehydrating with zero frames, so every later render of that project
 * fails identically at the coverage gate with no user-discoverable fix.
 */
export function lookupCacheEntry(rootDir: string, input: CacheKeyInput): CacheLookup {
  const keyHash = computeCacheKey(input);
  const dir = join(rootDir, cacheEntryDirName(keyHash));
  const complete = existsSync(join(dir, COMPLETE_SENTINEL)) && hasFrameFiles(dir);
  return { entry: { dir, keyHash }, hit: complete };
}

/**
 * Ensure a cache entry's directory exists so the extractor can write into it.
 * Idempotent: `mkdirSync({recursive:true})` is a no-op when the dir exists.
 */
export function ensureCacheEntryDir(entry: CacheEntry): void {
  mkdirSync(entry.dir, { recursive: true });
}

/** A new render-owned directory to populate a cache entry in before the atomic publish rename. */
export function createPartialCacheEntryDir(entry: CacheEntry): string {
  return createPartialDir(dirname(entry.dir), basename(entry.dir));
}

/**
 * A new, empty `<name>.partial-<pid>-<random>` directory under `parent`, named so the GC's aged-partial
 * sweep removes it if its writer dies. `mkdtemp` creates it atomically under a name no other writer
 * can predict or reuse, so only its creator writes to it.
 */
export function createPartialDir(parent: string, name: string): string {
  mkdirSync(parent, { recursive: true });
  return createStagingDir(parent, `${name}.partial-${process.pid}-`);
}

function frameFileCount(dir: string): number {
  return readdirSync(dir).filter((file) => file.startsWith(FRAME_FILENAME_PREFIX)).length;
}

function isTargetExistsRenameError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM";
}

/**
 * If a concurrent writer's completed entry is visible, discard our partial
 * and serve theirs. Identical keys produce identical frames, so adopting the
 * winner is always correct. Returns null when no winner is present.
 */
function adoptPublishedWinner(entry: CacheEntry, partialDir: string): CachePublishResult | null {
  if (!existsSync(join(entry.dir, COMPLETE_SENTINEL)) || !hasFrameFiles(entry.dir)) return null;
  removeDir(partialDir);
  return { dir: entry.dir, published: true };
}

/**
 * Publish an extracted partial directory as the final cache entry, only when it
 * holds exactly the `expectedFrames` its writer put there.
 *
 * Same-filesystem directory rename is atomic: readers either see no entry or
 * a complete sentineled entry. When another writer wins the race, the caller
 * should rehydrate from the final dir. If publish cannot complete safely, the
 * partial remains render-owned and must be cleaned up by the render cleanup.
 */
export function publishCacheEntry(
  entry: CacheEntry,
  partialDir: string,
  expectedFrames: number,
): CachePublishResult {
  try {
    if (frameFileCount(partialDir) !== expectedFrames) return { dir: partialDir, published: false };
    writeFileSync(join(partialDir, COMPLETE_SENTINEL), "", "utf-8");
  } catch {
    return { dir: partialDir, published: false };
  }

  try {
    renameWithRetry(partialDir, entry.dir);
    return { dir: entry.dir, published: true };
  } catch (err) {
    if (!isTargetExistsRenameError(err)) return { dir: partialDir, published: false };
  }

  const winner = adoptPublishedWinner(entry, partialDir);
  if (winner) return winner;

  try {
    rmSync(entry.dir, { recursive: true, force: true });
  } catch {
    return { dir: partialDir, published: false };
  }

  try {
    renameWithRetry(partialDir, entry.dir);
    return { dir: entry.dir, published: true };
  } catch {
    // TOCTOU: a concurrent writer can publish between the winner check, the
    // rm above, and this retry. Re-run the adopt check so a winner that
    // landed inside that window is served rather than reported as a failure.
    return adoptPublishedWinner(entry, partialDir) ?? { dir: partialDir, published: false };
  }
}

/**
 * Update the LRU clock for the cache entry directory at `dir`. Misses and
 * filesystem races are harmless: the caller can still use the entry it already
 * found. Takes a directory rather than a `CacheEntry` so a reader holding only
 * a frame path can renew the clock with `dirname(framePath)`.
 *
 * Touches both signals `gcExtractionCache` reads, since which one is
 * authoritative depends on the entry's state: `collectGcEntry` ages out a
 * `.partial-*` writer dir by the DIRECTORY's own mtime before the sentinel is
 * even considered, while a published (complete) entry is read by its
 * `COMPLETE_SENTINEL` mtime. Touching only the sentinel would silently fail
 * to renew a still-open partial dir a render depends on.
 */
export function touchCacheDir(dir: string): void {
  const now = new Date();
  try {
    utimesSync(dir, now, now);
  } catch {
    // Best effort LRU touch.
  }
  try {
    utimesSync(join(dir, COMPLETE_SENTINEL), now, now);
  } catch {
    // Best effort LRU touch.
  }
}

/** Update the LRU clock for a complete cache entry. See `touchCacheDir`. */
export function touchCacheEntry(entry: CacheEntry): void {
  touchCacheDir(entry.dir);
}

/**
 * Write the completion sentinel so subsequent lookups treat this entry as a
 * hit. Must be called only after every frame has been written. The extractor
 * now publishes new entries via `publishCacheEntry`; this helper remains
 * exported for tests and legacy callers that materialize entries directly.
 *
 * Concurrency: direct mark is non-atomic and should not be used for shared
 * writer paths. `publishCacheEntry` writes the sentinel inside a partial dir
 * and atomically renames it into place, so concurrent writers duplicate work
 * but never serve torn frames.
 */
export function markCacheEntryComplete(entry: CacheEntry): void {
  writeFileSync(join(entry.dir, COMPLETE_SENTINEL), "", "utf-8");
}

/** `<entry>.hold-<pid>` beside an entry: a running process still reads it, so no sweep removes it. */
const HOLD_SUFFIX = ".hold-";
/** Leases in this process holding each entry; its hold file goes when the last one releases. */
const leasesByDir = new Map<string, number>();
const HOLD_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);

const holdFile = (dir: string) => `${dir}${HOLD_SUFFIX}${process.pid}`;

/** The cache entries one render reads, held from when it finds them until `release`. */
export interface CacheLease {
  hold(dir: string): void;
  release(): void;
}

export function createCacheLease(): CacheLease {
  const dirs = new Set<string>();
  let released = false;
  return {
    hold(dir) {
      // A late find from an aborted extraction must not outlive the render it belonged to.
      if (released || dirs.has(dir)) return;
      dirs.add(dir);
      const leases = leasesByDir.get(dir) ?? 0;
      leasesByDir.set(dir, leases + 1);
      if (leases > 0) return;
      try {
        const fd = openSync(holdFile(dir), HOLD_FLAGS, 0o600);
        try {
          writeFileSync(fd, JSON.stringify(processOwnerRecord()));
        } finally {
          closeSync(fd);
        }
      } catch {
        // An unwritable hold leaves the entry to the age guard alone.
      }
    },
    release() {
      released = true;
      for (const dir of dirs) {
        const leases = (leasesByDir.get(dir) ?? 1) - 1;
        if (leases > 0) {
          leasesByDir.set(dir, leases);
          continue;
        }
        leasesByDir.delete(dir);
        // A hold left behind names this pid; the next sweep drops it once the process has exited.
        removeDir(holdFile(dir));
      }
      dirs.clear();
    },
  };
}

function holdState(path: string): "gone" | "live" | "unknown" {
  try {
    return ownerRecordState(JSON.parse(readFileSync(path, "utf-8")));
  } catch {
    return "unknown";
  }
}

/** Names of the entries a live process holds; holds of exited processes are removed on the way. */
function liveHolds(
  rootDir: string,
  children: Dirent[],
  remove: (path: string) => void,
): Set<string> {
  const held = new Set<string>();
  for (const child of children) {
    const at = child.name.lastIndexOf(HOLD_SUFFIX);
    if (!child.isFile() || at <= 0) continue;
    const state = holdState(join(rootDir, child.name));
    if (state === "live") held.add(child.name.slice(0, at));
    else if (state === "gone") remove(join(rootDir, child.name));
  }
  return held;
}

/** Any generation of this cache's entries ("hfcache-v*"), current or superseded. */
const CACHE_GENERATION_PREFIX = "hfcache-v";

function isCacheLikeChild(name: string): boolean {
  // Match every schema generation, not just SCHEMA_PREFIX: after a schema
  // bump, superseded-version entries would otherwise be invisible to the
  // sweep and orphan their disk forever. Old-generation entries never get
  // sentinel touches, so the LRU evicts them first.
  return name.startsWith(CACHE_GENERATION_PREFIX) || name.includes(".partial-");
}

function isPartialChild(name: string): boolean {
  return name.includes(".partial-");
}

export function directorySizeBytes(path: string): number {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory()) return stat.size;
  } catch {
    return 0;
  }

  let total = 0;
  let children: string[];
  try {
    children = readdirSync(path);
  } catch {
    return 0;
  }

  for (const child of children) {
    const childPath = join(path, child);
    try {
      const stat = lstatSync(childPath);
      if (stat.isDirectory()) {
        total += directorySizeBytes(childPath);
      } else {
        total += stat.size;
      }
    } catch {
      // Ignore entries deleted or made unreadable during the sweep.
    }
  }
  return total;
}

function removeDir(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Cache GC is opportunistic; one bad entry must not abort the sweep.
  }
}

interface GcEntry {
  dir: string;
  size: number;
  lastUseMs: number;
  ageMs: number;
}

/**
 * Stat one cache-looking child for the GC sweep. Aged partial dirs (crashed
 * writers) are removed immediately and yield `null`; entries that disappear
 * or fail to stat mid-sweep also yield `null`.
 */
function collectGcEntry(
  dir: string,
  name: string,
  now: number,
  minAgeMs: number,
  stats: GcStats,
  remove: (dir: string) => void,
): GcEntry | null {
  try {
    const dirStat = statSync(dir);
    if (isPartialChild(name) && now - dirStat.mtimeMs >= minAgeMs) {
      remove(dir);
      stats.agedPartialsRemoved += 1;
      return null;
    }

    let lastUseMs = dirStat.mtimeMs;
    try {
      lastUseMs = statSync(join(dir, COMPLETE_SENTINEL)).mtimeMs;
    } catch {
      // Unsentineled entries use directory mtime as a stale-entry clock.
    }

    return { dir, size: directorySizeBytes(dir), lastUseMs, ageMs: now - lastUseMs };
  } catch {
    return null;
  }
}

export interface GcStats {
  /** Complete entries evicted by the LRU size sweep. */
  evictedEntries: number;
  /** Bytes reclaimed by evicted entries. */
  evictedBytes: number;
  /** Aged `.partial-*` dirs (crashed writers) removed. */
  agedPartialsRemoved: number;
}

/**
 * Whether the staleness fallback should force a sweep: true when no sweep
 * marker exists or the last sweep is older than `maxAgeMs`. Lets 100%-warm
 * workloads (which skip the per-miss sweep) still reclaim space eventually.
 */
export function gcSweepDue(rootDir: string, maxAgeMs: number): boolean {
  try {
    return Date.now() - statSync(join(rootDir, GC_MARKER)).mtimeMs > maxAgeMs;
  } catch {
    return true;
  }
}

function markGcSweep(rootDir: string): void {
  try {
    const marker = join(rootDir, GC_MARKER);
    rmSync(marker, { force: true });
    writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
  } catch {
    // Unwritable root: the sweep below will no-op on the same root anyway.
  }
}

/**
 * Size-capped LRU cleanup of direct cache-looking children; never throws. An entry a live process holds
 * (`createCacheLease`) is never removed. Returns counts for render observability.
 */
export function gcExtractionCache(
  rootDir: string,
  opts: { maxBytes: number; minAgeMs: number; dryRun?: boolean },
): GcStats {
  const stats: GcStats = { evictedEntries: 0, evictedBytes: 0, agedPartialsRemoved: 0 };
  const remove = opts.dryRun ? () => {} : removeDir;
  if (!opts.dryRun) markGcSweep(rootDir);
  try {
    const now = Date.now();
    const entries: GcEntry[] = [];
    const children = readdirSync(rootDir, { withFileTypes: true });
    const held = liveHolds(rootDir, children, remove);
    for (const child of children) {
      if (!child.isDirectory() || !isCacheLikeChild(child.name) || held.has(child.name)) continue;
      const entry = collectGcEntry(
        join(rootDir, child.name),
        child.name,
        now,
        opts.minAgeMs,
        stats,
        remove,
      );
      if (entry) entries.push(entry);
    }

    let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
    if (totalBytes <= opts.maxBytes) return stats;

    entries.sort((a, b) => a.lastUseMs - b.lastUseMs);
    for (const entry of entries) {
      // Unheld entries keep the age guard: a render on another host, or one whose hold failed, is not seen here.
      if (entry.ageMs < opts.minAgeMs) continue;
      remove(entry.dir);
      stats.evictedEntries += 1;
      stats.evictedBytes += entry.size;
      totalBytes -= entry.size;
      if (totalBytes <= opts.maxBytes) break;
    }
  } catch {
    // Missing root or unreadable cache: no cleanup this sweep.
  }
  return stats;
}

/**
 * Rebuild the in-memory frame index for a cached entry. Called on cache hits
 * so the extractor's caller receives the same `ExtractedFrames` shape it
 * would get from a fresh extraction — without re-running ffmpeg or ffprobe.
 *
 * The `metadata` argument is the `VideoMetadata` probed in the extractor's
 * Phase 2 (pre-preflight). Passing it here avoids an extra ffprobe on the
 * hit path.
 */
export interface RehydrateOptions {
  videoId: string;
  srcPath: string;
  fps: number;
  format: CacheFrameFormat;
  metadata: VideoMetadata;
}

export interface RehydratedFrames {
  videoId: string;
  srcPath: string;
  outputDir: string;
  framePattern: string;
  fps: number;
  totalFrames: number;
  metadata: VideoMetadata;
  framePaths: Map<number, string>;
}

export function rehydrateCacheEntry(
  entry: CacheEntry,
  options: RehydrateOptions,
): RehydratedFrames {
  const framePattern = `${FRAME_FILENAME_PREFIX}%05d.${options.format}`;
  const framePaths = framePathsFromDirectory(entry.dir, options.format);
  return {
    videoId: options.videoId,
    srcPath: options.srcPath,
    outputDir: entry.dir,
    framePattern,
    fps: options.fps,
    totalFrames: framePaths.size,
    metadata: options.metadata,
    framePaths,
  };
}
