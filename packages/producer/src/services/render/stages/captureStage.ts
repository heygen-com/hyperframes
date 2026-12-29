/**
 * captureStage — SDR disk-capture path of `executeRenderJob`.
 *
 * Handles both branches of the SDR / DOM-only-HDR disk-capture flow:
 *   - `workerCount > 1`: parallel capture with adaptive retry via
 *     `executeDiskCaptureWithAdaptiveRetry`.
 *   - `workerCount === 1`: sequential capture in the orchestrator process,
 *     reusing `probeSession` when available. A transient browser death retries
 *     with a fresh session, keeping only a trusted prefix.
 *
 * The HDR layered branch (`useLayeredComposite === true`) and the streaming
 * encode fusion path (`useStreamingEncode === true` with successful encoder
 * spawn) live in separate stages.
 *
 * Hard constraints preserved verbatim:
 *   - `probeSession` is closed (and the local binding nulled) once the
 *     stage no longer needs it. The sequencer's `let probeSession` is
 *     updated via the returned result.
 *   - `captureAttempts` is mutated in place — the parallel path appends
 *     each retry attempt to the array the sequencer owns.
 *   - `workerCount` may be reduced by an adaptive retry; the returned
 *     value reflects the final worker count for the perf summary.
 *   - `lastBrowserConsole` is set to the buffer of whichever session was
 *     active last (probe session in the parallel close path; sequential
 *     session in the sequential path).
 *   - `job.framesRendered` is updated at every per-frame / per-progress
 *     point; `Capturing frame N/M` goes through `reportFrameProgress`.
 *
 * Known follow-up: this stage imports `executeDiskCaptureWithAdaptiveRetry` from
 * `renderOrchestrator.ts`, which imports the stage (a cycle that resolves at module init). The
 * capture helpers should move to a shared module so stages stop reaching back into the orchestrator.
 */

import { existsSync, readdirSync, statfsSync } from "node:fs";
import { join } from "node:path";
import {
  classifyCaptureFailure,
  frameFileExtension,
  type BeforeCaptureHook,
  type CaptureOptions,
  type CapturePerfSummary,
  type CaptureSession,
  type EngineConfig,
  type LandedFrame,
  captureFrame,
  captureFrameToBufferPipelined,
  verifyDiskDrawElementSamples,
  writeCapturedFrame,
  closeCaptureSession,
  completeDeferredDrawElementInit,
  createCaptureSession,
  getCapturePerfSummary,
  retainCapturePerf,
  initializeSession,
  prepareCaptureSessionForReuse,
  type ParallelCaptureHooks,
  sessionFailure,
} from "@hyperframes/engine";
import type { FileServerHandle } from "../../fileServer.js";
import type { ProducerLogger } from "../../../logger.js";
import {
  executeDiskCaptureWithAdaptiveRetry,
  explainStreamingEncodeGate,
  findMissingFrameRanges,
  isTransientCaptureRetryEligible,
  sampleDirectoryBytes,
  type CaptureAttemptSummary,
  type ProgressCallback,
  type RenderConfig,
  type RenderJob,
} from "../../renderOrchestrator.js";
import { hasUntrustedFrames, wrapCaptureStageError } from "../captureStageError.js";
import { frameMoveCallbacks, reportFrameProgress, reportWorkerStartup } from "../shared.js";
import { type ObservedCaptureModes, withWorkerPageErrors } from "../perfSummary.js";
import type { SdrDiskCapturePlan } from "../capturePlan.js";
import type { OpenStallAttempt } from "../observability.js";
import {
  createSessionInitBudget,
  openCaptureSessionWithinBudget,
} from "./captureStreamingStage.js";

