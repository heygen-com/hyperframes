import { spawn } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { requireFfBinary } from "@hyperframes/parsers/ff-binaries";
import { probeAudioTrack } from "./mediaMetadata.js";
import { toWin32LongPath } from "@hyperframes/core/atomic-file";
import { isProjectCacheFileAsync, readProjectCacheFileAsync } from "./safePath.js";
import { mediaInputArgs } from "./mediaExtensions.js";
import { endOnAbort, readWhileOpen } from "./servedFiles.js";

const SAMPLE_RATE = 4000;
const PEAK_COUNT = 4000;
const WAVEFORM_CACHE_VERSION = "v2";
export const WAVEFORM_CACHE_LIMITS = { entries: 500, bytes: 256 * 1024 * 1024 };
const WAVEFORM_CACHE_WRITE_TIMEOUT_MS = 3_000;
const MAX_CONCURRENT_CACHE_WRITES = 2;
const SAMPLE_BIN_CAPACITY = 1 << 16;

export interface WaveformCacheFs {
  lstat: typeof lstat;
  mkdir: typeof mkdir;
  mkdtemp: typeof mkdtemp;
  readdir: typeof readdir;
  rename: typeof rename;
  rm: typeof rm;
  writeFile: typeof writeFile;
}

export interface WriteWaveformCacheOptions {
  ops?: WaveformCacheFs;
  timeoutMs?: number;
  track?: (done: Promise<void>) => void;
}

export interface ReadCachedPeaksOptions {
  utimes?: typeof utimes;
}

interface CacheDirSlot {
  done: Promise<void>;
  wedged: boolean;
  released: boolean;
}

interface InFlightWrite {
  promise: Promise<void>;
  isWedged: () => boolean;
}

interface DirIdentity {
  dev: number;
  ino: number;
}

const activeCacheDirs = new Map<string, CacheDirSlot>();
const inFlightByPath = new Map<string, InFlightWrite>();
const pendingPeaksByPath = new Map<string, number[]>();
const activeTouches = new Set<string>();
const globalSlotWaiters = new Set<() => void>();
let activeGlobalWrites = 0;
let wedgedGlobalWrites = 0;

/**
 * Cache filename for one asset's peaks, keyed on its content as well as its name.
 *
 * The path alone is not an identity. An asset rebuilt in place — a bed
 * re-encoded without its ducking, a plate swapped for the right one — keeps its
 * name and gets new samples, and a path-keyed entry then served the old peaks
 * for the rest of the project's life: the timeline drew a duck that was no
 * longer in the file, which reads as the render having done it. Size and mtime
 * are what a rebuild always changes, and both are already on the stat the route
 * takes to check the file exists.
 *
 * Without a fingerprint it falls back to the old path-only key, so a caller that
 * cannot stat still gets caching rather than an error.
 */
export function buildWaveformCacheKey(
  assetPath: string,
  fingerprint?: { size: number; mtimeMs: number },
): string {
  const name = assetPath.replace(/[/\\]/g, "_");
  if (!fingerprint) return `${WAVEFORM_CACHE_VERSION}_${name}.json`;
  const stamp = `${fingerprint.size}-${Math.round(fingerprint.mtimeMs)}`;
  return `${WAVEFORM_CACHE_VERSION}_${name}_${stamp}.json`;
}

function computePeaks(floats: Float32Array, count: number): number[] {
  const step = floats.length / count;
  const peaks: number[] = [];
  for (let i = 0; i < count; i++) {
    const start = Math.floor(i * step);
    const end = Math.min(Math.floor((i + 1) * step), floats.length);
    let max = 0;
    for (let j = start; j < end; j++) {
      // fallow-ignore-next-line code-duplication
      const abs = Math.abs(floats[j] ?? 0);
      if (abs > max) max = abs;
    }
    peaks.push(max);
  }
  const maxPeak = Math.max(...peaks, 0.001);
  return peaks.map((p) => p / maxPeak);
}

/** Max-abs per run of samples, in a fixed buffer: when it fills, neighbouring runs merge and each run doubles. */
export interface SampleBins {
  peaks: Float32Array;
  length: number;
  samplesPerBin: number;
  inBin: number;
  carry: Buffer;
}

