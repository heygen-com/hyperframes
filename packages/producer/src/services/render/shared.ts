/**
 * Shared types and pure helpers used by the staged render pipeline.
 *
 * Lives in its own module so the stage files in `./stages/` can import the
 * helpers they need without reaching back into `renderOrchestrator.ts` —
 * the orchestrator imports the stage functions, so a runtime cycle would
 * otherwise form (and grow as more stages are extracted).
 *
 * `renderOrchestrator.ts` re-exports everything declared here for
 * backwards compatibility with existing test files and external callers.
 */

import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
  type Stats,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  CANVAS_DIMENSIONS,
  checkOutputResolutionCompatibility,
  type CanvasResolution,
  terminalText,
} from "@hyperframes/core";
import { isWindowsHold } from "@hyperframes/core/rename-retry";
import {
  mediaIdPathSegment,
  type AudioElement,
  type ExtractedFrames,
  type ImageElement,
  type ParallelProgress,
  type ParallelWorkerPhaseDiagnostic,
  type VideoElement,
  shownFile,
} from "@hyperframes/engine";
import type { CompiledComposition } from "../htmlCompiler.js";
import { defaultLogger, type ProducerLogger } from "../../logger.js";
import { isPathInside } from "../../utils/paths.js";
import { placeExternalAsset } from "./placeExternalAsset.js";
import type {
  ProgressCallback,
  RenderJob,
  RenderStageProgress,
  RenderStatus,
} from "../renderOrchestrator.js";

export interface CompositionMetadata {
  duration: number;
  videos: VideoElement[];
  audios: AudioElement[];
  images: ImageElement[];
  gradedCanvas?: boolean;
  masterFxChain?: string;
  width: number;
  height: number;
}

/**
 * Floating-point tolerance for reconciling browser-discovered media timing
 * against statically-parsed metadata. Used when the browser reports a
 * slightly different `end` / `mediaStart` / `volume` than the compiled
 * HTML and we want to ignore sub-millisecond float noise.
 */
export function audioWorkDir(workDir: string): string {
  return join(workDir, "audio-work");
}

export const BROWSER_MEDIA_EPSILON = 0.0001;

/**
 * Resolve the browser/runtime end for a media element.
 *
 * `data-end` is compiler-generated metadata, while `data-duration` is the
 * authored/runtime value. A render variable can replace a placeholder source
 * and update `data-duration` after compilation, leaving the compiler-clamped
 * `data-end` stale. Prefer the live duration when present so the audio/video
 * extraction window follows the runtime media slot.
 */
export function resolveBrowserMediaEnd(start: number, end: number, duration: number): number {
  return Number.isFinite(duration) && duration > 0 ? start + duration : end;
}

export function writeFileExclusiveSync(path: string, data: NodeJS.ArrayBufferView | string): void {
  try {
    writeFileSync(path, data, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      return;
    }
    throw error;
  }
}

/**
 * Browser-discovered media inside inlined sub-compositions can still report
 * scene-local timing from the merged DOM (e.g. start=0, end=85.52) while the
 * compiled metadata is already offset into the parent host timeline
 * (e.g. start=4.417, end=89.937). Reproject browser end-time into the
 * compiled element's time origin before reconciling it back into the render
 * metadata.
 */
export function projectBrowserEndToCompositionTimeline(
  existingStart: number,
  browserStart: number,
  browserEnd: number,
): number {
  return browserEnd + (existingStart - browserStart);
}

/**
 * Translate the user-facing `--resolution` flag into a Chrome
 * `deviceScaleFactor`. The composition's intrinsic dimensions stay the
 * page-layout viewport; the screenshot lands at output dims via DPR.
 *
 * Any scale factor works: a larger preset (1920×1080 to 2560×1440 is 4/3) or
 * a smaller one (720p, 480p) is rasterized by Chrome straight at its size.
 *
 * Throws on:
 *   - HDR + outputResolution (HDR compositor processes raw pixel buffers
 *     at composition dimensions and would need parallel scaling).
 *   - Aspect-ratio mismatch (e.g. landscape composition → portrait-4k).
 */
export function resolveDeviceScaleFactor(input: {
  compositionWidth: number;
  compositionHeight: number;
  outputResolution: CanvasResolution | undefined;
  hdrRequested: boolean;
  alphaRequested: boolean;
}): number {
  if (!input.outputResolution) return 1;
  // Single source of truth for the aspect/HDR/scale constraints, shared
  // with the CLI render pre-flight so both raise the identical, actionable
  // message. This is the deep defense-in-depth throw; the pre-flight aborts
  // long before this runs on common compatibility mistakes.
  const compat = checkOutputResolutionCompatibility({
    compositionWidth: input.compositionWidth,
    compositionHeight: input.compositionHeight,
    outputResolution: input.outputResolution,
    alphaRequested: input.alphaRequested,
    hdrRequested: input.hdrRequested,
  });
  if (!compat.ok) throw new Error(compat.message);

  const target = CANVAS_DIMENSIONS[input.outputResolution];
  // The two ratios match, except a smaller preset's long side rounded to an even pixel (854×480): the long side's, so
  // Chrome draws all 854 and the short side's 480.375 rounds to 480.
  return Math.max(target.width / input.compositionWidth, target.height / input.compositionHeight);
}

/**
 * Write compiled HTML and sub-compositions to the work directory.
 *
 * Exported for integration tests. Not part of the stable public API —
 * callers outside this package should use `executeRenderJob` instead.
 */
export function writeCompiledArtifacts(
  compiled: CompiledComposition,
  workDir: string,
  includeSummary: boolean,
): void {
  const compileDir = join(workDir, "compiled");
  mkdirSync(compileDir, { recursive: true });

  writeFileSync(join(compileDir, "index.html"), compiled.html, "utf-8");

  for (const [srcPath, html] of compiled.subCompositions) {
    const outPath = join(compileDir, srcPath);
    if (!isPathInside(outPath, compileDir)) {
      console.warn(
        `[Render] Skipping sub-composition with unsafe path: ${terminalText(shownFile(srcPath))}`,
      );
      continue;
    }
    mkdirSync(dirname(outPath), { recursive: true });
    rmSync(outPath, { force: true });
    writeFileSync(outPath, html, "utf-8");
  }

  // Copy external assets (files outside projectDir) into the compiled directory
  // so the file server can serve them. The safe-path check uses
  // `isPathInside()` rather than a hardcoded separator — on Windows,
  // `compileDir + "/"` never matches because paths use `\\`, which caused
  // every external asset to be wrongly rejected as "unsafe" (see GH #321).
  for (const [relativePath, absolutePath] of compiled.externalAssets) {
    const outPath = resolve(join(compileDir, relativePath));
    if (!isPathInside(outPath, compileDir)) {
      console.warn(
        `[Render] Skipping external asset with unsafe path: ${terminalText(shownFile(relativePath))}`,
      );
      continue;
    }
    mkdirSync(dirname(outPath), { recursive: true });
    placeExternalAsset(absolutePath, outPath, join(workDir, "downloads"));
  }

  if (includeSummary) {
    const summary = {
      width: compiled.width,
      height: compiled.height,
      staticDuration: compiled.staticDuration,
      videos: compiled.videos.map((v) => ({
        id: v.id,
        src: v.src,
        start: v.start,
        end: v.end,
        mediaStart: v.mediaStart,
      })),
      audios: compiled.audios.map((a) => ({
        id: a.id,
        src: a.src,
        start: a.start,
        end: a.end,
        mediaStart: a.mediaStart,
      })),
      subCompositions: Array.from(compiled.subCompositions.keys()),
      renderModeHints: compiled.renderModeHints,
      hasShaderTransitions: compiled.hasShaderTransitions,
    };
    writeFileSync(join(compileDir, "summary.json"), JSON.stringify(summary, null, 2), "utf-8");
  }
}