export interface CaptureStageInput {
  fileServer: FileServerHandle;
  workDir: string;
  framesDir: string;
  job: RenderJob;
  /**
   * `job.totalFrames` is `number | undefined` in the public type — the
   * sequencer narrows it to a `number` via the probeStage result before
   * calling this stage. Passed in explicitly here so the stage doesn't
   * have to re-narrow on every reference.
   */
  totalFrames: number;
  cfg: EngineConfig;
  /** Immutable route selected by the sequencer. */
  plan: SdrDiskCapturePlan;
  log: ProducerLogger;
  /** Reused for the sequential path's first session if non-null. */
  probeSession: CaptureSession | null;
  /** Mutated in place — each parallel retry attempt is appended. */
  captureAttempts: CaptureAttemptSummary[];
  /**
   * Mutated in place — per-session static-dedup perf is appended (one entry
   * for the sequential session, one per worker on the parallel path). The
   * sequencer aggregates these into the `RenderPerfSummary` dedup block. Same
   * append-in-place contract as `captureAttempts`.
   */
  dedupPerfs: CapturePerfSummary[];
  observedModes?: ObservedCaptureModes;
  buildCaptureOptions: () => CaptureOptions;
  createRenderVideoFrameInjector: () => BeforeCaptureHook | null;
  abortSignal: AbortSignal | undefined;
  assertNotAborted: () => void;
  onProgress?: ProgressCallback;
  /**
   * Capture a sub-range `[startFrame, endFrame)` of the composition's
   * timeline. Used by distributed `renderChunk` to render only its chunk.
   * Captured file names are 0-indexed within the range; per-frame TIMES use
   * the absolute frame index so the page's virtual clock matches an
   * in-process render at that frame. Supported on both the sequential and
   * parallel branches; the parallel branch threads `frameRange.startFrame`
   * through as `frameRangeStart`. See `WorkerTask.outputFrameOffset`.
   *
   * Default `undefined`: capture `[0, totalFrames)` (in-process contract).
   * When set, `endFrame - startFrame` MUST equal `totalFrames`.
   */
  frameRange?: { startFrame: number; endFrame: number };
  onFrameLanded?: (frame: LandedFrame) => void;
  interleaveFrames?: boolean;
  /** Each capture attempt opens one, so a stalled attempt is retried by the ladders below. */
  openAttempt?: OpenStallAttempt;
  captureOptionsAfterStall?: () => Partial<CaptureOptions>;
  verifyFirstSession?: (session: CaptureSession) => Promise<void>;
  prepareSession?: ParallelCaptureHooks["prepareSession"];
  onSessionUnprepared?: ParallelCaptureHooks["onSessionUnprepared"];
  knownBrowserRssMb?: number;
  knownSoftwareGpuVerified?: boolean;
}

export interface CaptureStageResult {
  /** Final worker count after any adaptive retry. */
  workerCount: number;
  /** Always `null` after the stage — the probe session is closed before the stage returns. */
  probeSession: CaptureSession | null;
  /** Browser console buffer from whichever session was active last. */
  lastBrowserConsole: string[];
  /** Engine-resolved screenshot flag from the consumed sequential/probe session, when observed. */
  captureBeyondViewport?: boolean;
}

/**
 * An explicit worker count selects the initial concurrency; it must not disable
 * recovery after a worker times out. The adaptive loop only retries missing
 * frames, requires forward progress, and halves workers until sequential, so it
 * remains bounded while preserving already-captured work.
 */
export function shouldAllowAdaptiveCaptureRetry(
  workerCount: number,
  _explicitlyConfigured: boolean,
): boolean {
  return workerCount > 1;
}

/** Jpeg frames are far smaller than raw pixels; these divisors are conservative bounds. */
const JPEG_RAW_RGBA_DIVISOR = 8;
/** Above draft's quality 80; quality-100 jpeg of grainy 4K footage measures about 1/6 of raw RGBA. */
const HIGH_QUALITY_JPEG_RAW_RGBA_DIVISOR = 4;
const DISK_PROJECTION_SAMPLE_FRAMES = 10;

