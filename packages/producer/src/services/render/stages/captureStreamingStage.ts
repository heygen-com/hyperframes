// fallow-ignore-file code-duplication complexity
/**
 * captureStreamingStage — single-machine fused capture + encode path.
 *
 * Streaming mode pipes captured frame buffers directly into ffmpeg's stdin
 * via `spawnStreamingEncoder`, skipping disk writes and the separate
 * Stage 5 encode step. In effect, Stage 4 (capture) absorbs Stage 5
 * (encode) for renders that fit the single-machine fusion path.
 *
 * The streaming path is gated by `shouldUseStreamingEncode(...)` upstream:
 *   - Disabled when output is png-sequence (no encoder).
 *   - Disabled for parallel renders auto-selected by calibration where the
 *     ordered streaming writer would stall later workers behind earlier
 *     ranges (the orchestrator decides this; the stage is told via input).
 *   - Disabled in distributed mode (which writes chunks to disk).
 *
 * If `spawnStreamingEncoder` fails for any non-abort reason, the stage
 * returns `{ success: false }` and the sequencer falls back to the disk
 * capture path. This mirrors the original orchestrator's flag-flip
 * (`useStreamingEncode = false`).
 *
 * Hard constraints preserved verbatim from the in-process renderer:
 *   - `probeSession` is closed when the parallel path takes over, OR in
 *     the sequential session's `finally`. Either way the local binding
 *     is nulled and the result returns the updated value.
 *   - `lastBrowserConsole` is set to the buffer of whichever session
 *     was active last (probe close path, or sequential session finally).
 *   - `job.framesRendered` is updated per-frame; `Streaming frame N/M`
 *     goes through `reportFrameProgress`.
 *   - Encoder close + result inspection happens inside the stage; a
 *     `Streaming encode failed: ...` error throws on `success: false`.
 *   - Defensive cleanup of `streamingEncoder` happens in the stage's
 *     own `finally` regardless of success/failure, gated on
 *     `streamingEncoderClosed` so it's idempotent.
 *
 * Known follow-up (same as captureStage): this stage imports
 * `updateJobStatus` from `renderOrchestrator.ts`, forming a runtime
 * cycle with the orchestrator's import of `runCaptureStreamingStage`.
 * Safe at runtime; a subsequent change will move the capture helpers
 * into a shared module so the stages can import without reaching back.
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BeforeCaptureHook,
  type CaptureOptions,
  type CapturePerfSummary,
  type CaptureSession,
  type CaptureOverrides,
  type EngineConfig,
  type ParallelWorkerPhaseDiagnostic,
  type StreamingEncoder,
  type VideoEncoderSettings,
  DrawElementVerificationError,
  captureFrameToBuffer,
  captureFrameToBufferPipelined,
  captureFramesBatchPipelined,
  captureMemoryRetryWorkers,
  classifyCaptureFailure,
  closeCaptureSession,
  createCaptureSession,
  createFrameReorderBuffer,
  createOrderedFrameDrainQueue,
  distributeFrames,
  distributeFramesInterleaved,
  resolveInterleaveBlockSize,
  executeParallelCapture,
  getCapturePerfSummary,
  retainCapturePerf,
  assertThreeDRedrawVerifiable,
  compareWithDeVerifyTruth,
  DE_VERIFY_MIN_AREA_DB,
  resolveDeVerifyMinDb,
  recaptureDrawElementFrameForVerify,
  completeDeferredDrawElementInit,
  initializeSession,
  prepareCaptureSessionForReuse,
  PageScriptBusyError,
  createStallClock,
  isPageBusyOnly,
} from "@hyperframes/engine";
import type { FileServerHandle } from "../../fileServer.js";
import type { ProducerLogger } from "../../../logger.js";
import type { ProgressCallback, RenderJob } from "../../renderOrchestrator.js";
import {
  CaptureStageError,
  captureFailureBeforeClose,
  wrapCaptureStageError,
} from "../captureStageError.js";
import {
  type ObservedCaptureModes,
  pushWorkerDedupPerfs,
  pushWorkerPageErrors,
  withWorkerPageErrors,
} from "../perfSummary.js";
import type { OpenStallAttempt } from "../observability.js";
import { spawnCaptureEncoder } from "./captureEncoder.js";
import { ensureFrameWritten } from "./captureHdrFrameShared.js";
import {
  createParallelSegmentEncoderPool,
  shouldUseParallelSegmentEncoders,
  type ParallelSegmentPool,
} from "./parallelSegmentEncoders.js";
import {
  reportEncodeProgress,
  reportFrameProgress,
  reportWorkerStartup,
  streamingCaptureProgress,
} from "../shared.js";
import { encoderFailureError } from "../encoderInterruption.js";
import type { SdrStreamingCapturePlan } from "../capturePlan.js";

/**
 * No-frame-progress watchdog for streaming capture. A worker (parallel path)
 * or the single in-flight capture (sequential path, worker-encode or plain)
 * can wedge mid-capture (a hung seek/screenshot at an early frame),
 * which would otherwise sit until the per-frame CDP `protocolTimeout`
 * (~5 min) fires — a silent multi-minute hang that only THEN reaches the
 * pinned fallback. Trip well before that: if no NEW frame lands within this
 * window, fail fast so the orchestrator retries from a fresh session. Default
 * 60s ≫ any real per-frame budget (15–32 ms), so a legit slow frame won't
 * false-trip; a false trip only costs the (slower, never-wrong) screenshot
 * fallback.
 */
const DEFAULT_CAPTURE_STALL_MS = 60_000;
/** Opening a session, and the effect scan inside it, before a first frame can land. */
const SESSION_INIT_STALL_MS = 300_000;
const DE_STALL_POLL_MS = 5_000;
const STALL_ADVICE =
  "Chrome stopped answering. If another app is keeping the GPU or CPU busy " +
  "(a 3D render, a game, another export), let it finish or render one job at a time, then retry.";

/**
 * The parallel no-progress watchdog tripped. Typed like the sequential stall
 * so the orchestrator retries it on any routing: the untyped Error this
 * replaces failed the render hard on the non-drawElement router while its
 * message promised a fallback. `drain` is the variant raised through the
 * ordered writer (a peer was parked on a missing frame); `pool` is raised
 * when no writer was parked, i.e. every worker was wedged inside a capture
 * call. The two are distinct field signatures and stay distinguishable.
 */
/** A pool failure with the probe session's console (and the failure's own page errors) attached. */
function poolFailure(error: unknown, probeConsole: string[]) {
  return wrapCaptureStageError(error, probeConsole);
}

class ParallelCaptureStallError extends Error {
  readonly variant: "drain" | "pool";
  readonly stallMs: number;

  constructor(args: {
    variant: "drain" | "pool";
    captureLabel: string;
    stallTimeoutMs: number;
    lastCapturedFrames: number;
    totalFrames: number;
    phaseSummary: string;
  }) {
    const phases = args.phaseSummary ? ` Last worker phases: ${args.phaseSummary}.` : "";
    super(
      (args.variant === "drain"
        ? `[Render] Parallel ${args.captureLabel} capture stalled: no frame progress for ` +
          `${args.stallTimeoutMs}ms (stuck at ${args.lastCapturedFrames}/${args.totalFrames}).${phases}`
        : `[Render] Parallel ${args.captureLabel} capture stalled after ${args.stallTimeoutMs}ms ` +
          `with no frame progress (last frame ${args.lastCapturedFrames}/${args.totalFrames}); ` +
          `retrying on a fresh screenshot session.${phases}`) + ` ${STALL_ADVICE}`,
    );
    this.name = "ParallelCaptureStallError";
    this.variant = args.variant;
    this.stallMs = args.stallTimeoutMs;
  }
}