export function createSampleBins(capacity = SAMPLE_BIN_CAPACITY): SampleBins {
  return {
    peaks: new Float32Array(capacity),
    length: 0,
    samplesPerBin: 1,
    inBin: 0,
    carry: Buffer.alloc(0),
  };
}

function mergeNeighbouringBins(bins: SampleBins): void {
  const half = bins.length / 2;
  for (let i = 0; i < half; i++) {
    bins.peaks[i] = Math.max(bins.peaks[2 * i] ?? 0, bins.peaks[2 * i + 1] ?? 0);
  }
  bins.length = half;
  bins.samplesPerBin *= 2;
}

export function addSamples(bins: SampleBins, chunk: Buffer): void {
  const data = bins.carry.length > 0 ? Buffer.concat([bins.carry, chunk]) : chunk;
  const whole = data.length - (data.length % 4);
  for (let offset = 0; offset < whole; offset += 4) {
    const abs = Math.abs(data.readFloatLE(offset));
    if (bins.inBin === 0) {
      if (bins.length === bins.peaks.length) mergeNeighbouringBins(bins);
      bins.peaks[bins.length++] = abs;
    } else if (abs > (bins.peaks[bins.length - 1] ?? 0)) {
      bins.peaks[bins.length - 1] = abs;
    }
    bins.inBin = (bins.inBin + 1) % bins.samplesPerBin;
  }
  bins.carry = Buffer.from(data.subarray(whole));
}

export async function decodeAudioPeaks(audioPath: string, signal?: AbortSignal): Promise<number[]> {
  const track = await probeAudioTrack(audioPath);
  if (!track) throw new Error("no audio stream");
  signal?.throwIfAborted();
  const ffmpeg = requireFfBinary("ffmpeg");
  return new Promise((resolvePromise, reject) => {
    const proc = spawn(
      ffmpeg,
      [
        ...mediaInputArgs(audioPath),
        "-i",
        audioPath,
        "-map",
        `0:a:${track.stream}`,
        "-af",
        "atrim=start_sample=1152",
        "-f",
        "f32le",
        "-ac",
        "1",
        "-ar",
        String(SAMPLE_RATE),
        "-vn",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    endOnAbort(proc, signal);

    const bins = createSampleBins();
    proc.stdout?.on("data", (chunk: Buffer) => addSamples(bins, chunk));
    proc.on("close", (code) => {
      if (signal?.aborted) return reject(signal.reason);
      if (code !== 0 && bins.length === 0) {
        reject(new Error(`ffmpeg exited with code ${code}`));
        return;
      }
      if (bins.length === 0) {
        reject(new Error("ffmpeg produced no audio samples"));
        return;
      }
      resolvePromise(computePeaks(bins.peaks.subarray(0, bins.length), PEAK_COUNT));
    });
    proc.on("error", reject);
  });
}

export async function generateWaveformCache(projectDir: string, assetPath: string): Promise<void> {
  const audioPath = join(projectDir, assetPath);
  const stats = await stat(audioPath).catch(() => null);
  if (!stats) return;

  const cacheDir = join(projectDir, ".waveform-cache");
  const cachePath = join(cacheDir, buildWaveformCacheKey(assetPath, stats));
  if (await isProjectCacheFileAsync(projectDir, cachePath)) return;

  const peaks = await readWhileOpen(audioPath, (signal) => decodeAudioPeaks(audioPath, signal));
  await writeWaveformCache(cachePath, peaks);
}

async function sameCacheDirectory(
  cacheDir: string,
  expected: DirIdentity,
  fsOps: WaveformCacheFs,
): Promise<boolean> {
  if (!expected.ino) return false;
  const current = await fsOps.lstat(cacheDir).catch(() => null);
  if (!current?.isDirectory() || !current.ino) return false;
  return current.dev === expected.dev && current.ino === expected.ino;
}

async function createStagingDirAsync(
  parent: string,
  prefix: string,
  mkdtempOp: typeof mkdtemp,
  signal: AbortSignal,
  deadline: number,
): Promise<string> {
  const requested = join(parent, prefix);
  const long = toWin32LongPath(requested);
  const created = await submitBeforeDeadline(signal, deadline, () => mkdtempOp(long));
  if (long === requested) return created;
  const unc = "\\\\?\\UNC\\";
  return created.startsWith(unc) ? `\\\\${created.slice(unc.length)}` : created.slice(4);
}

function raceTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error("Waveform cache write timed out"));
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function waitForGlobalSlot(timeoutMs: number): Promise<void> {
  let wake: (() => void) | undefined;
  const wait = new Promise<void>((resolveSlot) => {
    wake = resolveSlot;
    globalSlotWaiters.add(resolveSlot);
  });
  try {
    await raceTimeout(wait, timeoutMs);
  } finally {
    if (wake) globalSlotWaiters.delete(wake);
  }
}

function notifyGlobalSlotWaiters(): void {
  const waiters = [...globalSlotWaiters];
  globalSlotWaiters.clear();
  for (const wake of waiters) wake();
}

function computeDeadline(timeoutMs: number): number {
  return Number.isFinite(timeoutMs) && timeoutMs > 0
    ? performance.now() + timeoutMs
    : Number.POSITIVE_INFINITY;
}

function isExpired(signal: AbortSignal, deadline: number): boolean {
  return signal.aborted || (Number.isFinite(deadline) && performance.now() >= deadline);
}

function assertNotExpired(signal: AbortSignal, deadline: number): void {
  if (isExpired(signal, deadline)) throw new Error("Waveform cache write timed out");
}

function submitBeforeDeadline<T>(
  signal: AbortSignal,
  deadline: number,
  submit: () => Promise<T>,
  sameDir = true,
): Promise<T> {
  assertNotExpired(signal, deadline);
  if (!sameDir) throw new Error("Waveform cache directory was replaced");
  return submit();
}

async function awaitBeforeDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  onTimeout?: () => void,
): Promise<T> {
  if (!Number.isFinite(deadline)) return promise;
  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    onTimeout?.();
    throw new Error("Waveform cache write timed out");
  }
  const value = await raceTimeout(promise, remaining, onTimeout);
  if (performance.now() >= deadline) {
    throw new Error("Waveform cache write timed out");
  }
  return value;
}

