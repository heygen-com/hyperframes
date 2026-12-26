/**
 * Segmented capture (spec §5 Phase 2a).
 *
 * The frame range is split into fixed-size segments; each one gets its own
 * closed-GOP ffmpeg process writing segments in the output container, and the
 * segments are concat-copied into the video-only file the assemble stage
 * muxes. Against the single-encoder streaming path this buys two things on a
 * long render: scratch is encoded video rather than one open pipe's worth of
 * in-flight state, and a failure is attributable to one segment — which is
 * what Phase 2b (resume) and 2c (per-segment retry) build on.
 *
 * This phase keeps ONE browser session for the whole render and no retry;
 * recycling and retry are 2c, multi-worker is 2d.
 */
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import {
  captureFrameToBuffer,
  closeCaptureSession,
  completeDeferredDrawElementInit,
  concatVideoFiles,
  createCaptureSession,
  getCapturePerfSummary,
  retainCapturePerf,
  initializeSession,
  prepareCaptureSessionForReuse,
  resolveDeVerifyMinDb,
  shouldDisableBrowserPoolForParallelWorker,
  type BeforeCaptureHook,
  type CaptureMode,
  type CaptureOptions,
  type CapturePerfSummary,
  type CaptureSession,
  type EngineConfig,
  type StreamingEncoder,
  type StreamingEncoderResult,
  type VideoEncoderSettings,
  isPageBusyOnly,
} from "@hyperframes/engine";
import { RETRIED_REMOVAL } from "../cleanup.js";
import type { UnjoinedVideo } from "./assembleStage.js";
import type { ObservedCaptureModes } from "../perfSummary.js";
import type { FileServerHandle } from "../../fileServer.js";
import type { ProducerLogger } from "../../../logger.js";
import type { ProgressCallback, RenderJob } from "../../renderOrchestrator.js";
import { captureFailureBeforeClose, wrapCaptureStageError } from "../captureStageError.js";
import { ensureFrameWritten } from "./captureHdrFrameShared.js";
import { reportFrameProgress, streamingCaptureProgress } from "../shared.js";
import { encoderFailureError } from "../encoderInterruption.js";
import type { SdrSegmentedCapturePlan } from "../capturePlan.js";
import { planSegments, segmentOutputPath, type SegmentSlice } from "../segmentPlan.js";
import type { SegmentVideoFrames, SegmentWorkerFrames } from "../segmentVideoFrames.js";
import { createSegmentQueue } from "../segmentQueue.js";
import { hashSegmentFile, segmentModeKey, type SegmentModes } from "../segmentManifest.js";
import { MixedCaptureModesError } from "../perfSummary.js";
import { isTargetLossError } from "../segmentRecycle.js";
import {
  OPENING_CAPTURE_SESSION,
  createSessionInitBudget,
  raceAgainstStall,
  resolveCaptureStallTimeoutMs,
  verifyDrawElementSample,
  type StreamingEncoderOptions,
} from "./captureStreamingStage.js";
import { spawnCaptureEncoder } from "./captureEncoder.js";

export interface SegmentedStageDeps {
  spawnEncoder: typeof spawnCaptureEncoder;
  captureFrame: typeof captureFrameToBuffer;
  concat: typeof concatVideoFiles;
  closeSession: typeof closeCaptureSession;
  /** Delete a partial segment so a retry cannot leave a stale file behind. */
  removeFile: (path: string) => void;
}

/** Opens a fresh, initialized capture session with the video injector attached; a custom factory may ignore the override. */
export interface SessionFactory {
  create: (injectorOverride?: () => BeforeCaptureHook | null) => Promise<CaptureSession>;
}