export interface RenderModeHintResult {
  /** Resolved capture-mode boolean after folding in the hint. */
  forceScreenshot: boolean;
  /** True iff the hint flipped a `false` input to `true` (warn log fired). */
  autoSelected: boolean;
}

/**
 * Fold the composition's `renderModeHints.recommendScreenshot` signal
 * into the caller's already-resolved `forceScreenshot` value. Pure: the
 * caller owns the assignment to its own config. When the hint is the
 * deciding factor (caller passed `false`, hint says recommend), fires
 * the auto-select warn log with the composition's reason codes.
 */
export function applyRenderModeHints(
  alreadyForced: boolean,
  compiled: CompiledComposition,
  log: ProducerLogger = defaultLogger,
): RenderModeHintResult {
  if (alreadyForced || !compiled.renderModeHints.recommendScreenshot) {
    return { forceScreenshot: alreadyForced, autoSelected: false };
  }
  log.warn("Auto-selected screenshot capture mode for render compatibility", {
    reasonCodes: compiled.renderModeHints.reasons.map((reason) => reason.code),
    reasons: compiled.renderModeHints.reasons.map((reason) => reason.message),
  });
  return { forceScreenshot: true, autoSelected: true };
}

/**
 * Mutate the `RenderJob` view of the pipeline's progress and fire the
 * caller's `onProgress` callback. Hoisted here (out of `renderOrchestrator.ts`)
 * so the stage modules can call it without forming a runtime cycle.
 *
 * `completedAt` is stamped on the terminal `"failed"` / `"complete"`
 * transitions so callers that poll the job state can tell when the
 * pipeline finished.
 */
export function updateJobStatus(
  job: RenderJob,
  status: RenderStatus,
  stage: string,
  progress: number,
  onProgress?: ProgressCallback,
  stageProgress?: RenderStageProgress,
): void {
  job.warnings ??= [];
  job.status = status;
  job.currentStage = stage;
  job.stageProgress = stageProgress;
  const boundedProgress = Math.max(0, Math.min(100, Math.round(progress)));
  job.progress = Math.max(job.progress, boundedProgress);
  if (status === "failed" || status === "complete" || status === "cancelled") {
    job.completedAt = new Date();
    job.outcome =
      status === "failed"
        ? "failed"
        : status === "cancelled"
          ? "cancelled"
          : job.warnings.length > 0
            ? "completed_with_warnings"
            : "completed";
  }
  if (onProgress) void onProgress(job, stage);
}

const PROGRESS_REPORT_INTERVAL_MS = 250;
const lastFrameReportAt = new WeakMap<RenderJob, number>();
const lastStartupReportAt = new WeakMap<RenderJob, number>();
const lastReportSent = new WeakMap<RenderJob, string>();

// The job updates on every call; the callback fires on the first call per job, when forced, and at
// most once per interval in between, never twice in a row with the same stage and percent.
function reportThrottled(
  lastReportAt: WeakMap<RenderJob, number>,
  job: RenderJob,
  stage: string,
  progress: number,
  onProgress: ProgressCallback | undefined,
  force: boolean,
  stageProgress: RenderStageProgress,
  status: RenderStatus = "rendering",
): void {
  const now = Date.now();
  const last = lastReportAt.get(job);
  const sent = `${stage}|${progress}`;
  const due =
    lastReportSent.get(job) !== sent &&
    (force || last === undefined || now - last >= PROGRESS_REPORT_INTERVAL_MS);
  if (due) {
    lastReportAt.set(job, now);
    lastReportSent.set(job, sent);
  }
  updateJobStatus(job, status, stage, progress, due ? onProgress : undefined, stageProgress);
}

// Streaming capture spans 25-90%: encoding is fused into capture; assemble takes 90-99.
export function streamingCaptureProgress(done: number, total: number): number {
  if (total <= 0) return 25;
  const frames = Math.min(Math.max(done, 0), total);
  return Math.round(25 + (frames / total) * 65);
}

/** Capture-loop progress: the first frame, the last frame, and at most four reports a second between. */
export function reportFrameProgress(
  job: RenderJob,
  stage: string,
  progress: number,
  onProgress: ProgressCallback | undefined,
  done: number,
  total: number,
): void {
  reportThrottled(lastFrameReportAt, job, stage, progress, onProgress, done === total, {
    code: "capture",
    done,
    total,
  });
}

const lastFilmWalkReportAt = new WeakMap<RenderJob, number>();
const FILM_WALKS = {
  volume: { stage: "Reading volume changes", from: 5, to: 7 },
  videos: { stage: "Finding videos on screen", from: 7, to: 9 },
  boxes: { stage: "Measuring videos", from: 9, to: 10 },
} as const;

/** How far the page has been taken through the film to look for one thing, 5% to 10%. */
export function reportFilmWalkProgress(
  job: RenderJob,
  walk: keyof typeof FILM_WALKS,
  done: number,
  total: number,
  onProgress: ProgressCallback | undefined,
): void {
  if (total <= 0) return;
  const { stage, from, to } = FILM_WALKS[walk];
  reportThrottled(
    lastFilmWalkReportAt,
    job,
    stage,
    from + ((to - from) * done) / total,
    onProgress,
    done === total,
    { code: "compile", done: Math.floor(done), total: Math.ceil(total) },
    "preprocessing",
  );
}

const lastExtractReportAt = new WeakMap<RenderJob, number>();

/** Frames ffmpeg has written for the source videos, 10% to 20%. */
export function reportExtractProgress(
  job: RenderJob,
  done: number,
  total: number,
  onProgress: ProgressCallback | undefined,
): void {
  if (total <= 0) return;
  const frames = Math.min(done, total);
  reportThrottled(
    lastExtractReportAt,
    job,
    "Extracting video frames",
    10 + (10 * frames) / total,
    onProgress,
    frames === total,
    { code: "extract_video", done: frames, total },
    "preprocessing",
  );
}

const lastStageFramesReportAt = new WeakMap<RenderJob, number>();