function remainingTimeout(deadline: number, timeoutMs: number): number {
  if (!Number.isFinite(deadline)) return timeoutMs;
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw new Error("Waveform cache write timed out");
  return remaining;
}

async function acquireCacheSlot(
  slotKey: string,
  deadline: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ slot: CacheDirSlot; release: () => void }> {
  while (true) {
    const existing = activeCacheDirs.get(slotKey);
    if (existing) {
      if (existing.wedged) throw new Error("Waveform cache folder is busy");
      await raceTimeout(existing.done, remainingTimeout(deadline, timeoutMs));
      continue;
    }
    if (activeGlobalWrites >= MAX_CONCURRENT_CACHE_WRITES) {
      if (wedgedGlobalWrites >= MAX_CONCURRENT_CACHE_WRITES) {
        throw new Error("Waveform cache pool is busy");
      }
      await waitForGlobalSlot(remainingTimeout(deadline, timeoutMs));
      continue;
    }
    assertNotExpired(signal, deadline);
    let releaseDone: () => void = () => {};
    const slot: CacheDirSlot = {
      done: new Promise<void>((resolveSlot) => {
        releaseDone = resolveSlot;
      }),
      wedged: false,
      released: false,
    };
    activeCacheDirs.set(slotKey, slot);
    activeGlobalWrites += 1;
    return {
      slot,
      release: () => {
        slot.released = true;
        activeGlobalWrites -= 1;
        if (slot.wedged) wedgedGlobalWrites -= 1;
        if (activeCacheDirs.get(slotKey) === slot) activeCacheDirs.delete(slotKey);
        releaseDone();
        notifyGlobalSlotWaiters();
      },
    };
  }
}