export interface CaptureSegmentedStageInput {
  fileServer: FileServerHandle;
  workDir: string;
  framesDir: string;
  videoOnlyPath: string;
  job: RenderJob;
  totalFrames: number;
  cfg: EngineConfig;
  plan: SdrSegmentedCapturePlan;
  log: ProducerLogger;
  probeSession: CaptureSession | null;
  /** For the spawn-failure log message context only. */
  outputFormat: string;
  streamingEncoderOptions: StreamingEncoderOptions;
  buildCaptureOptions: () => CaptureOptions;
  createRenderVideoFrameInjector: () => BeforeCaptureHook | null;
  /** Windowed frames: extracted per segment, deleted when it closes; segment files are deleted once joined. */
  segmentVideoFrames?: SegmentVideoFrames;
  /** Leave the segments unjoined: the assemble stage writes the film from them once (`unjoined` in the result). */
  joinInAssemble?: boolean;
  abortSignal: AbortSignal | undefined;
  assertNotAborted: () => void;
  onProgress?: ProgressCallback;
  /** Mutated in place, same contract as the streaming stage. */
  dedupPerfs: CapturePerfSummary[];
  observedModes?: ObservedCaptureModes;
  segmentFrames: number;
  /** Stable directory for segments; defaults to `${workDir}/segments`. */
  segmentDir?: string;
  /** Indices the caller already validated as reusable (Phase 2b resume). */
  completedSegments?: ReadonlySet<number>;
  /** The modes of the segments in `completedSegments`, which all share one. */
  resumedModes?: SegmentModes;
  /** Checkpoints of unknown mode: `resolve` gets the first session's modes and returns the ones to skip. */
  resumeCandidates?: {
    indices: ReadonlySet<number>;
    resolve: (modes: SegmentModes) => ReadonlySet<number>;
  };
  /** Called after each segment closes, so the caller can persist a manifest. */
  onSegmentComplete?: (entry: {
    index: number;
    startFrame: number;
    endFrame: number;
    path: string;
    bytes: number;
    sha256: string;
    captureMode: CaptureMode;
    launchCaptureMode: CaptureMode;
  }) => void;
  /** Parallel capture sessions pulling from one segment queue. Default 1. */
  workerCount?: number;
  /** Per-worker factory; takes precedence over sessionFactory when set. */
  sessionFactoryForWorker?: (workerId: number) => SessionFactory;
  /**
   * Opens each session; defaults to reusing the probe session, then fresh
   * ones. Without sessionFactoryForWorker every worker shares this one
   * factory, so it must hand out a distinct session per create() call, as
   * the default does; a factory that returns one shared session would have N
   * workers driving one browser.
   */
  sessionFactory?: SessionFactory;
  /** Recycle the browser every N segments; 0 or absent keeps one session. */
  browserRecycleEverySegments?: number;
  /** Test seam; defaults to the real engine functions. */
  deps?: Partial<SegmentedStageDeps>;
  updateCaptureObservability?: (patch: {
    capturePath?: "segmented";
    segmentIndex?: number;
    segmentRetries?: number;
  }) => void;
}

export type CaptureSegmentedStageResult =
  | {
      success: true;
      encodeMs: number;
      encoderDrainWaitMs?: number;
      videoEncoder: VideoEncoderSettings | undefined;
      probeSession: null;
      lastBrowserConsole: string[];
      workerCount: number;
      segments: number;
      segmentPaths: string[];
      /** Set with `joinInAssemble`: the segments the video-only file has not been made from. */
      unjoined?: UnjoinedVideo;
      /** Segments re-captured after a Chrome target loss. */
      segmentRetries: number;
      /** Cadence-driven browser restarts (retries are counted separately). */
      browserRecycles: number;
    }
  /** The first segment's encoder could not spawn — caller replans to sdr_streaming. */
  | { success: false };

/**
 * One closed-GOP encoder per segment. `gopSize` is the segment's own frame
 * count (or the keyframe interval if shorter) so concat-copy has an IDR at every
 * boundary; without it ffmpeg picks its own keyframes and a boundary can land
 * mid-GOP, which decodes as a glitch rather than an error.
 */
function segmentEncoderOptions(
  base: StreamingEncoderOptions,
  segment: SegmentSlice,
): StreamingEncoderOptions {
  return {
    ...base,
    lockGopForChunkConcat: true,
    gopSize: Math.min(base.gopSize ?? Infinity, segment.endFrame - segment.startFrame),
  };
}

/** A segment's encoder never started. Only segment 0 can still fall back. */
class SegmentEncoderSpawnError extends Error {
  readonly reason: unknown;

  constructor(reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
    this.name = "SegmentEncoderSpawnError";
    this.reason = reason;
  }
}