export function estimateDiskCaptureBytes(
  totalFrames: number,
  captureOptions: CaptureOptions,
): number {
  const scale = captureOptions.deviceScaleFactor ?? 1;
  const outputWidth = Math.ceil(captureOptions.width * scale);
  const outputHeight = Math.ceil(captureOptions.height * scale);
  const rawBytes = Math.ceil(totalFrames) * outputWidth * outputHeight * 4;
  return frameFileExtension(captureOptions.format) === "jpg"
    ? Math.ceil(
        rawBytes /
          ((captureOptions.quality ?? 80) > 80
            ? HIGH_QUALITY_JPEG_RAW_RGBA_DIVISOR
            : JPEG_RAW_RGBA_DIVISOR),
      )
    : rawBytes;
}

export function calibratedDiskCaptureFits(
  samples: readonly { bytes?: number }[],
  totalFrames: number,
  freeBytes: number | null,
): boolean {
  const sizes = samples.flatMap((sample) => (sample.bytes ? [sample.bytes] : []));
  if (freeBytes === null || sizes.length === 0) return true;
  return Math.max(...sizes) * totalFrames <= freeBytes * 0.9;
}

export function freeDiskBytesAt(path: string): number | null {
  try {
    const stat = statfsSync(path);
    return stat.bavail * stat.bsize;
  } catch {
    return null;
  }
}

/**
 * Unknown free space (`freeBytes: null`) counts as available: the gate can
 * only reject when it has a measurement.
 */
export type DiskCaptureHeadroom =
  | { available: true; estimatedBytes: number; freeBytes: number | null }
  | { available: false; estimatedBytes: number; freeBytes: number };

/** Shared 90% disk gate used by both fallback planning and disk execution. */
export function inspectDiskCaptureHeadroom(
  framesDir: string,
  totalFrames: number,
  captureOptions: CaptureOptions,
  freeDiskBytes: (path: string) => number | null = freeDiskBytesAt,
): DiskCaptureHeadroom {
  const freeBytes = freeDiskBytes(framesDir);
  const estimatedBytes = estimateDiskCaptureBytes(totalFrames, captureOptions);
  if (freeBytes === null || estimatedBytes <= freeBytes * 0.9) {
    return { available: true, estimatedBytes, freeBytes };
  }
  return { available: false, estimatedBytes, freeBytes };
}

/**
 * Why this render stores frames and what would take it off disk. One worker
 * is offered only when a one-worker run of the same render would stream.
 */
export function diskCaptureRemedy(
  cfg: EngineConfig,
  outputFormat: NonNullable<RenderConfig["format"]>,
  durationSeconds: number,
  workerCount: number,
): string {
  const oneWorker = explainStreamingEncodeGate(cfg, outputFormat, 1, durationSeconds);
  if (workerCount > 1 && oneWorker.enabled) {
    return (
      `This render stores frames because it captures with ${workerCount} workers. ` +
      "Free up disk space, or render it on one worker, which streams frames into the encoder instead of storing them. " +
      "One worker is slower, so keep the default worker count for renders that fit on disk."
    );
  }
  switch (oneWorker.reason) {
    case "format_excluded":
      return `${outputFormat} output stores every frame at any worker count. Free up disk space or render to mp4.`;
    case "disabled_by_config":
      return "PRODUCER_ENABLE_STREAMING_ENCODE=false sends every render to disk. Free up disk space or unset it.";
    case "duration_cap":
      return (
        "The streaming duration cap (PRODUCER_STREAMING_ENCODE_DURATION_CAP_ENABLED=true) sends renders longer " +
        "than PRODUCER_STREAMING_ENCODE_MAX_DURATION_SECONDS to disk at any worker count. Free up disk space, " +
        "unset the cap, or use --low-memory-mode, which streams past it on one worker."
      );
    default:
      return "Free up disk space.";
  }
}

/**
 * The disk projection proved the disk plan cannot fit. A distinct type —
 * not a message regex — so the orchestrator can recognise it through the
 * CaptureStageError wrap and degrade to streaming instead of failing the
 * render. The `diskCaptureShortfall` discriminant is read structurally so
 * detection survives duplicated module instances across package boundaries
 * (same reason as DrawElementVerificationError's `deVerificationFailure`).
 */