export function resolveCaptureStallTimeoutMs(): number {
  // HF_DE_PARALLEL_STALL_MS is the pre-rename name (this config used to guard
  // only the parallel path). Bridged for one release so an already-deployed
  // ops surface (runbook, ConfigMap, ...) tuning the old name doesn't
  // silently no-op; drop once nothing sets it anymore.
  const raw = process.env.HF_DE_STALL_MS ?? process.env.HF_DE_PARALLEL_STALL_MS;
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CAPTURE_STALL_MS;
}

/** The no-progress budget; a BeginFrame capture that has drawn nothing yet gets the config's first-frame deadline. */
function stallBudgetMs(
  stallTimeoutMs: number,
  framesDone: number,
  beginFrame: boolean,
  cfg: Pick<EngineConfig, "beginFrameFirstFrameDeadlineMs">,
): number {
  const deadline = cfg.beginFrameFirstFrameDeadlineMs;
  return beginFrame && framesDone === 0 && deadline
    ? Math.min(stallTimeoutMs, deadline)
    : stallTimeoutMs;
}

/**
 * Race a single sequential capture call against a stall deadline. Unlike the
 * parallel path (which threads an AbortSignal into executeParallelCapture),
 * captureFrameToBuffer/captureFrameToBufferPipelined/captureFramesBatchPipelined
 * take no signal — a wedged call can't be cancelled, only raced. A tripped
 * guard abandons the in-flight capture (same "orphaned, never awaited"
 * contract as the worker-encode pipeline's encodeResult) and rejects so the
 * caller fails fast to the exactly-once fresh-session fallback instead of
 * waiting out the ~5min CDP protocol timeout.
 *
 * `signal` rejects the race as soon as it aborts so the caller's finally
 * closes the browser immediately instead of waiting out the stall deadline,
 * and labels the rejection as aborted rather than stalled.
 */
function captureModeLabel(mode: CaptureSession["captureMode"]): string {
  if (mode === "drawelement") return "drawElement";
  if (mode === "beginframe") return "BeginFrame";
  return "screenshot";
}

export type StalledSession = {
  captureMode: CaptureSession["captureMode"];
  captureStep?: string;
  page?: Pick<CaptureSession["page"], "evaluate">;
  pageCrashed?: Error;
};

/** How long a stalled page has to answer a trivial script before its own script counts as the stall. */
const PAGE_ANSWER_MS = 2_000;

export const OPENING_CAPTURE_SESSION: StalledSession = {
  captureMode: "screenshot",
  captureStep: "opening the capture session",
};

export async function openCaptureSessionWithinBudget(
  withinInitBudget: ReturnType<typeof createSessionInitBudget>,
  opening: Promise<CaptureSession>,
): Promise<CaptureSession> {
  try {
    return await withinInitBudget(opening, OPENING_CAPTURE_SESSION);
  } catch (error) {
    void opening.then(closeCaptureSession).catch(() => {});
    throw error;
  }
}

const OPENING_RISK_SESSION: StalledSession = {
  captureMode: "screenshot",
  captureStep: "opening the screenshot session for effect frames",
};

class SequentialCaptureStallError extends Error {
  readonly captureMode: CaptureSession["captureMode"];

  constructor(
    session: StalledSession,
    stallTimeoutMs: number,
    frameIndex: number,
    totalFrames: number,
  ) {
    const step = session.captureStep ? ` while ${session.captureStep}` : "";
    super(
      `[Render] Sequential ${captureModeLabel(session.captureMode)} capture stalled: ` +
        `no frame progress for ${stallTimeoutMs}ms (stuck at frame ${frameIndex}/${totalFrames}${step}). ` +
        STALL_ADVICE,
    );
    this.name = "SequentialCaptureStallError";
    this.captureMode = session.captureMode;
  }
}