interface SegmentCaptureContext {
  session: CaptureSession;
  observedModes?: ObservedCaptureModes;
  frames?: SegmentWorkerFrames;
  job: RenderJob;
  cfg: EngineConfig;
  totalFrames: number;
  segmentCount: number;
  segmentDir: string;
  segmentExtension: string;
  skipped: number;
  streamingEncoderOptions: StreamingEncoderOptions;
  spawnEncoder: SegmentedStageDeps["spawnEncoder"];
  captureFrame: SegmentedStageDeps["captureFrame"];
  stallTimeoutMs: number;
  log: ProducerLogger;
  verifyMinDb: number;
  abortSignal: AbortSignal | undefined;
  assertNotAborted: () => void;
  onProgress?: ProgressCallback;
  onSegmentComplete?: CaptureSegmentedStageInput["onSegmentComplete"];
}

/** The segment's frames, in order, into an already-spawned encoder. */
async function captureSegmentFrames(
  ctx: SegmentCaptureContext,
  segment: SegmentSlice,
  encoder: StreamingEncoder,
): Promise<void> {
  let lastProgressAt = Date.now();
  for (let i = segment.startFrame; i < segment.endFrame; i++) {
    ctx.assertNotAborted();
    const time = (i * ctx.job.config.fps.den) / ctx.job.config.fps.num;
    let buffer: Buffer;
    try {
      ({ buffer } = await raceAgainstStall(
        ctx.captureFrame(ctx.session, i, time),
        ctx.stallTimeoutMs - (Date.now() - lastProgressAt),
        {
          session: ctx.session,
          frameIndex: i,
          totalFrames: ctx.totalFrames,
          stallTimeoutMs: ctx.stallTimeoutMs,
        },
        ctx.abortSignal,
      ));
      await verifyDrawElementSample(ctx.session, i, buffer, {
        log: ctx.log,
        verifyMinDb: ctx.verifyMinDb,
      });
    } catch (error) {
      if (ctx.abortSignal?.aborted) ctx.assertNotAborted();
      throw captureFailureBeforeClose(error, encoder, ctx.session);
    }
    ensureFrameWritten(await encoder.writeFrame(buffer), i, encoder);
    ctx.job.framesRendered = i + 1;
    lastProgressAt = Date.now();

    reportFrameProgress(
      ctx.job,
      `Streaming frame ${i + 1}/${ctx.totalFrames} (segment ${segment.index + 1}/${ctx.segmentCount}` +
        (ctx.skipped > 0 ? `, skipped ${ctx.skipped}` : "") +
        ")",
      streamingCaptureProgress(i + 1, ctx.totalFrames),
      ctx.onProgress,
      i + 1,
      ctx.totalFrames,
    );
  }
}

/** Capture one segment; when windowed, its video frames are read first and released however it ends. */
async function captureSegment(
  ctx: SegmentCaptureContext,
  segment: SegmentSlice,
): Promise<StreamingEncoderResult> {
  const { frames } = ctx;
  if (!frames) return captureSegmentToEncoder(ctx, segment);
  try {
    reportFrameProgress(
      ctx.job,
      `Reading video for segment ${segment.index + 1}/${ctx.segmentCount}`,
      streamingCaptureProgress(segment.startFrame, ctx.totalFrames),
      ctx.onProgress,
      segment.startFrame,
      ctx.totalFrames,
    );
    await frames.prepare(segment);
    ctx.assertNotAborted();
    return await captureSegmentToEncoder(ctx, segment);
  } finally {
    frames.release();
  }
}

