import { terminalText } from "@hyperframes/core/terminal-text";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { rm, stat as statAsync, utimes, writeFile } from "node:fs/promises";
import os, { availableParallelism, totalmem } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import { hdrToSdrToneMapFilter, type PreviewProxyBox } from "@hyperframes/core";
import { previewToken } from "@hyperframes/core/preview-proof";
import { renameWithRetryAsync } from "@hyperframes/core/rename-retry";
import {
  concatListInputArgs,
  concatListText,
  findFfBinary,
  followFfmpegProgress,
  localContainerInputArgs,
} from "@hyperframes/parsers/ff-binaries";
import { alphaDecoderFor } from "@hyperframes/parsers/media-alpha";
import { ffmpegHasHdrFilters } from "./hdrFilters.js";
import { mediaInputArgs, NOT_MEDIA } from "./mediaExtensions.js";
import {
  type FfprobeRunner,
  type MediaMetadata,
  probeFirstFrameColour,
  probeMediaMetadata,
} from "./mediaMetadata.js";
import { cleanupProxyCache } from "./proxyCache.js";
import { isServing, stopServingFolder, pathKey } from "./servedFiles.js";
import {
  type BoundInput,
  contentCopyKey,
  copyCheckedSource,
  type StagedCopy,
  contentIndexPath,
  fastCopyKey,
  fastIndexPath,
  sourceVersion,
  readCopyIndex,
  sourceSizeBytes,
  writeCopyIndex,
} from "./proxyCacheKey.js";
import { acquireCopyLock, CopyLockStalledError } from "./proxyLock.js";
import {
  PROXY_STILL_EXTENSION,
  PROXY_VARIANT_CONFIG,
  probeAssetCodec,
  type ProxyVariant,
} from "./mediaCodecMap.js";
import {
  isProjectCacheFile,
  isProjectCacheFileAsync,
  mkdirWithinProject,
  realpathOff,
  realProjectRootAsync,
} from "./safePath.js";

/**
 * Transcodes browser-hostile local video sources (HEVC, ProRes, ...) into a
 * cached, seekable authoring proxy. Consumed by the preview/play/static
 * project routes (U3/U4) to serve a `?hf-proxy=` request; never used on
 * the render path (render always sees the original file).
 *
 * Every caller of a cache key shares one ffmpeg child (in-flight dedupe below). A
 * caller's `signal` detaches that caller; once no caller is left, the copy is
 * dropped from the queue or its ffmpeg is killed.
 */

export const PROXY_PARAMS_VERSION = "v9";
const STILL_ENCODING = "jpeg-matrix";

export const CACHE_DIR_NAME = ".transcode-cache";