/** Progress while staging extracted frames into the compiled dir when copying is required. */
export function reportStageFramesProgress(
  job: RenderJob,
  done: number,
  total: number,
  onProgress: ProgressCallback | undefined,
): void {
  if (total <= 0) return;
  const copied = Math.min(done, total);
  reportThrottled(
    lastStageFramesReportAt,
    job,
    `Copying extracted frames ${copied}/${total}`,
    20,
    onProgress,
    copied === total,
    { code: "extract_video" },
    "preprocessing",
  );
}

const lastMoveReportAt = new WeakMap<RenderJob, number>();

export function frameMoveCallbacks(job: RenderJob, onProgress: ProgressCallback | undefined) {
  return {
    onFrameMoveActivity: () => noteCaptureActivity(job),
    onFramesMoved: (done: number, total: number) => reportFramesMoved(job, done, total, onProgress),
  };
}

/** After capture: the workers' frames brought into one folder. */
export function reportFramesMoved(
  job: RenderJob,
  done: number,
  total: number,
  onProgress: ProgressCallback | undefined,
): void {
  reportThrottled(
    lastMoveReportAt,
    job,
    `Collecting frame ${done}/${total}`,
    70,
    onProgress,
    done === total,
    { code: "capture", done: total, total },
  );
}

const lastEncodeReportAt = new WeakMap<RenderJob, number>();

/** Frames ffmpeg has encoded, from where capture left the bar up to 90%; same cadence as capture. */
export function reportEncodeProgress(
  job: RenderJob,
  done: number,
  total: number,
  onProgress: ProgressCallback | undefined,
  from: number,
): void {
  if (total <= 0) return;
  const frames = Math.min(done, total);
  reportThrottled(
    lastEncodeReportAt,
    job,
    `Encoding frame ${frames}/${total}`,
    from + ((90 - from) * frames) / total,
    onProgress,
    frames === total,
    { code: "encode", done: frames, total },
    "encoding",
  );
}

export const AUDIO_STAGE = "Processing audio tracks";
const AUDIO_WAIT_REPORT_MS = 5_000;

/** Once capture waits on the audio mix: a line at most every 5 s in which an FFmpeg of the mix wrote more, so whoever
 * watches the render for silence hears it working, and a mix that writes nothing stays silent. */
export function audioWaitReporter(job: RenderJob, onProgress: ProgressCallback | undefined) {
  let waiting = false;
  let reportedAt = -Infinity;
  return {
    progressed(): void {
      const now = Date.now();
      if (!waiting || now - reportedAt < AUDIO_WAIT_REPORT_MS) return;
      reportedAt = now;
      updateJobStatus(job, job.status, AUDIO_STAGE, job.progress, onProgress, {
        code: "process_audio",
      });
    },
    async wait<T>(audio: Promise<T>): Promise<T> {
      waiting = true;
      try {
        return await audio;
      } finally {
        waiting = false;
      }
    },
  };
}

const lastAssembleReportAt = new WeakMap<RenderJob, number>();

/** Seconds of the final file written, 90% to 99%: only a complete file reaches 100. */
export function reportAssembleProgress(
  job: RenderJob,
  done: number,
  total: number,
  onProgress: ProgressCallback | undefined,
): void {
  if (total <= 0) return;
  const seconds = Math.min(done, total);
  reportThrottled(
    lastAssembleReportAt,
    job,
    "Assembling final video",
    90 + (9 * seconds) / total,
    onProgress,
    seconds >= total,
    { code: "assemble", done: seconds, total },
    "assembling",
  );
}

const workerPhasesByJob = new WeakMap<object, Map<number, ParallelWorkerPhaseDiagnostic>>();

export function forgetWorkerPhases(job: object): void {
  workerPhasesByJob.delete(job);
}

const captureActivityByJob = new WeakMap<object, number>();

/** Counts completed work while the drawn frame count is unchanged, including moves after the last frame. */
export function noteCaptureActivity(job: object): void {
  captureActivityByJob.set(job, (captureActivityByJob.get(job) ?? 0) + 1);
}

export function captureActivity(job: object): number {
  return captureActivityByJob.get(job) ?? 0;
}

export function describeWorkerPhases(job: object): string | undefined {
  const phases = workerPhasesByJob.get(job);
  if (!phases?.size) return undefined;
  const named = [...phases].map(([id, { phase, readStep }]) => {
    const step = readStep?.();
    return `worker ${id} ${phase}${step ? ` (${step})` : ""}`;
  });
  return `Last phase per worker: ${named.join(", ")}.`;
}

function noteWorkerPhase(job: object, phase: ParallelWorkerPhaseDiagnostic) {
  const phases = workerPhasesByJob.get(job) ?? new Map<number, ParallelWorkerPhaseDiagnostic>();
  workerPhasesByJob.set(job, phases);
  phases.set(phase.workerId, phase);
  return phases;
}

/** Keeps each worker's phase for a stall's message; reports browser warm-up until the first frame. */
export function reportWorkerStartup(
  job: RenderJob,
  progress: ParallelProgress,
  onProgress: ProgressCallback | undefined,
): void {
  const phase = progress.latestWorkerPhase;
  if (!phase) return;
  const phases = noteWorkerPhase(job, phase);
  if (progress.capturedFrames > 0) return;
  // ponytail: ids past a smaller retry's worker count are stale, so they are not counted
  const ready = [...phases].filter(
    ([id, { phase: p }]) =>
      id < progress.activeWorkers && (p === "frame_capture" || p === "frame_encode"),
  ).length;
  reportThrottled(
    lastStartupReportAt,
    job,
    `Starting browsers (${ready}/${progress.activeWorkers} ready)`,
    job.progress,
    onProgress,
    false,
    { code: "start_browsers", done: ready, total: progress.activeWorkers },
  );
}

/**
 * Build a `resolver(framePath)` closure that maps an absolute path to
 * a frame inside `compiledDir` into a server-relative URL the producer's
 * file server will serve. Returns `null` for any path that escapes the
 * compiled directory — the resolver is used by the video frame injector
 * to rewrite local frame references into HTTP `<video>` srcs.
 */
export function createCompiledFrameSrcResolver(
  compiledDir: string,
): (framePath: string) => string | null {
  const compiledRoot = resolve(compiledDir);
  return (framePath: string): string | null => {
    const resolvedFramePath = resolve(framePath);
    if (!isPathInside(resolvedFramePath, compiledRoot)) return null;

    const relativePath = relative(compiledRoot, resolvedFramePath);
    if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath)) {
      return null;
    }

    return `/${relativePath
      .split(/[\\/]+/)
      .map((segment) => encodeURIComponent(segment))
      .join("/")}`;
  };
}

type MaterializedExtractedFrames = Pick<
  ExtractedFrames,
  "videoId" | "outputDir" | "framePaths" | "deferredRange"
>;

type MaterializePathModule = {
  resolve: (...segments: string[]) => string;
  join: (...segments: string[]) => string;
  dirname: (path: string) => string;
  basename: (path: string) => string;
  relative: (from: string, to: string) => string;
  isAbsolute: (path: string) => boolean;
};