/** Capture one segment into its own encoder. Returns the encoder's result. */
async function captureSegmentToEncoder(
  ctx: SegmentCaptureContext,
  segment: SegmentSlice,
): Promise<StreamingEncoderResult> {
  const segmentPath = segmentOutputPath(ctx.segmentDir, segment.index, ctx.segmentExtension);
  rmSync(segmentPath, RETRIED_REMOVAL);
  let encoder: StreamingEncoder;
  try {
    encoder = await ctx.spawnEncoder(
      segmentPath,
      segmentEncoderOptions(ctx.streamingEncoderOptions, segment),
      ctx.abortSignal,
      ctx.cfg,
    );
    ctx.assertNotAborted();
  } catch (err) {
    if (ctx.abortSignal?.aborted) throw err;
    throw new SegmentEncoderSpawnError(err);
  }

  let encoderClosed = false;
  try {
    await captureSegmentFrames(ctx, segment, encoder);
    const encodeResult = await encoder.close();
    encoderClosed = true;
    if (!encodeResult.success) {
      throw encoderFailureError(`Segment ${segment.index} encode failed`, encodeResult);
    }
    ctx.observedModes?.frame(ctx.session.captureMode, ctx.session.launchCaptureMode);
    ctx.onSegmentComplete?.({
      index: segment.index,
      startFrame: segment.startFrame,
      endFrame: segment.endFrame,
      path: segmentPath,
      // Recorded so resume can prove the file on disk is the one that
      // finished; absent only in unit tests, whose fake encoder writes none.
      bytes: existsSync(segmentPath) ? statSync(segmentPath).size : 0,
      sha256: existsSync(segmentPath) ? await hashSegmentFile(segmentPath) : "",
      captureMode: ctx.session.captureMode,
      launchCaptureMode: ctx.session.launchCaptureMode,
    });
    return encodeResult;
  } finally {
    // A throw above (capture failure, abort, write error) leaves ffmpeg
    // running; close() is idempotent so this is safe next to the success
    // path's close.
    if (!encoderClosed) {
      await encoder.close().catch(() => {});
    }
  }
}

const DEFAULT_DEPS: SegmentedStageDeps = {
  spawnEncoder: spawnCaptureEncoder,
  captureFrame: captureFrameToBuffer,
  concat: concatVideoFiles,
  // Through the import binding, not captured: a value captured at module load
  // is invisible to a test that swaps the engine module after this file has
  // been evaluated (bun updates live bindings, not copies).
  closeSession: (session) => closeCaptureSession(session),
  removeFile: (path) => rmSync(path, RETRIED_REMOVAL),
};

/** Whether segmented capture can use the probe; a probe that leaves frames to screenshot is closed instead. */
export function probeCapturesSegments(probe: CaptureSession): boolean {
  return !probe.deRiskFrames?.size;
}

/**
 * Default factory: the probe session is consumed by the first call, every
 * later one opens a fresh browser. Initialization happens here so a recycled
 * session is indistinguishable from the first.
 */
function defaultSessionFactory(input: CaptureSegmentedStageInput): SessionFactory {
  let probeSession = input.probeSession;
  return {
    create: async (injector = input.createRenderVideoFrameInjector) => {
      if (probeSession && !probeCapturesSegments(probeSession)) {
        await closeCaptureSession(probeSession).catch(() => {});
        probeSession = null;
      }
      const withinInitBudget = createSessionInitBudget({
        frameIndex: input.job.framesRendered ?? 0,
        totalFrames: input.totalFrames,
        abortSignal: input.abortSignal,
      });
      const openSession = async (): Promise<CaptureSession> => {
        const opening = openSegmentedSession(input, injector);
        try {
          return await withinInitBudget(opening, OPENING_CAPTURE_SESSION);
        } catch (error) {
          void opening.then(closeCaptureSession, () => {});
          throw error;
        }
      };
      const session = probeSession ?? (await openSession());
      if (probeSession) {
        const reused = probeSession;
        probeSession = null;
        await openSegmentedSessionReuse(input, reused, injector).catch(async (error: unknown) => {
          await closeCaptureSession(reused).catch(() => {});
          throw error;
        });
      }
      try {
        if (!session.isInitialized) await withinInitBudget(initializeSession(session), session);
        await withinInitBudget(completeDeferredDrawElementInit(session), session);
      } catch (error) {
        await closeCaptureSession(session).catch(() => {});
        throw error;
      }
      return session;
    },
  };
}

async function openSegmentedSessionReuse(
  input: CaptureSegmentedStageInput,
  session: CaptureSession,
  injector: () => BeforeCaptureHook | null,
): Promise<void> {
  await prepareCaptureSessionForReuse(session, input.framesDir, injector());
}