export function raceAgainstStall<T>(
  promise: Promise<T>,
  deadlineMs: number,
  input: {
    session: StalledSession;
    frameIndex: number;
    totalFrames: number;
    stallTimeoutMs: number;
  },
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abortError = () =>
      new Error(
        `[Render] Sequential ${captureModeLabel(input.session.captureMode)} capture aborted ` +
          `while a capture call was in flight (frame ${input.frameIndex}/${input.totalFrames}).`,
      );
    if (signal?.aborted) {
      promise.catch(() => {});
      reject(abortError());
      return;
    }
    const clock = createStallClock();
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError());
    };
    const trip = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const { session, stallTimeoutMs, frameIndex, totalFrames } = input;
      reject(
        signal?.aborted
          ? abortError()
          : session.pageCrashed
            ? session.pageCrashed
            : answered
              ? new SequentialCaptureStallError(session, stallTimeoutMs, frameIndex, totalFrames)
              : new PageScriptBusyError(stallTimeoutMs, {
                  frameIndex,
                  totalFrames,
                  step: session.captureStep,
                  setting: "HF_DE_STALL_MS",
                }),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const deadline = Math.max(0, deadlineMs);
    // The page is asked PAGE_ANSWER_MS before the deadline, so the stall is named on time.
    const askAt = input.session.page
      ? Math.max(0, deadline - PAGE_ANSWER_MS)
      : Number.POSITIVE_INFINITY;
    let answered = !input.session.page;
    let asked = false;
    let askedAt = Number.POSITIVE_INFINITY;
    const ask = () => {
      asked = true;
      askedAt = performance.now();
      const done = () => void (answered = true);
      input.session.page?.evaluate(() => true).then(done, done);
    };
    const nextWait = (idle: number) =>
      Math.min((asked ? deadline : Math.min(askAt, deadline)) - idle, DE_STALL_POLL_MS);
    if (askAt === 0) ask();
    let wait = nextWait(0);
    const look = () => {
      const idle = clock.idle(wait);
      if (!asked && idle >= askAt) ask();
      if (idle >= deadline) {
        // A page asked late still gets its full PAGE_ANSWER_MS before it is called busy.
        const left = answered ? 0 : PAGE_ANSWER_MS - (performance.now() - askedAt);
        if (left <= 0) return trip();
        timer = setTimeout(trip, left);
        return;
      }
      wait = nextWait(idle);
      timer = setTimeout(look, wait);
    };
    timer = setTimeout(look, wait);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * The setup budget for opening a session, initializing it, and the deferred drawElement init.
 * It bounds each step, not setup as a whole: the clock drops a step longer than its suspend gap.
 */
export function createSessionInitBudget(input: {
  frameIndex: number;
  totalFrames: number;
  abortSignal: AbortSignal | undefined;
}): <T>(work: Promise<T>, stalled: StalledSession) => Promise<T> {
  const initStallMs = Math.max(SESSION_INIT_STALL_MS, resolveCaptureStallTimeoutMs());
  const setup = createStallClock();
  return (work, stalled) =>
    raceAgainstStall(
      work,
      initStallMs - setup.idle(0),
      {
        session: stalled,
        frameIndex: input.frameIndex,
        totalFrames: input.totalFrames,
        stallTimeoutMs: initStallMs,
      },
      input.abortSignal,
    );
}

/**
 * Pre-built ffmpeg streaming-encoder options, exactly matching the
 * second argument to `spawnStreamingEncoder`. The sequencer constructs
 * this from its in-scope preset / dimensions / quality fields and
 * passes it through so the stage doesn't have to reach back for the
 * preset's internal shape.
 */
export type StreamingEncoderOptions = Parameters<typeof spawnCaptureEncoder>[1];

export interface CaptureStreamingStageInput {
  fileServer: FileServerHandle;
  workDir: string;
  framesDir: string;
  videoOnlyPath: string;
  job: RenderJob;
  /**
   * `job.totalFrames` is `number | undefined` in the public type — the
   * sequencer narrows it via the probeStage result before calling here.
   */
  totalFrames: number;
  cfg: EngineConfig;
  /** Immutable route selected by the sequencer. */
  plan: SdrStreamingCapturePlan;
  log: ProducerLogger;
  probeSession: CaptureSession | null;
  /** For the spawn-failure log message context only. */
  outputFormat: string;
  /** Pre-built encoder options; passed straight to `spawnCaptureEncoder`. */
  streamingEncoderOptions: StreamingEncoderOptions;
  /**
   * What the parallel workers capture with — "drawElement", "BeginFrame" or
   * "screenshot" — for the stall message. The stage cannot see it (workers
   * open their own sessions), and the message used to hard-code
   * "drawElement", so screenshot-cohort stalls were triaged as drawElement
   * bugs. Defaults to a neutral label when the caller does not know.
   */
  parallelCaptureLabel?: string;
  buildCaptureOptions: () => CaptureOptions;
  createRenderVideoFrameInjector: () => BeforeCaptureHook | null;
  abortSignal: AbortSignal | undefined;
  assertNotAborted: () => void;
  onProgress?: ProgressCallback;
  /**
   * Mutated in place — static-dedup perf appended for the sequential session or
   * each parallel worker, aggregated into the `RenderPerfSummary` dedup block.
   * Same append-in-place contract as the disk-capture stage.
   */
  dedupPerfs: CapturePerfSummary[];
  observedModes?: ObservedCaptureModes;
  openAttempt?: OpenStallAttempt;
  knownBrowserRssMb?: number;
  knownSoftwareGpuVerified?: boolean;
}

/** Drain-side safety-net counters for the worker-encode loop (telemetry). */
export interface DeDrainStats {
  verifyChecked: number;
  verifyMinDb?: number;
  blankSuspects: number;
  blankDeterministicAccepts: number;
  blankRecaptures: number;
}

export type CaptureStreamingStageResult =
  | {
      /** Streaming path ran successfully — sequencer should skip the disk path AND Stage 5 encode. */
      success: true;
      /** Wall-clock ms for the encode phase (overlapped with capture; from the encoder's own report). */
      encodeMs: number;
      encoderDrainWaitMs?: number;
      videoEncoder: VideoEncoderSettings | undefined;
      probeSession: CaptureSession | null;
      lastBrowserConsole: string[];
      workerCount: number;
      /** Engine-resolved screenshot flag from the consumed sequential/probe session, when observed. */
      captureBeyondViewport?: boolean;
      /** Safety-net drain counters (worker-encode loop only; undefined elsewhere). */
      deDrainStats?: DeDrainStats;
    }
  | {
      /** Spawn failed (non-abort) — sequencer should fall back to the disk path. */
      success: false;
    };

// comparePictures lives in @hyperframes/engine (utils/psnr.ts) so the parallel
// disk-path verify (parallelCoordinator) and this drain guard share one
// comparison implementation.

// ── drawElement drain-time safety checks (ungated-release safety net) ──
// Shared by the sequential worker-encode loop and the interleaved parallel
// streaming drain (HF_DE_PARALLEL_STREAM): the guard is session-parameterized
// so each parallel worker's frames verify against ITS OWN session's
// pre-injection ground truth (all sessions arm the same K sample indices from
// CaptureOptions.compositionDurationSeconds, so every sample is checked by
// whichever worker owns that frame).
function createDrainFrameGuard(args: {
  log: CaptureStreamingStageInput["log"];
  stats: DeDrainStats;
  frameTime: (i: number) => number;
  overrides: CaptureOverrides | undefined;
}): (session: CaptureSession, idx: number, buf: Buffer) => Promise<Buffer> {
  const { log, stats, frameTime, overrides } = args;
  //
  // 1. Blank guard (worker-path analogue of the serial-path guard in
  //    frameCapture): drawElement intermittently returns an anomalously small
  //    blank frame with no throw. A frame far below the rolling-median byte
  //    size is re-captured once (verification-grade recapture — no dedup
  //    shortcut, no screenshot fallback); still blank → verification error.
  //    The floor only arms after 12 drained frames — early frames are covered
  //    by the PSNR verify samples rather than the size heuristic, which has
  //    no stable median yet.
  // 2. Self-verification: at K sampled indices, compare the DE frame against
  //    its pre-injection screenshot ground truth (session.deVerifyFrames).
  //    PSNR below HF_DE_VERIFY_MIN_DB (default 32; natural DE-vs-screenshot
  //    agreement measures ≥45, damage <30) → verification error.
  // A DrawElementVerificationError propagates to the orchestrator, which
  // re-renders the whole job via the screenshot path (never-wrong fallback).
  // Clamp to a defensible band: below ~10dB even severe damage passes (the
  // check stops meaning anything); above ~60dB natural DE-vs-screenshot
  // encoder differences (~45dB+) would force a screenshot fallback on every
  // verified render. Out-of-range or malformed values fall back to 32.
  // Single-sourced clamp (psnr.ts) so the disk and streaming verify paths can
  // never apply different PSNR floors to the same composition. The warn stays
  // here because only this path has a logger in scope.
  const verifyMinDb = resolveDeVerifyMinDb(overrides?.verifyMinDb);
  const requested = overrides?.verifyMinDb;
  if (requested !== undefined && requested !== verifyMinDb) {
    log.warn(`[Render] HF_DE_VERIFY_MIN_DB out of range [10,60]; using ${verifyMinDb}`, {
      raw: requested,
    });
  }
  const sizes: number[] = [];
  // Absolute floor lowers once a small frame proves deterministic (dark /
  // low-detail content), so a dark stretch doesn't re-capture every frame.
  let absFloor = 20_000;
  const blankFloor = (): number => {
    if (sizes.length < 12) return 0;
    const sorted = [...sizes].sort((x, y) => x - y);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    return Math.max(absFloor, median * 0.12);
  };
  let acceptedSmall: Buffer | null = null;
  return async (session: CaptureSession, idx: number, buf: Buffer): Promise<Buffer> => {
    if (overrides?.forceDrawElement !== true) {
      const floor = blankFloor();
      if (floor > 0 && buf.length < floor && acceptedSmall?.equals(buf)) {
        stats.blankSuspects += 1;
        stats.blankDeterministicAccepts += 1;
        // Identical to a small frame already proven deterministic (dark
        // clip-gap runs repeat the same bytes) — skip the recapture.
      } else if (floor > 0 && buf.length < floor) {
        stats.blankSuspects += 1;
        stats.blankRecaptures += 1;
        log.warn("[Render] drawElement blank-frame suspect; re-capturing", {
          frame: idx,
          bytes: buf.length,
          floor: Math.round(floor),
        });
        // Verification-grade recapture: NOT captureFrameToBufferPipelined,
        // whose static-dedup fast path and "No cached paint record" screenshot
        // fallback can both return a DIFFERENT frame's pixels at drain time
        // (dedup anchor runs ahead of the drain; the fallback screenshots the
        // injected canvas = last drawn DE frame). Any recapture failure is a
        // verification failure — fall back the whole render.
        let retryBuf: Buffer;
        try {
          retryBuf = await recaptureDrawElementFrameForVerify(session, idx, frameTime(idx));
        } catch (err) {
          throw new DrawElementVerificationError(
            `blank drawElement frame ${idx}: ${buf.length}B < floor ${Math.round(floor)}B and recapture failed (${err instanceof Error ? err.message : String(err)})`,
            { kind: "blank", frameIndex: idx },
          );
        }
        if (retryBuf.equals(buf)) {
          // Byte-identical on re-capture ⇒ deterministic content, not a
          // transient blank drop (those are intermittent by nature) — the
          // frame is legitimately small (dark / low-detail). Accept it;
          // deterministic damage classes are the PSNR self-verify's job.
          stats.blankDeterministicAccepts += 1;
          log.info("[Render] drawElement small frame is deterministic; accepted", {
            frame: idx,
            bytes: buf.length,
          });
          absFloor = Math.min(absFloor, Math.floor(buf.length / 2));
          acceptedSmall = buf;
        } else if (retryBuf.length < floor) {
          throw new DrawElementVerificationError(
            `blank drawElement frame ${idx}: ${buf.length}B (retry ${retryBuf.length}B) < floor ${Math.round(floor)}B`,
            { kind: "blank", frameIndex: idx },
          );
        } else {
          buf = retryBuf;
        }
      }
      sizes.push(buf.length);
      if (sizes.length > 60) sizes.shift();
    }
    await verifyDrawElementSample(session, idx, buf, { log, stats, verifyMinDb });
    return buf;
  };
}

/** At an armed sample index, a frame below the PSNR floor vs its pre-injection screenshot throws. */
export async function verifyDrawElementSample(
  session: CaptureSession,
  idx: number,
  buf: Buffer,
  ctx: {
    log: CaptureStreamingStageInput["log"];
    /** Telemetry counters; the stages that report none pass nothing. */
    stats?: Pick<DeDrainStats, "verifyChecked" | "verifyMinDb">;
    verifyMinDb: number;
  },
): Promise<void> {
  const { log, stats, verifyMinDb } = ctx;
  assertThreeDRedrawVerifiable(session);
  const truth = session.deVerifyFrames?.get(idx);
  if (!truth) return;
  let db: number;
  let worstAreaDb: number;
  try {
    ({ db, worstAreaDb } = await compareWithDeVerifyTruth(session, idx, buf, truth, verifyMinDb));
  } catch (err) {
    // Infrastructure failure (ffmpeg spawn/parse/tmpdir), not evidence of
    // damage — skip this sample rather than failing or falling back.
    log.warn("[Render] drawElement self-verify sample skipped (psnr infrastructure)", {
      frame: idx,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  const wholeFailed = db < verifyMinDb;
  if (wholeFailed || worstAreaDb < DE_VERIFY_MIN_AREA_DB) {
    const failedDb = wholeFailed ? db : worstAreaDb;
    const verifyThresholdDb = wholeFailed ? verifyMinDb : DE_VERIFY_MIN_AREA_DB;
    // Keep the mismatched pair for diagnosis (tmpdir; OS-reaped).
    const dumpDir = await mkdtemp(join(tmpdir(), "hf-de-verify-fail-")).catch(() => null);
    if (dumpDir) {
      await Promise.all([
        writeFile(join(dumpDir, `frame-${idx}-de.jpg`), buf),
        writeFile(
          join(dumpDir, `frame-${idx}-truth.jpg`),
          session.deVerifyFrames?.get(idx) ?? truth,
        ),
      ]).catch(() => {});
    }
    throw new DrawElementVerificationError(
      `drawElement self-verify failed at frame ${idx}: ${wholeFailed ? "" : "one area at "}${failedDb.toFixed(1)}dB < ${verifyThresholdDb}dB vs pre-injection screenshot${dumpDir ? ` (pair: ${dumpDir})` : ""}`,
      { kind: "psnr", frameIndex: idx, failedDb, verifyThresholdDb },
    );
  }
  if (stats) {
    stats.verifyChecked += 1;
    stats.verifyMinDb = stats.verifyMinDb === undefined ? db : Math.min(stats.verifyMinDb, db);
  }
  log.info("[Render] drawElement self-verify passed", {
    frame: idx,
    psnrDb: db === Infinity ? "inf" : Number(db.toFixed(1)),
    worstAreaDb: worstAreaDb === Infinity ? "inf" : Number(worstAreaDb.toFixed(1)),
  });
}

/** Frames drawElement cannot reproduce, and how to capture one by screenshot. */
interface RiskFrameCapture {
  frames: ReadonlySet<number>;
  /** Opens the screenshot session; it gets a no-progress window of its own, a browser launch is slow. */
  open: () => Promise<void>;
  capture: (frameIndex: number, time: number) => Promise<Buffer>;
  mode: () => string | undefined;
}

async function runWorkerEncodePipelineLoop(
  session: CaptureSession,
  totalFrames: number,
  job: CaptureStreamingStageInput["job"],
  currentEncoder: StreamingEncoder,
  reorderBuffer: ReturnType<typeof createFrameReorderBuffer>,
  assertNotAborted: () => void,
  onProgress: CaptureStreamingStageInput["onProgress"],
  log: CaptureStreamingStageInput["log"],
  stats: DeDrainStats,
  abortSignal: AbortSignal | undefined,
  resume: { from: number; written: number },
  risk?: RiskFrameCapture,
  observedModes?: ObservedCaptureModes,
): Promise<void> {
  /** A frame whose encode is in flight; `trusted` frames came from the screenshot session. */
  type Pending = { idx: number; encodeResult: Promise<Buffer>; trusted?: boolean };
  let prev: Pending | null = null;
  const frameTime = (i: number) => (i * job.config.fps.den) / job.config.fps.num;
  const guard = createDrainFrameGuard({
    log,
    stats,
    frameTime,
    overrides: session.config?.captureOverrides,
  });
  // Drain-time self-verification checks drawElement frames against a pre-injection screenshot;
  // a screenshot-session frame is that ground truth already.
  const guardFrame = (item: Pending, buf: Buffer): Promise<Buffer> =>
    item.trusted ? Promise.resolve(buf) : guard(session, item.idx, buf);
  const writeFrame = async (item: Pending, buf: Buffer): Promise<void> => {
    ensureFrameWritten(await currentEncoder.writeFrame(buf), item.idx, currentEncoder);
    observedModes?.frame(item.trusted ? risk?.mode() : session.captureMode);
  };
  const captureRisk = async (idx: number): Promise<Buffer> => {
    await raceAgainstStall(
      risk!.open(),
      stallTimeoutMs - quiet.idle(0),
      { session: OPENING_RISK_SESSION, frameIndex: idx, totalFrames, stallTimeoutMs },
      abortSignal,
    );
    quiet.reset();
    return raceAgainstStall(
      risk!.capture(idx, frameTime(idx)),
      stallTimeoutMs - quiet.idle(0),
      { session, frameIndex: idx, totalFrames, stallTimeoutMs },
      abortSignal,
    );
  };

  const stallTimeoutMs = resolveCaptureStallTimeoutMs();
  const quiet = createStallClock();
  const captureWithStallGuard = <T>(idx: number, promise: Promise<T>): Promise<T> =>
    raceAgainstStall(
      promise,
      stallTimeoutMs - quiet.idle(0),
      { session, frameIndex: idx, totalFrames, stallTimeoutMs },
      abortSignal,
    );

  const drainPrev = async (): Promise<void> => {
    if (!prev) return;
    // Observe aborts while parked here (the encode wait + ffmpeg write are the
    // longest stretch of the loop); without this an abort isn't seen until the
    // next produce iteration.
    assertNotAborted();
    const buf = await guardFrame(prev, await prev.encodeResult);
    await reorderBuffer.waitForFrame(prev.idx);
    await writeFrame(prev, buf);
    reorderBuffer.advanceTo(prev.idx + 1);
    job.framesRendered = prev.idx + 1;
    resume.written = prev.idx + 1;
    quiet.reset();
    reportFrameProgress(
      job,
      `Streaming frame ${prev.idx + 1}/${totalFrames}`,
      streamingCaptureProgress(prev.idx + 1, totalFrames),
      onProgress,
      prev.idx + 1,
      totalFrames,
    );
  };

  // Batch capture (HF_DE_BATCH=N, N>1, default 4 — validated +1.20x lossless on
  // the 19-comp gate): capture runs of consecutive frames in ONE CDP round-trip
  // each (in-page seek+paint+draw loop), amortizing protocol latency N-fold.
  // Batches break at static-dedup frames (skipped via lastEncodeResult reuse —
  // order-dependent) and at opt-in boundary-screenshot frames; those go through
  // the per-frame path unchanged. onBeforeCapture (video frame injection) needs
  // a node-side hook per frame → no batching. Kill switch: HF_DE_BATCH=0.
  const batchNRaw = Number(process.env.HF_DE_BATCH ?? "4");
  const batchN = Number.isFinite(batchNRaw) ? Math.floor(batchNRaw) : 4;
  const drainBatch = async (batch: Pending[]) => {
    for (const item of batch) {
      assertNotAborted();
      const buf = await guardFrame(item, await item.encodeResult);
      await reorderBuffer.waitForFrame(item.idx);
      await writeFrame(item, buf);
      reorderBuffer.advanceTo(item.idx + 1);
      job.framesRendered = item.idx + 1;
      resume.written = item.idx + 1;
      quiet.reset();
      reportFrameProgress(
        job,
        `Streaming frame ${item.idx + 1}/${totalFrames}`,
        streamingCaptureProgress(item.idx + 1, totalFrames),
        onProgress,
        item.idx + 1,
        totalFrames,
      );
    }
  };
  if (batchN > 1 && !session.onBeforeCapture) {
    const boundarySS = session.config?.captureOverrides?.boundaryScreenshots === true;
    const batchable = (f: number) =>
      !session.staticFrames?.has(f) &&
      !(boundarySS && session.clipBoundaryFrames?.has(f)) &&
      !risk?.frames.has(f);
    let prevBatch: Pending[] = [];
    let i = resume.from;
    while (i < totalFrames) {
      assertNotAborted();
      if (batchable(i)) {
        const idxs: number[] = [];
        while (idxs.length < batchN && i < totalFrames && batchable(i)) {
          idxs.push(i);
          i++;
        }
        // NOTE: draining the previous batch CONCURRENTLY with this capture
        // (kick the evaluate un-awaited, drain, then await) was prototyped and
        // REJECTED 2026-07-03: ~1.0–1.03× on medium/long comps but it perturbed
        // pixels on a deterministic comp (87dB vs ∞ noise floor — main-thread
        // contention shifting a paint-wait to the timeout path). Keep the
        // drain strictly between batch evaluates.
        const results = await captureWithStallGuard(
          idxs[0] ?? i,
          captureFramesBatchPipelined(session, idxs, idxs.map(frameTime)),
        );
        await drainBatch(prevBatch);
        prevBatch = results.map((r) => ({ idx: r.frameIndex, encodeResult: r.encodeResult }));
      } else if (risk?.frames.has(i)) {
        const buffer = await captureRisk(i);
        await drainBatch(prevBatch);
        prevBatch = [{ idx: i, encodeResult: Promise.resolve(buffer), trusted: true }];
        i++;
      } else {
        const { encodeResult } = await captureWithStallGuard(
          i,
          captureFrameToBufferPipelined(session, i, frameTime(i)),
        );
        await drainBatch(prevBatch);
        prevBatch = [{ idx: i, encodeResult }];
        i++;
      }
    }
    await drainBatch(prevBatch);
    return;
  }

  // On abort/throw the just-produced frame's encode is still in flight and never
  // awaited (it isn't `prev` yet); cleanupDrawElementWorkerEncode rejects it on
  // close. produceDrawElementFrame attaches a no-op catch to every encodeResult
  // at creation so that orphaned rejection is never an unhandled rejection — so
  // the loop needs no special guard here.
  for (let i = resume.from; i < totalFrames; i++) {
    assertNotAborted();
    if (risk?.frames.has(i)) {
      const buffer = await captureRisk(i);
      await drainPrev();
      prev = { idx: i, encodeResult: Promise.resolve(buffer), trusted: true };
      continue;
    }
    const time = frameTime(i);
    const { encodeResult } = await captureWithStallGuard(
      i,
      captureFrameToBufferPipelined(session, i, time),
    );
    await drainPrev();
    prev = { idx: i, encodeResult };
  }
  await drainPrev();
}

const STALL_RESUMES_BEFORE_FALLBACK = 3;

/** A sequential stall resumes at the first unwritten frame when frames landed since the last resume. */
function resumesAfterStall(
  error: unknown,
  abortSignal: AbortSignal | undefined,
  resume: { from: number; written: number },
  resumes: number,
): boolean {
  return (
    error instanceof SequentialCaptureStallError &&
    abortSignal?.aborted !== true &&
    resume.written > resume.from &&
    resumes < STALL_RESUMES_BEFORE_FALLBACK
  );
}

export async function runCaptureStreamingStage(
  input: CaptureStreamingStageInput,
): Promise<CaptureStreamingStageResult> {
  const {
    fileServer,
    workDir,
    framesDir,
    videoOnlyPath,
    job,
    totalFrames,
    cfg,
    plan,
    log,
    outputFormat,
    streamingEncoderOptions,
    buildCaptureOptions,
    createRenderVideoFrameInjector,
    abortSignal,
    assertNotAborted,
    onProgress,
    dedupPerfs,
  } = input;
  let { probeSession } = input;
  let { workerCount } = plan;
  const { forceScreenshot, forceParallelStream } = plan;
  let lastBrowserConsole: string[] = [];
  let deDrainStats: DeDrainStats | undefined;
  let captureBeyondViewport: boolean | undefined = probeSession?.options.captureBeyondViewport;

  // Derive a local cfg view rather than reading `forceScreenshot` from the
  // caller-owned `cfg`. The sequencer threads the resolved value via the
  // immutable plan; this keeps the engine-facing config a pure
  // pass-through.
  const captureCfg: EngineConfig =
    cfg.forceScreenshot === forceScreenshot ? cfg : { ...cfg, forceScreenshot };

  const createSegmentPool = (workers: number) =>
    createParallelSegmentEncoderPool({
      segmentDir: join(workDir, "parallel-segments"),
      extension: outputFormat,
      workerCount: workers,
      totalFrames,
      encoderOptions: streamingEncoderOptions,
      abortSignal,
      cfg,
    });
  let segmentPool: ParallelSegmentPool | null = shouldUseParallelSegmentEncoders({
    outputFormat,
    workerCount,
    totalFrames,
    useDrawElement: cfg.useDrawElement === true,
    enabled: cfg.captureOverrides?.parallelWebmSegments,
  })
    ? createSegmentPool(workerCount)
    : null;
  // Parallel segment encoders own contiguous per-worker slices, so interleaved
  // distribution only applies when workers share a single ordered encoder.
  const deParallelStream =
    !segmentPool && (forceParallelStream === true || process.env.HF_DE_PARALLEL_STREAM === "true");
  let segmentPoolClosed = false;

  let streamingEncoder: StreamingEncoder | null = null;
  let streamingEncoderClosed = false;
  input.openAttempt?.();

  if (!segmentPool) {
    try {
      streamingEncoder = await spawnCaptureEncoder(
        videoOnlyPath,
        streamingEncoderOptions,
        abortSignal,
        cfg,
      );
      assertNotAborted();
    } catch (err) {
      if (abortSignal?.aborted) {
        if (streamingEncoder && !streamingEncoderClosed) {
          await (streamingEncoder as StreamingEncoder).close().catch(() => {});
          streamingEncoderClosed = true;
        }
        throw err;
      }
      log.warn("[Render] Streaming encoder spawn failed; falling back to disk-frame encode.", {
        error: err instanceof Error ? err.message : String(err),
        outputFormat,
        workerCount,
        durationSeconds: job.duration,
      });
      return { success: false };
    }
  }

  try {
    // ── Streaming capture + encode (Stage 4 absorbs Stage 5) ──────────
    // Streaming encode is locked in here; capture retries may shrink
    // workerCount later, but must not grow a streaming render past one worker.
    const reorderBuffer = createFrameReorderBuffer(0, totalFrames);

    if (workerCount > 1) {
      if (probeSession) {
        captureBeyondViewport = probeSession.options.captureBeyondViewport;
        lastBrowserConsole = probeSession.browserConsoleBuffer;
        await closeCaptureSession(probeSession);
        probeSession = null;
      }
      // Parallel capture → streaming encode
      // HF_DE_PARALLEL_STREAM (manual opt-in) / forceParallelStream (router):
      // interleaved distribution — worker i takes frames i, i+N, i+2N… so the
      // ordered writer's reorder window is N frames and workers run in
      // lockstep instead of serializing behind contiguous ranges (see
      // distributeFramesInterleaved). Each worker runs the depth-2 pipelined
      // drawElement produce when its session initialized in drawelement mode.

      // Drain-time safety net for parallel drawElement frames: the SAME
      // blank-guard + PSNR self-verify the sequential worker-encode drain
      // runs, session-parameterized so each frame verifies against its
      // owning worker's pre-injection ground truth. A verification failure
      // rejects the worker, executeParallelCapture rethrows, and the
      // orchestrator's DrawElementVerificationError handler re-renders via
      // screenshot (post-#2026 it also reverts any worker inversion).
      // Intentionally ONE guard shared by all workers rather than one per
      // worker, so the rolling median it tracks is computed across every
      // worker's interleaved frames together — a better signal than
      // per-worker medians would be. This IS touched from concurrent workers
      // across real await points (recapture, PSNR), so the shared
      // `sizes`/`absFloor`/`acceptedSmall` state can interleave — safe by
      // construction rather than by single-threadedness: `absFloor` only
      // ratchets down (order-independent min), `sizes` is append-only (order
      // doesn't affect the median once ≥12 samples exist), and
      // `acceptedSmall`'s fast path only ever fires on exact byte-equality
      // against a buffer some worker already re-verified deterministic — so
      // whichever worker's buffer lands there, the equality check itself is
      // what re-validates it, not which worker wrote it (review).
      const parallelStats: DeDrainStats = {
        verifyChecked: 0,
        blankSuspects: 0,
        blankDeterministicAccepts: 0,
        blankRecaptures: 0,
      };
      const parallelGuard = createDrainFrameGuard({
        log,
        stats: parallelStats,
        frameTime: (i: number) => (i * job.config.fps.den) / job.config.fps.num,
        overrides: cfg.captureOverrides,
      });
      let parallelGuardRan = false;
      let writtenFrames = 0;
      let resumeFrom = 0;
      let resumes = 0;
      let memoryRetryUsed = false;
      let workerResults: Awaited<ReturnType<typeof executeParallelCapture>>;
      for (;;) {
        const remainingFrames = totalFrames - resumeFrom;
        const blockSize = deParallelStream
          ? resolveInterleaveBlockSize(remainingFrames, workerCount)
          : 1;
        const tasks = deParallelStream
          ? distributeFramesInterleaved(
              remainingFrames,
              workerCount,
              workDir,
              resumeFrom,
              blockSize,
            )
          : distributeFrames(remainingFrames, workerCount, workDir, resumeFrom);
        // The first guard or write failure aborts the drain queue so parked peers reject, not
        // deadlock.
        let parallelDrainError: Error | null = null;
        let stageOwnError: Error | null = null;
        let poolFailureAfterStall = false;
        const captureLabel = input.parallelCaptureLabel ?? "worker";
        let watchdogArmed = false;
        const stallController = new AbortController();
        const stallTimeoutMs = resolveCaptureStallTimeoutMs();
        let lastCapturedFrames = 0;
        const quiet = createStallClock();
        const parallelQueue = createOrderedFrameDrainQueue({
          startFrame: resumeFrom,
          endFrame: totalFrames,
          maxBufferedFrames: Math.max(workerCount * blockSize * 2, workerCount * 4, 16),
          maxBufferedBytes: 64 * 1024 * 1024,
          writeFrame: async (frameIndex, buffer) => {
            const encoder = streamingEncoder!;
            ensureFrameWritten(await encoder.writeFrame(buffer), frameIndex, encoder);
            writtenFrames = frameIndex + 1;
            quiet.reset();
          },
          onError: (e) => {
            parallelDrainError ??= e;
            stageOwnError ??= e;
            stallController.abort(e);
          },
        });
        const onFrameBuffer = async (
          frameIndex: number,
          buffer: Buffer,
          workerSession: CaptureSession,
        ): Promise<void> => {
          try {
            if (segmentPool) {
              await segmentPool.writeFrame(workerSession, frameIndex, buffer);
              quiet.reset();
              return;
            }
            if (deParallelStream && workerSession.captureMode === "drawelement") {
              parallelGuardRan = true;
              buffer = await parallelGuard(workerSession, frameIndex, buffer);
            }
            await parallelQueue.enqueue(frameIndex, buffer);
          } catch (err) {
            const e = err instanceof Error ? err : new Error(String(err));
            const refusedByOwnStallStop = e === stallController.signal.reason;
            if (!refusedByOwnStallStop && e !== parallelDrainError) stageOwnError ??= e;
            if (!parallelDrainError && !refusedByOwnStallStop) {
              parallelDrainError = e;
              if (segmentPool) stallController.abort(e);
              else parallelQueue.abort(e);
            }
            throw e;
          }
        };

        const workerPhases = new Map<number, string>();
        const phaseDetail = (phase: ParallelWorkerPhaseDiagnostic) =>
          `phase=${phase.phase} frame=${phase.frameIndex ?? "n/a"} step=${phase.readStep?.() ?? "n/a"} ` +
          `browser=${phase.browserExecutable} version=${phase.browserVersion} ` +
          `CanvasDrawElement=${phase.canvasDrawElement} gpu=${phase.gpuBackend}`;
        const phaseSummary = () =>
          [...workerPhases.entries()]
            .sort(([left], [right]) => left - right)
            .map(([workerId, detail]) => `worker=${workerId} ${detail}`)
            .join("; ");
        let stalled = false;
        const budget = () =>
          stallBudgetMs(
            stallTimeoutMs,
            resumeFrom + lastCapturedFrames,
            captureLabel === "BeginFrame",
            cfg,
          );
        const trip = () => {
          stalled = true;
          const stallErr = new ParallelCaptureStallError({
            variant: "drain",
            captureLabel,
            stallTimeoutMs: budget(),
            lastCapturedFrames: resumeFrom + lastCapturedFrames,
            totalFrames,
            phaseSummary: phaseSummary(),
          });
          parallelQueue.abort(stallErr);
          stallController.abort(stallErr);
        };
        const pollMs = Math.min(budget(), DE_STALL_POLL_MS);
        const stallTimer = setInterval(() => {
          if (watchdogArmed && quiet.idle(pollMs) > budget()) trip();
        }, pollMs);
        const resumeWithWorkers = async (nextWorkers: number, why: string) => {
          if (segmentPool) await segmentPool.abortAll();
          else await parallelQueue.waitForInFlightWrite();
          const from = segmentPool
            ? "restarting from frame 0"
            : "resuming from the first unwritten frame";
          log.warn(`[Render] ${why}; ${from} with fewer workers.`, {
            fromWorkers: tasks.length,
            toWorkers: nextWorkers,
            resumeFrom: writtenFrames,
          });
          workerCount = nextWorkers;
          resumeFrom = writtenFrames;
          if (segmentPool) segmentPool = createSegmentPool(nextWorkers);
        };
        const attemptSignal = input.openAttempt?.(abortSignal) ?? abortSignal;
        const cancelOrStall = () => (abortSignal?.aborted ? stallController.abort() : trip());
        if (attemptSignal?.aborted) cancelOrStall();
        else attemptSignal?.addEventListener("abort", cancelOrStall, { once: true });

        try {
          workerResults = await executeParallelCapture(
            fileServer.url,
            workDir,
            tasks,
            buildCaptureOptions(),
            createRenderVideoFrameInjector,
            stallController.signal,
            (progress) => {
              if (progress.latestWorkerPhase) {
                const phase = progress.latestWorkerPhase;
                workerPhases.set(phase.workerId, phaseDetail(phase));
                if (phase.phase === "frame_capture" && !watchdogArmed) {
                  watchdogArmed = true;
                  quiet.reset();
                }
                log.info("[Render] Parallel capture worker phase", {
                  workerId: phase.workerId,
                  phase: phase.phase,
                  frameIndex: phase.frameIndex,
                  browserExecutable: phase.browserExecutable,
                  browserVersion: phase.browserVersion,
                  canvasDrawElement: phase.canvasDrawElement,
                  gpuBackend: phase.gpuBackend,
                });
                reportWorkerStartup(job, progress, onProgress);
                return;
              }
              if (progress.capturedFrames > lastCapturedFrames) {
                lastCapturedFrames = progress.capturedFrames;
                quiet.reset();
                watchdogArmed = true;
              }
              const doneFrames = resumeFrom + progress.capturedFrames;
              job.framesRendered = doneFrames;
              reportFrameProgress(
                job,
                `Streaming frame ${doneFrames}/${totalFrames} (${workerCount} workers)`,
                streamingCaptureProgress(doneFrames, totalFrames),
                onProgress,
                doneFrames,
                totalFrames,
              );
            },
            onFrameBuffer,
            // Interleaved DE workers each get their own browser process: co-tenant pages starve
            // each other's paint events.
            deParallelStream ? { ...captureCfg, enableBrowserPool: false } : captureCfg,
            {
              // A worker died: release parked peers with its original failure, not the stall the
              // watchdog raises later.
              onWorkerOperation: (phase) => workerPhases.set(phase.workerId, phaseDetail(phase)),
              onWorkerFailure: (failure) => {
                if (parallelDrainError) return;
                parallelDrainError = failure;
                poolFailureAfterStall = stalled;
                if (segmentPool) stallController.abort(failure);
                else parallelQueue.abort(failure);
              },
              knownBrowserRssMb: memoryRetryUsed ? undefined : input.knownBrowserRssMb,
              knownSoftwareGpuVerified: memoryRetryUsed
                ? undefined
                : input.knownSoftwareGpuVerified,
            },
          );
          if (!segmentPool) await parallelQueue.flush();
        } catch (err) {
          input.observedModes?.addPool(err);
          // A page the pool found busy is the verdict over a resume; a failure of the stage's own still comes first.
          const poolChoseDrainError =
            parallelDrainError === null ||
            (err instanceof Error && err.cause === parallelDrainError);
          if (
            !stageOwnError &&
            abortSignal?.aborted !== true &&
            poolChoseDrainError &&
            isPageBusyOnly(err)
          ) {
            if (!segmentPool && parallelQueue.isWriting())
              await parallelQueue.waitForInFlightWrite();
            const verdict = captureFailureBeforeClose(
              stageOwnError ?? err,
              segmentPool?.failedEncoder() ?? streamingEncoder,
            );
            // Browsers sharing the CPUs can push a slow page past the limit: blame the page only when busy alone.
            if (tasks.length > 1 && verdict === err) {
              await resumeWithWorkers(
                1,
                "The composition's script kept the page busy beside other browsers",
              );
              continue;
            }
            throw poolFailure(verdict, lastBrowserConsole);
          }
          const drainFailure =
            poolChoseDrainError && isPageBusyOnly(parallelDrainError) ? err : parallelDrainError;
          // A wedged worker loses nothing already written: fresh workers continue from the first
          // unwritten frame. A stall before any new frame landed or while FFmpeg itself is blocked
          // writing falls through.
          if (
            !segmentPool &&
            stalled &&
            !stageOwnError &&
            abortSignal?.aborted !== true &&
            !parallelQueue.isWriting() &&
            writtenFrames > resumeFrom &&
            resumes < STALL_RESUMES_BEFORE_FALLBACK
          ) {
            await parallelQueue.waitForInFlightWrite();
            log.warn("[Render] Parallel capture stalled; resuming from the first unwritten frame", {
              resumeFrom: writtenFrames,
              totalFrames,
              workerPhases: phaseSummary(),
            });
            resumeFrom = writtenFrames;
            resumes++;
            continue;
          }
          // The pool stopped itself before memory ran out: a screenshot capture resumes once with the browsers
          // that fit. A second stop fails, marked so that the caller does not render again.
          const stop = parallelDrainError ?? err;
          const memoryStop =
            abortSignal?.aborted !== true &&
            captureLabel === "screenshot" &&
            classifyCaptureFailure(stop).kind === "memory_exhaustion";
          const fitWorkers =
            memoryStop && !memoryRetryUsed ? captureMemoryRetryWorkers(stop) : undefined;
          if (workerCount > 1 && fitWorkers !== undefined) {
            memoryRetryUsed = true;
            await resumeWithWorkers(
              Math.min(fitWorkers, workerCount - 1),
              "Capture stopped before memory ran out",
            );
            continue;
          }
          if (memoryStop && memoryRetryUsed) {
            const failure = poolFailure(stop, lastBrowserConsole);
            if (failure instanceof CaptureStageError) failure.memoryRetryUsed = true;
            throw failure;
          }
          // Surface the TYPED drain error (DrawElementVerificationError) so the
          // orchestrator's verify-retry handler recognizes it — the worker pool
          // flattens worker errors into a plain message string.
          if (stageOwnError) throw poolFailure(stageOwnError, lastBrowserConsole);
          if (drainFailure && !poolFailureAfterStall)
            throw poolFailure(drainFailure, lastBrowserConsole);
          // A watchdog trip rejects the pool with a generic string; replace it with the typed stall error.
          if (stalled && abortSignal?.aborted !== true) {
            throw new ParallelCaptureStallError({
              variant: "pool",
              captureLabel,
              stallTimeoutMs: budget(),
              lastCapturedFrames: resumeFrom + lastCapturedFrames,
              totalFrames,
              phaseSummary: phaseSummary(),
            });
          }
          if (drainFailure) throw poolFailure(drainFailure, lastBrowserConsole);
          throw poolFailure(err, lastBrowserConsole);
        } finally {
          clearInterval(stallTimer);
          attemptSignal?.removeEventListener("abort", cancelOrStall);
        }
        if (parallelDrainError) throw poolFailure(parallelDrainError, lastBrowserConsole);
        break;
      }
      pushWorkerDedupPerfs(workerResults, dedupPerfs);
      input.observedModes?.addPool(workerResults);
      const workerPageErrors: string[] = [];
      pushWorkerPageErrors(workerResults, workerPageErrors);
      if (parallelGuardRan) {
        deDrainStats = parallelStats;
      }

      lastBrowserConsole = withWorkerPageErrors(lastBrowserConsole, workerPageErrors);
    } else {
      // Sequential capture → streaming encode

      const resume = { from: 0, written: 0 };
      let resumes = 0;
      for (;;) {
        const videoInjector = createRenderVideoFrameInjector();
        const withinInitBudget = createSessionInitBudget({
          frameIndex: resume.from,
          totalFrames,
          abortSignal,
        });
        const openSession = async (): Promise<CaptureSession> => {
          assertNotAborted();
          return openCaptureSessionWithinBudget(
            withinInitBudget,
            createCaptureSession(fileServer.url, framesDir, buildCaptureOptions(), videoInjector, {
              ...captureCfg,
              signal: abortSignal,
            }),
          );
        };
        const session = probeSession ?? (await openSession());
        captureBeyondViewport = session.options.captureBeyondViewport;
        if (probeSession) {
          await prepareCaptureSessionForReuse(session, framesDir, videoInjector);
          probeSession = null;
        }
        // The screenshot capture of today: same config with fast capture off. Its frames are not
        // consecutive, so static-frame reuse is off.
        let riskSession: CaptureSession | null = null;
        // A stalled attempt stops waiting on an open still in flight; that session closes itself.
        let attemptClosed = false;
        const openRiskSession = async (): Promise<CaptureSession> => {
          const opened = await createCaptureSession(
            fileServer.url,
            framesDir,
            buildCaptureOptions(),
            createRenderVideoFrameInjector(),
            {
              ...captureCfg,
              useDrawElement: false,
              staticFrameDedup: false,
              enableBrowserPool: false,
              signal: abortSignal,
            },
          );
          if (attemptClosed) {
            await closeCaptureSession(opened);
            throw new Error("[Render] Capture attempt ended while its screenshot session opened");
          }
          riskSession = opened;
          await initializeSession(opened);
          input.observedModes?.session(opened.captureMode);
          return opened;
        };

        let resumed = false;
        try {
          if (!session.isInitialized) {
            await withinInitBudget(initializeSession(session), session);
          }
          // Probe-initialized video comps defer verification + canvas injection
          // until the injector exists (attached by prepareCaptureSessionForReuse
          // above) — complete it now so drawElement runs VERIFIED on video comps.
          await withinInitBudget(completeDeferredDrawElementInit(session), session);
          input.observedModes?.session(session.captureMode);
          assertNotAborted();
          lastBrowserConsole = session.browserConsoleBuffer;
          input.openAttempt?.();

          if (session.workerEncodeEnabled) {
            // Worker-encode pipeline: depth-2. Frame N's in-page Worker encodes
            // while frame N+1's main thread does seek+paint+drawElement+kick.
            deDrainStats ??= {
              verifyChecked: 0,
              blankSuspects: 0,
              blankDeterministicAccepts: 0,
              blankRecaptures: 0,
            };
            const riskFrames = session.deRiskFrames;
            await runWorkerEncodePipelineLoop(
              session,
              totalFrames,
              job,
              streamingEncoder!,
              reorderBuffer,
              assertNotAborted,
              onProgress,
              log,
              deDrainStats,
              abortSignal,
              resume,
              riskFrames && riskFrames.size > 0
                ? {
                    frames: riskFrames,
                    // Opened on the first risk frame, in a browser of its own: pages sharing a
                    // browser share a compositor, which starves the drawElement page's paint events.
                    open: async () => {
                      riskSession ??= await openRiskSession();
                    },
                    capture: async (frameIndex, time) =>
                      (await captureFrameToBuffer(riskSession!, frameIndex, time)).buffer,
                    mode: () => riskSession?.captureMode,
                  }
                : undefined,
              input.observedModes,
            );
          } else {
            const stallTimeoutMs = resolveCaptureStallTimeoutMs();
            const verifyMinDb = resolveDeVerifyMinDb(cfg.captureOverrides?.verifyMinDb);
            let lastProgressAt = Date.now();
            for (let i = resume.from; i < totalFrames; i++) {
              assertNotAborted();
              const time = (i * job.config.fps.den) / job.config.fps.num;
              const budget = stallBudgetMs(
                stallTimeoutMs,
                i,
                session.captureMode === "beginframe",
                cfg,
              );
              const { buffer } = await raceAgainstStall(
                captureFrameToBuffer(session, i, time),
                budget - (Date.now() - lastProgressAt),
                { session, frameIndex: i, totalFrames, stallTimeoutMs: budget },
                abortSignal,
              );
              await verifyDrawElementSample(session, i, buffer, { log, verifyMinDb });
              await reorderBuffer.waitForFrame(i);
              const encoder = streamingEncoder!;
              ensureFrameWritten(await encoder.writeFrame(buffer), i, encoder);
              input.observedModes?.frame(session.captureMode);
              reorderBuffer.advanceTo(i + 1);
              job.framesRendered = i + 1;
              resume.written = i + 1;
              lastProgressAt = Date.now();

              const progress = streamingCaptureProgress(i + 1, totalFrames);

              // Keep status cadence identical to disk sequential capture; the
              // capture error wrapper below must remain separate from finally so it
              // can throw with the browser console before encoder cleanup runs.
              // fallow-ignore-next-line code-duplication
              reportFrameProgress(
                job,
                `Streaming frame ${i + 1}/${totalFrames}`,
                Math.round(progress),
                onProgress,
                i + 1,
                totalFrames,
              );
            }
          }
          // Capture the session's static-dedup perf before close (counters valid
          // only while the session is live).
          retainCapturePerf(dedupPerfs, getCapturePerfSummary(session));
          // This must mirror disk capture: catch wraps the original failure with
          // browser diagnostics, finally only handles cleanup.
          // fallow-ignore-next-line code-duplication
        } catch (caught) {
          const error = captureFailureBeforeClose(caught, streamingEncoder, session);
          lastBrowserConsole = session.browserConsoleBuffer;
          if (!resumesAfterStall(error, abortSignal, resume, resumes)) {
            throw wrapCaptureStageError(error, lastBrowserConsole);
          }
          log.warn("[Render] Sequential capture stalled; resuming from the first unwritten frame", {
            resumeFrom: resume.written,
            totalFrames,
          });
          resume.from = resume.written;
          resumes++;
          resumed = true;
          input.openAttempt?.();
        } finally {
          attemptClosed = true;
          // Keep the latest console buffer for success and cleanup-error summaries.
          lastBrowserConsole = session.browserConsoleBuffer;
          await closeCaptureSession(session);
          if (riskSession) await closeCaptureSession(riskSession);
        }
        if (!resumed) break;
      }
    }

    // Close encoder and get result
    const encodeFrom = job.progress;
    const encodeResult = segmentPool
      ? await (async () => {
          segmentPoolClosed = true;
          return segmentPool.finalize(videoOnlyPath, totalFrames, (frames) =>
            reportEncodeProgress(job, frames, totalFrames, onProgress, encodeFrom),
          );
        })()
      : await (async () => {
          const result = await streamingEncoder!.close((frames) =>
            reportEncodeProgress(job, frames, totalFrames, onProgress, encodeFrom),
          );
          streamingEncoderClosed = true;
          return result;
        })();
    assertNotAborted();

    if (!encodeResult.success) {
      throw encoderFailureError("Streaming encode failed", encodeResult);
    }
    reportEncodeProgress(job, totalFrames, totalFrames, onProgress, encodeFrom);

    return {
      success: true,
      encodeMs: encodeResult.durationMs,
      encoderDrainWaitMs: encodeResult.drainWaitMs,
      videoEncoder: encodeResult.encoder,
      probeSession,
      lastBrowserConsole,
      workerCount,
      deDrainStats,
      captureBeyondViewport,
    };
  } finally {
    // Defensive cleanup: if the streaming branch threw before
    // currentEncoder.close() (e.g. capture failure, abort, broken pipe),
    // the ffmpeg subprocess would otherwise leak. close() is idempotent so
    // this is safe to call alongside the success-path close — we just gate
    // on the flag to avoid redundant work.
    if (segmentPool && !segmentPoolClosed) {
      try {
        await segmentPool.abortAll();
      } catch (err) {
        log.warn("segmentPool defensive abort failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (streamingEncoder && !streamingEncoderClosed) {
      try {
        await streamingEncoder.close();
      } catch (err) {
        log.warn("streamingEncoder defensive close failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}