export class DiskCaptureShortfallError extends Error {
  readonly basis: "estimate" | "measured";
  readonly needBytes: number;
  readonly freeBytes: number;
  readonly framesDir: string;

  constructor(
    needBytes: number,
    freeBytes: number,
    framesDir: string,
    basis: "estimate" | "measured",
    remedy: string,
  ) {
    const basisNote =
      basis === "measured"
        ? ` (measured from the first ${DISK_PROJECTION_SAMPLE_FRAMES} frames)`
        : "";
    super(
      `Disk capture may need ~${(needBytes / 1e6).toFixed(1)} MB of temporary frame storage${basisNote}, ` +
        `but only ${(freeBytes / 1e6).toFixed(1)} MB is free at ${framesDir}. ` +
        `Disk capture stores every frame as an image file (JPEG, or PNG for alpha). ${remedy}`,
    );
    this.name = "DiskCaptureShortfallError";
    this.basis = basis;
    this.needBytes = needBytes;
    this.freeBytes = freeBytes;
    this.framesDir = framesDir;
    (this as unknown as { diskCaptureShortfall: boolean }).diskCaptureShortfall = true;
  }
}

export function diskCaptureShortfallError(
  needBytes: number,
  freeBytes: number,
  framesDir: string,
  basis: "estimate" | "measured",
  remedy: string,
): DiskCaptureShortfallError {
  return new DiskCaptureShortfallError(needBytes, freeBytes, framesDir, basis, remedy);
}

/**
 * True when the error — or anything in its cause chain — is a *measured*
 * disk shortfall: the projection after the first 10 frames proved the
 * remainder will not fit. An estimate-basis shortfall (the up-front guess
 * main no longer enforces) does not qualify: it never proves the render
 * cannot finish on disk.
 */
export function isMeasuredDiskShortfallError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const record = current as {
      diskCaptureShortfall?: boolean;
      basis?: "estimate" | "measured";
    };
    if (record.diskCaptureShortfall === true && record.basis === "measured") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Old attempts consume space but do not contribute to the current frame-size sample. */
export function measureCaptureFrameBytes(
  workDir: string,
  framesDir: string,
  workerDirs?: readonly string[],
): number {
  let total = sampleDirectoryBytes(framesDir);
  if (workerDirs)
    return workerDirs.reduce((bytes, dir) => bytes + sampleDirectoryBytes(dir), total);
  if (!existsSync(workDir)) return total;
  for (const attempt of readdirSync(workDir)) {
    if (/^retry-\d+-batch-\d+-worker-\d+$/.test(attempt)) {
      total += sampleDirectoryBytes(join(workDir, attempt));
      continue;
    }
    if (!/^capture-attempt-\d+$/.test(attempt)) continue;
    const attemptDir = join(workDir, attempt);
    for (const name of readdirSync(attemptDir)) {
      if (/^worker-\d+$/.test(name)) total += sampleDirectoryBytes(join(attemptDir, name));
    }
  }
  return total;
}

/** Per-frame callback: after the sample frames, throws if the projected remainder exceeds 90% of free space. */
export function createDiskCaptureProjection(input: {
  framesDir: string;
  totalFrames: number;
  measureBytes: () => number;
  remedy: string;
  freeDiskBytes?: (path: string) => number | null;
}): (capturedFrames: number) => void {
  const { framesDir, totalFrames, measureBytes, remedy, freeDiskBytes = freeDiskBytesAt } = input;
  let checked = false;
  return (capturedFrames) => {
    if (checked || capturedFrames < DISK_PROJECTION_SAMPLE_FRAMES) return;
    const measured = measureBytes();
    if (measured <= 0) return;
    checked = true;
    const remaining = totalFrames - capturedFrames;
    const freeBytes = freeDiskBytes(framesDir);
    if (remaining <= 0 || freeBytes === null) return;
    const needBytes = Math.ceil((measured / capturedFrames) * remaining);
    if (needBytes > freeBytes * 0.9) {
      throw diskCaptureShortfallError(needBytes, freeBytes, framesDir, "measured", remedy);
    }
  };
}