async function openSegmentedSession(
  input: CaptureSegmentedStageInput,
  injector: () => BeforeCaptureHook | null,
): Promise<CaptureSession> {
  // Same reasoning as the streaming stage: the resolved forceScreenshot comes
  // from the immutable plan, not from the caller-owned cfg.
  const captureCfg: EngineConfig =
    input.cfg.forceScreenshot === input.plan.forceScreenshot
      ? input.cfg
      : { ...input.cfg, forceScreenshot: input.plan.forceScreenshot };
  const videoInjector = injector();
  const captureOptions = { ...input.buildCaptureOptions(), deFrameFallback: false };
  const ownBrowser = shouldDisableBrowserPoolForParallelWorker({
    parallel: (input.workerCount ?? 1) > 1,
  });
  return createCaptureSession(
    input.fileServer.url,
    input.framesDir,
    captureOptions,
    videoInjector,
    ownBrowser ? { ...captureCfg, enableBrowserPool: false } : captureCfg,
  );
}

/**
 * Joined segments would hold the video twice, so the windowed route deletes them unless `--keep-segments`.
 * A file that will not delete costs disk, not the finished render: log it and try the rest.
 */
function removeJoinedSegments(run: SegmentRun, segmentPaths: readonly string[]): void {
  if (!run.input.segmentVideoFrames || run.input.job.config.keepSegments === true) return;
  for (const path of segmentPaths) {
    try {
      run.deps.removeFile(path);
    } catch (err) {
      run.input.log.warn("[Render] could not remove a joined segment file", {
        path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** Joins the finished segments into the video-only file, or leaves that to the assemble stage. */
async function joinOrDefer(
  run: SegmentRun,
  segmentPaths: readonly string[],
): Promise<{ unjoined?: UnjoinedVideo }> {
  const { input, deps } = run;
  const { videoOnlyPath, abortSignal, cfg } = input;
  const join = async () => {
    await concatSegments(deps.concat, segmentPaths, videoOnlyPath, abortSignal, cfg);
    removeJoinedSegments(run, segmentPaths);
  };
  if (input.joinInAssemble) return { unjoined: { segmentPaths, frames: input.totalFrames, join } };
  await join();
  return {};
}

/** Stream-copy the finished segments into the video-only file, or throw. */
async function concatSegments(
  concat: SegmentedStageDeps["concat"],
  segmentPaths: readonly string[],
  videoOnlyPath: string,
  abortSignal: AbortSignal | undefined,
  cfg: EngineConfig,
): Promise<void> {
  const result = await concat(segmentPaths, videoOnlyPath, abortSignal, cfg);
  if (result.success) return;
  throw encoderFailureError("Segment concat failed", {
    error: result.error,
    failureReason: result.externalInterruption ? "external_interruption" : undefined,
  });
}

interface SegmentWorker {
  id: number;
  ctx: SegmentCaptureContext;
  sessionSegments: number;
  factory: SessionFactory;
}

/** Counters shared by every worker; JS is single-threaded, so += is safe. */
interface SegmentTotals {
  encodeMs: number;
  encoderDrainWaitMs: number;
  videoEncoder?: VideoEncoderSettings;
  segmentRetries: number;
  browserRecycles: number;
}

/** Everything the per-worker helpers need, resolved once. */
interface SegmentRun {
  input: CaptureSegmentedStageInput;
  deps: SegmentedStageDeps;
  totals: SegmentTotals;
  segments: readonly SegmentSlice[];
  pending: readonly SegmentSlice[];
  segmentDir: string;
  segmentExtension: string;
  skipSize: number;
  workerCount: number;
  recycleEvery: number;
  /** One for all workers, so only the first create() takes the probe session. */
  sessionFactory: SessionFactory;
  capturedModes: Set<string>;
}

async function createSegmentWorker(run: SegmentRun, id: number): Promise<SegmentWorker> {
  const { input, deps } = run;
  const factory = input.sessionFactoryForWorker?.(id) ?? run.sessionFactory;
  const frames = input.segmentVideoFrames?.forWorker();
  const session = await factory.create(frames && (() => frames.hook));
  input.observedModes?.session(session.captureMode);
  return {
    id,
    factory,
    sessionSegments: 0,
    ctx: {
      session,
      observedModes: input.observedModes,
      frames,
      job: input.job,
      cfg: input.cfg,
      totalFrames: input.totalFrames,
      segmentCount: run.segments.length,
      segmentDir: run.segmentDir,
      segmentExtension: run.segmentExtension,
      skipped: run.skipSize,
      streamingEncoderOptions: input.streamingEncoderOptions,
      spawnEncoder: deps.spawnEncoder,
      captureFrame: deps.captureFrame,
      stallTimeoutMs: resolveCaptureStallTimeoutMs(),
      log: input.log,
      verifyMinDb: resolveDeVerifyMinDb(input.cfg.captureOverrides?.verifyMinDb),
      abortSignal: input.abortSignal,
      assertNotAborted: input.assertNotAborted,
      onProgress: input.onProgress,
      onSegmentComplete: (entry) => {
        run.capturedModes.add(segmentModeKey(entry));
        input.onSegmentComplete?.(entry);
      },
    },
  };
}

function throwSegmentFailure(results: PromiseSettledResult<unknown>[]): void {
  const failures = results.filter((result) => result.status === "rejected");
  const failure = failures.find(({ reason }) => !isPageBusyOnly(reason)) ?? failures[0];
  if (failure) throw failure.reason;
}

async function openSegmentWorkersTogether(
  run: SegmentRun,
  workersToCloseLater: SegmentWorker[],
): Promise<void> {
  const opened = await Promise.allSettled(
    Array.from({ length: run.workerCount }, (_, id) => createSegmentWorker(run, id)),
  );
  for (const o of opened) if (o.status === "fulfilled") workersToCloseLater.push(o.value);
  throwSegmentFailure(opened);
}

/** Close this worker's browser and open a fresh one at a segment boundary. */
async function recycleWorkerSession(
  run: SegmentRun,
  worker: SegmentWorker,
  why: "cadence" | "retry",
): Promise<void> {
  // Counters are only valid while the session is live, so harvest before close.
  retainCapturePerf(run.input.dedupPerfs, getCapturePerfSummary(worker.ctx.session));
  const memory = worker.ctx.session.chromeMemory?.stats();
  await run.deps.closeSession(worker.ctx.session);
  const { frames } = worker.ctx;
  worker.ctx.session = await worker.factory.create(frames && (() => frames.hook));
  run.input.observedModes?.session(worker.ctx.session.captureMode);
  worker.sessionSegments = 0;
  if (why === "cadence") run.totals.browserRecycles += 1;
  run.input.log.info(`[Render] segment browser recycled (${why})`, {
    worker: worker.id,
    rendererRssPeakMb: memory?.rendererRssPeakMb,
    rssLastMb: memory?.rssLastMb,
    samples: memory?.samples,
  });
}

/**
 * The encoder never started. Only a single-worker render can still fall back:
 * with several workers in flight, other segments are already being encoded
 * and a fallback would throw their work away.
 */
function onSegmentSpawnFailure(
  run: SegmentRun,
  err: SegmentEncoderSpawnError,
  segment: SegmentSlice,
): "fallback" {
  if (run.workerCount > 1 || segment.index !== run.pending[0]?.index) throw err.reason;
  run.input.log.warn(
    "[Render] Segment encoder spawn failed; falling back to single-encoder streaming.",
    {
      error: err.message,
      outputFormat: run.input.outputFormat,
      segments: run.segments.length,
      durationSeconds: run.input.job.duration,
    },
  );
  return "fallback";
}

/**
 * Chrome losing its target mid-capture is the one failure a fresh browser
 * fixes; everything else reproduces, so retrying it only doubles the time to
 * the same error. Once, then it propagates.
 */
async function retryAfterTargetLoss(
  run: SegmentRun,
  worker: SegmentWorker,
  err: unknown,
  segment: SegmentSlice,
  segmentPath: string,
): Promise<void> {
  if (!isTargetLossError(err) || run.input.abortSignal?.aborted) throw err;
  run.totals.segmentRetries += 1;
  run.input.updateCaptureObservability?.({ segmentRetries: run.totals.segmentRetries });
  run.input.log.warn(
    `[Render] segment ${segment.index}: browser target lost; retrying once on a fresh session`,
    { worker: worker.id, error: err instanceof Error ? err.message : String(err) },
  );
  run.deps.removeFile(segmentPath);
  // Side effect worth knowing: recycling resets the worker's sessionSegments,
  // so a retry also restarts the cadence clock. Intended: the fresh browser
  // is as new as a cadence restart would have made it.
  await recycleWorkerSession(run, worker, "retry");
  addSegmentEncode(run.totals, await captureSegment(worker.ctx, segment));
}

function addSegmentEncode(totals: SegmentTotals, result: StreamingEncoderResult): void {
  totals.encodeMs += result.durationMs;
  totals.encoderDrainWaitMs += result.drainWaitMs ?? 0;
  totals.videoEncoder ??= result.encoder;
}

async function runOneSegment(
  run: SegmentRun,
  worker: SegmentWorker,
  segment: SegmentSlice,
): Promise<"done" | "fallback"> {
  const segmentPath = segmentOutputPath(run.segmentDir, segment.index, run.segmentExtension);
  if (run.recycleEvery > 0 && worker.sessionSegments >= run.recycleEvery) {
    await recycleWorkerSession(run, worker, "cadence");
  }
  run.input.updateCaptureObservability?.({
    capturePath: "segmented",
    segmentIndex: segment.index,
  });
  try {
    addSegmentEncode(run.totals, await captureSegment(worker.ctx, segment));
  } catch (err) {
    if (err instanceof SegmentEncoderSpawnError) return onSegmentSpawnFailure(run, err, segment);
    await retryAfterTargetLoss(run, worker, err, segment, segmentPath);
  }
  worker.sessionSegments += 1;
  return "done";
}

/** Skips the checkpoints the caller keeps for this session's modes; they count toward the output's mode. */
function resolveResumeCandidates(run: SegmentRun, workers: SegmentWorker[]): ReadonlySet<number> {
  const candidates = run.input.resumeCandidates;
  const [first] = workers;
  const launchCaptureMode = first?.ctx.session.launchCaptureMode;
  if (!candidates?.indices.size || !first || !launchCaptureMode) return new Set();
  const modes = { captureMode: first.ctx.session.captureMode, launchCaptureMode };
  const kept = candidates.resolve(modes);
  for (const index of kept) run.input.log.info("[Render] segment skipped (resume)", { index });
  if (kept.size > 0) {
    for (const worker of workers) worker.ctx.skipped += kept.size;
    run.capturedModes.add(segmentModeKey(modes));
    run.input.observedModes?.frame(modes.captureMode, modes.launchCaptureMode);
  }
  return kept;
}

function queueAfterResume(
  run: SegmentRun,
  workers: SegmentWorker[],
  pending: readonly SegmentSlice[],
  queue: ReturnType<typeof createSegmentQueue>,
): ReturnType<typeof createSegmentQueue> {
  const resumed = resolveResumeCandidates(run, workers);
  if (resumed.size === 0) return queue;
  run.pending = pending.filter((segment) => !resumed.has(segment.index));
  return createSegmentQueue(run.pending);
}

function assertOneCaptureMode(run: SegmentRun): void {
  const modes = new Set(run.capturedModes);
  if (run.skipSize > 0 && run.input.resumedModes) modes.add(segmentModeKey(run.input.resumedModes));
  if (modes.size > 1) throw new MixedCaptureModesError([...modes]);
}

/**
 * A full resume hit: nothing to capture, so no browser round-trip. The probe
 * the orchestrator handed in is still ours to close, as the worker finally
 * would have done.
 */
async function concatResumedRun(
  run: SegmentRun,
  segmentPaths: string[],
): Promise<CaptureSegmentedStageResult> {
  const { input, deps } = run;
  input.log.info("[Render] every segment already complete (resume); concatenating without capture");
  if (input.probeSession) await deps.closeSession(input.probeSession);
  const joined = await joinOrDefer(run, segmentPaths);
  return {
    ...joined,
    success: true,
    encodeMs: 0,
    videoEncoder: undefined,
    probeSession: null,
    lastBrowserConsole: [],
    workerCount: run.workerCount,
    segments: run.segments.length,
    segmentPaths,
    segmentRetries: 0,
    browserRecycles: 0,
  };
}

export async function runCaptureSegmentedStage(
  input: CaptureSegmentedStageInput,
): Promise<CaptureSegmentedStageResult> {
  const { log, dedupPerfs, assertNotAborted } = input;
  const deps: SegmentedStageDeps = { ...DEFAULT_DEPS, ...input.deps };

  const segments = planSegments(input.totalFrames, input.segmentFrames);
  const segmentDir = input.segmentDir ?? join(input.workDir, "segments");
  const segmentExtension = extname(input.videoOnlyPath);
  mkdirSync(segmentDir, { recursive: true });
  const skip = input.completedSegments ?? new Set<number>();
  const pending = segments.filter((s) => !skip.has(s.index));
  for (const index of skip) log.info("[Render] segment skipped (resume)", { index });
  const run: SegmentRun = {
    input,
    deps,
    totals: { encodeMs: 0, encoderDrainWaitMs: 0, segmentRetries: 0, browserRecycles: 0 },
    segments,
    pending,
    segmentDir,
    segmentExtension,
    skipSize: skip.size,
    workerCount: Math.max(1, input.workerCount ?? 1),
    recycleEvery: input.browserRecycleEverySegments ?? 0,
    sessionFactory: input.sessionFactory ?? defaultSessionFactory(input),
    capturedModes: new Set(),
  };
  // Resumed segments are part of the output, so their mode labels it as fresh frames do.
  if (skip.size > 0 && input.resumedModes)
    input.observedModes?.frame(
      input.resumedModes.captureMode,
      input.resumedModes.launchCaptureMode,
    );
  let queue = createSegmentQueue(pending);
  // Built from the plan, not from completion order: workers finish out of
  // order, so the concat list must not depend on who finished when.
  const segmentPaths = segments.map((s) =>
    segmentOutputPath(segmentDir, s.index, segmentExtension),
  );
  if (pending.length === 0) return concatResumedRun(run, segmentPaths);
  let fellBackToStreaming = false;

  const workers: SegmentWorker[] = [];
  const consoleOf = () => workers[0]?.ctx.session.browserConsoleBuffer ?? [];
  let lastBrowserConsole: string[] = [];

  /** Pull segments until the queue drains, another worker failed, or we fell back. */
  const runWorkerLoop = async (worker: SegmentWorker): Promise<void> => {
    for (;;) {
      if (fellBackToStreaming) return;
      assertNotAborted();
      const segment = queue.next();
      if (!segment) return;
      if ((await runOneSegment(run, worker, segment)) === "fallback") {
        fellBackToStreaming = true;
        return;
      }
    }
  };

  try {
    assertNotAborted();
    await openSegmentWorkersTogether(run, workers);
    queue = queueAfterResume(run, workers, pending, queue);
    // allSettled, not all: closing a session out from under a worker that is
    // still capturing orphans its ffmpeg and races the CDP connection, so
    // every worker has to stop before the finally runs.
    const outcomes = await Promise.allSettled(workers.map((w) => runWorkerLoop(w)));
    for (const worker of workers)
      retainCapturePerf(dedupPerfs, getCapturePerfSummary(worker.ctx.session));
    throwSegmentFailure(outcomes);
  } catch (error) {
    lastBrowserConsole = consoleOf();
    throw wrapCaptureStageError(error, lastBrowserConsole);
  } finally {
    lastBrowserConsole = consoleOf();
    for (const worker of workers) await deps.closeSession(worker.ctx.session);
  }

  if (fellBackToStreaming) return { success: false };
  assertOneCaptureMode(run);

  const joined = await joinOrDefer(run, segmentPaths);

  return {
    ...joined,
    success: true,
    encodeMs: run.totals.encodeMs,
    encoderDrainWaitMs: run.totals.encoderDrainWaitMs,
    videoEncoder: run.totals.videoEncoder,
    probeSession: null,
    lastBrowserConsole,
    workerCount: run.workerCount,
    segments: segments.length,
    segmentPaths,
    segmentRetries: run.totals.segmentRetries,
    browserRecycles: run.totals.browserRecycles,
  };
}