type StageStat = Pick<Stats, "isSymbolicLink" | "isFile" | "size" | "ino" | "dev">;

type MaterializeFileSystem = {
  existsSync: (path: string) => boolean;
  mkdirSync: (path: string, options: { recursive: true }) => unknown;
  symlinkSync: (target: string, path: string, type?: "dir" | "junction") => unknown;
  cpSync: (
    src: string,
    dest: string,
    options: { recursive: true; dereference?: boolean },
  ) => unknown;
  // Optional: stale-entry recovery, atomic staging, and async per-file hard-link/copy paths;
  // the default fileSystem supplies them all, while narrow test doubles may omit them.
  rmSync?: (path: string, options: { recursive: true; force: true }) => unknown;
  unlinkSync?: (path: string) => unknown;
  readdirSync?: (path: string, options: { withFileTypes: true }) => Dirent[];
  linkSync?: (existingPath: string, newPath: string) => unknown;
  copyFileSync?: (src: string, dest: string) => unknown;
  lstatSync?: (path: string) => StageStat;
  statSync?: (path: string) => StageStat;
  readlinkSync?: (path: string) => string;
  realpathSync?: (path: string) => string;
  renameSync?: (oldPath: string, newPath: string) => unknown;
  writeFileSync?: (path: string, data: string, encoding: BufferEncoding) => unknown;
  mkdir?: (path: string, options: { recursive: true }) => Promise<unknown>;
  rm?: (path: string, options: { recursive: true; force: true }) => Promise<unknown>;
  unlink?: (path: string) => Promise<void>;
  readdir?: (path: string, options: { withFileTypes: true }) => Promise<Dirent[]>;
  link?: (existingPath: string, newPath: string) => Promise<void>;
  copyFile?: (src: string, dest: string) => Promise<void>;
  cp?: (
    src: string,
    dest: string,
    options: { recursive: true; dereference?: boolean },
  ) => Promise<void>;
  lstat?: (path: string) => Promise<StageStat>;
  stat?: (path: string) => Promise<StageStat>;
  readlink?: (path: string) => Promise<string>;
  realpath?: (path: string) => Promise<string>;
  readFile?: (path: string) => Promise<Buffer>;
  rename?: (oldPath: string, newPath: string) => Promise<void>;
  writeFile?: (path: string, data: string, encoding: BufferEncoding) => Promise<void>;
};

type MaterializeExtractedFramesOptions = {
  pathModule?: MaterializePathModule;
  fileSystem?: MaterializeFileSystem;
  /**
   * When `true`, recursively copy frames into `compiledDir` as real files
   * instead of creating a single symlink per video. Required for
   * distributed plan() output where the planDir must be self-contained
   * across machines (symlinks don't survive S3 / GCS round-trips).
   * Default `false` preserves the in-process renderer's symlink behavior.
   */
  materializeSymlinks?: boolean;
  onProgress?: (progress: { done: number; total: number }) => void;
  assertNotAborted?: () => void;
};

const materializePathModule: MaterializePathModule = {
  resolve,
  join,
  dirname,
  basename,
  relative,
  isAbsolute,
};

const materializeFileSystem: MaterializeFileSystem = {
  existsSync,
  mkdirSync,
  symlinkSync,
  cpSync,
  rmSync,
  unlinkSync,
  readdirSync,
  linkSync,
  copyFileSync,
  lstatSync,
  statSync,
  readlinkSync,
  realpathSync,
  renameSync,
  writeFileSync,
  mkdir: fsp.mkdir,
  rm: fsp.rm,
  unlink: fsp.unlink,
  readdir: fsp.readdir,
  link: fsp.link,
  copyFile: fsp.copyFile,
  cp: fsp.cp,
  lstat: fsp.lstat,
  stat: fsp.stat,
  readlink: fsp.readlink,
  realpath: fsp.realpath,
  rename: fsp.rename,
  writeFile: fsp.writeFile,
};

/**
 * Periodic peak-RSS / peak-heapUsed sampler. The benchmark harness reads
 * the peaks to detect memory regressions (e.g. unbounded image-cache
 * growth) that wall-clock metrics miss.
 *
 * Sampled every 250ms; the interval is `unref`'d so the sampler never
 * holds the event loop open on its own. Callers MUST invoke `stop()`
 * in a `finally` block — `stop()` takes one final reading before
 * clearing the interval so the peak values are accurate up to the
 * moment the render returns.
 */
export interface MemorySampler {
  /** Take an immediate sample then read the peak RSS in bytes. */
  peakRssBytes: () => number;
  /** Take an immediate sample then read the peak heap-used in bytes. */
  peakHeapUsedBytes: () => number;
  /** Stop the interval after one final sample. Idempotent. */
  stop: () => void;
}

export function createMemorySampler(intervalMs: number = 250): MemorySampler {
  let peakRss = 0;
  let peakHeap = 0;
  const sample = (): void => {
    try {
      const m = process.memoryUsage();
      if (m.rss > peakRss) peakRss = m.rss;
      if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
    } catch {
      // Defensive: process.memoryUsage() shouldn't throw, but if it ever
      // does we don't want to take down the render for a benchmark accessory.
    }
  };
  sample();
  const interval: NodeJS.Timeout = setInterval(sample, intervalMs);
  interval.unref();
  let stopped = false;
  return {
    // Resampling at read time means callers see the value at the
    // moment of inspection, not the last 250ms tick — important for
    // the success-path perf summary which captures peaks just before
    // returning.
    peakRssBytes: () => {
      sample();
      return peakRss;
    },
    peakHeapUsedBytes: () => {
      sample();
      return peakHeap;
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      sample();
      clearInterval(interval);
    },
  };
}

/**
 * Symlink (or copy) each extracted-frames directory into a stable path
 * under `compiledDir/__hyperframes_video_frames/<videoId>/`, and rewrite
 * the per-frame paths so the file server can serve them.
 *
 * Exported for integration tests; not part of the stable public API —
 * external callers should use `executeRenderJob` instead.
 */
// Stage one video's extracted-frame dir into the compiled dir. Default is a
// directory link (cheap; the in-process renderer); `materializeSymlinks` copies
// instead (distributed plan() needs a self-contained dir). On Windows, try a
// junction if symlink privileges are unavailable before falling back to a copy.
// One-time guard for the symlink→copy fallback notice below.
const STAGED_FRAMES_COMPLETE_SENTINEL = ".hf-complete";
const RENAME_HOLD_BACKOFF_MS = [10, 20, 40, 80, 160, 320, 640];
let warnedSymlinkFallback = false;

const copyCannotFix = (error: unknown): boolean =>
  ["ENOSPC", "EDQUOT", "EEXIST", "ENOENT"].includes(
    (error as NodeJS.ErrnoException | undefined)?.code ?? "",
  );

const isTargetCollision = (error: unknown): boolean =>
  ["EEXIST", "ENOTEMPTY", "EPERM"].includes(
    (error as NodeJS.ErrnoException | undefined)?.code ?? "",
  );