function boundedEnvInteger(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

// ffmpeg is internally multithreaded, so two concurrent proxy encodes already
// saturate a typical laptop. Operators of shared/large machines may tune the
// bounded values without patching the package; invalid values fail safe.
const MAX_CONCURRENT_TRANSCODES = boundedEnvInteger("HYPERFRAMES_PROXY_MAX_CONCURRENCY", 2, 1, 16);
const FOREGROUND_NICENESS = os.constants.priority.PRIORITY_BELOW_NORMAL;
const BACKGROUND_NICENESS = os.constants.priority.PRIORITY_LOW;
const PLAYBACK_THROTTLE_MS = 3000;
const MAX_QUEUED_TRANSCODES = boundedEnvInteger("HYPERFRAMES_PROXY_MAX_QUEUE", 8, 0, 256);

const STDERR_TAIL_MAX_CHARS = 4000;
/** A copy that makes no progress this long is ended: a hung encode, not a slow one. */
export const TRANSCODE_STALL_MS = boundedEnvInteger(
  "HYPERFRAMES_PROXY_STALL_MS",
  3 * 60 * 1000,
  10_000,
  60 * 60 * 1000,
);
/** A longer source is copied in pieces this long; a stopped copy keeps its finished pieces and loses at most one. */
export const PROXY_CHUNK_SECONDS = 15;
const CHUNK_PREFIX = ".part-";
// Without a preview token, pieces are reused only within this process.
const UNSIGNED_PIECE_SECRET = randomBytes(32).toString("hex");
let warnedNoPieceToken = false;

function pieceSecret(): string {
  const token = previewToken();
  if (token) return token;
  if (!warnedNoPieceToken) {
    warnedNoPieceToken = true;
    console.warn(
      "[media-proxy] no preview token could be read, so a stopped copy restarts from its first piece after Studio restarts",
    );
  }
  return UNSIGNED_PIECE_SECRET;
}

function unguessablePiecePrefix(cacheDir: string, stem: string): string {
  const tag = createHmac("sha256", pieceSecret())
    .update(`proxy-picture-piece\n${stem}`)
    .digest("hex")
    .slice(0, 32);
  return join(cacheDir, `${CHUNK_PREFIX}${stem}-${tag}-`);
}

const CONCAT_TIMEOUT_MS = 2 * 60 * 1000;
// On POSIX a folder name can hold a line break that would start a new list line; on Windows the working folder is part of the DLL search, so the cwd stays default there.
const JOIN_FROM_CACHE_FOLDER = process.platform !== "win32";
const FAILURE_CACHE_TTL_MS = 60 * 1000;
export const PROXY_PENDING_RETRY_AFTER_SECONDS = 2;
const ENVIRONMENT_FAILURE_TTL_MS = 5 * PROXY_PENDING_RETRY_AFTER_SECONDS * 1000;
const MAX_FAILURE_CACHE_ENTRIES = 128;
export const DEFAULT_PROXY_WAIT_TIMEOUT_MS = 2 * 60 * 1000;
const UNTOUCHED_TEMP_IS_DEAD_MS = 10 * 60 * 1000;

export class ProxyTranscodeError extends Error {
  readonly exitCode: number | null;
  readonly stderrTail: string;

  constructor(message: string, exitCode: number | null, stderrTail: string) {
    super(message);
    this.name = "ProxyTranscodeError";
    this.exitCode = exitCode;
    this.stderrTail = stderrTail;
  }
}

/** ffmpeg is missing or cannot start — an environment condition, not a per-source
 * failure, so the negative cache below keeps it only briefly
 * (installing ffmpeg mid-session must recover without a server restart). */
export class FfmpegUnavailableError extends ProxyTranscodeError {
  constructor(message = "ffmpeg binary not found", stderrTail = "") {
    super(message, null, stderrTail);
    this.name = "FfmpegUnavailableError";
  }
}

export class FfmpegMissingFilterError extends ProxyTranscodeError {
  constructor() {
    super(
      "HDR proxying requires ffmpeg zscale/tonemap filters (libzimg); install an ffmpeg build with libzimg support",
      null,
      "",
    );
    this.name = "FfmpegMissingFilterError";
  }
}

export class ProxyCapacityError extends ProxyTranscodeError {
  constructor() {
    super("media proxy queue is full; retry shortly", null, "");
    this.name = "ProxyCapacityError";
  }
}

export class StillPastEndError extends ProxyTranscodeError {
  constructor() {
    super("media still is past the end of the source", null, "");
    this.name = "StillPastEndError";
  }
}

export class ProxySourceOutsideProjectError extends ProxyTranscodeError {
  constructor() {
    super("media proxy source must be addressed through the project", null, "");
    this.name = "ProxySourceOutsideProjectError";
  }
}

export class ProxyWaitTimeoutError extends ProxyTranscodeError {
  constructor(timeoutMs: number) {
    super(`media proxy did not become ready within ${timeoutMs}ms`, null, "");
    this.name = "ProxyWaitTimeoutError";
  }
}

/** Bounds one caller's wait without cancelling the shared in-flight ffmpeg
 * job. Other preview/publish callers still receive the completed cache entry. */
export async function waitForProxy<T>(
  promise: Promise<T>,
  timeoutMs = DEFAULT_PROXY_WAIT_TIMEOUT_MS,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ProxyWaitTimeoutError(timeoutMs)), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A copy is found by its source's place and time at no cost; when that misses, by the whole file's hash, once,
 * and an index file makes the next lookup free. A params version invalidates every copy when the recipe changes.
 */
type CanonicalProxySource = {
  projectDir: string;
  sourcePath: string;
};

async function canonicalizeProxySource(
  projectDir: string,
  absoluteSourcePath: string,
): Promise<CanonicalProxySource> {
  const requestedProjectDir = resolve(projectDir);
  const requestedSourcePath = resolve(absoluteSourcePath);
  const requestedRelativePath = relative(requestedProjectDir, requestedSourcePath);
  if (
    requestedRelativePath === ".." ||
    requestedRelativePath.startsWith(`..${sep}`) ||
    isAbsolute(requestedRelativePath)
  ) {
    throw new ProxySourceOutsideProjectError();
  }
  const [real, sourcePath] = await Promise.all([
    realProjectRootAsync(projectDir),
    realpathOff(absoluteSourcePath),
  ]);
  return { projectDir: real, sourcePath };
}

async function shrinkingBox(
  sourcePath: string,
  box: PreviewProxyBox | undefined,
): Promise<PreviewProxyBox | undefined> {
  const size = box && (await probeAssetCodec(sourcePath))?.source;
  if (!box || !size) return box;
  const [width, height] =
    Math.abs(size.rotation ?? 0) % 180 === 90
      ? [size.height, size.width]
      : [size.width, size.height];
  return Math.max(box.width / width, box.height / height) >= 1 ? undefined : box;
}

/** The copy for this source: the one at its fast name, the one its fast index names, or that fast name when none is. */
async function getCanonicalProxyCachePath(
  source: CanonicalProxySource,
  checked: string,
  variant: ProxyVariant,
  box?: PreviewProxyBox,
  limitSeconds?: number,
  fromSeconds?: number,
): Promise<string> {
  const key = fastCopyKey(
    source.sourcePath,
    checked,
    PROXY_PARAMS_VERSION,
    keyVariant(variant, limitSeconds, fromSeconds),
    await shrinkingBox(source.sourcePath, box),
  );
  const made = join(
    source.projectDir,
    CACHE_DIR_NAME,
    `${key}${PROXY_VARIANT_CONFIG[variant].extension}`,
  );
  return (await isProjectCacheFileAsync(source.projectDir, made))
    ? made
    : ((await readCopyIndex(source.projectDir, fastIndexPath(made))) ?? made);
}

/**
 * Computes the absolute path a proxy for this source would live at, without
 * transcoding anything, so a host can check cache state. Pass the request's
 * preview box (`hf-proxy-box`) to name a boxed copy.
 */
export async function getProxyCachePath(
  projectDir: string,
  absoluteSourcePath: string,
  variant: ProxyVariant = "h264",
  box?: PreviewProxyBox,
  limitSeconds?: number,
  fromSeconds?: number,
): Promise<string> {
  const source = await canonicalizeProxySource(projectDir, absoluteSourcePath);
  return getCanonicalProxyCachePath(
    source,
    await sameVersion(source.sourcePath),
    variant,
    box,
    limitSeconds,
    fromSeconds,
  );
}

function copiedSeconds(duration: number | undefined, limitSeconds: number | undefined) {
  return limitSeconds === undefined ? duration : Math.min(limitSeconds, duration ?? limitSeconds);
}

function lengthArgs(seconds: number | undefined): string[] {
  return seconds === undefined ? [] : ["-t", String(seconds)];
}

function keyVariant(variant: ProxyVariant, limitSeconds?: number, fromSeconds?: number): string {
  if (limitSeconds === undefined) return variant;
  return fromSeconds ? `${variant}@${fromSeconds}-${limitSeconds}s` : `${variant}@${limitSeconds}s`;
}

export function proxyWindowStart(usedFromSeconds: number): number | undefined {
  const from = Math.floor((usedFromSeconds - 1) / PROXY_CHUNK_SECONDS) * PROXY_CHUNK_SECONDS;
  return from >= PROXY_CHUNK_SECONDS ? from : undefined;
}

export async function proxyWindowSeconds(
  absoluteSourcePath: string,
  neededSeconds: number,
): Promise<number | undefined> {
  const { durationSeconds } = await probeMediaMetadata(absoluteSourcePath);
  const window = Math.ceil((neededSeconds + 1) / PROXY_CHUNK_SECONDS) * PROXY_CHUNK_SECONDS;
  return durationSeconds && window + PROXY_CHUNK_SECONDS <= durationSeconds ? window : undefined;
}

// --- global concurrency limiter -------------------------------------------
// ponytail: counters + one wait queue are the whole semaphore. Priority copies (the one a viewer waits on) queue
// ahead and are never refused; while none runs, one starts past the cap, so other copies cannot starve it.

/** One copy per cache key, shared by every caller asking for it. */
interface ProxyJob {
  version: string;
  cachePath: string;
  sourceKey: string;
  box: PreviewProxyBox | undefined;
  priority: boolean;
  background: boolean;
  /** Callers still waiting; one without a signal never leaves, so its copy is always made. */
  callers: number;
  /** Set while the job waits for a slot. */
  queued?: { start: () => void; drop: () => void };
  holdsPrioritySlot?: boolean;
  abandoned: AbortController;
  progress: Set<(progress: ProxyProgress) => void>;
  lastProgress?: ProxyProgress;
}

/** How far a copy has got: seconds of the source done, out of its length when that is known. */
export interface ProxyProgress {
  doneSeconds: number;
  totalSeconds?: number;
}

function reportProgress(job: ProxyJob, progress: ProxyProgress): void {
  job.lastProgress = progress;
  for (const listener of job.progress) listener(progress);
}

class ProxyDroppedError extends ProxyTranscodeError {
  constructor(message = "media proxy copy dropped: every caller left") {
    super(message, null, "");
    this.name = "ProxyDroppedError";
  }
}

const sourceChanged = () => new ProxyDroppedError("media changed while it was copied");

async function sameVersion(sourcePath: string, expected?: string): Promise<string> {
  const version = sourceVersion(await statAsync(sourcePath, { bigint: true }));
  if (expected && version !== expected) throw sourceChanged();
  return version;
}

let activeTranscodes = 0;
let activePriority = 0;
let playbackActiveUntil = 0;
let playbackResumeTimer: NodeJS.Timeout | undefined;
const waitQueue: ProxyJob[] = [];

const isPlaybackActive = (): boolean => Date.now() < playbackActiveUntil;

function notePlaybackActive(): void {
  playbackActiveUntil = Date.now() + PLAYBACK_THROTTLE_MS;
  clearTimeout(playbackResumeTimer);
  playbackResumeTimer = setTimeout(() => {
    playbackResumeTimer = undefined;
    startWaiting();
  }, PLAYBACK_THROTTLE_MS);
  playbackResumeTimer.unref();
}

export function clearPlaybackThrottleForTest(): void {
  playbackActiveUntil = 0;
  clearTimeout(playbackResumeTimer);
  playbackResumeTimer = undefined;
}

const hasRoom = (job: ProxyJob) =>
  activeTranscodes < (isPlaybackActive() ? PLAYING_TRANSCODES : MAX_CONCURRENT_TRANSCODES) ||
  (job.priority && activePriority === 0);

function takeSlot(job: ProxyJob): void {
  activeTranscodes++;
  job.holdsPrioritySlot = job.priority;
  if (job.priority) activePriority++;
}

function startWaiting(): void {
  while (waitQueue[0] && hasRoom(waitQueue[0])) waitQueue.shift()?.queued?.start();
}

function enqueue(job: ProxyJob): void {
  if (job.priority) waitQueue.unshift(job);
  else waitQueue.push(job);
}

function dequeue(job: ProxyJob): void {
  const index = waitQueue.indexOf(job);
  if (index !== -1) waitQueue.splice(index, 1);
}

function acquireSlot(job: ProxyJob): Promise<void> {
  if (hasRoom(job)) {
    takeSlot(job);
    return Promise.resolve();
  }
  return new Promise((resolveSlot, reject) => {
    job.queued = {
      start: () => {
        job.queued = undefined;
        takeSlot(job);
        resolveSlot();
      },
      drop: () => {
        job.queued = undefined;
        dequeue(job);
        forget(job);
        reject(new ProxyDroppedError());
      },
    };
    enqueue(job);
  });
}

function queueIsFull(): boolean {
  return activeTranscodes >= MAX_CONCURRENT_TRANSCODES && waitQueue.length >= MAX_QUEUED_TRANSCODES;
}

function releaseSlot(job: ProxyJob): void {
  activeTranscodes--;
  if (job.holdsPrioritySlot) activePriority--;
  startWaiting();
}

function prioritize(job: ProxyJob): void {
  job.priority = true;
  if (!job.queued) return;
  dequeue(job);
  enqueue(job);
  startWaiting();
}

function leave(job: ProxyJob): void {
  job.callers--;
  if (job.callers <= 0) endJob(job);
}

function endJob(job: ProxyJob): void {
  if (job.queued) return job.queued.drop();
  forget(job);
  job.abandoned.abort();
}

// --- per-key in-flight dedupe ----------------------------------------------

const inFlight = new Map<string, { promise: Promise<string>; job: ProxyJob }>();
const workWithOpenFiles = new Map<Promise<string>, string>();

function holdingFiles(realProjectDir: string, work: Promise<string>): Promise<string> {
  const closed = work.finally(() => workWithOpenFiles.delete(closed));
  workWithOpenFiles.set(closed, realProjectDir);
  return closed;
}

// A sized ask takes a sized copy of the same file that covers it, being made or made in this process, so a clip's
// tile, preview and thumbnails share one ffmpeg. The whole-size copy never stands in: a sized ask exists to avoid it.

const copySourceKey = (
  path: string,
  version: string,
  variant: ProxyVariant,
  limit?: number,
  from?: number,
) => [path, version, keyVariant(variant, limit, from)].join("\0");

const covers = (made: PreviewProxyBox | undefined, asked: PreviewProxyBox | undefined): boolean =>
  made !== undefined &&
  asked !== undefined &&
  made.width >= asked.width &&
  made.height >= asked.height;

const smallestFirst = (a: { box?: PreviewProxyBox }, b: { box?: PreviewProxyBox }): number =>
  (a.box?.width ?? 0) * (a.box?.height ?? 0) - (b.box?.width ?? 0) * (b.box?.height ?? 0);

const sizedCopiesMade = new Map<string, { box: PreviewProxyBox; path: string }[]>();
/** The covering copy an ask's own name was first given: a playing video's ranges stay one file's bytes. */
const coveringGiven = new Map<string, string>();

function coveringJob(sourceKey: string, asked: PreviewProxyBox | undefined) {
  return [...inFlight.values()]
    .filter(({ job }) => job.sourceKey === sourceKey && covers(job.box, asked))
    .sort((a, b) => smallestFirst(a.job, b.job))[0];
}

function joinedCoveringJob(ownPath: string, sourceKey: string, asked: PreviewProxyBox | undefined) {
  const bigger = coveringJob(sourceKey, asked);
  // expected: a failed copy is given to nobody; its own callers get the error.
  void bigger?.promise.then((path) => coveringGiven.set(ownPath, path)).catch(() => undefined);
  return bigger;
}

async function claimCoveringCopy(
  projectDir: string,
  sourceKey: string,
  asked: PreviewProxyBox | undefined,
  ownPath: string,
): Promise<{ path: string; release: Release } | null> {
  const made = sizedCopiesMade.get(sourceKey) ?? [];
  const given = coveringGiven.get(ownPath);
  const covering = made.filter(({ box }) => covers(box, asked)).sort(smallestFirst);
  for (const path of [...(given ? [given] : []), ...covering.map((copy) => copy.path)]) {
    const release = await claimIfMade(projectDir, path);
    if (release) return (coveringGiven.set(ownPath, path), { path, release });
    coveringGiven.delete(ownPath);
    const at = made.findIndex((copy) => copy.path === path);
    if (at !== -1) made.splice(at, 1);
  }
  return null;
}

async function claimMadeCopy(
  projectDir: string,
  cachePath: string,
  sourceKey: string,
  box: PreviewProxyBox | undefined,
): Promise<{ path: string; release: Release | null }> {
  const own = await claimIfMade(projectDir, cachePath);
  if (own) return { path: cachePath, release: own };
  const covering = await claimCoveringCopy(projectDir, sourceKey, box, cachePath);
  return covering ?? { path: cachePath, release: null };
}

function forget(job: ProxyJob): void {
  if (inFlight.get(job.cachePath)?.job === job) inFlight.delete(job.cachePath);
}

const pathsInUse = new Set<string>();
const HANDED_OUT_KEPT_UNTIL_OPENED_MS = 60_000;
const handedOut = new Map<string, number>();

const claimed = new Map<string, number>();

type Release = () => void;

/** One holder's claim on `path`: its release gives back that claim alone, once. */
function claim(path: string): Release {
  claimed.set(path, (claimed.get(path) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (claimed.get(path) ?? 1) - 1;
    if (left > 0) claimed.set(path, left);
    else claimed.delete(path);
  };
}

/** A claim on `path` if it is in the cache; null if not. */
async function claimIfMade(projectDir: string, path: string): Promise<Release | null> {
  const release = claim(path);
  let made = false;
  try {
    made = await isProjectCacheFileAsync(projectDir, path);
  } finally {
    if (!made) release();
  }
  return made ? release : null;
}

/** Holds each claim it takes until the holder settles, then gives them all back. */
function claimsHeld(projectDir: string) {
  const held: Release[] = [];
  return {
    keep: async (path: string) => {
      const release = await claimIfMade(projectDir, path);
      if (release) held.push(release);
      return release !== null;
    },
    hold: (path: string) => void held.push(claim(path)),
    releaseAll: () => held.splice(0).forEach((release) => release()),
  };
}

function handOut(path: string): string {
  const now = Date.now();
  for (const [old, at] of handedOut)
    if (now - at >= HANDED_OUT_KEPT_UNTIL_OPENED_MS) handedOut.delete(old);
  handedOut.set(path, now);
  return path;
}

function maintainProxyCache(cacheDir: string, staleTempMs?: number): void {
  const protectedPaths = {
    has: (path: string) =>
      Date.now() - (handedOut.get(path) ?? -Infinity) < HANDED_OUT_KEPT_UNTIL_OPENED_MS ||
      isServing(path) ||
      claimed.has(path) ||
      inFlight.has(path) ||
      stillsInFlight.has(path) ||
      pathsInUse.has(path),
  };
  // Cache maintenance must never turn a playable preview into an error.
  void cleanupProxyCache(cacheDir, { protectedPaths, staleTempMs }).catch((error: unknown) => {
    console.warn(
      terminalText(
        `[media-proxy] cache cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  });
}

function servedFromCache(cachePath: string): string {
  const now = new Date();
  // expected: a concurrent cleanup may have removed the entry; the next request's miss path recreates it
  void utimes(cachePath, now, now).catch(() => undefined);
  maintainProxyCache(dirname(cachePath));
  return cachePath;
}

// --- negative cache ---------------------------------------------------------
// A source that failed to transcode fails again identically until the file
// changes (the cache key embeds mtime+size, so a re-export invalidates this
// naturally). Remembering the failure per key means repeated `?hf-proxy=`
// requests for a broken asset rethrow instantly instead of respawning ffmpeg
// on every retry the browser makes.
interface RememberedFailure {
  error: unknown;
  expiresAt: number;
}

const failedTranscodes = new Map<string, RememberedFailure>();

async function ensureHdrFilters(ffmpegPath: string): Promise<void> {
  if (!(await ffmpegHasHdrFilters(ffmpegPath))) throw new FfmpegMissingFilterError();
}

function rememberFailure(cachePath: string, error: unknown): void {
  const ttlMs =
    error instanceof FfmpegUnavailableError || error instanceof FfmpegMissingFilterError
      ? ENVIRONMENT_FAILURE_TTL_MS
      : FAILURE_CACHE_TTL_MS;
  failedTranscodes.delete(cachePath);
  failedTranscodes.set(cachePath, { error, expiresAt: Date.now() + ttlMs });
  while (failedTranscodes.size > MAX_FAILURE_CACHE_ENTRIES) {
    const oldest = failedTranscodes.keys().next().value;
    if (oldest === undefined) break;
    failedTranscodes.delete(oldest);
  }
}

/** Test hook: forget remembered transcode failures (module state persists
 * across tests that don't reload the module). */
export function clearFailedTranscodesForTest(): void {
  failedTranscodes.clear();
}

/** Even dimensions; with a box, the source shrinks until its tighter side fills the box, never grows. */
function proxyScaleSize(box?: PreviewProxyBox): { width: string; height: string } {
  if (!box) return { width: "trunc(iw/2)*2", height: "trunc(ih/2)*2" };
  const factor = `min(1\\,max(${box.width}/iw\\,${box.height}/ih))`;
  const side = (d: string) => `min(trunc(${d}/2)*2\\,ceil(${d}*${factor}/2)*2)`;
  return { width: side("iw"), height: side("ih") };
}

export function proxyScaleFilter(box?: PreviewProxyBox): string {
  const { width, height } = proxyScaleSize(box);
  return `scale=${width}:${height}`;
}

const STDERR_ERROR_LINE = /error|invalid|denied|no space|not found|unknown/i;

const OPEN_OUTPUT_LINE = /^Error opening output file /;
const ABSOLUTE_PATH = /(?:[A-Za-z]:)?(?:[\\/][^\\/\s'"]+){2,}/g;
const REASON_LINES = 3;

/** ffmpeg ends most failures with "Conversion failed!"; its causes are the last few error-looking lines above it,
 * and the line before "Error opening output file" names why the output could not open. Paths are dropped. */
function stderrReason(stderrTail: string, knownPaths: string[]): string {
  const lines = stderrTail
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const openedAt = lines.map((candidate) => OPEN_OUTPUT_LINE.test(candidate)).lastIndexOf(true);
  const causes = lines.filter(
    (line, index) =>
      !OPEN_OUTPUT_LINE.test(line) && (STDERR_ERROR_LINE.test(line) || index === openedAt - 1),
  );
  const shown = (causes.length ? causes : lines.slice(-1)).slice(-REASON_LINES);
  const byLength = knownPaths.filter(isAbsolute).sort((a, b) => b.length - a.length);
  const reason = shown.map((line) =>
    byLength
      .reduce((text, path) => text.split(path).join("<path>"), line)
      .replace(ABSOLUTE_PATH, "<path>")
      .replace(/[.!]+$/, ""),
  );
  return reason.length ? `: ${reason.join("; ")}` : "";
}

export type SourceFolderKind = "icloud" | "cloud-storage" | "external-volume" | "local";

const CLOUD_FOLDER = /\/(?:Library\/CloudStorage|Dropbox|OneDrive|Google Drive)(?:[ \-/]|$)/i;

/** Where a source lives, in the terms that decide whether its file can be read and written normally. */
export function sourceFolderKind(sourcePath: string): SourceFolderKind {
  const path = sourcePath.replace(/\\/g, "/");
  if (path.includes("/Library/Mobile Documents/")) return "icloud";
  if (CLOUD_FOLDER.test(path)) return "cloud-storage";
  return path.startsWith("/Volumes/") ? "external-volume" : "local";
}

/** What a failure report needs about the source, without its name or folder. */
async function describeSource(
  sourcePath: string,
  metadata: Awaited<ReturnType<typeof probeMediaMetadata>>,
): Promise<string> {
  const { codecName, pixelFormat, colorTransfer } = metadata.color;
  const megabytes = await sourceSizeBytes(sourcePath);
  return [
    metadata.kind,
    codecName,
    pixelFormat,
    colorTransfer,
    metadata.hasAudio ? "with audio" : "no audio",
    metadata.streams?.length ? `streams ${metadata.streams.join(" ")}` : undefined,
    metadata.durationSeconds ? `${Math.round(metadata.durationSeconds)}s` : undefined,
    megabytes === undefined ? "missing" : `${Math.round(megabytes / 1e6)} MB`,
    sourceFolderKind(sourcePath),
  ]
    .filter(Boolean)
    .join(", ");
}

/** A copy's failure message ends with the source it was made from; other errors pass through. */
async function withSource(err: unknown, describe: () => Promise<string>): Promise<unknown> {
  if (err instanceof ProxyTranscodeError && err.name === "ProxyTranscodeError") {
    return new ProxyTranscodeError(
      `${err.message} (source: ${await describe()})`,
      err.exitCode,
      err.stderrTail,
    );
  }
  return err;
}

interface ChunkRange {
  startSeconds: number;
  lengthSeconds: number;
}

/** Null when the source is short enough (or its length unknown) for one pass. */
function chunkRanges(durationSeconds: number | undefined): ChunkRange[] | null {
  if (!durationSeconds || durationSeconds <= PROXY_CHUNK_SECONDS * 1.5) return null;
  const count = Math.floor(durationSeconds / PROXY_CHUNK_SECONDS);
  // The remainder joins the last piece, so no piece is shorter than a chunk.
  return Array.from({ length: count }, (_, index) => ({
    startSeconds: index * PROXY_CHUNK_SECONDS,
    lengthSeconds:
      index === count - 1 ? durationSeconds - index * PROXY_CHUNK_SECONDS : PROXY_CHUNK_SECONDS,
  }));
}

type EncodeFn = (
  outputPath: string,
  range: ChunkRange | undefined,
  signal: AbortSignal,
  onEncoded: (encodedSeconds: number) => void,
) => Promise<void>;

interface PieceGate {
  size: number;
  acquire: (signal: AbortSignal) => Promise<void>;
  release: () => void;
}

const UNGATED: PieceGate = { size: 1, acquire: async () => {}, release: () => {} };

/** Every alpha copy draws its pieces from this one pool, so two copies together stay within the cap. */
function createPieceGate(size: number): PieceGate {
  let free = size;
  const waiters: Array<() => void> = [];
  return {
    size,
    acquire: (signal) => {
      signal.throwIfAborted();
      if (free > 0) {
        free--;
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const grant = (): void => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = (): void => {
          waiters.splice(waiters.indexOf(grant), 1);
          reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiters.push(grant);
      });
    },
    release: () => {
      const next = waiters.shift();
      if (next) next();
      else free++;
    },
  };
}

type ChunkFiles = { projectDir: string; prefix: string };

/** Copies a long source in pieces that stay in the cache, so a stopped copy continues from the first missing one. */
async function encodeInChunks(
  ranges: ChunkRange[],
  chunks: ChunkFiles,
  tempPath: string,
  encode: EncodeFn,
  concat: (listPath: string, target: string) => Promise<void>,
  signal: AbortSignal,
  gate: PieceGate,
  isWhole: (piece: string, range: ChunkRange) => Promise<boolean>,
  onDone: (doneSeconds: number) => void = () => {},
): Promise<void> {
  const extension = extname(tempPath);
  const pieces = ranges.map((_, index) => `${chunks.prefix}${index}${extension}`);
  const madeAsPlainFile = (piece: string) => isProjectCacheFile(chunks.projectDir, piece);
  const kept = await keptPieces(pieces, ranges, signal, (piece, range) =>
    madeAsPlainFile(piece) ? isWhole(piece, range) : Promise.resolve(false),
  );
  const pending = ranges.flatMap((_, index) => (kept[index] ? [] : [index]));
  let doneSeconds = 0;
  for (const [index, range] of ranges.entries()) {
    if (!pending.includes(index)) doneSeconds += range.lengthSeconds;
  }
  if (doneSeconds) onDone(doneSeconds);
  const inFlight = new Map<number, number>();
  const stop = new AbortController();
  const pieceSignal = AbortSignal.any([signal, stop.signal]);
  let failure: unknown;
  let cursor = 0;
  const work = async (): Promise<void> => {
    for (;;) {
      await gate.acquire(pieceSignal);
      try {
        if (cursor >= pending.length) return;
        const index = pending[cursor++]!;
        const range = ranges[index]!;
        const piece = pieces[index]!;
        const pieceTemp = join(dirname(piece), `.tmp-${randomUUID()}-${basename(piece)}`);
        try {
          await encode(pieceTemp, range, pieceSignal, (encodedSeconds) => {
            inFlight.set(index, encodedSeconds);
            onDone(doneSeconds + [...inFlight.values()].reduce((sum, seconds) => sum + seconds, 0));
          });
          await renameWithRetryAsync(pieceTemp, piece);
          inFlight.delete(index);
          doneSeconds += range.lengthSeconds;
          onDone(doneSeconds);
        } finally {
          await rm(pieceTemp, { force: true });
        }
      } finally {
        gate.release();
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(gate.size, pending.length) }, () =>
      work().catch((error: unknown) => {
        failure ??= error;
        stop.abort();
      }),
    ),
  );
  if (failure !== undefined) throw failure;
  const listPath = join(dirname(tempPath), `${basename(tempPath, extension)}.txt`);
  try {
    await writeFile(
      listPath,
      concatListText(
        pieces.map((piece, index) => ({
          path: JOIN_FROM_CACHE_FOLDER ? basename(piece) : piece.replace(/\\/g, "/"),
          durationSeconds: ranges[index]!.lengthSeconds,
        })),
      ),
    );
    await concat(listPath, tempPath);
  } catch (error) {
    if (signal.aborted) throw error;
    await removeAll(pieces);
    if (pending.length === ranges.length) throw error;
    return await encodeInChunks(
      ranges,
      chunks,
      tempPath,
      encode,
      concat,
      signal,
      gate,
      isWhole,
      onDone,
    );
  } finally {
    await rm(listPath, { force: true });
  }
  await removeAll(pieces);
}

// A piece left by an earlier run is made again if it runs short; if the join refuses one, all are.
async function stillWhole(
  piece: string,
  range: ChunkRange,
  frameRate: number | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  const seconds = (await probeMediaMetadata(piece, undefined, signal)).durationSeconds;
  const halfFrame = frameRate ? 0.5 / frameRate : 0;
  return seconds !== undefined && seconds >= range.lengthSeconds - halfFrame;
}

async function keptPieces(
  pieces: string[],
  ranges: ChunkRange[],
  signal: AbortSignal,
  keep: (piece: string, range: ChunkRange) => Promise<boolean>,
): Promise<boolean[]> {
  const kept: boolean[] = [];
  for (const [index, range] of ranges.entries()) {
    signal.throwIfAborted();
    kept.push(await keep(pieces[index]!, range));
  }
  signal.throwIfAborted();
  return kept;
}

const removeAll = (paths: string[]) => Promise.all(paths.map((path) => rm(path, { force: true })));

const KEYFRAME_EVERY_SECOND_ARGS = ["-force_key_frames", "expr:gte(t,n_forced*1)"];
const WINDOW_TIMESCALE_ARGS = ["-video_track_timescale", "90000"];
const holdFirstFrame = (seconds: number) =>
  `trim=end_frame=1,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${seconds},fps=1`;
// Fixed recipe (a change bumps PROXY_PARAMS_VERSION); passthrough stops mp4 repeating frames up to 1000 a second.
const H264_ARGS = [
  "-c:v",
  "libx264",
  "-profile:v",
  "high",
  "-pix_fmt",
  "yuv420p",
  "-colorspace",
  "bt709",
  "-color_primaries",
  "bt709",
  "-color_trc",
  "bt709",
  "-crf",
  "18",
  "-preset",
  "veryfast",
  "-fps_mode",
  "passthrough",
  "-c:a",
  "aac",
  "-movflags",
  "+faststart",
];
const CORES = availableParallelism();
const PLAYING_TRANSCODES = CORES >= 8 ? 2 : 1;
const THREADS_CEILING = 16;
const MAX_ENCODE_THREADS = boundedEnvInteger(
  "HYPERFRAMES_PROXY_THREADS",
  Math.max(1, Math.min(THREADS_CEILING, Math.floor(CORES / 2))),
  1,
  THREADS_CEILING,
);

/** Caps ffmpeg encode threads for every proxy caller so playback keeps cores free. */
export function proxyEncodeThreads(pieces = 1): number {
  return Math.max(1, Math.min(MAX_ENCODE_THREADS, Math.floor(CORES / Math.max(1, pieces))));
}

const PIECE_MEMORY_BYTES = 3 * 1024 ** 3;

/** One core stays free for the editor; a 4K piece holds ~1.2 GB, so the copies stay within a third of RAM. */
const ALPHA_PIECE_GATE = createPieceGate(
  Math.max(1, Math.min(4, CORES - 1, Math.floor(totalmem() / PIECE_MEMORY_BYTES))),
);
const VP8_ARGS = [
  "-c:v",
  "libvpx",
  "-b:v",
  "0",
  "-crf",
  "23",
  "-deadline",
  "good",
  "-pix_fmt",
  "yuva420p",
  "-colorspace",
  "bt709",
  "-color_primaries",
  "bt709",
  "-color_trc",
  "bt709",
  "-cpu-used",
  "4",
  "-auto-alt-ref",
  "0",
  "-metadata:s:v:0",
  "alpha_mode=1",
  "-ac",
  "2",
  "-c:a",
  "libopus",
];

async function buildVideoFilter(
  ffmpegPath: string,
  sourcePath: string,
  metadata: MediaMetadata,
  keepsAlpha: boolean,
  box: PreviewProxyBox | undefined,
  probeRunner?: FfprobeRunner,
  signal?: AbortSignal,
): Promise<string> {
  const { hdrTransfer } = metadata.color;
  const toneMap = (hdrTransfer === "pq" || hdrTransfer === "hlg") && !keepsAlpha;
  if (toneMap) await ensureHdrFilters(ffmpegPath);
  const firstFrame = toneMap
    ? await probeFirstFrameColour(sourcePath, metadata.color.codecName, probeRunner, signal)
    : {};
  const evenScale = proxyScaleFilter(box);
  const pixelFormat = keepsAlpha ? "yuva420p" : "yuv420p";
  // The tone map ends in RGB; older ffmpeg (seen on 5.1) converts it with BT.601 unless the matrix is named.
  return toneMap
    ? [
        hdrToSdrToneMapFilter(metadata.color, firstFrame, box && proxyScaleSize(box)),
        `${evenScale}:out_color_matrix=bt709:out_range=tv`,
        `format=${pixelFormat}`,
      ].join(",")
    : [evenScale, `format=${pixelFormat}`].join(",");
}

/** The bytes a copy is made from: `openBoundInput` binds one child process to the verified inode, and `stillChecked`
 * throws once another file has had the name or the file was written. */
type CheckedInput = {
  path: string;
  from: string;
  head: Buffer;
  openBoundInput: () => Promise<BoundInput | null>;
  stillChecked: () => Promise<unknown>;
};

async function withBoundInput<T>(
  source: CheckedInput,
  run: (inputPath: string, extraFd?: number) => Promise<T>,
): Promise<T> {
  const bound = await source.openBoundInput();
  if (!bound) throw sourceChanged();
  try {
    return await run(bound.path, bound.fd);
  } finally {
    await bound.close();
  }
}

/** Runs ffprobe/ffmpeg metadata probes against the bound descriptor instead of reopening the cache path. */
function boundProbeRunner(source: CheckedInput): FfprobeRunner {
  return (command, args, options) =>
    withBoundInput(source, (inputPath, extraFd) => {
      options?.signal?.throwIfAborted();
      const boundArgs = args.map((arg) => (arg === source.path ? inputPath : arg));
      return new Promise((resolvePromise, rejectPromise) => {
        const proc = spawn(command, boundArgs, {
          stdio:
            extraFd !== undefined
              ? ["ignore", "pipe", "pipe", extraFd]
              : ["ignore", "pipe", "pipe"],
          killSignal: "SIGKILL",
          signal: options?.signal,
          windowsHide: true,
        });
        const maxBuffer = options?.maxBuffer ?? 1024 * 1024;
        let stdout = "";
        let stderr = "";
        let overflowed = false;
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        if (options?.timeout) {
          timer = setTimeout(() => proc.kill("SIGKILL"), options.timeout);
          timer.unref();
        }
        const append = (chunk: Buffer, target: "out" | "err") => {
          if (target === "out") stdout += chunk.toString();
          else stderr += chunk.toString();
          if (stdout.length > maxBuffer || stderr.length > maxBuffer) {
            overflowed = true;
            proc.kill("SIGKILL");
          }
        };
        proc.stdout?.on("data", (chunk: Buffer) => append(chunk, "out"));
        proc.stderr?.on("data", (chunk: Buffer) => append(chunk, "err"));
        proc.on("error", (error: NodeJS.ErrnoException) => {
          if (settled) return;
          if (options?.signal?.aborted || error.name === "AbortError") {
            if (proc.exitCode === null && proc.signalCode === null) return;
            settled = true;
            clearTimeout(timer);
            rejectPromise(options?.signal?.reason ?? error);
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolvePromise({ status: null, stdout: "", stderr: "", error });
        });
        proc.on("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (options?.signal?.aborted) {
            rejectPromise(options.signal.reason);
            return;
          }
          resolvePromise({ status: overflowed ? 1 : (code ?? 1), stdout, stderr });
        });
      });
    });
}

async function runFfmpeg(
  source: CheckedInput,
  outputPath: string,
  chunks: ChunkFiles,
  variant: ProxyVariant,
  box: PreviewProxyBox | undefined,
  limitSeconds: number | undefined,
  signal: AbortSignal,
  onProgress: (progress: ProxyProgress) => void,
  isBackground: () => boolean = () => false,
  fromSeconds?: number,
): Promise<void> {
  const metadata = await probeMediaMetadata(
    source.path,
    boundProbeRunner(source),
    signal,
    source.head,
  );
  if (metadata.probeError === NOT_MEDIA) throw new ProxyTranscodeError(NOT_MEDIA, null, "");
  await source.stillChecked();
  const ffmpegPath = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpegPath) {
    throw new FfmpegUnavailableError();
  }
  const keepsAlpha = variant === "vp8";
  const videoFilter = await buildVideoFilter(
    ffmpegPath,
    source.path,
    metadata,
    keepsAlpha,
    box,
    boundProbeRunner(source),
    signal,
  );
  const alphaDecoder = keepsAlpha ? alphaDecoderFor(metadata.color.codecName) : null;
  const decoderArgs = alphaDecoder ? ["-c:v", alphaDecoder] : [];
  const soundMap =
    metadata.audioStream === undefined ? [] : ["-map", `0:a:${metadata.audioStream}`];
  const totalSeconds = copiedSeconds(metadata.durationSeconds, limitSeconds);
  // libvpx scales poorly across threads, so alpha pieces run side by side with the cores shared out.
  const gate = keepsAlpha ? ALPHA_PIECE_GATE : UNGATED;
  const encode: EncodeFn = async (target, range, pieceSignal, onEncoded) => {
    const threads = String(proxyEncodeThreads(keepsAlpha && range ? gate.size : 1));
    // An mp4 piece before the window holds its first frame at 1 fps: one frame decoded, not the whole piece. Every
    // piece of a windowed mp4 shares one timescale, or the join refuses the 1 fps pieces' timestamps.
    const windowed = fromSeconds !== undefined && !keepsAlpha;
    const held = windowed && range && range.startSeconds + range.lengthSeconds <= fromSeconds;
    await withBoundInput(source, (inputPath, extraFd) =>
      spawnFfmpeg(
        ffmpegPath,
        [
          "-y",
          "-progress",
          "pipe:1",
          "-nostats",
          ...(range ? ["-ss", String(range.startSeconds)] : []),
          "-threads",
          threads,
          ...decoderArgs,
          ...mediaInputArgs(inputPath),
          "-i",
          inputPath,
          ...["-map", "0:V:0"],
          ...(range ? [] : soundMap),
          ...lengthArgs(range?.lengthSeconds ?? limitSeconds),
          "-vf",
          held ? `${videoFilter},${holdFirstFrame(range.lengthSeconds)}` : videoFilter,
          "-filter_threads",
          threads,
          ...(held ? [] : KEYFRAME_EVERY_SECOND_ARGS),
          ...(keepsAlpha ? VP8_ARGS : H264_ARGS),
          ...(windowed ? WINDOW_TIMESCALE_ARGS : []),
          "-threads",
          threads,
          target,
        ],
        TRANSCODE_STALL_MS,
        pieceSignal,
        onEncoded,
        isBackground(),
        undefined,
        extraFd,
      ),
    );
    await source.stillChecked();
  };
  const ranges = chunkRanges(totalSeconds);
  try {
    if (!ranges) {
      return await encode(outputPath, undefined, signal, (encodedSeconds) =>
        onProgress({ doneSeconds: encodedSeconds, totalSeconds }),
      );
    }
    await copyInPieces(ranges, outputPath, {
      ffmpegPath,
      input: source,
      soundMap,
      variant,
      limitSeconds,
      signal,
      gate,
      chunks,
      encode,
      source: metadata.source,
      onDone: (doneSeconds) => onProgress({ doneSeconds, totalSeconds }),
    });
  } catch (err) {
    throw await withSource(err, () => describeSource(source.from, metadata));
  }
}

/** The sound track as it is, into an MP4 audio file: no decode, so seconds for a long file. A codec MP4 cannot
 * hold fails the copy, and the clip keeps playing its own file. */
async function copySoundTrack(
  source: CheckedInput,
  outputPath: string,
  _chunks: ChunkFiles,
  _variant: ProxyVariant,
  _box: PreviewProxyBox | undefined,
  limitSeconds: number | undefined,
  signal: AbortSignal,
  onProgress: (progress: ProxyProgress) => void,
): Promise<void> {
  const metadata = await probeMediaMetadata(
    source.path,
    boundProbeRunner(source),
    signal,
    source.head,
  );
  const ffmpegPath = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpegPath) throw new FfmpegUnavailableError();
  if (metadata.audioStream === undefined) throw new ProxyTranscodeError("no sound track", null, "");
  const totalSeconds = copiedSeconds(metadata.durationSeconds, limitSeconds);
  await withBoundInput(source, (inputPath, extraFd) =>
    spawnFfmpeg(
      ffmpegPath,
      [
        ...["-y", "-progress", "pipe:1", "-nostats"],
        ...mediaInputArgs(inputPath),
        ...["-i", inputPath, "-map", `0:a:${metadata.audioStream}`, "-vn"],
        ...lengthArgs(limitSeconds),
        ...["-c:a", "copy", "-movflags", "+faststart", "-f", "mp4"],
        outputPath,
      ],
      TRANSCODE_STALL_MS,
      signal,
      (encodedSeconds) => onProgress({ doneSeconds: encodedSeconds, totalSeconds }),
      false,
      undefined,
      extraFd,
    ),
  );
  await source.stillChecked();
}

function besideAsTemp(path: string, extension = extname(path)): string {
  const copyName = basename(path, extname(path)).replace(/^\.tmp-[0-9a-f-]{36}-/, "");
  return join(dirname(path), `.tmp-${randomUUID()}-${copyName}${extension}`);
}

type PieceCopy = {
  ffmpegPath: string;
  input: CheckedInput;
  soundMap: string[];
  variant: ProxyVariant;
  limitSeconds: number | undefined;
  signal: AbortSignal;
  gate: PieceGate;
  chunks: ChunkFiles;
  encode: EncodeFn;
  source: MediaMetadata["source"];
  onDone: (doneSeconds: number) => void;
};

async function copyInPieces(ranges: ChunkRange[], outputPath: string, copy: PieceCopy) {
  const withSound = copy.soundMap.length > 0;
  const picturePath = withSound ? besideAsTemp(outputPath) : outputPath;
  try {
    await encodeInChunks(
      ranges,
      copy.chunks,
      picturePath,
      copy.encode,
      (listPath, target) => {
        // ffmpeg resolves relative list entries against the list path, which breaks on '#' or '?' in a folder name.
        const cwd = JOIN_FROM_CACHE_FOLDER ? dirname(listPath) : undefined;
        return spawnFfmpeg(
          copy.ffmpegPath,
          concatArgs(cwd ? basename(listPath) : listPath, target, copy.variant),
          CONCAT_TIMEOUT_MS,
          copy.signal,
          undefined,
          false,
          cwd,
        );
      },
      copy.signal,
      copy.gate,
      (piece, range) => stillWhole(piece, range, copy.source?.frameRate, copy.signal),
      copy.onDone,
    );
    if (withSound) await addSoundFromSource(copy, picturePath, outputPath);
  } finally {
    if (withSound) await rm(picturePath, { force: true });
  }
}

async function addSoundFromSource(
  { ffmpegPath, input, soundMap, variant, limitSeconds, signal }: PieceCopy,
  picturePath: string,
  outputPath: string,
): Promise<void> {
  const keepsAlpha = variant === "vp8";
  const soundPath = besideAsTemp(outputPath, keepsAlpha ? ".webm" : ".m4a");
  const container = keepsAlpha ? "matroska" : "mov";
  try {
    await withBoundInput(input, (inputPath, extraFd) =>
      spawnFfmpeg(
        ffmpegPath,
        [
          ...["-y", "-progress", "pipe:1", "-nostats"],
          ...mediaInputArgs(inputPath),
          ...["-i", inputPath, ...soundMap],
          ...lengthArgs(limitSeconds),
          ...(keepsAlpha ? ["-ac", "2", "-c:a", "libopus"] : ["-c:a", "aac"]),
          soundPath,
        ],
        TRANSCODE_STALL_MS,
        signal,
        undefined,
        false,
        undefined,
        extraFd,
      ),
    );
    await input.stillChecked();
    await spawnFfmpeg(
      ffmpegPath,
      [
        ...["-y", "-copyts"],
        ...[...localContainerInputArgs(container), "-i", picturePath],
        ...[...localContainerInputArgs(container), "-i", soundPath],
        ...["-map", "0:v:0", "-map", "1:a:0", "-c", "copy"],
        ...(keepsAlpha ? [] : ["-movflags", "+faststart"]),
        outputPath,
      ],
      CONCAT_TIMEOUT_MS,
      signal,
    );
  } finally {
    await rm(soundPath, { force: true });
  }
}

function concatArgs(listPath: string, target: string, variant: ProxyVariant): string[] {
  return [
    "-y",
    "-copyts",
    ...concatListInputArgs(listPath),
    "-c",
    "copy",
    ...(variant === "h264" ? ["-movflags", "+faststart"] : []),
    target,
  ];
}

/** Runs ffmpeg and ends it when it makes no progress for `stallMs`; a slow encode that moves on is left to finish.
 * `onProgress` hears the seconds of output made so far (from `-progress pipe:1`). */
function applyProxyPriority(pid: number, background: boolean): void {
  try {
    os.setPriority(pid, background ? BACKGROUND_NICENESS : FOREGROUND_NICENESS);
  } catch {
    return;
  }
}

function spawnFfmpeg(
  ffmpegPath: string,
  args: string[],
  stallMs: number,
  signal: AbortSignal,
  onProgress?: (encodedSeconds: number) => void,
  background = false,
  cwd?: string,
  extraFd?: number,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    signal.throwIfAborted();
    const proc = spawn(ffmpegPath, args, {
      cwd,
      stdio:
        extraFd !== undefined ? ["ignore", "pipe", "pipe", extraFd] : ["ignore", "pipe", "pipe"],
      killSignal: "SIGKILL",
      signal,
      windowsHide: true,
    });
    const lower = (): void => {
      if (proc.pid !== undefined) applyProxyPriority(proc.pid, background);
    };
    if (proc.pid !== undefined) lower();
    else proc.once("spawn", lower);
    let stalled = false;
    let timer: NodeJS.Timeout | undefined;
    const armStall = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        proc.kill("SIGKILL");
      }, stallMs);
      timer.unref();
    };
    armStall();
    if (proc.stdout) {
      followFfmpegProgress(proc.stdout, (seconds) => {
        armStall();
        onProgress?.(seconds);
      });
    }
    let stderrTail = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_MAX_CHARS);
    });
    proc.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (signal.aborted) return;
      reject(new FfmpegUnavailableError(`failed to spawn ffmpeg: ${err.code}`, stderrTail));
    });
    proc.on("close", (code, killedBy) => {
      clearTimeout(timer);
      if (code === 0) {
        resolvePromise();
      } else if (stalled) {
        reject(
          new ProxyTranscodeError(
            `ffmpeg made no progress for ${Math.round(stallMs / 1000)}s and was ended; finished pieces are kept for the next attempt`,
            null,
            stderrTail,
          ),
        );
      } else if (killedBy) {
        reject(
          new ProxyTranscodeError(`ffmpeg killed by ${killedBy} (external kill)`, null, stderrTail),
        );
      } else {
        reject(
          new ProxyTranscodeError(
            `ffmpeg exited with code ${code}${stderrReason(stderrTail, args)}`,
            code,
            stderrTail,
          ),
        );
      }
    });
  });
}

/** A job's claims last until it settles; its result stays held for a hand-out window whether or not a caller waits. */
async function transcodeToCache(
  job: ProxyJob,
  projectDir: string,
  ...rest: [
    string,
    string,
    ProxyVariant,
    PreviewProxyBox | undefined,
    number | undefined,
    number | undefined,
  ]
): Promise<string> {
  const claims = claimsHeld(projectDir);
  try {
    return handOut(await makeCopy(job, projectDir, claims, ...rest));
  } finally {
    claims.releaseAll();
  }
}

async function makeCopy(
  job: ProxyJob,
  projectDir: string,
  { keep, hold }: ReturnType<typeof claimsHeld>,
  absoluteSourcePath: string,
  cachePath: string,
  variant: ProxyVariant,
  box: PreviewProxyBox | undefined,
  limitSeconds: number | undefined,
  fromSeconds: number | undefined,
): Promise<string> {
  await acquireSlot(job);
  try {
    // Another caller may have finished (or a pre-warm beat us) while queued.
    if (await keep(cachePath)) return cachePath;

    const cacheDir = dirname(cachePath);
    mkdirWithinProject(projectDir, cacheDir);
    const checkedPath = join(
      cacheDir,
      `.in-${process.pid}-${randomUUID()}-${parse(cachePath).name}${extname(absoluteSourcePath)}`,
    );
    pathsInUse.add(checkedPath);
    let copied: StagedCopy | null = null;
    try {
      copied = await copyCheckedSource(
        absoluteSourcePath,
        job.version,
        checkedPath,
        job.abandoned.signal,
      );
      if (!copied) throw sourceChanged();
      const { head, isStill, openBoundInput } = copied;
      const copyMade = (path: string) => isProjectCacheFile(projectDir, path);
      const contentKey = contentCopyKey(
        copied.bytesHash,
        PROXY_PARAMS_VERSION,
        keyVariant(variant, limitSeconds, fromSeconds),
        box,
      );
      const { target, contentIndex, made } = await copyTarget(
        projectDir,
        cachePath,
        copied,
        contentKey,
        keep,
      );
      if (made) return made;
      const filed = async () => {
        if (contentIndex) {
          await writeCopyIndex(contentIndex, target);
          await writeCopyIndex(fastIndexPath(cachePath), target);
        }
        return target;
      };
      const chunks = {
        projectDir,
        prefix: unguessablePiecePrefix(cacheDir, parse(target).name),
      };
      let release: (() => Promise<void>) | null;
      do {
        release = await acquireCopyLock(
          target,
          copyMade,
          job.abandoned.signal,
          TRANSCODE_STALL_MS,
          basename(chunks.prefix),
        ).catch((error: unknown) => {
          throw error instanceof CopyLockStalledError
            ? new ProxyTranscodeError(error.message, null, "")
            : error;
        });
      } while (!release && !(await keep(target)));
      if (!release) return await filed();
      const tempPath = join(cacheDir, `.tmp-${randomUUID()}-${basename(target)}`);
      hold(target);
      pathsInUse.add(target);
      try {
        const input: CheckedInput = {
          path: checkedPath,
          from: absoluteSourcePath,
          head,
          openBoundInput,
          stillChecked: async () => {
            if (!(await isStill())) throw sourceChanged();
          },
        };
        const progress = (made: ProxyProgress) => reportProgress(job, made);
        await (variant === "audio"
          ? copySoundTrack(
              input,
              tempPath,
              chunks,
              variant,
              box,
              limitSeconds,
              job.abandoned.signal,
              progress,
            )
          : runFfmpeg(
              input,
              tempPath,
              chunks,
              variant,
              box,
              limitSeconds,
              job.abandoned.signal,
              progress,
              () => (job.background || isPlaybackActive()) && !job.priority,
              fromSeconds,
            ));
        await renameWithRetryAsync(tempPath, target);
        await filed();
        handOut(target);
        maintainProxyCache(cacheDir);
        return target;
      } finally {
        // No partial files: if anything above threw, remove what ffmpeg wrote under the temp name.
        await rm(tempPath, { force: true });
        pathsInUse.delete(target);
        await release();
      }
    } finally {
      pathsInUse.delete(checkedPath);
      try {
        await copied?.close();
      } finally {
        await rm(checkedPath, { force: true });
      }
    }
  } finally {
    releaseSlot(job);
  }
}

/**
 * Where a new copy goes (named by its bytes, so its pieces carry over to another path), and one already made. A copy
 * made without the Windows lock never answers for, or from, a lock-verified one: own name, no content index.
 */
async function copyTarget(
  projectDir: string,
  cachePath: string,
  staged: StagedCopy,
  contentKey: string,
  keep: (path: string) => Promise<boolean>,
): Promise<{ target: string; contentIndex: string | null; made: string | null }> {
  const contentPath = join(dirname(cachePath), `${contentKey}${extname(cachePath)}`);
  if (staged.unlocked) {
    const target = unlockedCopyPath(contentPath);
    return {
      target,
      contentIndex: null,
      made: (await keep(target)) ? target : null,
    };
  }
  const contentIndex = contentIndexPath(dirname(cachePath), contentKey);
  const indexed = await readCopyIndex(projectDir, contentIndex);
  const made = indexed && (await keep(indexed)) ? indexed : null;
  if (made) await writeCopyIndex(fastIndexPath(cachePath), made);
  return { target: contentPath, contentIndex, made };
}

/** Another 64-hex name in the same folder, so the cache's sweeps and piece names still fit it. */
function unlockedCopyPath(cachePath: string): string {
  const { dir, name, ext } = parse(cachePath);
  return join(dir, createHash("sha256").update(`unlocked\0${name}`).digest("hex") + ext);
}

export async function proxyCopyProgress(
  projectDir: string,
  absoluteSourcePath: string,
  variant: ProxyVariant,
  box?: PreviewProxyBox,
): Promise<number | undefined> {
  const source = await canonicalizeProxySource(projectDir, absoluteSourcePath);
  const checked = await sameVersion(source.sourcePath);
  const making =
    inFlight.get(await getCanonicalProxyCachePath(source, checked, variant, box)) ??
    coveringJob(
      copySourceKey(source.sourcePath, checked, variant),
      await shrinkingBox(source.sourcePath, box),
    );
  const progress = making?.job.lastProgress;
  return progress?.totalSeconds
    ? Math.min(1, progress.doneSeconds / progress.totalSeconds)
    : undefined;
}

export async function retryProxyCopy(
  projectDir: string,
  absoluteSourcePath: string,
  variant: ProxyVariant,
  box?: PreviewProxyBox,
): Promise<void> {
  const source = await canonicalizeProxySource(projectDir, absoluteSourcePath);
  const checked = await sameVersion(source.sourcePath);
  failedTranscodes.delete(await getCanonicalProxyCachePath(source, checked, variant, box));
}

let proxyActivity = 0;

/** Null while this project has a copy in progress; otherwise a mark that moves when any copy finishes or is refused. */
export async function proxyActivityMark(projectDir: string): Promise<string | null> {
  const real = await realpathOff(projectDir).catch(() => null);
  if (real === null) return String(proxyActivity);
  const cacheDir = join(real, CACHE_DIR_NAME) + sep;
  for (const cachePath of inFlight.keys()) if (cachePath.startsWith(cacheDir)) return null;
  return String(proxyActivity);
}

/** Ends what reads this project's files and settles once they are closed, so its folder can be moved. First hold new
 * requests, stop your own `resolveProxies` and close the project's history. Pass the path, link or real, you serve it
 * by. A small cache write can outlast this by a moment: try a refused move again after a pause. */
export async function releaseProjectFiles(projectDir: string): Promise<void> {
  const real = await realpathOff(projectDir).catch(() => projectDir);
  const spellings = [...new Set([projectDir, real])];
  const keys = spellings.map(pathKey);
  const stillsLookedUp = [...stillLookups].filter(([, dir]) => keys.includes(dir));
  await Promise.all([
    ...keys.map((dir) => askOrder.get(dir)),
    ...stillsLookedUp.map(([looked]) => looked),
  ]);
  for (const [path, { job }] of inFlight) if (path.startsWith(real + sep)) endJob(job);
  for (const [path, still] of stillsInFlight) {
    if (!path.startsWith(real + sep)) continue;
    forgetStill(path, still);
    still.abandoned.abort();
  }
  const stillOpen = [...workWithOpenFiles].filter(([, dir]) => dir === real);
  await Promise.allSettled([
    ...stillOpen.map(([work]) => work),
    ...spellings.map(stopServingFolder),
  ]);
}

async function lookUpCopy(
  projectDir: string,
  absoluteSourcePath: string,
  variant: ProxyVariant,
  box: PreviewProxyBox | undefined,
  options: ResolveProxyOptions,
) {
  const source = await canonicalizeProxySource(projectDir, absoluteSourcePath);
  const version = await sameVersion(
    source.sourcePath,
    options.checkedSource && sourceVersion(options.checkedSource),
  );
  const copyBox = await shrinkingBox(source.sourcePath, box);
  const cachePath = await getCanonicalProxyCachePath(
    source,
    version,
    variant,
    copyBox,
    options.limitSeconds,
    options.fromSeconds,
  );
  const sourceKey = copySourceKey(
    source.sourcePath,
    version,
    variant,
    options.limitSeconds,
    options.fromSeconds,
  );
  const made = await claimMadeCopy(source.projectDir, cachePath, sourceKey, copyBox);
  const cached = made.release;
  try {
    await sameVersion(source.sourcePath, version);
  } catch (error) {
    cached?.();
    throw error;
  }
  return { source, version, cachePath: made.path, cached, copyBox, sourceKey };
}

const askOrder = new Map<string, Promise<unknown>>();

function reachQueueInAskOrder<T>(projectDir: string, looked: Promise<T>): Promise<T> {
  // A lookup can fail while an earlier one holds the turn; its caller still gets the error from `turn`.
  void looked.catch(() => undefined);
  const key = pathKey(projectDir);
  const turn = (askOrder.get(key) ?? Promise.resolve()).then(() => looked);
  const passed = turn.then(
    () => undefined,
    () => undefined,
  );
  askOrder.set(key, passed);
  void passed.then(() => {
    if (askOrder.get(key) === passed) askOrder.delete(key);
  });
  return turn;
}

/**
 * Resolves the cached proxy variant for `absoluteSourcePath`, transcoding it at
 * most once per cache key: concurrent calls for a key share one ffmpeg child,
 * other keys queue through the concurrency limiter above. Throws
 * `ProxyTranscodeError` on failure (missing ffmpeg, a nonzero exit, a source
 * that changed meanwhile); route handlers decide how to surface that (502).
 * A `box` makes a smaller preview-only copy with its own cache entry; without
 * one the copy keeps the source size (CLI play, static servers, publish).
 * `priority` moves the copy ahead of every normal queued copy; a `signal`
 * lets this caller leave (see the detachment note at the top of this file).
 */
export const resolveProxy = (...args: Parameters<typeof findProxy>): Promise<string> =>
  findProxy(...args).then(handOut);

function startProxyJob(
  source: Awaited<ReturnType<typeof canonicalizeProxySource>>,
  version: ProxyJob["version"],
  cachePath: string,
  sourceKey: string,
  variant: ProxyVariant,
  box: PreviewProxyBox | undefined,
  options: ResolveProxyOptions,
): { promise: Promise<string>; job: ProxyJob } {
  if (!options.priority && queueIsFull()) {
    proxyActivity += 1;
    throw new ProxyCapacityError();
  }
  const job: ProxyJob = {
    cachePath,
    version,
    sourceKey,
    box,
    priority: options.priority === true,
    background: options.background === true,
    callers: 0,
    abandoned: new AbortController(),
    progress: new Set(),
  };
  const promise = transcodeToCache(
    job,
    source.projectDir,
    source.sourcePath,
    cachePath,
    variant,
    box,
    options.limitSeconds,
    options.fromSeconds,
  )
    .then((path) => {
      if (box)
        sizedCopiesMade.set(sourceKey, [...(sizedCopiesMade.get(sourceKey) ?? []), { box, path }]);
      return path;
    })
    .catch((err: unknown) => {
      if (!(err instanceof ProxyDroppedError) && !job.abandoned.signal.aborted) {
        rememberFailure(cachePath, err);
      }
      throw err;
    })
    .finally(() => {
      forget(job);
      proxyActivity += 1;
    });
  const entry = { promise: holdingFiles(source.projectDir, promise), job };
  inFlight.set(cachePath, entry);
  return entry;
}

function followProgress(
  job: ProxyJob,
  joined: Promise<string>,
  listener: NonNullable<ResolveProxyOptions["onProgress"]>,
): void {
  job.progress.add(listener);
  if (job.lastProgress) listener(job.lastProgress);
  const stop = (): void => void job.progress.delete(listener);
  joined.then(stop, stop);
}

/** A claimed hit goes out under a hand-out hold, which takes over from the claim. */
function servedIfCached(
  cached: Release | null,
  cachePath: string,
  signal?: AbortSignal,
): string | null {
  try {
    signal?.throwIfAborted();
    return cached ? handOut(servedFromCache(cachePath)) : null;
  } finally {
    cached?.();
  }
}

function throwIfFailedRecently(cachePath: string): void {
  const remembered = failedTranscodes.get(cachePath);
  if (!remembered) return;
  if (remembered.expiresAt > Date.now()) throw remembered.error;
  failedTranscodes.delete(cachePath);
}

async function findProxy(
  projectDir: string,
  absoluteSourcePath: string,
  variant: ProxyVariant = "h264",
  box?: PreviewProxyBox,
  options: ResolveProxyOptions = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  if (options.playing) notePlaybackActive();
  const { source, version, cachePath, cached, copyBox, sourceKey } = await reachQueueInAskOrder(
    projectDir,
    lookUpCopy(projectDir, absoluteSourcePath, variant, box, options),
  );
  const served = servedIfCached(cached, cachePath, options.signal);
  if (served) return served;

  throwIfFailedRecently(cachePath);

  const entry =
    inFlight.get(cachePath) ??
    joinedCoveringJob(cachePath, sourceKey, copyBox) ??
    startProxyJob(source, version, cachePath, sourceKey, variant, copyBox, options);
  if (options.priority) prioritize(entry.job);
  const joined = joinJob(entry.promise, entry.job, options.signal);
  if (options.onProgress) followProgress(entry.job, joined, options.onProgress);
  return options.waitMs === undefined ? joined : waitForProxy(joined, options.waitMs);
}

/** Batch resolve for check and publish: at most MAX_CONCURRENT_TRANSCODES of its own requests in
 * flight (other callers can still fill the queue). A copy is ended only when it stops making
 * progress (TRANSCODE_STALL_MS), so a long source that keeps moving is never cut by a clock. */
export async function resolveProxies(
  projectDir: string,
  sources: ReadonlyArray<{
    sourcePath: string;
    variant: ProxyVariant;
    box?: PreviewProxyBox;
    limitSeconds?: number;
    fromSeconds?: number;
  }>,
  onSettled: (index: number, result: PromiseSettledResult<string>) => void = () => {},
  onProgress: (index: number, progress: ProxyProgress) => void = () => {},
  signal?: AbortSignal,
): Promise<PromiseSettledResult<string>[]> {
  const first = sources[0];
  if (first) {
    maintainProxyCache(
      dirname(await getProxyCachePath(projectDir, first.sourcePath, first.variant)),
      Math.min(
        Number(process.env.HYPERFRAMES_PROXY_CACHE_STALE_TEMP_MS) || UNTOUCHED_TEMP_IS_DEAD_MS,
        UNTOUCHED_TEMP_IS_DEAD_MS,
      ),
    );
  }
  const results: PromiseSettledResult<string>[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < sources.length; index = next++) {
      const { sourcePath, variant, box, limitSeconds, fromSeconds } = sources[index]!;
      results[index] = await resolveProxy(projectDir, sourcePath, variant, box, {
        limitSeconds,
        fromSeconds,
        onProgress: (progress) => onProgress(index, progress),
        signal,
      }).then(
        (value) => ({ status: "fulfilled", value }),
        (reason: unknown) => ({ status: "rejected", reason }),
      );
      onSettled(index, results[index]!);
    }
  };
  const workers = Math.min(MAX_CONCURRENT_TRANSCODES, sources.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

interface StillJob {
  made: Promise<string>;
  /** Requests still waiting; one without a signal never leaves, so its still is always made. */
  waiters: number;
  abandoned: AbortController;
}

const stillsInFlight = new Map<string, StillJob>();

/** One JPEG of the source at a time (to a tenth of a second), sized like the copy's box. A
 * caller's `signal` detaches that caller; once no caller is left, the still's ffmpeg is ended. */
export const resolveStill = (...args: Parameters<typeof findStill>): Promise<string> =>
  findStill(...args).then(handOut);

const stillLookups = new Map<Promise<void>, string>();

function beginStillLookup(projectDir: string): () => void {
  let end = () => {};
  const looked = new Promise<void>((done) => (end = done));
  stillLookups.set(looked, pathKey(projectDir));
  return () => {
    stillLookups.delete(looked);
    end();
  };
}

async function findStill(...args: Parameters<typeof lookUpStill>): Promise<string> {
  const endLookup = beginStillLookup(args[0]);
  const found = await lookUpStill(...args).finally(endLookup);
  return found.still;
}

async function lookUpStill(
  projectDir: string,
  absoluteSourcePath: string,
  atSeconds: number,
  box?: PreviewProxyBox,
  startUncachedStill: (make: () => Promise<string>) => Promise<string> = (make) => make(),
  signal?: AbortSignal,
): Promise<{ still: string | Promise<string> }> {
  signal?.throwIfAborted();
  const source = await canonicalizeProxySource(projectDir, absoluteSourcePath);
  const at = Math.max(0, Math.floor(atSeconds * 10 + 1e-6) / 10);
  const key = fastCopyKey(
    source.sourcePath,
    await sameVersion(source.sourcePath),
    PROXY_PARAMS_VERSION,
    `still-${STILL_ENCODING}@${at}`,
    box,
  );
  const cachePath = join(source.projectDir, CACHE_DIR_NAME, `${key}${PROXY_STILL_EXTENSION}`);
  const served = servedIfCached(await claimIfMade(source.projectDir, cachePath), cachePath, signal);
  if (served) return { still: served };
  let job = stillsInFlight.get(cachePath);
  if (!job) {
    const abandoned = new AbortController();
    const made = startUncachedStill(() =>
      holdingFiles(source.projectDir, makeStill(source, at, box, cachePath, abandoned.signal)),
    ).finally(() => forgetStill(cachePath, started));
    const started: StillJob = { made, waiters: 0, abandoned };
    stillsInFlight.set(cachePath, started);
    job = started;
  }
  return { still: waitForStill(job, cachePath, signal) };
}

function forgetStill(cachePath: string, job: StillJob): void {
  if (stillsInFlight.get(cachePath) === job) stillsInFlight.delete(cachePath);
}

function waitForStill(job: StillJob, cachePath: string, signal?: AbortSignal): Promise<string> {
  job.waiters++;
  if (!signal) return job.made;
  return new Promise((resolveWait, rejectWait) => {
    const leave = (): void => {
      rejectWait(signal.reason);
      if (--job.waiters > 0) return;
      forgetStill(cachePath, job);
      job.abandoned.abort();
    };
    signal.addEventListener("abort", leave, { once: true });
    job.made
      .finally(() => signal.removeEventListener("abort", leave))
      .then(resolveWait, rejectWait);
  });
}

const SD_MATRICES = new Set(["bt470bg", "smpte170m"]);
const browserMatrixOf = (colorSpace: string | undefined) =>
  SD_MATRICES.has(colorSpace ?? "") ? "bt470bg" : "bt709";

async function makeStill(
  source: CanonicalProxySource,
  at: number,
  box: PreviewProxyBox | undefined,
  cachePath: string,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const ffmpegPath = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpegPath) throw new FfmpegUnavailableError();
  const metadata = await probeMediaMetadata(source.sourcePath, undefined, signal);
  signal.throwIfAborted();
  if (metadata.probeError === NOT_MEDIA) throw new ProxyTranscodeError(NOT_MEDIA, null, "");
  if (metadata.durationSeconds !== undefined && at > metadata.durationSeconds) {
    throw new StillPastEndError();
  }
  const toJpegMatrix = `colorspace=all=bt709:iall=bt709:ispace=${browserMatrixOf(metadata.color.colorSpace)}:space=bt470bg`;
  const filter = `${await buildVideoFilter(ffmpegPath, source.sourcePath, metadata, false, box, undefined, signal)},${toJpegMatrix}`;
  mkdirWithinProject(source.projectDir, dirname(cachePath));
  const tempPath = join(dirname(cachePath), `.tmp-${randomUUID()}-${basename(cachePath)}`);
  try {
    const args = [
      "-y",
      "-ss",
      String(at),
      ...mediaInputArgs(source.sourcePath),
      "-i",
      source.sourcePath,
      "-map",
      "0:V:0",
    ];
    args.push("-frames:v", "1", "-vf", filter, "-pix_fmt", "yuvj420p", "-q:v", "3", tempPath);
    await spawnFfmpeg(ffmpegPath, args, TRANSCODE_STALL_MS, signal);
    await renameWithRetryAsync(tempPath, cachePath);
  } finally {
    await rm(tempPath, { force: true });
  }
  maintainProxyCache(dirname(cachePath));
  return cachePath;
}

export interface ResolveProxyOptions {
  checkedSource?: BigIntStats;
  limitSeconds?: number;
  fromSeconds?: number;
  /** How long this caller waits for a copy still being made (never for the lookup); then `ProxyWaitTimeoutError`. */
  waitMs?: number;
  priority?: boolean;
  background?: boolean;
  /** True while the preview is actively playing; caps concurrent transcodes to one at a time. */
  playing?: boolean;
  signal?: AbortSignal;
  /** Hears how far the shared copy has got, from the first caller's start to the copy's end. */
  onProgress?: (progress: ProxyProgress) => void;
}

function joinJob(promise: Promise<string>, job: ProxyJob, signal?: AbortSignal): Promise<string> {
  job.callers++;
  if (!signal) return promise;
  return new Promise((resolveJoin, rejectJoin) => {
    const onAbort = (): void => {
      leave(job);
      rejectJoin(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise
      .finally(() => signal.removeEventListener("abort", onAbort))
      .then(resolveJoin, rejectJoin);
  });
}
