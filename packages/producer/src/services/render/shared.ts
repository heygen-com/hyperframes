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

import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  CANVAS_DIMENSIONS,
  checkOutputResolutionCompatibility,
  type CanvasResolution,
  terminalText,
} from "@hyperframes/core";
import {
  mediaIdPathSegment,
  type AudioElement,
  type ExtractedFrames,
  type ImageElement,
  type ParallelProgress,
  type ParallelWorkerPhaseDiagnostic,
  type VideoElement,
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
      console.warn(`[Render] Skipping sub-composition with unsafe path: ${terminalText(srcPath)}`);
      continue;
    }
    mkdirSync(dirname(outPath), { recursive: true });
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
        `[Render] Skipping external asset with unsafe path: ${terminalText(relativePath)}`,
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

/** Counts capture work between frames (still checks, a chunk's video frames); the stall watcher reads it. */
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

/** Browser warm-up before the first frame, from the parallel workers' phase events. */
export function reportWorkerStartup(
  job: RenderJob,
  progress: ParallelProgress,
  onProgress: ProgressCallback | undefined,
): void {
  const phase = progress.latestWorkerPhase;
  if (!phase) return;
  const phases = workerPhasesByJob.get(job) ?? new Map<number, ParallelWorkerPhaseDiagnostic>();
  workerPhasesByJob.set(job, phases);
  phases.set(phase.workerId, phase);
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

type MaterializeFileSystem = {
  existsSync: (path: string) => boolean;
  mkdirSync: (path: string, options: { recursive: true }) => unknown;
  symlinkSync: (target: string, path: string, type?: "dir" | "junction") => unknown;
  cpSync: (src: string, dest: string, options: { recursive: true }) => unknown;
  // Optional: only the stale-entry (EEXIST) recovery and per-file hard-link/copy paths call these;
  // the default fileSystem always supplies them, and narrow test doubles may omit them.
  rmSync?: (path: string, options: { recursive: true; force: true }) => unknown;
  readdirSync?: (path: string, options: { withFileTypes: true }) => Dirent[];
  linkSync?: (existingPath: string, newPath: string) => unknown;
  copyFileSync?: (src: string, dest: string) => unknown;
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
  readdirSync,
  linkSync,
  copyFileSync,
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
let warnedSymlinkFallback = false;

const copyCannotFix = (error: unknown): boolean =>
  ["ENOSPC", "EDQUOT", "EEXIST", "ENOENT"].includes(
    (error as NodeJS.ErrnoException | undefined)?.code ?? "",
  );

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

type StageStep = {
  pathModule: MaterializePathModule;
  onCopiedFile?: () => void;
  assertNotAborted?: () => void;
};

// Walks `fromDir` into `toDir`, running `onEntry` per non-directory entry (never linking a directory).
function walkFrameTree(
  fileSystem: MaterializeFileSystem,
  readDir: NonNullable<MaterializeFileSystem["readdirSync"]>,
  fromDir: string,
  toDir: string,
  step: StageStep,
  onEntry: (entry: Dirent, fromPath: string, toPath: string) => boolean,
): boolean {
  fileSystem.mkdirSync(toDir, { recursive: true });
  for (const entry of readDir(fromDir, { withFileTypes: true })) {
    step.assertNotAborted?.();
    const fromPath = step.pathModule.join(fromDir, entry.name);
    const toPath = step.pathModule.join(toDir, entry.name);
    if (entry.isDirectory()) {
      if (!walkFrameTree(fileSystem, readDir, fromPath, toPath, step, onEntry)) return false;
    } else if (!onEntry(entry, fromPath, toPath)) {
      return false;
    }
  }
  return true;
}

// Hard-links each regular file under `src` into `dest` (never links a directory),
// avoiding byte copies on NTFS when both dir symlinks and junctions are rejected.
function tryHardLinkFrameFiles(
  fileSystem: MaterializeFileSystem,
  src: string,
  dest: string,
  step: StageStep,
): boolean {
  const { readdirSync: readDir, linkSync: linkFile } = fileSystem;
  if (!readDir || !linkFile) return false;
  try {
    const ok = walkFrameTree(fileSystem, readDir, src, dest, step, (entry, fromPath, toPath) => {
      if (!entry.isFile()) return false;
      linkFile(fromPath, toPath);
      return true;
    });
    if (ok) return true;
  } catch (error) {
    fileSystem.rmSync?.(dest, { recursive: true, force: true });
    step.assertNotAborted?.();
    if (copyCannotFix(error)) throw error;
    return false;
  }
  fileSystem.rmSync?.(dest, { recursive: true, force: true });
  return false;
}

// Copies files one by one when progress or abort hooks are wired so multi-video fallbacks never go silent.
function copyFrameDir(
  fileSystem: MaterializeFileSystem,
  src: string,
  dest: string,
  step: StageStep,
): void {
  const { readdirSync: readDir, copyFileSync: copyFile } = fileSystem;
  if (!readDir || !copyFile || (!step.onCopiedFile && !step.assertNotAborted)) {
    fileSystem.cpSync(src, dest, { recursive: true });
    return;
  }
  walkFrameTree(fileSystem, readDir, src, dest, step, (entry, fromPath, toPath) => {
    if (entry.isFile()) copyFile(fromPath, toPath);
    else fileSystem.cpSync(fromPath, toPath, { recursive: true });
    step.onCopiedFile?.();
    return true;
  });
}

// Create the symlink; a drive that refuses it gets a Windows junction, then per-file hard links, then a copy.
// A full disk, a missing source or an entry already at dest propagate: copying would not fix them.
function linkOrCopyFrameDir(
  fileSystem: MaterializeFileSystem,
  src: string,
  dest: string,
  step: StageStep,
): void {
  try {
    fileSystem.symlinkSync(src, dest, "dir");
  } catch (err) {
    if (copyCannotFix(err)) throw err;
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (tryWindowsFrameJunction(fileSystem, src, dest)) return;
    if (tryHardLinkFrameFiles(fileSystem, src, dest, step)) return;
    if (!warnedSymlinkFallback) {
      warnedSymlinkFallback = true;
      defaultLogger.info(
        `[Render] Linking extracted frames was rejected (${code}); copying them into the compiled dir instead.`,
      );
    }
    copyFrameDir(fileSystem, src, dest, step);
  }
}

function stageExtractedFrameDir(
  fileSystem: MaterializeFileSystem,
  src: string,
  dest: string,
  materializeSymlinks: boolean,
  step: StageStep,
): void {
  try {
    stageExtractedFrameDirOnce(fileSystem, src, dest, materializeSymlinks, step);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw err;
    // Clear a stale entry (e.g. a dangling symlink left after cache GC) and re-stage once.
    fileSystem.rmSync?.(dest, { recursive: true, force: true });
    stageExtractedFrameDirOnce(fileSystem, src, dest, materializeSymlinks, step);
  }
}

// One staging attempt: eager copy for distributed plans, else symlink -> junction -> per-file hard link -> copy.
function stageExtractedFrameDirOnce(
  fileSystem: MaterializeFileSystem,
  src: string,
  dest: string,
  materializeSymlinks: boolean,
  step: StageStep,
): void {
  if (materializeSymlinks) {
    copyFrameDir(fileSystem, src, dest, step);
    return;
  }
  linkOrCopyFrameDir(fileSystem, src, dest, step);
}

export function materializeExtractedFramesForCompiledDir(
  extracted: MaterializedExtractedFrames[],
  compiledDir: string,
  options: MaterializeExtractedFramesOptions = {},
): void {
  const pathModule = options.pathModule ?? materializePathModule;
  const fileSystem = options.fileSystem ?? materializeFileSystem;
  const resolvedCompiledDir = pathModule.resolve(compiledDir);
  const compiledFrameRoot = pathModule.join(resolvedCompiledDir, "__hyperframes_video_frames");
  const totalFiles = extracted.reduce((sum, ext) => sum + ext.framePaths.size, 0);
  let copiedFiles = 0;
  const step: StageStep = {
    pathModule,
    ...(options.assertNotAborted && { assertNotAborted: options.assertNotAborted }),
    ...(options.onProgress && {
      onCopiedFile: () => {
        copiedFiles += 1;
        options.onProgress?.({ done: copiedFiles, total: Math.max(totalFiles, copiedFiles) });
      },
    }),
  };

  for (const ext of extracted) {
    options.assertNotAborted?.();
    const resolvedOut = pathModule.resolve(ext.outputDir);
    const linkPath = pathModule.join(compiledFrameRoot, mediaIdPathSegment(ext.videoId));
    if (resolvedOut === linkPath) continue;
    if (ext.deferredRange) {
      // Its frames are extracted later into this folder, with its own shown size.
      fileSystem.mkdirSync(linkPath, { recursive: true });
      ext.outputDir = linkPath;
      continue;
    }

    if (!fileSystem.existsSync(linkPath)) {
      fileSystem.mkdirSync(pathModule.dirname(linkPath), { recursive: true });
      stageExtractedFrameDir(
        fileSystem,
        resolvedOut,
        linkPath,
        options.materializeSymlinks === true,
        step,
      );
    }

    const remapped = new Map<number, string>();
    for (const [idx, framePath] of ext.framePaths) {
      remapped.set(idx, pathModule.join(linkPath, pathModule.basename(framePath)));
    }
    ext.framePaths = remapped;
    ext.outputDir = linkPath;
  }
}