async function ensureCacheDirIdentity(
  cacheDir: string,
  fsOps: WaveformCacheFs,
  signal: AbortSignal,
  deadline: number,
): Promise<DirIdentity> {
  try {
    await submitBeforeDeadline(signal, deadline, () => fsOps.mkdir(cacheDir, { mode: 0o700 }));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  const stats = await fsOps.lstat(cacheDir).catch(() => null);
  if (!stats?.isDirectory()) {
    throw new Error("Waveform cache must be a directory, not a symlink");
  }
  if (!stats.ino) {
    throw new Error("Waveform cache directory identity unavailable");
  }
  return { dev: stats.dev, ino: stats.ino };
}

async function cleanupStagingAndPrune(
  cacheDir: string,
  stagingDir: string,
  dirIdentity: DirIdentity,
  published: boolean,
  limits: typeof WAVEFORM_CACHE_LIMITS,
  fsOps: WaveformCacheFs,
  signal: AbortSignal,
  deadline: number,
): Promise<void> {
  try {
    const sameDir = await sameCacheDirectory(cacheDir, dirIdentity, fsOps);
    if (sameDir) await fsOps.rm(stagingDir, { recursive: true, force: true });
    if (!published || !sameDir || isExpired(signal, deadline)) return;
    await dropEntriesPastCacheLimit(cacheDir, limits, fsOps, dirIdentity, signal, deadline);
  } catch {
    // Cleanup must not mask a write error or fail an already published cache.
  }
}

async function writeWaveformCacheUnlocked(
  cacheDir: string,
  cachePath: string,
  peaks: number[],
  limits: typeof WAVEFORM_CACHE_LIMITS,
  fsOps: WaveformCacheFs,
  signal: AbortSignal,
  deadline: number,
): Promise<void> {
  const dirIdentity = await ensureCacheDirIdentity(cacheDir, fsOps, signal, deadline);
  const stagingDir = await createStagingDirAsync(
    cacheDir,
    ".waveform-",
    fsOps.mkdtemp,
    signal,
    deadline,
  );
  let published = false;
  try {
    const stagingPath = join(stagingDir, "peaks.json");
    const payload = JSON.stringify(peaks);
    await submitBeforeDeadline(
      signal,
      deadline,
      () => fsOps.writeFile(stagingPath, payload, { flag: "wx" }),
      await sameCacheDirectory(cacheDir, dirIdentity, fsOps),
    );
    await submitBeforeDeadline(
      signal,
      deadline,
      () => fsOps.rename(stagingPath, cachePath),
      await sameCacheDirectory(cacheDir, dirIdentity, fsOps),
    );
    published = true;
  } finally {
    await cleanupStagingAndPrune(
      cacheDir,
      stagingDir,
      dirIdentity,
      published,
      limits,
      fsOps,
      signal,
      deadline,
    );
  }
}

/** Publish complete peaks without following a replaced cache-file symlink. */
export async function writeWaveformCache(
  cachePath: string,
  peaks: number[],
  limits = WAVEFORM_CACHE_LIMITS,
  options?: WriteWaveformCacheOptions,
): Promise<void> {
  const pathKey = resolve(cachePath);
  const timeoutMs = options?.timeoutMs ?? WAVEFORM_CACHE_WRITE_TIMEOUT_MS;
  const callerDeadline = computeDeadline(timeoutMs);
  const existingWrite = inFlightByPath.get(pathKey);
  if (existingWrite) {
    if (existingWrite.isWedged()) throw new Error("Waveform cache folder is busy");
    options?.track?.(existingWrite.promise.catch(() => {}));
    return awaitBeforeDeadline(existingWrite.promise, callerDeadline);
  }

  const cacheDir = dirname(cachePath);
  const slotKey = resolve(cacheDir);
  const fsOps: WaveformCacheFs = options?.ops ?? {
    lstat,
    mkdir,
    mkdtemp,
    readdir,
    rename,
    rm,
    writeFile,
  };
  const controller = new AbortController();
  let acquiredSlot: CacheDirSlot | undefined;

  const work = (async () => {
    const acquired = await acquireCacheSlot(slotKey, callerDeadline, timeoutMs, controller.signal);
    acquiredSlot = acquired.slot;
    try {
      await writeWaveformCacheUnlocked(
        cacheDir,
        cachePath,
        peaks,
        limits,
        fsOps,
        controller.signal,
        callerDeadline,
      );
    } finally {
      acquired.release();
    }
  })().finally(() => {
    if (inFlightByPath.get(pathKey)?.promise === work) inFlightByPath.delete(pathKey);
  });
  const settledWork = work.catch(() => {});
  options?.track?.(settledWork);

  inFlightByPath.set(pathKey, { promise: work, isWedged: () => acquiredSlot?.wedged ?? false });

  return awaitBeforeDeadline(work, callerDeadline, () => {
    controller.abort();
    if (acquiredSlot && !acquiredSlot.released && !acquiredSlot.wedged) {
      acquiredSlot.wedged = true;
      wedgedGlobalWrites += 1;
    }
  });
}

export function scheduleWaveformCacheWrite(
  cachePath: string,
  peaks: number[],
  options?: WriteWaveformCacheOptions,
): void {
  const pathKey = resolve(cachePath);
  pendingPeaksByPath.set(pathKey, peaks);
  let backgroundWork: Promise<void> | undefined;
  const done = writeWaveformCache(cachePath, peaks, WAVEFORM_CACHE_LIMITS, {
    ...options,
    track: (work) => {
      backgroundWork = work;
    },
  })
    .catch(() => {})
    .finally(() => {
      if (pendingPeaksByPath.get(pathKey) === peaks) pendingPeaksByPath.delete(pathKey);
    });
  options?.track?.(Promise.all([done, backgroundWork]).then(() => {}));
}

const PEAKS_CACHE_MAX_BYTES = 64 * 1024 * 1024;

function touchWaveformCacheInBackground(cachePath: string, utimesOp: typeof utimes): void {
  const pathKey = resolve(cachePath);
  const slotKey = resolve(dirname(cachePath));
  if (
    activeTouches.has(pathKey) ||
    activeCacheDirs.get(slotKey)?.wedged ||
    activeGlobalWrites >= MAX_CONCURRENT_CACHE_WRITES
  ) {
    return;
  }
  activeTouches.add(pathKey);
  activeGlobalWrites += 1;
  const now = new Date();
  void utimesOp(cachePath, now, now)
    .catch(() => undefined)
    .finally(() => {
      activeTouches.delete(pathKey);
      activeGlobalWrites -= 1;
      notifyGlobalSlotWaiters();
    });
}

/** A peaks cache entry's numbers; a link, a non-file or anything but numbers is a miss and is decoded again. */
export async function readCachedPeaks(
  projectDir: string,
  cachePath: string,
  options?: ReadCachedPeaksOptions,
): Promise<number[] | null> {
  const pending = pendingPeaksByPath.get(resolve(cachePath));
  if (pending) return pending;
  const bytes = await readProjectCacheFileAsync(projectDir, cachePath, PEAKS_CACHE_MAX_BYTES);
  if (!bytes) return null;
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf-8"));
    if (!Array.isArray(parsed) || !parsed.every((n) => typeof n === "number")) return null;
    touchWaveformCacheInBackground(cachePath, options?.utimes ?? utimes);
    return parsed;
  } catch {
    return null;
  }
}