export async function runCaptureStage(input: CaptureStageInput): Promise<CaptureStageResult> {
  const {
    fileServer,
    workDir,
    framesDir,
    job,
    totalFrames,
    cfg,
    plan,
    log,
    captureAttempts,
    buildCaptureOptions,
    createRenderVideoFrameInjector,
    abortSignal,
    onProgress,
    frameRange,
    dedupPerfs,
  } = input;
  let { probeSession } = input;
  let { workerCount } = plan;
  const { forceScreenshot } = plan;
  let lastBrowserConsole: string[] = [];
  const workerPageErrors: string[] = [];
  let captureBeyondViewport: boolean | undefined = probeSession?.options.captureBeyondViewport;

  // Derive a local cfg view rather than reading `forceScreenshot` from the
  // caller-owned `cfg`. The sequencer threads the resolved value via the
  // immutable plan; this keeps the engine-facing config a pure
  // pass-through.
  const captureCfg: EngineConfig =
    cfg.forceScreenshot === forceScreenshot ? cfg : { ...cfg, forceScreenshot };

  if (frameRange !== undefined) {
    if (
      !Number.isFinite(frameRange.startFrame) ||
      !Number.isFinite(frameRange.endFrame) ||
      frameRange.startFrame < 0 ||
      frameRange.endFrame <= frameRange.startFrame
    ) {
      throw new Error(
        `[captureStage] invalid frameRange: ${JSON.stringify(frameRange)}. ` +
          `Expected non-negative startFrame strictly less than endFrame.`,
      );
    }
    // The parallel branch passes `totalFrames` to executeDiskCaptureWithAdaptiveRetry
    // (which drives `distributeFrames` partitioning and `findMissingFrameRanges`
    // completion checks) AND `frameRangeStart` separately. They must describe the
    // same window: callers passing `totalFrames=100, frameRange={50, 200}` would
    // get a silently wrong distribution.
    const rangeFrames = frameRange.endFrame - frameRange.startFrame;
    if (rangeFrames !== totalFrames) {
      throw new Error(
        `[captureStage] frameRange size (${rangeFrames}) must equal totalFrames (${totalFrames}). ` +
          `Received frameRange=${JSON.stringify(frameRange)}.`,
      );
    }
  }

  const captureOptions = { ...buildCaptureOptions(), deFrameFallback: false };
  const remedy = diskCaptureRemedy(cfg, job.config.format ?? "mp4", job.duration ?? 0, workerCount);
  let activeTasks: readonly { outputDir: string }[] = [];
  const checkDiskProjection = createDiskCaptureProjection({
    framesDir,
    totalFrames,
    measureBytes: () =>
      measureCaptureFrameBytes(
        workDir,
        framesDir,
        activeTasks.map((task) => task.outputDir),
      ),
    remedy,
  });

  if (workerCount > 1) {
    if (probeSession) {
      captureBeyondViewport = probeSession.options.captureBeyondViewport;
      lastBrowserConsole = probeSession.browserConsoleBuffer;
      await closeCaptureSession(probeSession);
      probeSession = null;
    }
    // Parallel capture. When `frameRange` is set (distributed chunk), pass
    // `frameRangeStart` so workers land on absolute composition frame indices
    // for time math while file names stay 0-indexed within the chunk range.
    const attempts = await executeDiskCaptureWithAdaptiveRetry({
      serverUrl: fileServer.url,
      workDir,
      framesDir,
      totalFrames,
      initialWorkerCount: workerCount,
      allowRetry: shouldAllowAdaptiveCaptureRetry(workerCount, job.config.workers !== undefined),
      frameExt: frameFileExtension(captureOptions.format),
      captureOptions,
      createBeforeCaptureHook: createRenderVideoFrameInjector,
      abortSignal,
      frameRangeStart: frameRange?.startFrame,
      interleaveFrames: input.interleaveFrames,
      dedupPerfs,
      pageErrorLines: workerPageErrors,
      observedModes: input.observedModes,
      openAttempt: input.openAttempt,
      captureOptionsAfterStall: input.captureOptionsAfterStall,
      verifyFirstSession: input.verifyFirstSession,
      prepareSession: input.prepareSession,
      onSessionUnprepared: input.onSessionUnprepared,
      knownBrowserRssMb: input.knownBrowserRssMb,
      knownSoftwareGpuVerified: input.knownSoftwareGpuVerified,
      onProgress: (progress, tasks = []) => {
        activeTasks = tasks;
        if (progress.latestWorkerPhase) {
          reportWorkerStartup(job, progress, onProgress);
          return;
        }
        if (progress.landedFrame) input.onFrameLanded?.(progress.landedFrame);
        job.framesRendered = progress.capturedFrames;
        checkDiskProjection(progress.capturedFrames);
        const frameProgress = progress.capturedFrames / progress.totalFrames;
        reportFrameProgress(
          job,
          `Capturing frame ${progress.capturedFrames}/${progress.totalFrames} (${progress.activeWorkers} workers)`,
          Math.round(25 + frameProgress * 45),
          onProgress,
          progress.capturedFrames,
          progress.totalFrames,
        );
      },
      ...frameMoveCallbacks(job, onProgress),
      cfg: captureCfg,
      log,
    }).catch((error: unknown) => {
      throw wrapCaptureStageError(
        error,
        withWorkerPageErrors(lastBrowserConsole, workerPageErrors),
      );
    });
    captureAttempts.push(...attempts);
    const lastAttempt = attempts[attempts.length - 1];
    if (lastAttempt) {
      workerCount = lastAttempt.workers;
    }
    lastBrowserConsole = withWorkerPageErrors(lastBrowserConsole, workerPageErrors);
  } else {
    const sequential = await runSequentialDiskCapture(
      input,
      captureOptions,
      captureCfg,
      checkDiskProjection,
    );
    probeSession = null;
    lastBrowserConsole = sequential.lastBrowserConsole;
    captureBeyondViewport = sequential.captureBeyondViewport;
  }

  return { workerCount, probeSession, lastBrowserConsole, captureBeyondViewport };
}