const isMissingPathError = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException | undefined)?.code ?? "");

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function waitAbortable(ms: number, assertNotAborted?: () => void): Promise<void> {
  assertNotAborted?.();
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
  assertNotAborted?.();
}

async function ensureDir(fileSystem: MaterializeFileSystem, dir: string): Promise<void> {
  if (fileSystem.mkdir) await fileSystem.mkdir(dir, { recursive: true });
  else fileSystem.mkdirSync(dir, { recursive: true });
}

async function removePathBestEffort(
  fileSystem: MaterializeFileSystem,
  target: string,
): Promise<void> {
  try {
    if (fileSystem.rm) await fileSystem.rm(target, { recursive: true, force: true });
    else fileSystem.rmSync?.(target, { recursive: true, force: true });
  } catch {
    // Cleanup must not mask the original staging or abort error.
  }
}

async function readDirEntries(
  fileSystem: MaterializeFileSystem,
  dir: string,
): Promise<Dirent[] | null> {
  if (fileSystem.readdir) return fileSystem.readdir(dir, { withFileTypes: true });
  if (fileSystem.readdirSync) {
    const entries = fileSystem.readdirSync(dir, { withFileTypes: true });
    await yieldToEventLoop();
    return entries;
  }
  return null;
}

// Returns undefined when a narrow mock omits lstat, null on ENOENT/ENOTDIR, and rethrows real errors.
async function lstatExplicit(
  fileSystem: MaterializeFileSystem,
  target: string,
): Promise<StageStat | null | undefined> {
  if (!fileSystem.lstat && !fileSystem.lstatSync) return undefined;
  try {
    if (fileSystem.lstat) return await fileSystem.lstat(target);
    const result = fileSystem.lstatSync!(target);
    await yieldToEventLoop();
    return result;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

async function statFileOrNull(
  fileSystem: MaterializeFileSystem,
  target: string,
): Promise<StageStat | null> {
  try {
    if (fileSystem.stat) return await fileSystem.stat(target);
    if (fileSystem.statSync) return fileSystem.statSync(target);
    const lstat = await lstatExplicit(fileSystem, target);
    return lstat ?? null;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

async function resolveRealPathOrFallback(
  fileSystem: MaterializeFileSystem,
  target: string,
): Promise<string | null> {
  try {
    if (fileSystem.realpath) return await fileSystem.realpath(target);
    if (fileSystem.realpathSync) return fileSystem.realpathSync(target);
    return target;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

async function readlinkMatchesSource(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  linkPath: string,
  src: string,
): Promise<boolean> {
  try {
    const raw = fileSystem.readlink
      ? await fileSystem.readlink(linkPath)
      : fileSystem.readlinkSync!(linkPath);
    return pathModule.resolve(pathModule.dirname(linkPath), raw) === src;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

async function symlinkPointsToSource(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  linkPath: string,
  src: string,
): Promise<boolean> {
  if (fileSystem.realpath || fileSystem.realpathSync) {
    const [linkReal, srcReal] = await Promise.all([
      resolveRealPathOrFallback(fileSystem, linkPath),
      resolveRealPathOrFallback(fileSystem, src),
    ]);
    return linkReal !== null && linkReal === srcReal;
  }
  if (fileSystem.readlink || fileSystem.readlinkSync) {
    return (
      (await readlinkMatchesSource(fileSystem, pathModule, linkPath, src)) &&
      fileSystem.existsSync(linkPath)
    );
  }
  return fileSystem.existsSync(linkPath);
}

async function allExpectedFramesExist(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  dir: string,
  ext: MaterializedExtractedFrames,
  assertNotAborted?: () => void,
): Promise<boolean> {
  for (const framePath of ext.framePaths.values()) {
    assertNotAborted?.();
    const candidate = pathModule.join(dir, pathModule.basename(framePath));
    const stat = await statFileOrNull(fileSystem, candidate);
    assertNotAborted?.();
    if (!stat?.isFile()) return false;
  }
  return true;
}

type StageTarget = {
  linkPath: string;
  src: string;
  ext: MaterializedExtractedFrames;
  materializeSymlinks: boolean;
};

// `~s<12hex>` cannot collide with `mediaIdPathSegment`'s `~<12hex>` suffix (`s` is non-hex).
function freshCollisionDest(pathModule: MaterializePathModule, linkPath: string): string {
  const suffix = `~s${randomBytes(6).toString("hex")}`;
  return pathModule.join(pathModule.dirname(linkPath), `${pathModule.basename(linkPath)}${suffix}`);
}

function existingDestError(linkPath: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`Compiled frame destination already exists: ${linkPath}`), {
    code: "EEXIST",
  });
}

const PROTECTED_UNLINK_CODES = new Set(["EISDIR", "EPERM", "EACCES"]);

const isProtectedUnlinkError = (error: unknown): boolean =>
  PROTECTED_UNLINK_CODES.has((error as NodeJS.ErrnoException | undefined)?.code ?? "");

async function unlinkEntryIfNotDir(
  fileSystem: MaterializeFileSystem,
  target: string,
): Promise<boolean> {
  try {
    if (fileSystem.unlink) await fileSystem.unlink(target);
    else if (fileSystem.unlinkSync) fileSystem.unlinkSync(target);
    else return false;
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return true;
    if (isProtectedUnlinkError(error)) return false;
    throw error;
  }
}

function removeNarrowMockDanglingLink(fileSystem: MaterializeFileSystem, target: string): boolean {
  if (fileSystem.existsSync(target) || fileSystem.unlink || fileSystem.unlinkSync) return false;
  fileSystem.rmSync?.(target, { recursive: true, force: true });
  return true;
}

// Removes only a dangling symlink via kernel-safe `unlink` (which OS kernels reject on any real
// directory). Never calls recursive `rm` on `dest`, except for narrow unit-test mocks without `lstat`/`unlink`.
async function unlinkDanglingSymlinkOnly(
  fileSystem: MaterializeFileSystem,
  target: string,
  assertNotAborted?: () => void,
): Promise<boolean> {
  assertNotAborted?.();
  const stat = await lstatExplicit(fileSystem, target);
  assertNotAborted?.();
  if (stat === undefined) return removeNarrowMockDanglingLink(fileSystem, target);
  if (stat === null) return true;
  if (!stat.isSymbolicLink() || fileSystem.existsSync(target)) return false;
  const removed = await unlinkEntryIfNotDir(fileSystem, target);
  assertNotAborted?.();
  return removed;
}

type SourceEntry = { fromPath: string; relPath: string; isFile: boolean };
type CollectedTree = { dirs: string[]; files: SourceEntry[] };

function recordSourceEntry(
  entry: Dirent,
  current: { dir: string; relPrefix: string; depth: number },
  pathModule: MaterializePathModule,
  dirs: string[],
  files: SourceEntry[],
  queue: Array<{ dir: string; relPrefix: string; depth: number }>,
): void {
  if (current.depth === 0 && entry.name === STAGED_FRAMES_COMPLETE_SENTINEL) return;
  const fromPath = pathModule.join(current.dir, entry.name);
  const relPath = current.relPrefix ? pathModule.join(current.relPrefix, entry.name) : entry.name;
  if (entry.isDirectory()) {
    dirs.push(relPath);
    queue.push({ dir: fromPath, relPrefix: relPath, depth: current.depth + 1 });
  } else {
    files.push({ fromPath, relPath, isFile: entry.isFile() });
  }
}

async function collectSourceTree(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  srcRoot: string,
  assertNotAborted?: () => void,
): Promise<CollectedTree | null> {
  const dirs: string[] = [];
  const files: SourceEntry[] = [];
  const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [
    { dir: srcRoot, relPrefix: "", depth: 0 },
  ];
  for (const current of queue) {
    assertNotAborted?.();
    const entries = await readDirEntries(fileSystem, current.dir);
    assertNotAborted?.();
    if (!entries) return null;
    for (const entry of entries) {
      assertNotAborted?.();
      recordSourceEntry(entry, current, pathModule, dirs, files, queue);
    }
  }
  return { dirs, files };
}

// Stage outside `__hyperframes_video_frames/` (and outside `compiledDir`) so no valid video id or
// concurrent attempt can collide with or sweep a live staging directory.
function stageDirFor(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  compiledDir: string,
  dest: string,
): string {
  if (!fileSystem.rename && !fileSystem.renameSync) return dest;
  const parent = pathModule.dirname(compiledDir);
  const root = parent !== compiledDir ? parent : compiledDir;
  return pathModule.join(root, `.hf-frame-stage-${randomBytes(8).toString("hex")}`);
}

async function renameWithAbortableRetry(
  fileSystem: MaterializeFileSystem,
  from: string,
  to: string,
  assertNotAborted?: () => void,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    assertNotAborted?.();
    try {
      if (fileSystem.rename) await fileSystem.rename(from, to);
      else fileSystem.renameSync?.(from, to);
      return;
    } catch (error) {
      if (!isWindowsHold(error) || attempt >= RENAME_HOLD_BACKOFF_MS.length) throw error;
      await waitAbortable(RENAME_HOLD_BACKOFF_MS[attempt]!, assertNotAborted);
    }
  }
}

async function verifyExpectedFilesAsync(
  fileSystem: MaterializeFileSystem,
  expectedPaths: string[],
  assertNotAborted?: () => void,
): Promise<void> {
  for (const targetPath of expectedPaths) {
    assertNotAborted?.();
    const stat = await lstatExplicit(fileSystem, targetPath);
    assertNotAborted?.();
    const present =
      stat === undefined
        ? fileSystem.existsSync(targetPath)
        : Boolean(stat && stat.isFile() && !stat.isSymbolicLink());
    if (!present)
      throw new Error(`Staged frame missing or non-regular before publish: ${targetPath}`);
  }
}

async function publishStageOnCollision(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  stageDir: string,
  target: StageTarget,
  assertNotAborted?: () => void,
): Promise<string> {
  if (await unlinkDanglingSymlinkOnly(fileSystem, target.linkPath, assertNotAborted)) {
    try {
      await renameWithAbortableRetry(fileSystem, stageDir, target.linkPath, assertNotAborted);
      return target.linkPath;
    } catch (retryErr) {
      if (!isTargetCollision(retryErr)) throw retryErr;
    }
  }
  if (target.materializeSymlinks) throw existingDestError(target.linkPath);
  const uniqueDest = freshCollisionDest(pathModule, target.linkPath);
  await renameWithAbortableRetry(fileSystem, stageDir, uniqueDest, assertNotAborted);
  return uniqueDest;
}

async function verifyAndPublishStagedDir(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  stageDir: string,
  target: StageTarget,
  expectedPaths: string[],
  assertNotAborted?: () => void,
): Promise<string> {
  await verifyExpectedFilesAsync(fileSystem, expectedPaths, assertNotAborted);
  assertNotAborted?.();
  const sentinelPath = pathModule.join(stageDir, STAGED_FRAMES_COMPLETE_SENTINEL);
  if (fileSystem.writeFile) await fileSystem.writeFile(sentinelPath, "", "utf-8");
  else fileSystem.writeFileSync?.(sentinelPath, "", "utf-8");
  // Recheck right after the marker write so an abort during that write never publishes `dest`.
  assertNotAborted?.();
  if (stageDir === target.linkPath) return target.linkPath;
  try {
    await renameWithAbortableRetry(fileSystem, stageDir, target.linkPath, assertNotAborted);
    return target.linkPath;
  } catch (err) {
    if (!isTargetCollision(err)) throw err;
    return publishStageOnCollision(fileSystem, pathModule, stageDir, target, assertNotAborted);
  }
}

// Junctions avoid Windows symlink privileges. POSIX keeps its copy fallback.
function tryWindowsFrameJunction(
  fileSystem: MaterializeFileSystem,
  src: string,
  dest: string,
): boolean {
  if (process.platform !== "win32") return false;
  try {
    fileSystem.symlinkSync(src, dest, "junction");
    return true;
  } catch (error) {
    if (copyCannotFix(error)) throw error;
    return false;
  }
}

async function linkOneFile(
  fileSystem: MaterializeFileSystem,
  fromPath: string,
  toPath: string,
): Promise<void> {
  if (fileSystem.link) await fileSystem.link(fromPath, toPath);
  else fileSystem.linkSync?.(fromPath, toPath);
  await yieldToEventLoop();
}

async function copyOneEntry(
  fileSystem: MaterializeFileSystem,
  entry: SourceEntry,
  toPath: string,
): Promise<void> {
  if (entry.isFile) {
    if (fileSystem.copyFile) await fileSystem.copyFile(entry.fromPath, toPath);
    else fileSystem.copyFileSync?.(entry.fromPath, toPath);
  } else if (fileSystem.cp) {
    await fileSystem.cp(entry.fromPath, toPath, { recursive: true, dereference: true });
  } else {
    fileSystem.cpSync(entry.fromPath, toPath, { recursive: true, dereference: true });
  }
}

function collectExpectedStagePaths(
  writtenPaths: string[],
  ext: MaterializedExtractedFrames | undefined,
  stageDir: string,
  pathModule: MaterializePathModule,
): string[] {
  const expected = new Set(writtenPaths);
  if (ext) {
    for (const framePath of ext.framePaths.values()) {
      expected.add(pathModule.join(stageDir, pathModule.basename(framePath)));
    }
  }
  return [...expected];
}

async function createStageDirs(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  stageDir: string,
  relDirs: string[],
  assertNotAborted?: () => void,
): Promise<void> {
  assertNotAborted?.();
  await ensureDir(fileSystem, stageDir);
  assertNotAborted?.();
  for (const relDir of relDirs) {
    await ensureDir(fileSystem, pathModule.join(stageDir, relDir));
    assertNotAborted?.();
  }
}

async function hardLinkTreeIntoStage(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  stageDir: string,
  tree: CollectedTree,
  assertNotAborted?: () => void,
): Promise<string[]> {
  await createStageDirs(fileSystem, pathModule, stageDir, tree.dirs, assertNotAborted);
  const writtenPaths: string[] = [];
  for (const entry of tree.files) {
    assertNotAborted?.();
    const toPath = pathModule.join(stageDir, entry.relPath);
    await linkOneFile(fileSystem, entry.fromPath, toPath);
    assertNotAborted?.();
    writtenPaths.push(toPath);
  }
  return writtenPaths;
}

// Hard-links each regular file under `src` into an attempt-owned staging dir (never linking a dir),
// then writes `.hf-complete` and publishes atomically once every file verifies.
async function tryHardLinkFrameFiles(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  compiledDir: string,
  target: StageTarget,
  assertNotAborted?: () => void,
): Promise<string | null> {
  if (!fileSystem.link && !fileSystem.linkSync) return null;
  const tree = await collectSourceTree(fileSystem, pathModule, target.src, assertNotAborted);
  if (!tree || tree.files.some((entry) => !entry.isFile)) return null;
  const stageDir = stageDirFor(fileSystem, pathModule, compiledDir, target.linkPath);
  try {
    const writtenPaths = await hardLinkTreeIntoStage(
      fileSystem,
      pathModule,
      stageDir,
      tree,
      assertNotAborted,
    );
    return await verifyAndPublishStagedDir(
      fileSystem,
      pathModule,
      stageDir,
      target,
      collectExpectedStagePaths(writtenPaths, target.ext, stageDir, pathModule),
      assertNotAborted,
    );
  } catch (error) {
    await removePathBestEffort(fileSystem, stageDir);
    assertNotAborted?.();
    if (copyCannotFix(error)) throw error;
    return null;
  }
}

async function tryLinkFrameDirOnce(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  compiledDir: string,
  target: StageTarget,
  assertNotAborted?: () => void,
): Promise<{ publishedDir?: string; rejectedCode?: string }> {
  assertNotAborted?.();
  try {
    fileSystem.symlinkSync(target.src, target.linkPath, "dir");
    return { publishedDir: target.linkPath };
  } catch (err) {
    if (copyCannotFix(err)) throw err;
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    assertNotAborted?.();
    if (tryWindowsFrameJunction(fileSystem, target.src, target.linkPath)) {
      return { publishedDir: target.linkPath };
    }
    const publishedDir = await tryHardLinkFrameFiles(
      fileSystem,
      pathModule,
      compiledDir,
      target,
      assertNotAborted,
    );
    if (publishedDir) return { publishedDir };
    return { rejectedCode: code };
  }
}

async function tryLinkFrameDir(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  compiledDir: string,
  target: StageTarget,
  assertNotAborted?: () => void,
): Promise<{ publishedDir?: string; rejectedCode?: string }> {
  try {
    return await tryLinkFrameDirOnce(fileSystem, pathModule, compiledDir, target, assertNotAborted);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw err;
    if (await unlinkDanglingSymlinkOnly(fileSystem, target.linkPath, assertNotAborted)) {
      try {
        return await tryLinkFrameDirOnce(
          fileSystem,
          pathModule,
          compiledDir,
          target,
          assertNotAborted,
        );
      } catch (retryErr) {
        if ((retryErr as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw retryErr;
      }
    }
    const uniqueTarget: StageTarget = {
      ...target,
      linkPath: freshCollisionDest(pathModule, target.linkPath),
    };
    return tryLinkFrameDirOnce(fileSystem, pathModule, compiledDir, uniqueTarget, assertNotAborted);
  }
}

async function copyWholeDirWithRecovery(
  fileSystem: MaterializeFileSystem,
  src: string,
  dest: string,
  assertNotAborted?: () => void,
): Promise<void> {
  const copyOnce = async (): Promise<void> => {
    assertNotAborted?.();
    if (fileSystem.cp) await fileSystem.cp(src, dest, { recursive: true, dereference: true });
    else fileSystem.cpSync(src, dest, { recursive: true, dereference: true });
    assertNotAborted?.();
  };
  try {
    await copyOnce();
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw err;
    if (!(await unlinkDanglingSymlinkOnly(fileSystem, dest, assertNotAborted))) throw err;
    await copyOnce();
  }
}

function remapExtractedFrames(
  ext: MaterializedExtractedFrames,
  linkPath: string,
  pathModule: MaterializePathModule,
): void {
  const remapped = new Map<number, string>();
  for (const [idx, framePath] of ext.framePaths) {
    remapped.set(idx, pathModule.join(linkPath, pathModule.basename(framePath)));
  }
  ext.framePaths = remapped;
  ext.outputDir = linkPath;
}

type PendingCopy = {
  target: StageTarget;
  tree: CollectedTree | null;
};

async function copyTreeIntoStage(
  item: PendingCopy,
  stageDir: string,
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  state: { copiedFiles: number; totalFiles: number },
  options: MaterializeExtractedFramesOptions,
): Promise<string[]> {
  const tree = item.tree!;
  await createStageDirs(fileSystem, pathModule, stageDir, tree.dirs, options.assertNotAborted);
  const writtenPaths: string[] = [];
  for (const entry of tree.files) {
    options.assertNotAborted?.();
    const toPath = pathModule.join(stageDir, entry.relPath);
    await copyOneEntry(fileSystem, entry, toPath);
    options.assertNotAborted?.();
    writtenPaths.push(toPath);
    state.copiedFiles += 1;
    if (state.copiedFiles < state.totalFiles) {
      options.onProgress?.({ done: state.copiedFiles, total: state.totalFiles });
    }
    await yieldToEventLoop();
    options.assertNotAborted?.();
  }
  return writtenPaths;
}

async function copyOnePlannedVideo(
  item: PendingCopy,
  compiledDir: string,
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  state: { copiedFiles: number; totalFiles: number },
  options: MaterializeExtractedFramesOptions,
): Promise<void> {
  options.assertNotAborted?.();
  if (!item.tree) {
    await copyWholeDirWithRecovery(
      fileSystem,
      item.target.src,
      item.target.linkPath,
      options.assertNotAborted,
    );
    state.copiedFiles += item.target.ext.framePaths.size;
    options.assertNotAborted?.();
    remapExtractedFrames(item.target.ext, item.target.linkPath, pathModule);
    return;
  }
  const stageDir = stageDirFor(fileSystem, pathModule, compiledDir, item.target.linkPath);
  try {
    const writtenPaths = await copyTreeIntoStage(
      item,
      stageDir,
      fileSystem,
      pathModule,
      state,
      options,
    );
    const publishedDir = await verifyAndPublishStagedDir(
      fileSystem,
      pathModule,
      stageDir,
      item.target,
      collectExpectedStagePaths(writtenPaths, item.target.ext, stageDir, pathModule),
      options.assertNotAborted,
    );
    options.assertNotAborted?.();
    remapExtractedFrames(item.target.ext, publishedDir, pathModule);
  } catch (err) {
    await removePathBestEffort(fileSystem, stageDir);
    throw err;
  }
}

async function runPendingFrameCopies(
  pending: PendingCopy[],
  compiledDir: string,
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  options: MaterializeExtractedFramesOptions,
): Promise<void> {
  const state = {
    copiedFiles: 0,
    totalFiles: pending.reduce(
      (sum, item) => sum + (item.tree ? item.tree.files.length : item.target.ext.framePaths.size),
      0,
    ),
  };
  for (const item of pending) {
    await copyOnePlannedVideo(item, compiledDir, fileSystem, pathModule, state, options);
  }
  options.assertNotAborted?.();
  if (state.totalFiles > 0) {
    options.onProgress?.({ done: state.copiedFiles, total: state.totalFiles });
  }
}

type StagePendingTarget = {
  target: StageTarget;
  rejectedCode?: string;
};

type ExistingDestAction = { kind: "reuse"; dest: string } | { kind: "stage"; dest: string };

async function canReuseSymlinkDest(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  target: StageTarget,
  assertNotAborted?: () => void,
): Promise<boolean> {
  if (target.materializeSymlinks) return false;
  const points = await symlinkPointsToSource(fileSystem, pathModule, target.linkPath, target.src);
  if (!points) return false;
  return allExpectedFramesExist(
    fileSystem,
    pathModule,
    target.linkPath,
    target.ext,
    assertNotAborted,
  );
}

async function resolveExistingSymlink(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  target: StageTarget,
  assertNotAborted?: () => void,
): Promise<ExistingDestAction | null> {
  if (await canReuseSymlinkDest(fileSystem, pathModule, target, assertNotAborted)) {
    assertNotAborted?.();
    return { kind: "reuse", dest: target.linkPath };
  }
  if (await unlinkDanglingSymlinkOnly(fileSystem, target.linkPath, assertNotAborted)) {
    return { kind: "stage", dest: target.linkPath };
  }
  return null;
}

async function resolveExistingDest(
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  target: StageTarget,
  assertNotAborted?: () => void,
): Promise<ExistingDestAction> {
  const destStat = await lstatExplicit(fileSystem, target.linkPath);
  assertNotAborted?.();
  if (destStat === undefined) {
    const kind = fileSystem.existsSync(target.linkPath) ? "reuse" : "stage";
    return { kind, dest: target.linkPath };
  }
  if (destStat === null) return { kind: "stage", dest: target.linkPath };
  if (destStat.isSymbolicLink()) {
    const symlinkAction = await resolveExistingSymlink(
      fileSystem,
      pathModule,
      target,
      assertNotAborted,
    );
    if (symlinkAction) return symlinkAction;
  }
  if (target.materializeSymlinks) throw existingDestError(target.linkPath);
  return { kind: "stage", dest: freshCollisionDest(pathModule, target.linkPath) };
}

async function stageLinkOrQueueCopy(
  compiledDir: string,
  target: StageTarget,
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  assertNotAborted?: () => void,
): Promise<StagePendingTarget | null> {
  await ensureDir(fileSystem, pathModule.dirname(target.linkPath));
  assertNotAborted?.();
  if (target.materializeSymlinks) return { target };
  const result = await tryLinkFrameDir(
    fileSystem,
    pathModule,
    compiledDir,
    target,
    assertNotAborted,
  );
  assertNotAborted?.();
  if (result.publishedDir) {
    remapExtractedFrames(target.ext, result.publishedDir, pathModule);
    return null;
  }
  return { target, rejectedCode: result.rejectedCode };
}

async function stageOrQueueExtractedDir(
  ext: MaterializedExtractedFrames,
  compiledDir: string,
  compiledFrameRoot: string,
  fileSystem: MaterializeFileSystem,
  pathModule: MaterializePathModule,
  materializeSymlinks: boolean,
  assertNotAborted?: () => void,
): Promise<StagePendingTarget | null> {
  assertNotAborted?.();
  const resolvedOut = pathModule.resolve(ext.outputDir);
  const linkPath = pathModule.join(compiledFrameRoot, mediaIdPathSegment(ext.videoId));
  if (resolvedOut === linkPath) return null;
  if (ext.deferredRange) {
    // Its frames are extracted later into this folder, with its own shown size.
    await ensureDir(fileSystem, linkPath);
    assertNotAborted?.();
    ext.outputDir = linkPath;
    return null;
  }
  const initialTarget: StageTarget = { linkPath, src: resolvedOut, ext, materializeSymlinks };
  const action = await resolveExistingDest(fileSystem, pathModule, initialTarget, assertNotAborted);
  if (action.kind === "reuse") {
    assertNotAborted?.();
    remapExtractedFrames(ext, action.dest, pathModule);
    return null;
  }
  const target: StageTarget = { ...initialTarget, linkPath: action.dest };
  return stageLinkOrQueueCopy(compiledDir, target, fileSystem, pathModule, assertNotAborted);
}

export async function materializeExtractedFramesForCompiledDir(
  extracted: MaterializedExtractedFrames[],
  compiledDir: string,
  options: MaterializeExtractedFramesOptions = {},
): Promise<void> {
  options.assertNotAborted?.();
  const pathModule = options.pathModule ?? materializePathModule;
  const fileSystem = options.fileSystem ?? materializeFileSystem;
  const resolvedCompiledDir = pathModule.resolve(compiledDir);
  const compiledFrameRoot = pathModule.join(resolvedCompiledDir, "__hyperframes_video_frames");
  const materializeSymlinks = options.materializeSymlinks === true;
  const pendingCopies: StagePendingTarget[] = [];

  for (const ext of extracted) {
    const queued = await stageOrQueueExtractedDir(
      ext,
      resolvedCompiledDir,
      compiledFrameRoot,
      fileSystem,
      pathModule,
      materializeSymlinks,
      options.assertNotAborted,
    );
    if (queued) pendingCopies.push(queued);
  }

  options.assertNotAborted?.();
  if (pendingCopies.length === 0) return;

  if (!materializeSymlinks && !warnedSymlinkFallback) {
    warnedSymlinkFallback = true;
    const firstRejectedCode = pendingCopies.find((item) => item.rejectedCode)?.rejectedCode;
    defaultLogger.info(
      `[Render] Linking extracted frames was rejected (${firstRejectedCode}); copying them into the compiled dir instead.`,
    );
  }

  const canCopyPerFile = Boolean(fileSystem.copyFile || fileSystem.copyFileSync);
  const planned: PendingCopy[] = [];
  for (const item of pendingCopies) {
    const tree = canCopyPerFile
      ? await collectSourceTree(fileSystem, pathModule, item.target.src, options.assertNotAborted)
      : null;
    planned.push({ target: item.target, tree });
  }
  await runPendingFrameCopies(planned, resolvedCompiledDir, fileSystem, pathModule, options);
  options.assertNotAborted?.();
}