/** Marks a cache entry as just used, so eviction drops the least recently used entries first. */
export async function markWaveformCacheUsed(cachePath: string): Promise<void> {
  const now = new Date();
  // An entry that cannot be touched is only evicted sooner.
  await utimes(cachePath, now, now).catch(() => undefined);
}

async function listWaveformCacheEntries(
  cacheDir: string,
  fsOps: WaveformCacheFs,
  signal: AbortSignal,
  deadline: number,
): Promise<Array<{ path: string; mtimeMs: number; size: number }> | null> {
  if (isExpired(signal, deadline)) return null;
  const dirEntries = await fsOps.readdir(cacheDir, { withFileTypes: true });
  if (isExpired(signal, deadline)) return null;
  const entries: Array<{ path: string; mtimeMs: number; size: number }> = [];
  for (const entry of dirEntries) {
    if (isExpired(signal, deadline)) return null;
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const path = join(cacheDir, entry.name);
    const stats = await fsOps.lstat(path).catch(() => null);
    if (isExpired(signal, deadline)) return null;
    if (!stats?.isFile()) continue;
    entries.push({ path, mtimeMs: stats.mtimeMs, size: stats.size });
  }
  return entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

async function dropEntriesPastCacheLimit(
  cacheDir: string,
  limits: typeof WAVEFORM_CACHE_LIMITS,
  fsOps: WaveformCacheFs,
  dirIdentity: DirIdentity,
  signal: AbortSignal,
  deadline: number,
): Promise<void> {
  const entries = await listWaveformCacheEntries(cacheDir, fsOps, signal, deadline);
  if (!entries) return;
  let count = entries.length;
  let bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of entries) {
    if (count <= limits.entries && bytes <= limits.bytes) return;
    await submitBeforeDeadline(
      signal,
      deadline,
      () => fsOps.rm(entry.path, { force: true }),
      await sameCacheDirectory(cacheDir, dirIdentity, fsOps),
    );
    count--;
    bytes -= entry.size;
  }
}