interface SequentialCaptureResult {
  lastBrowserConsole: string[];
  captureBeyondViewport: boolean | undefined;
}

function diskSessionFailure(session: CaptureSession, caught: unknown): unknown {
  return hasUntrustedFrames(caught) ? caught : sessionFailure(session, caught);
}

async function runSequentialDiskCapture(
  input: CaptureStageInput,
  captureOptions: CaptureOptions,
  captureCfg: EngineConfig,
  checkDiskProjection: (capturedFrames: number) => void,
): Promise<SequentialCaptureResult> {
  const {
    fileServer,
    framesDir,
    totalFrames,
    log,
    createRenderVideoFrameInjector,
    abortSignal,
    assertNotAborted,
    frameRange,
  } = input;
  let { probeSession } = input;
  let lastBrowserConsole: string[] = [];
  let captureBeyondViewport: boolean | undefined;
  // Sequential capture. Frame TIMES use the absolute composition index;
  // file NAMES are relative (loop index `i`), so the encoder needs no
  // `-start_number`.
  const { rangeStart, rangeEnd } = resolveCaptureRange(frameRange, totalFrames);
  const rangeFrames = rangeEnd - rangeStart;
  const frameExt = frameFileExtension(captureOptions.format);
  // A fresh session can keep a screenshot prefix. drawElement verifies only after the full range.
  let transientRetriesUsed = 0;
  let resumeFrom = 0;

  while (true) {
    const attempt = input.openAttempt?.();
    const assertAttemptActive = () => {
      assertNotAborted();
      attempt?.throwIfAborted();
    };
    const attemptSignal = combineAbortSignals(abortSignal, attempt);
    const initBudget = { frameIndex: resumeFrom, totalFrames, abortSignal: attemptSignal };
    const videoInjector = createRenderVideoFrameInjector();
    const session =
      probeSession ??
      (await openSequentialDiskSession({
        assertAttemptActive,
        initBudget,
        fileServerUrl: fileServer.url,
        framesDir,
        captureOptions,
        videoInjector,
        captureCfg,
        attemptSignal,
      }));
    captureBeyondViewport = session.options.captureBeyondViewport;

    try {
      // Reuse preparation can fail on the output dir (permissions, read-only, disk full);
      // keep it inside try/finally so the borrowed probe browser is still closed.
      if (probeSession) {
        await prepareCaptureSessionForReuse(session, framesDir, videoInjector);
        probeSession = null;
      }
      await ensureSessionReady(session, initBudget);
      input.observedModes?.session(session.captureMode);
      assertAttemptActive();
      lastBrowserConsole = session.browserConsoleBuffer;

      await captureSessionFrames(session, {
        input: { ...input, assertNotAborted: assertAttemptActive },
        rangeStart,
        rangeEnd,
        resumeFrom,
        checkDiskProjection,
      });
      break;
      // This must mirror streaming capture: catch wraps the original failure with
      // browser diagnostics, finally only handles cleanup.
      // fallow-ignore-next-line code-duplication
    } catch (caught) {
      const error = diskSessionFailure(session, caught);
      lastBrowserConsole = session.browserConsoleBuffer;
      const resume = planTransientResume(error, {
        unverified: session.captureMode === "drawelement",
        abortSignal,
        rangeFrames,
        framesDir,
        frameExt,
        retriesUsed: transientRetriesUsed,
      });
      if (resume !== null) {
        transientRetriesUsed++;
        resumeFrom = resume;
        log.warn(
          "[Render] Transient browser failure during sequential capture; retrying once with a fresh session.",
          {
            resumeFrom,
            rangeFrames,
            transientRetriesUsed,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        continue;
      }
      throw wrapCaptureStageError(error, lastBrowserConsole);
    } finally {
      // Keep the latest console buffer for success and cleanup-error summaries.
      lastBrowserConsole = session.browserConsoleBuffer;
      await closeCaptureSession(session);
    }
  }
  return { lastBrowserConsole, captureBeyondViewport };
}

function resolveCaptureRange(
  frameRange: CaptureStageInput["frameRange"],
  totalFrames: number,
): { rangeStart: number; rangeEnd: number } {
  return { rangeStart: frameRange?.startFrame ?? 0, rangeEnd: frameRange?.endFrame ?? totalFrames };
}

/** First frame missing on disk when the failure is a retryable browser death, else null. */
function planTransientResume(
  error: unknown,
  ctx: {
    abortSignal: AbortSignal | undefined;
    rangeFrames: number;
    framesDir: string;
    frameExt: "png" | "jpg";
    retriesUsed: number;
    unverified: boolean;
  },
): number | null {
  if (ctx.abortSignal?.aborted) return null;
  const failure = classifyCaptureFailure(error);
  const missing = ctx.unverified
    ? [{ startFrame: 0, endFrame: ctx.rangeFrames }]
    : findMissingFrameRanges(ctx.rangeFrames, ctx.framesDir, ctx.frameExt);
  const [firstMissing] = missing;
  if (!firstMissing) return null;
  return isTransientCaptureRetryEligible(failure.kind, missing, ctx.retriesUsed)
    ? firstMissing.startFrame
    : null;
}

function combineAbortSignals(first?: AbortSignal, second?: AbortSignal): AbortSignal | undefined {
  if (first && second) return AbortSignal.any([first, second]);
  return second ?? first;
}

async function openSequentialDiskSession(args: {
  assertAttemptActive: () => void;
  initBudget: Parameters<typeof createSessionInitBudget>[0];
  fileServerUrl: string;
  framesDir: string;
  captureOptions: CaptureOptions;
  videoInjector: ReturnType<CaptureStageInput["createRenderVideoFrameInjector"]>;
  captureCfg: EngineConfig;
  attemptSignal?: AbortSignal;
}): Promise<CaptureSession> {
  args.assertAttemptActive();
  return openCaptureSessionWithinBudget(
    createSessionInitBudget(args.initBudget),
    createCaptureSession(
      args.fileServerUrl,
      args.framesDir,
      args.captureOptions,
      args.videoInjector,
      { ...args.captureCfg, signal: args.attemptSignal },
    ),
  );
}

async function ensureSessionReady(
  session: CaptureSession,
  budget: Parameters<typeof createSessionInitBudget>[0],
): Promise<void> {
  if (!session.isInitialized) {
    await createSessionInitBudget(budget)(initializeSession(session), session);
    return;
  }
  // Deferred drawElement init (probe-initialized video comps). The disk path has no
  // drain-time self-verification, so only the explicit fast-capture opt-in completes it.
  if (session.config?.captureOverrides?.drawElementOptIn === true) {
    await createSessionInitBudget(budget)(completeDeferredDrawElementInit(session), session);
  }
}

interface SequentialFrameLoop {
  input: CaptureStageInput;
  rangeStart: number;
  rangeEnd: number;
  resumeFrom: number;
  checkDiskProjection: (capturedFrames: number) => void;
}

async function captureSessionFrames(
  session: CaptureSession,
  { input, rangeStart, rangeEnd, resumeFrom, checkDiskProjection }: SequentialFrameLoop,
): Promise<void> {
  const { job, framesDir, dedupPerfs, assertNotAborted, onProgress } = input;
  const rangeFrames = rangeEnd - rangeStart;
  const reportFrame = (fileIndex: number): void => {
    if (session.captureMode !== "drawelement") {
      input.observedModes?.frame(session.captureMode, session.launchCaptureMode);
    }
    job.framesRendered = fileIndex + 1;
    checkDiskProjection(fileIndex + 1);
    // Keep status cadence identical to the streaming sequential path; the
    // capture error wrapper below must remain separate from finally so it
    // can throw with the browser console before cleanup overwrites flow.
    // fallow-ignore-next-line code-duplication
    reportFrameProgress(
      job,
      `Capturing frame ${fileIndex + 1}/${rangeFrames}`,
      Math.round(25 + ((fileIndex + 1) / rangeFrames) * 45),
      onProgress,
      fileIndex + 1,
      rangeFrames,
    );
  };

  if (session.workerEncodeEnabled) {
    // Depth-2 pipeline: frame N encodes in the page Worker while frame N+1 seeks and paints.
    let prev: { fileIndex: number; encodeResult: Promise<Buffer> } | null = null;
    const drainPrev = async (): Promise<void> => {
      if (!prev) return;
      assertNotAborted();
      const buf = await prev.encodeResult;
      writeCapturedFrame(session, prev.fileIndex, buf);
      reportFrame(prev.fileIndex);
    };
    for (let i = resumeFrom; i < rangeFrames; i++) {
      assertNotAborted();
      const absoluteIdx = rangeStart + i;
      const time = (absoluteIdx * job.config.fps.den) / job.config.fps.num;
      const { encodeResult } = await captureFrameToBufferPipelined(session, absoluteIdx, time);
      await drainPrev();
      prev = { fileIndex: i, encodeResult };
    }
    await drainPrev();
  } else {
    for (let i = resumeFrom; i < rangeFrames; i++) {
      assertNotAborted();
      const absoluteIdx = rangeStart + i;
      const time = (absoluteIdx * job.config.fps.den) / job.config.fps.num;
      await captureFrame(session, absoluteIdx, time, i);
      reportFrame(i);
    }
  }
  // A breach throws DrawElementVerificationError; the orchestrator retries via screenshot.
  await verifyDiskDrawElementSamples(
    session,
    {
      workerId: 0,
      startFrame: rangeStart + resumeFrom,
      endFrame: rangeEnd,
      outputDir: framesDir,
      outputFrameOffset: rangeStart,
    },
    false,
  );
  if (session.captureMode === "drawelement") {
    input.observedModes?.frame(session.captureMode, session.launchCaptureMode);
  }
  // Capture the sequential session's static-dedup perf before close (the
  // counters are valid only while the session is live).
  retainCapturePerf(dedupPerfs, getCapturePerfSummary(session));
}
