import { afterAll, beforeEach, describe, expect, it, mock, setSystemTime, vi } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixtureRoot = mkdtempSync(join(tmpdir(), "hf-stage-test-"));
const framesDir = join(fixtureRoot, "frames");
afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));
import { CaptureFailure, isPageBusyOnly } from "@hyperframes/engine";
import {
  isPageScriptBusyError,
  PageScriptBusyError,
} from "../../../../../engine/src/services/pageResponsiveness.js";
import { CaptureStageError, getCaptureStageBrowserConsole } from "../captureStageError.js";
import { encoderFailureError } from "../encoderInterruption.js";
import { createCapturePlan } from "../capturePlan.js";
import { ObservedCaptureModes } from "../perfSummary.js";
import type { CaptureHdrStageInput } from "./captureHdrStage.js";

type MinimalEngineConfig = {
  forceScreenshot: boolean;
  ffmpegStreamingTimeout: number;
  beginFrameFirstFrameDeadlineMs?: number;
  lowMemoryMode?: boolean;
};

let encoderExited = false;
const writeFrame = mock((_buffer: Buffer) => true);
const closeEncoder = mock(async () => ({
  success: true,
  durationMs: 123,
  fileSize: 42,
  drainWaitMs: 7,
}));
const spawnStreamingEncoder = mock(async () => ({
  writeFrame,
  close: closeEncoder,
  getExitStatus: () => (encoderExited ? "error" : "success"),
  getExitError: () => undefined,
}));
let failCaptureFrameToBuffer = false;
let failInitializeSession = false;
let hangParallelUntilAbort = false;
let hangAbortCause: Error | undefined;
// Parallel capture that writes this many frames, then wedges until aborted: on its first attempt,
// or a list with each attempt's count (an attempt past the list completes).
let stallParallelAfterFrames: number | number[] | null = null;
let parallelAttempts = 0;
const distributeCalls: Array<{ frames: number; rangeStart: number }> = [];
const distributeBlockSizes: number[] = [];
const reorderStarts: number[] = [];
const reorderMaxFrames: Array<number | undefined> = [];
const distributeWorkers: number[] = [];
// Parallel capture that writes `after` frames of the range it was given, then fails the pool with
// `failure`, or wedges when the entry has none: one entry per attempt, an attempt past the list completes.
let parallelStops: Array<{ after: number; failure?: Error; pool?: Error }> | null = null;
/** What a scripted pool that finishes returns. */
let parallelResults: unknown[] = [];
const parallelIsScripted = () => stallParallelAfterFrames !== null || parallelStops !== null;
// Which phase the wedged worker reports. frame_capture = past init, wedged in
// a capture call (the watchdog's job); session_init = still booting (not).
let hangParallelPhase: "session_init" | "frame_capture" = "frame_capture";
let finishPendingWrite: (() => Promise<void>) | undefined;
let scriptedPoolFailure: ScriptedPoolFailure | undefined;
// The engine shortens the caller's tasks when it runs fewer browsers than asked for.
let poolRuns: number | undefined;
let workerFailurePageErrors: string[] = [];
// Parallel capture that reports this many frames, advancing the clock by parallelFrameMs each.
let parallelFrames = 0;
let parallelFrameMs = 0;
// Slow parallel capture on a virtual clock: one frame per 2 s, `slowTotal` frames, stops on abort.
let slowParallel = false;
let slowTotal = 0;
let virtualNow = 0;
let injectedWorkerFailure: Error | null = null;
const reorderAbortCalls: unknown[] = [];
let hangSequentialUntilStall = false;
// Sequential capture that wedges the first `hangsLeft` times it is asked for frame `hangAtFrame`.
let hangAtFrame: number | null = null;
let hangsLeft = 0;
const hangOnceAt = new Set<number>();
const capturedFrames: number[] = [];
let sessionsCreated = 0;
const hangsAt = (frameIndex: number): boolean => {
  capturedFrames.push(frameIndex);
  if (hangOnceAt.delete(frameIndex)) return true;
  if (hangAtFrame !== frameIndex || hangsLeft === 0) return false;
  hangsLeft--;
  return true;
};
let sessionWorkerEncodeEnabled = false;
let captureSessionMode: "drawelement" | "screenshot" | "beginframe" = "drawelement";
// Frames the drawElement session hands to a screenshot session, and the batches it was asked for.
let sessionRiskFrames: Set<number> | undefined;
let batchesRequested: number[][] | null = null;
// A session with a before-capture hook (video frames) captures one frame at a time.
let sessionHasBeforeCapture = false;
const deFrame = (index: number) =>
  Buffer.concat([Buffer.from(`de${index}:`), Buffer.alloc(30_000)]);
// The screenshot session for risk frames never finishes opening; the capture session never initialises.
let hangRiskSessionOpen = false;
// The capture session's own open answers only when the test settles it.
let primaryOpen: Promise<unknown> | null = null;
let lastCreateSessionSignal: AbortSignal | undefined;
let hangInitializeSession = false;
let failPrepareCaptureSessionForReuse = false;
let initializeSessionErrorMessage = "initialize failed";
const browserConsoleBuffer = ["[FrameCapture:ERROR] page.goto failed"];
const concatVideoFiles = mock(async (inputs: string[], outputPath: string) => {
  writeFileSync(outputPath, Buffer.from(inputs.join(",")));
  return { success: true, outputPath };
});
let parallelSegmentReplay: Array<{ session: unknown; start: number; end: number }> | null = null;
const contiguousDistributeCalls: Array<{ frames: number; workers: number; rangeStart: number }> =
  [];
const closeCaptureSession = mock(async () => {});
beforeEach(() => {
  for (const spy of [
    writeFrame,
    closeEncoder,
    spawnStreamingEncoder,
    closeCaptureSession,
    concatVideoFiles,
  ])
    spy.mockClear();
  parallelSegmentReplay = null;
  contiguousDistributeCalls.length = 0;
});
class DrawElementVerificationError extends Error {
  constructor(message: string, details?: object) {
    super(message);
    Object.assign(this, details);
  }
}
// Ground truth the drawElement session arms, and the PSNR the fake comparison reports per frame.
let sessionVerifyFrames: Map<number, Buffer> | undefined;
let samplePsnr = (_frame: Buffer) => 50;
let sampleWorstArea = Infinity;
const psnrCalls: number[] = [];

async function replaySlowCapture(
  signal: AbortSignal | undefined,
  onProgress: ((progress: unknown) => void) | undefined,
): Promise<never[]> {
  for (let frame = 1; frame <= slowTotal; frame++) {
    if (signal?.aborted) throw new Error("[Parallel] Capture failed: aborted");
    virtualNow += 2_000;
    onProgress?.({
      totalFrames: slowTotal,
      capturedFrames: frame,
      activeWorkers: 2,
      workerProgress: new Map(),
    });
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return [];
}

// Writes frames to the ordered writer from the range the stage last asked for, then wedges until
// aborted, as stallParallelAfterFrames says.
async function replayStalledCapture(
  signal: AbortSignal | undefined,
  onProgress: ((progress: unknown) => void) | undefined,
  onFrameBuffer: ((frame: number, buffer: Buffer, session: unknown) => Promise<void>) | undefined,
): Promise<never[]> {
  const { frames, rangeStart } = distributeCalls[distributeCalls.length - 1]!;
  const attempt = ++parallelAttempts;
  const plan = stallParallelAfterFrames!;
  const after = Array.isArray(plan) ? plan[attempt - 1] : attempt === 1 ? plan : undefined;
  const wedges = after !== undefined && after < frames;
  const end = rangeStart + (wedges ? after : frames);
  const progress = (capturedFrames: number, extra = {}) =>
    onProgress?.({
      totalFrames: frames,
      capturedFrames,
      activeWorkers: 1,
      workerProgress: new Map(),
      ...extra,
    });
  progress(0, {
    latestWorkerPhase: {
      workerId: 0,
      phase: "frame_capture",
      browserExecutable: "chrome",
      browserVersion: "Chrome/152.0.7977.30",
      canvasDrawElement: false,
      gpuBackend: "swiftshader",
    },
  });
  for (let frame = rangeStart; frame < end; frame++) {
    await onFrameBuffer?.(frame, Buffer.from(`f${frame}`), { captureMode: "beginframe" });
    progress(frame - rangeStart + 1);
  }
  if (wedges) await rejectWhenAborted(signal);
  return [];
}

async function replayParallelSegments(
  onFrameBuffer: ((frame: number, buffer: Buffer, session: unknown) => Promise<void>) | undefined,
): Promise<never[]> {
  for (const slice of parallelSegmentReplay ?? []) {
    for (let frame = slice.start; frame < slice.end; frame++) {
      await onFrameBuffer?.(frame, Buffer.from(`f${frame}`), slice.session);
    }
  }
  return [];
}

function replayParallelFrameTicks(onProgress: ((progress: unknown) => void) | undefined): void {
  const report = (capturedFrames: number, phase?: string) =>
    onProgress?.({
      totalFrames: parallelFrames,
      capturedFrames,
      activeWorkers: 2,
      workerProgress: new Map(),
      latestWorkerPhase: phase && {
        workerId: 0,
        phase,
        browserExecutable: "chrome",
        browserVersion: "Chrome/152.0.7977.30",
        canvasDrawElement: true,
        gpuBackend: "swiftshader",
      },
    });
  report(0, "browser_launch");
  report(0, "frame_capture");
  let now = Date.now();
  for (let frame = 1; frame <= parallelFrames; frame++) {
    now += parallelFrameMs;
    setSystemTime(now);
    report(frame);
  }
  setSystemTime();
}

// Replays parallelStops: the failure reaches the worker-failure hook, then the pool rejects.
// A peer's protocol timeout reaches the hook first; the pool then names the busy page.
type WorkerFailureHooks = { onWorkerFailure?: (failure: Error) => void };

const rejectAfterWorkerTransient: ScriptedPoolFailure = async (hooks) => {
  // One worker's Chrome died: the hook gets the original failure, then the pool rejects with its flattened summary.
  // That order is the engine's, pinned by parallelCoordinator.test.ts "createPoolFailureHandler"; this only replays it.
  const { CaptureFailure } = await import("@hyperframes/engine");
  injectedWorkerFailure = new CaptureFailure({
    kind: "transient_browser",
    message: "Protocol error (Page.captureScreenshot): Target closed",
    pageErrorLines: workerFailurePageErrors,
  });
  hooks?.onWorkerFailure?.(injectedWorkerFailure);
  throw new CaptureFailure({
    kind: "transient_browser",
    message:
      "[Parallel] Capture failed: Worker 1: Target closed; diagnostics: [Browser:ERROR] ENOENT",
    cause: injectedWorkerFailure,
  });
};

type ScriptedPoolFailure = (
  hooks?: WorkerFailureHooks,
  onFrameBuffer?: (frame: number, buffer: Buffer, session: unknown) => Promise<void>,
  signal?: AbortSignal,
  onProgress?: (progress: unknown) => void,
) => Promise<never>;

const POOL_DIAGNOSTICS = [
  { workerId: 0, framesCaptured: 3, startFrame: 0, endFrame: 50, lines: ["busy"] },
  { workerId: 1, framesCaptured: 5, startFrame: 50, endFrame: 100, lines: ["stopped"] },
];

// The engine hands its hook the failure it reports: here a page found busy, with no stall timer of the caller's.
async function rejectWithBusyPage(hooks?: WorkerFailureHooks): Promise<never> {
  const { CaptureFailure } = await import("@hyperframes/engine");
  const busy = new CaptureFailure({
    kind: "authoring",
    message: "busy",
    cause: new PageScriptBusyError(45_000, { step: "seeking the timeline" }),
  });
  hooks?.onWorkerFailure?.(busy);
  throw new CaptureFailure({
    kind: "authoring",
    message: "[Parallel] Capture failed: Worker 0: busy",
    cause: busy,
    workerDiagnostics: POOL_DIAGNOSTICS,
  });
}

// A frame landed, the stage's stall stop fired, and a worker handed over a frame after it: the queue refuses it.
const rejectWithBusyPageAfterTheStageStalls: ScriptedPoolFailure = async (
  hooks,
  onFrameBuffer,
  signal,
  onProgress,
) => {
  onProgress?.({
    totalFrames: 100,
    capturedFrames: 1,
    activeWorkers: 2,
    workerProgress: new Map(),
  });
  await onFrameBuffer?.(0, Buffer.from("0"), {});
  await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
  await onFrameBuffer?.(1, Buffer.from("1"), {}).catch(() => {});
  return rejectWithBusyPage(hooks);
};

// One attempt: a frame lands, the next frame's write fails, then the stage's stall stop fires; a resume would succeed.
let failedWriteThenStalled = false;
const failAWriteThenStall: ScriptedPoolFailure = async (
  _hooks,
  onFrameBuffer,
  _signal,
  onProgress,
) => {
  if (failedWriteThenStalled) return [] as never;
  failedWriteThenStalled = true;
  reorderAbortCalls.length = 0;
  onProgress?.({
    totalFrames: 100,
    capturedFrames: 1,
    activeWorkers: 2,
    workerProgress: new Map(),
  });
  await onFrameBuffer?.(0, Buffer.from("0"), {});
  writeFrame.mockImplementationOnce(() => {
    throw new Error("FFmpeg stdin closed");
  });
  await onFrameBuffer?.(1, Buffer.from("1"), {}).catch(() => {});
  while (reorderAbortCalls.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  throw new Error("[Parallel] Capture failed: stalled");
};

// A busy page reached the hook first, but the pool found another worker failed of something else.
async function busyAmongOthers(): Promise<[hooked: Error, pool: Error]> {
  const { CaptureFailure } = await import("@hyperframes/engine");
  const busy = new CaptureFailure({
    kind: "authoring",
    message: "busy",
    cause: new PageScriptBusyError(45_000),
  });
  const pool = new CaptureFailure({
    kind: "authoring",
    message: "[Parallel] Capture failed: Worker 0: busy; Worker 1: Target closed",
    cause: busy,
    pageBusy: false,
  });
  return [busy, pool];
}

const rejectWithBusyAmongOthers: ScriptedPoolFailure = async (hooks) => {
  const [busy, pool] = await busyAmongOthers();
  hooks?.onWorkerFailure?.(busy);
  throw pool;
};

async function workerTransient(): Promise<[hooked: Error, pool: Error]> {
  const { CaptureFailure } = await import("@hyperframes/engine");
  return [
    new CaptureFailure({ kind: "transient_browser", message: "Target closed" }),
    new Error("[Parallel] Capture failed: Worker 1: Target closed"),
  ];
}

// A worker's own failure reaches the hook, then the stage's stall stop fires: the written prefix can still resume.
let attemptsAfterWorkerFailure = 0;
const failAWorkerThenStall =
  (failures = workerTransient): ScriptedPoolFailure =>
  async (hooks, onFrameBuffer, _signal, onProgress) => {
    attemptsAfterWorkerFailure++;
    if (attemptsAfterWorkerFailure > 1) return [] as never;
    reorderAbortCalls.length = 0;
    onProgress?.({
      totalFrames: 100,
      capturedFrames: 1,
      activeWorkers: 2,
      workerProgress: new Map(),
    });
    await onFrameBuffer?.(0, Buffer.from("0"), {});
    const [hooked, pool] = await failures();
    hooks?.onWorkerFailure?.(hooked);
    // A surviving worker's next frame meets the queue the failure closed.
    await onFrameBuffer?.(1, Buffer.from("1"), {}).catch(() => {});
    const stalled = () =>
      reorderAbortCalls.some(
        (reason) => (reason as Error)?.constructor?.name === "ParallelCaptureStallError",
      );
    while (!stalled()) await new Promise((resolve) => setTimeout(resolve, 5));
    throw pool;
  };

const untilStalled = async () => {
  const stalled = () =>
    reorderAbortCalls.some(
      (reason) => (reason as Error)?.constructor?.name === "ParallelCaptureStallError",
    );
  while (!stalled()) await new Promise((resolve) => setTimeout(resolve, 5));
};

// The stall stop fires first; a worker's timeout that does not carry the stop lands inside it.
const timeOutAWorkerAfterTheStall: ScriptedPoolFailure = async (
  hooks,
  _onFrameBuffer,
  _signal,
  onProgress,
) => {
  reorderAbortCalls.length = 0;
  onProgress?.({
    totalFrames: 100,
    capturedFrames: 1,
    activeWorkers: 2,
    workerProgress: new Map(),
  });
  await untilStalled();
  const { CaptureFailure } = await import("@hyperframes/engine");
  hooks?.onWorkerFailure?.(
    new CaptureFailure({
      kind: "protocol_timeout",
      message: "Parallel worker operation timeout exceeded after 30000ms",
    }),
  );
  throw new Error("[Parallel] Capture failed: Worker 1: timeout exceeded");
};

// A worker's failure reaches the hook while a frame's write is in flight; that write then fails, then the stall stop.
let attemptsAfterLateWriteFailure = 0;
const failAWorkerThenAWrite: ScriptedPoolFailure = async (
  hooks,
  onFrameBuffer,
  _signal,
  onProgress,
) => {
  attemptsAfterLateWriteFailure++;
  if (attemptsAfterLateWriteFailure > 1) return [] as never;
  reorderAbortCalls.length = 0;
  onProgress?.({
    totalFrames: 100,
    capturedFrames: 1,
    activeWorkers: 2,
    workerProgress: new Map(),
  });
  await onFrameBuffer?.(0, Buffer.from("0"), {});
  let failWrite: (error: Error) => void = () => {};
  writeFrame.mockImplementationOnce(
    () => new Promise<boolean>((_resolve, reject) => (failWrite = reject)) as unknown as boolean,
  );
  const inFlight = onFrameBuffer?.(1, Buffer.from("1"), {}).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 5));
  const { CaptureFailure } = await import("@hyperframes/engine");
  hooks?.onWorkerFailure?.(
    new CaptureFailure({ kind: "transient_browser", message: "Target closed" }),
  );
  failWrite(new Error("FFmpeg stdin closed"));
  await inFlight;
  await untilStalled();
  throw new Error("[Parallel] Capture failed: Worker 1: Target closed");
};

async function replayStoppedCapture(
  signal: AbortSignal | undefined,
  onProgress: ((progress: unknown) => void) | undefined,
  onFrameBuffer: ((frame: number, buffer: Buffer, session: unknown) => Promise<void>) | undefined,
  hooks: { onWorkerFailure?: (failure: Error) => void } | undefined,
): Promise<unknown[]> {
  if (!parallelStops) return replayStalledCapture(signal, onProgress, onFrameBuffer);
  const { frames, rangeStart } = distributeCalls[distributeCalls.length - 1]!;
  const stop = parallelStops[parallelAttempts++];
  if (stop && !stop.failure) {
    stallParallelAfterFrames = stop.after;
    parallelAttempts = 0;
    return replayStalledCapture(signal, onProgress, onFrameBuffer);
  }
  const end = rangeStart + (stop ? Math.min(stop.after, frames) : frames);
  for (let frame = rangeStart; frame < end; frame++) {
    await onFrameBuffer?.(frame, Buffer.from(`f${frame}`), { captureMode: "screenshot" });
  }
  if (!stop) return parallelResults;
  hooks?.onWorkerFailure?.(stop.failure!);
  throw poolError(stop);
}

/** The pool's own rejection: a scripted one, or its generic flattened summary. */
const poolError = (stop: { pool?: Error }) =>
  stop.pool ?? new Error("[Parallel] Capture failed: aborted");

// Simulates a wedged worker: no further progress, then the pool's generic rejection once aborted.
function rejectWhenAborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((_resolve, reject) => {
    const fail = () =>
      reject(
        new Error(`[Parallel] Capture failed: ${hangAbortCause?.message ?? "aborted"}`, {
          cause: hangAbortCause,
        }),
      );
    if (signal?.aborted) return fail();
    signal?.addEventListener("abort", fail, { once: true });
  });
}

function heldOpen(screenshot: boolean): Promise<unknown> | null {
  if (screenshot) return hangRiskSessionOpen ? new Promise(() => {}) : null;
  return primaryOpen;
}

function fakeSession(screenshot: boolean) {
  sessionsCreated++;
  return {
    isScreenshotFallback: screenshot,
    onBeforeCapture: sessionHasBeforeCapture ? async () => {} : undefined,
    deRiskFrames: screenshot ? undefined : sessionRiskFrames,
    deVerifyFrames: screenshot ? undefined : sessionVerifyFrames,
    isInitialized: false,
    browserConsoleBuffer,
    options: { captureBeyondViewport: false },
    workerEncodeEnabled: sessionWorkerEncodeEnabled,
    captureMode: screenshot ? "screenshot" : captureSessionMode,
    page: {
      evaluate: mock(async (): Promise<unknown> => [])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce({}),
    },
    warnings: [],
  };
}

mock.module("@hyperframes/engine", () => ({
  isPageScriptBusyError,
  calculateOptimalWorkers: () => 1,
  DE_VERIFY_MIN_AREA_DB: 15,
  assertThreeDRedrawVerifiable: () => {},
  compareWithDeVerifyTruth: async (
    _session: unknown,
    _frameIndex: number,
    frame: Buffer,
    truth: Buffer,
  ) => {
    psnrCalls.push(Number(truth.toString().split("-")[1]));
    return { db: samplePsnr(frame), worstAreaDb: sampleWorstArea };
  },
  resolveDeVerifyMinDb: () => 32,
  convertTransfer: () => {},
  captureFrame: async () => {},
  captureFrameToBufferPipelined: async (_session: unknown, frameIndex: number) => {
    if (hangsAt(frameIndex)) return new Promise(() => {});
    if (hangSequentialUntilStall) {
      return new Promise(() => {});
    }
    if (batchesRequested) batchesRequested.push([frameIndex]);
    return {
      encodeResult: Promise.resolve(batchesRequested ? deFrame(frameIndex) : Buffer.from("frame")),
    };
  },
  captureFramesBatchPipelined: async (_session: unknown, indices: number[]) => {
    if (hangSequentialUntilStall) {
      return new Promise(() => {});
    }
    if (!batchesRequested) return [];
    batchesRequested.push(indices);
    return indices.map((frameIndex) => ({
      frameIndex,
      encodeResult: Promise.resolve(deFrame(frameIndex)),
    }));
  },
  captureFrameToBuffer: async (
    session: { captureStep?: string; isScreenshotFallback?: boolean },
    frameIndex: number,
  ) => {
    if (session.isScreenshotFallback) {
      return { buffer: Buffer.from(`screenshot${frameIndex}`), captureTimeMs: 1 };
    }
    if (failCaptureFrameToBuffer) {
      throw new Error("captureFrameToBuffer failed");
    }
    if (hangsAt(frameIndex)) {
      session.captureStep = "capturing the frame";
      return new Promise(() => {});
    }
    if (hangSequentialUntilStall) {
      session.captureStep = "capturing the frame";
      return new Promise(() => {});
    }
    return { buffer: Buffer.from("frame"), captureTimeMs: 1 };
  },
  closeCaptureSession,
  concatVideoFiles,
  cpuBudget: () => 8,
  cloneCaptureWarnings: () => [],
  completeDeferredDrawElementInit: async () => {},
  createCaptureSession: async (
    _url: string,
    _dir: string,
    _options: unknown,
    _injector: unknown,
    config?: { useDrawElement?: boolean; signal?: AbortSignal },
  ) => {
    lastCreateSessionSignal = config?.signal;
    const screenshot = config?.useDrawElement === false;
    return heldOpen(screenshot) ?? fakeSession(screenshot);
  },
  createFrameReorderBuffer: (startFrame: number) => ({
    ...(reorderStarts.push(startFrame) && {}),
    waitForFrame: async () => {},
    advanceTo: () => {},
    abort: (reason: unknown) => {
      reorderAbortCalls.push(reason);
    },
  }),
  createOrderedFrameDrainQueue: (options: {
    startFrame: number;
    maxBufferedFrames?: number;
    writeFrame: (frameIndex: number, buffer: Buffer) => Promise<void>;
    onError?: (err: Error) => void;
  }) => {
    reorderStarts.push(options.startFrame);
    reorderMaxFrames.push(options.maxBufferedFrames);
    let aborted: Error | null = null;
    let nextFrame = options.startFrame;
    return {
      enqueue: async (frameIndex: number, buffer: Buffer) => {
        if (aborted) throw aborted;
        try {
          await options.writeFrame(frameIndex, buffer);
          nextFrame = frameIndex + 1;
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          aborted = error;
          options.onError?.(error);
          throw error;
        }
      },
      flush: async () => {
        if (aborted) throw aborted;
      },
      abort: (reason: Error) => {
        reorderAbortCalls.push(reason);
        if (!aborted) aborted = reason;
      },
      waitForInFlightWrite: async () => finishPendingWrite?.(),
      getNextFrame: () => nextFrame,
      isWriting: () => Boolean(finishPendingWrite),
    };
  },
  distributeFrames: (frames: number, workers: number, _dir: string, rangeStart = 0) => {
    contiguousDistributeCalls.push({ frames, workers, rangeStart });
    return Array.from({ length: workers }, (_, workerId) => ({ workerId }));
  },
  resolveInterleaveBlockSize: (frames: number, workers: number) =>
    workers <= 1 || frames <= 0 ? 1 : Math.max(1, Math.min(16, Math.floor(frames / workers))),
  distributeFramesInterleaved: (
    frames: number,
    workers: number,
    _dir: string,
    rangeStart = 0,
    blockSize = 1,
  ) => {
    distributeCalls.push({ frames, rangeStart });
    distributeBlockSizes.push(blockSize);
    distributeWorkers.push(workers);
    return Array.from({ length: workers }, (_, workerId) => ({ workerId }));
  },
  DrawElementVerificationError,
  executeParallelCapture: async (
    _url: string,
    _workDir: string,
    tasks: unknown[],
    _opts: unknown,
    _hook: unknown,
    signal?: AbortSignal,
    onProgress?: (progress: unknown) => void,
    onFrameBuffer?: (frame: number, buffer: Buffer, session: unknown) => Promise<void>,
    _config?: unknown,
    hooks?: { onWorkerFailure?: (failure: Error) => void },
  ) => {
    if (poolRuns) tasks.splice(poolRuns);
    if (parallelSegmentReplay) return replayParallelSegments(onFrameBuffer);
    if (parallelIsScripted()) {
      return replayStoppedCapture(signal, onProgress, onFrameBuffer, hooks);
    }
    if (scriptedPoolFailure) return scriptedPoolFailure(hooks, onFrameBuffer, signal, onProgress);
    if (hangParallelUntilAbort) {
      onProgress?.({
        totalFrames: 100,
        capturedFrames: 0,
        activeWorkers: 2,
        workerProgress: new Map([
          [0, 0],
          [1, 0],
        ]),
        latestWorkerPhase: {
          workerId: 0,
          phase: hangParallelPhase,
          browserExecutable: "C:/Chrome/chrome.exe",
          browserVersion: "Chrome/152.0.7977.30",
          canvasDrawElement: true,
          gpuBackend: "d3d11/nvidia",
        },
      });
      await rejectWhenAborted(signal);
    }
    if (slowParallel) return replaySlowCapture(signal, onProgress);
    if (parallelFrames > 0) replayParallelFrameTicks(onProgress);
    return [];
  },
  getCapturePerfSummary: () => ({}),
  getFfmpegBinary: () => "ffmpeg",
  initializeSession: async (session: { isInitialized: boolean }) => {
    if (hangInitializeSession) return new Promise(() => {});
    if (failInitializeSession) {
      throw new Error(initializeSessionErrorMessage);
    }
    session.isInitialized = true;
  },
  getEncoderPreset: () => ({
    preset: "ultrafast",
    quality: 28,
    codec: "h264",
    pixelFormat: "yuv420p",
  }),
  initTransparentBackground: async () => {},
  prepareCaptureSessionForReuse: () => {
    if (failPrepareCaptureSessionForReuse) {
      throw new Error("prepare reuse failed: ENOSPC");
    }
  },
  recaptureDrawElementFrameForVerify: async () => Buffer.from("frame"),
  spawnStreamingEncoder,
  writeCapturedFrame: async () => {},
}));

mock.module("@hyperframes/core", () => ({
  CANVAS_DIMENSIONS: {},
  checkOutputResolutionCompatibility: () => ({ ok: true }),
  fpsToNumber: () => 30,
  redactTelemetryString: (value: string) => value,
}));

mock.module("../../renderOrchestrator.js", () => ({
  closeHdrVideoFrameSource: () => {},
  createHdrPerfCollector: () => ({}),
  executeDiskCaptureWithAdaptiveRetry: async () => [],
  explainStreamingEncodeGate: () => ({ enabled: true, reason: "single_worker" }),
  findMissingFrameRanges: () => [],
  isTransientCaptureRetryEligible: () => false,
  sampleDirectoryBytes: () => 0,
  resolveCompositeTransfer: () => "srgb",
}));

mock.module("../../hdrCompositor.js", () => ({
  closeHdrVideoFrameSource: () => {},
  resolveCompositeTransfer: () => "srgb",
  readTransitionRanges: async () => [],
}));

mock.module("./captureHdrResources.js", () => ({
  cleanupHdrVideoFrameSource: () => {},
  decodeHdrImageBuffers: () => ({ buffers: new Map(), releaseReservation: () => {} }),
  extractHdrVideoFrames: async () => ({
    sources: new Map(),
    estimatedBytes: 0,
    releaseReservation: () => {},
  }),
  planHdrResources: () => ({
    hdrVideoStartTimes: new Map(),
    nativeHdrVideos: [],
    nativeHdrImages: [],
    hdrDroppedEffects: [],
  }),
  probeHdrExtractionDims: async () => {},
}));

mock.module("./captureHdrFrameShared.js", () => ({
  ensureFrameWritten: () => {},
  partitionTransitionFrames: () => new Set(),
  shouldUseHybridLayeredPath: () => false,
}));

mock.module("./captureHdrSequentialLoop.js", () => ({
  runSequentialLayeredFrameLoop: async () => {},
}));

mock.module("./captureHdrHybridLoop.js", () => ({
  runHybridLayeredFrameLoop: async () => {},
}));

function createInput(cfg: MinimalEngineConfig) {
  return {
    fileServer: {
      url: "http://127.0.0.1:4173",
      port: 4173,
      close: () => {},
      addPreHeadScript: () => {},
    },
    workDir: "/tmp/hf-test-work",
    framesDir: framesDir,
    videoOnlyPath: "/tmp/hf-test-video-only.mp4",
    job: {
      id: "streaming-config-test",
      config: { fps: { num: 30, den: 1 }, quality: "draft" },
      status: "queued",
      progress: 0,
      currentStage: "Streaming",
      createdAt: new Date(0),
      duration: 1,
    },
    totalFrames: 0,
    cfg,
    plan: createCapturePlan({
      workerCount: 1,
      forceScreenshot: false,
      useStreamingEncode: true,
      useLayeredComposite: false,
      usePageSideCompositing: false,
      hasHdrContent: false,
      needsAlpha: false,
    }),
    log: {
      error: () => {},
      warn: () => {},
      info: () => {},
      debug: () => {},
    },
    probeSession: null,
    outputFormat: "mp4",
    streamingEncoderOptions: { fps: { num: 30, den: 1 }, width: 1920, height: 1080 },
    buildCaptureOptions: () => ({}),
    createRenderVideoFrameInjector: () => null,
    abortSignal: undefined,
    assertNotAborted: () => {},
    dedupPerfs: [],
  };
}

describe("runCaptureStreamingStage", () => {
  it("keeps a sequential encoder exit when the page goes busy during the write", async () => {
    const session = fakeSession(false);
    writeFrame.mockImplementationOnce(() => {
      Object.assign(session, { pageUnresponsive: new PageScriptBusyError(5_000) });
      throw encoderFailureError("Streaming encoder exited", { error: "disk full" });
    });
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    await expect(
      runCaptureStreamingStage({
        ...createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 }),
        probeSession: session as never,
        totalFrames: 1,
      }),
    ).rejects.toThrow(/Streaming encoder exited/);
  });

  it("passes the resolved engine config to spawnStreamingEncoder", async () => {
    failCaptureFrameToBuffer = false;
    failInitializeSession = false;
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const input = createInput(cfg);

    const result = await runCaptureStreamingStage(input);

    expect(result.success).toBe(true);
    expect(spawnStreamingEncoder.mock.calls[0]?.[3]).toBe(cfg);
  });

  // fails without the fix: the encoder fed during capture ran at the capture's own priority.
  it("starts its encoder below the capture's priority", async () => {
    failCaptureFrameToBuffer = false;
    failInitializeSession = false;
    spawnStreamingEncoder.mockClear();
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");

    await runCaptureStreamingStage(createInput({ forceScreenshot: false }));

    expect(spawnStreamingEncoder.mock.calls[0]?.[1]).toMatchObject({ belowNormalPriority: true });
  });

  it("uses block-interleaved distribution and scales reorder buffer for parallel streaming", async () => {
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    distributeCalls.length = 0;
    distributeBlockSizes.length = 0;
    reorderMaxFrames.length = 0;

    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    const input = {
      ...baseInput,
      totalFrames: 200,
      plan: { ...baseInput.plan, workerCount: 4, forceParallelStream: true },
    };

    await runCaptureStreamingStage(input);

    expect(distributeCalls).toEqual([{ frames: 200, rangeStart: 0 }]);
    expect(distributeBlockSizes).toEqual([16]);
    expect(reorderMaxFrames).toEqual([128]);
  });

  describe("drawElement self-verify on the sequential loop", () => {
    const run = async (psnr: (frame: Buffer) => number) => {
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      captureSessionMode = "drawelement";
      sessionWorkerEncodeEnabled = false;
      sessionVerifyFrames = new Map([[3, Buffer.from("truth-3")]]);
      samplePsnr = psnr;
      psnrCalls.length = 0;
      const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
      try {
        return await runCaptureStreamingStage({ ...createInput(cfg), totalFrames: 6 }).catch(
          (e: unknown) => e,
        );
      } finally {
        sessionVerifyFrames = undefined;
        samplePsnr = () => 50;
      }
    };

    it("compares the armed sample against its ground truth", async () => {
      const result = await run(() => 50);
      expect(result).toMatchObject({ success: true });
      expect(psnrCalls).toEqual([3]);
    });

    it("fails the render on a sample below the floor", async () => {
      const error = await run(() => 20);
      expect((error as { cause?: unknown }).cause).toBeInstanceOf(DrawElementVerificationError);
    });

    it("fails the render on one damaged small area in a frame that is good overall", async () => {
      sampleWorstArea = 14;
      try {
        const { cause } = (await run(() => 45)) as { cause?: unknown };
        expect(cause).toBeInstanceOf(DrawElementVerificationError);
        // The limit tells usage data which of the two rules refused the frame.
        expect(cause).toMatchObject({ failedDb: 14, verifyThresholdDb: 15 });
      } finally {
        sampleWorstArea = Infinity;
      }
    });
  });

  it("wraps sequential capture failures with the browser console buffer", async () => {
    failCaptureFrameToBuffer = true;
    failInitializeSession = false;
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const input = { ...createInput(cfg), totalFrames: 1 };

    let caught: unknown;
    try {
      await runCaptureStreamingStage(input);
    } catch (error) {
      caught = error;
    } finally {
      failCaptureFrameToBuffer = false;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("captureFrameToBuffer failed");
    expect(getCaptureStageBrowserConsole(caught)).toEqual(browserConsoleBuffer);
    expect(closeCaptureSession).toHaveBeenCalled();
  });

  it("names the mode of a session that failed before its first frame, as a session's, not a frame's", async () => {
    failCaptureFrameToBuffer = true;
    failInitializeSession = false;
    captureSessionMode = "beginframe";
    const observedModes = new ObservedCaptureModes();
    try {
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
      await expect(
        runCaptureStreamingStage({ ...createInput(cfg), totalFrames: 1, observedModes }),
      ).rejects.toThrow("captureFrameToBuffer failed");
      expect([...observedModes.sessions]).toEqual(["beginframe"]);
      expect([...observedModes.frames]).toEqual([]);
    } finally {
      failCaptureFrameToBuffer = false;
      captureSessionMode = "drawelement";
    }
  });

  it("trips the stall watchdog and rethrows a non-cancellation error when the parallel path makes no frame progress", async () => {
    hangParallelUntilAbort = true;
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const baseInput = createInput(cfg);
    const input = {
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      parallelCaptureLabel: "screenshot",
    };

    let caught: unknown;
    try {
      await runCaptureStreamingStage(input);
    } catch (error) {
      caught = error;
    } finally {
      hangParallelUntilAbort = false;
      if (prev === undefined) delete process.env.HF_DE_STALL_MS;
      else process.env.HF_DE_STALL_MS = prev;
    }

    expect(caught).toBeInstanceOf(Error);
    // A stalled render must surface as a stall (→ pinned fallback), never as
    // the raw "[Parallel] Capture failed" or a cancellation. Typed, so the
    // orchestrator's retry gate recognises it on any routing.
    expect((caught as Error).name).toBe("ParallelCaptureStallError");
    expect((caught as Error).message).toContain("stalled");
    // The label is the caller's capture mode, not a hard-coded "drawElement":
    // screenshot-cohort stalls were being triaged as drawElement bugs.
    expect((caught as Error).message).toContain("Parallel screenshot capture stalled");
    expect((caught as Error).message).not.toContain("drawElement");
    expect((caught as Error).message).toContain("phase=frame_capture");
    expect((caught as Error).message).toContain("Chrome/152.0.7977.30");
    // Parent signal never fired, so the orchestrator won't read this as a cancel.
    expect(input.abortSignal).toBeUndefined();
  });

  it("fails on the page's verdict, not a retryable stall, when a stalled worker's page stopped answering", async () => {
    hangParallelUntilAbort = true;
    hangAbortCause = new PageScriptBusyError(2_100, { step: "seeking the timeline" });
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    const caught = await runCaptureStreamingStage({
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      parallelCaptureLabel: "screenshot",
    }).then(
      () => null,
      (error: unknown) => error,
    );
    hangParallelUntilAbort = false;
    hangAbortCause = undefined;
    if (prev === undefined) delete process.env.HF_DE_STALL_MS;
    else process.env.HF_DE_STALL_MS = prev;

    expect((caught as Error).name).not.toBe("ParallelCaptureStallError");
    expect((caught as Error).message).toContain("kept the page busy");
  });

  it.each(["mp4", "webm"] as const)(
    "keeps an encoder exit between writes beside a busy page (%s)",
    async (outputFormat) => {
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      const base = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
      let pools = 0;
      scriptedPoolFailure = async (hooks, onFrameBuffer) => {
        pools++;
        await onFrameBuffer?.(0, Buffer.from("0"), {});
        encoderExited = true;
        return rejectWithBusyPage(hooks);
      };
      try {
        await expect(
          runCaptureStreamingStage({
            ...base,
            outputFormat,
            workDir: mkdtempSync(join(fixtureRoot, "encoder-exit-")),
            totalFrames: 100,
            plan: { ...base.plan, workerCount: 2, forceParallelStream: true },
          }),
        ).rejects.toThrow(/Streaming encode failed/);
        expect(pools).toBe(1);
      } finally {
        encoderExited = false;
        scriptedPoolFailure = undefined;
      }
    },
  );

  it("fails on the busy page the pool names, though its own stall timer never fired", async () => {
    scriptedPoolFailure = rejectWithBusyPage;
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    const caught = await runCaptureStreamingStage({
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      parallelCaptureLabel: "screenshot",
    }).then(
      () => null,
      (error: unknown) => error,
    );
    scriptedPoolFailure = undefined;

    expect(isPageScriptBusyError(caught)).toBe(true);
    expect((caught as Error).message).not.toContain("timed out");
  });

  it("fails on the busy page the pool names after the stage's own stall stop refused a frame", async () => {
    scriptedPoolFailure = rejectWithBusyPageAfterTheStageStalls;
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    const caught = await runCaptureStreamingStage({
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      parallelCaptureLabel: "screenshot",
    }).then(
      () => null,
      (error: unknown) => error,
    );
    scriptedPoolFailure = undefined;
    if (prev === undefined) delete process.env.HF_DE_STALL_MS;
    else process.env.HF_DE_STALL_MS = prev;

    expect(isPageScriptBusyError(caught)).toBe(true);
  });

  it("keeps the pool's own error, with every worker's diagnostics, on the busy verdict it chose", async () => {
    scriptedPoolFailure = rejectWithBusyPage;
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    const caught = await runCaptureStreamingStage({
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      parallelCaptureLabel: "screenshot",
    }).then(
      () => null,
      (error: unknown) => error,
    );
    scriptedPoolFailure = undefined;

    expect(String(caught)).toContain("[Parallel] Capture failed: Worker 0: busy");
    expect((caught as { workerDiagnostics?: unknown }).workerDiagnostics).toEqual(POOL_DIAGNOSTICS);
  });

  it("fails on a recorded write failure instead of resuming the stall that followed it", async () => {
    failedWriteThenStalled = false;
    scriptedPoolFailure = failAWriteThenStall;
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    const caught = await runCaptureStreamingStage({
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      parallelCaptureLabel: "screenshot",
    }).then(
      () => null,
      (error: unknown) => error,
    );
    scriptedPoolFailure = undefined;
    if (prev === undefined) delete process.env.HF_DE_STALL_MS;
    else process.env.HF_DE_STALL_MS = prev;

    expect(String(caught)).toContain("FFmpeg stdin closed");
  });

  it("keeps the typed stall error over a worker timeout that landed inside the stall stop", async () => {
    scriptedPoolFailure = timeOutAWorkerAfterTheStall;
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    const caught = await runCaptureStreamingStage({
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      parallelCaptureLabel: "screenshot",
    }).catch((error: unknown) => error);
    scriptedPoolFailure = undefined;
    if (prev === undefined) delete process.env.HF_DE_STALL_MS;
    else process.env.HF_DE_STALL_MS = prev;

    expect((caught as Error).name).toBe("ParallelCaptureStallError");
  });

  it("fails on a write that failed after a worker's failure instead of resuming the stall", async () => {
    attemptsAfterLateWriteFailure = 0;
    scriptedPoolFailure = failAWorkerThenAWrite;
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    const caught = await runCaptureStreamingStage({
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      parallelCaptureLabel: "screenshot",
    }).catch((error: unknown) => error);
    scriptedPoolFailure = undefined;
    if (prev === undefined) delete process.env.HF_DE_STALL_MS;
    else process.env.HF_DE_STALL_MS = prev;

    expect(attemptsAfterLateWriteFailure).toBe(1);
    expect(String(caught)).toContain("FFmpeg stdin closed");
  });

  it.each([
    ["a worker failure its pool hook reported", workerTransient],
    ["a busy page that was not the pool's whole failure", busyAmongOthers],
  ])("still resumes a stall after %s", async (_, failures) => {
    attemptsAfterWorkerFailure = 0;
    scriptedPoolFailure = failAWorkerThenStall(failures);
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    await runCaptureStreamingStage({
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      parallelCaptureLabel: "screenshot",
    }).catch(() => {});
    scriptedPoolFailure = undefined;
    if (prev === undefined) delete process.env.HF_DE_STALL_MS;
    else process.env.HF_DE_STALL_MS = prev;

    expect(attemptsAfterWorkerFailure).toBe(2);
  });

  it("fails on the pool's verdict, not its first busy worker, when another worker failed of something else", async () => {
    scriptedPoolFailure = rejectWithBusyAmongOthers;
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    const caught = await runCaptureStreamingStage({
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      parallelCaptureLabel: "screenshot",
    }).then(
      () => null,
      (error: unknown) => error,
    );
    scriptedPoolFailure = undefined;

    expect(isPageBusyOnly(caught)).toBe(false);
    expect(String(caught)).toContain("Worker 1: Target closed");
  });

  for (const order of ["write first", "busy first", "pool settled first"]) {
    it(`fails on its own write failure beside a busy page (${order})`, async () => {
      scriptedPoolFailure = async (hooks, onFrameBuffer) => {
        let failWrite!: (error: Error) => void;
        const writing = new Promise<void>((started) => {
          writeFrame.mockImplementationOnce(() => {
            started();
            return new Promise<boolean>((_, reject) => {
              failWrite = reject;
            }) as unknown as boolean;
          });
        });
        const frame = onFrameBuffer?.(0, Buffer.from("0"), {}).catch(() => {});
        await writing;
        if (order === "write first") {
          failWrite(new Error("FFmpeg stdin closed"));
          await frame;
          return rejectWithBusyPage(hooks);
        }
        const finish = async () => {
          failWrite(new Error("FFmpeg stdin closed"));
          await frame;
        };
        if (order === "pool settled first") {
          finishPendingWrite = finish;
          return rejectWithBusyPage(hooks);
        }
        return rejectWithBusyPage(hooks).catch(async (poolError) => {
          await finish();
          throw poolError;
        });
      };
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
      const caught = await runCaptureStreamingStage({
        ...baseInput,
        totalFrames: 100,
        plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
        parallelCaptureLabel: "screenshot",
      }).then(
        () => null,
        (error: unknown) => error,
      );
      scriptedPoolFailure = undefined;
      finishPendingWrite = undefined;

      expect(isPageScriptBusyError(caught)).toBe(false);
      expect(String(caught)).toContain("FFmpeg stdin closed");
    });
  }

  describe("a system sleep during capture", () => {
    const settled = (promise: Promise<unknown>) => {
      const state = { rejected: undefined as unknown, done: false };
      promise.then(
        () => (state.done = true),
        (error) => {
          state.done = true;
          state.rejected = error;
        },
      );
      return state;
    };
    const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const realNow = Date.now;
    const sleepFor = (ms: number) => {
      const skew = ms;
      Date.now = () => realNow() + skew;
    };
    const input = {
      session: { captureMode: "screenshot", captureStep: "" },
      frameIndex: 3,
      totalFrames: 9,
      stallTimeoutMs: 400,
    } as const;

    it("does not trip a sequential capture the moment the machine wakes", async () => {
      const { raceAgainstStall } = await import("./captureStreamingStage.js");
      const state = settled(raceAgainstStall(new Promise<never>(() => {}), 400, input));
      await after(100);
      sleepFor(10 * 3_600_000);
      try {
        await after(500);
        expect(state.done).toBe(false);
        await after(1_000);
      } finally {
        Date.now = realNow;
      }
      expect((state.rejected as Error).name).toBe("SequentialCaptureStallError");
    });

    it("trips a sequential capture that makes no progress on time", async () => {
      const { raceAgainstStall } = await import("./captureStreamingStage.js");
      const state = settled(raceAgainstStall(new Promise<never>(() => {}), 200, input));
      await after(700);
      expect((state.rejected as Error).name).toBe("SequentialCaptureStallError");
    });

    it("does not trip the parallel watchdog the moment the machine wakes", async () => {
      hangParallelUntilAbort = true;
      const prev = process.env.HF_DE_STALL_MS;
      process.env.HF_DE_STALL_MS = "100";
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
      const started = Date.now();
      const run = runCaptureStreamingStage({
        ...baseInput,
        totalFrames: 100,
        plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
        parallelCaptureLabel: "screenshot",
      }).catch((error: unknown) => error);
      await after(30);
      sleepFor(10 * 3_600_000);
      let caught: unknown;
      try {
        caught = await run;
      } finally {
        Date.now = realNow;
        hangParallelUntilAbort = false;
        if (prev === undefined) delete process.env.HF_DE_STALL_MS;
        else process.env.HF_DE_STALL_MS = prev;
      }
      expect((caught as Error).name).toBe("ParallelCaptureStallError");
      expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    });
  });

  describe("a parallel capture stall", () => {
    const run = async (
      afterFrames: number | number[],
      label: "BeginFrame" | "screenshot" | "drawElement" = "BeginFrame",
    ) => {
      stallParallelAfterFrames = afterFrames;
      parallelAttempts = 0;
      distributeCalls.length = 0;
      reorderStarts.length = 0;
      writeFrame.mockClear();
      const prev = process.env.HF_DE_STALL_MS;
      process.env.HF_DE_STALL_MS = "50";
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
      const input = {
        ...baseInput,
        totalFrames: 10,
        plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
        parallelCaptureLabel: label,
      };
      try {
        return await runCaptureStreamingStage(input).then(
          (result) => ({ result, caught: undefined as unknown }),
          (caught: unknown) => ({ result: undefined, caught }),
        );
      } finally {
        stallParallelAfterFrames = null;
        if (prev === undefined) delete process.env.HF_DE_STALL_MS;
        else process.env.HF_DE_STALL_MS = prev;
      }
    };
    const written = () => writeFrame.mock.calls.map(([buffer]) => buffer.toString());

    it("resumes from the first unwritten frame, writing every frame once and in order", async () => {
      const { result, caught } = await run(4);
      expect(caught).toBeUndefined();
      expect(result?.success).toBe(true);
      expect(written()).toEqual(Array.from({ length: 10 }, (_, i) => `f${i}`));
      expect(distributeCalls).toEqual([
        { frames: 10, rangeStart: 0 },
        { frames: 6, rangeStart: 4 },
      ]);
      expect(reorderStarts.slice(-2)).toEqual([0, 4]);
    });

    it.each(["screenshot", "drawElement"] as const)(
      "resumes a %s capture at the first unwritten frame, not frame 0",
      async (label) => {
        const { result, caught } = await run(4, label);
        expect(caught).toBeUndefined();
        expect(result?.success).toBe(true);
        expect(written()).toEqual(Array.from({ length: 10 }, (_, i) => `f${i}`));
        expect(distributeCalls).toEqual([
          { frames: 10, rangeStart: 0 },
          { frames: 6, rangeStart: 4 },
        ]);
      },
    );

    it("resumes again after each stall that landed new frames", async () => {
      const { result, caught } = await run([3, 3, 3], "screenshot");
      expect(caught).toBeUndefined();
      expect(result?.success).toBe(true);
      expect(distributeCalls.map((call) => call.rangeStart)).toEqual([0, 3, 6, 9]);
      expect(written()).toEqual(Array.from({ length: 10 }, (_, i) => `f${i}`));
    });

    it("hands the fourth stall to the fallback after three resumes, even with new frames", async () => {
      const { caught } = await run([2, 2, 2, 2], "screenshot");
      expect((caught as Error).name).toBe("ParallelCaptureStallError");
      expect(distributeCalls.map((call) => call.rangeStart)).toEqual([0, 2, 4, 6]);
    });

    it("falls back to the typed stall when a resume lands no new frame", async () => {
      const { caught } = await run([4, 0], "screenshot");
      expect((caught as Error).name).toBe("ParallelCaptureStallError");
      expect((caught as Error).message).toContain("last frame 4/10");
      expect(distributeCalls).toHaveLength(2);
    });

    it("does not resume a stall that wrote nothing new", async () => {
      const { caught } = await run(0);
      expect((caught as Error).name).toBe("ParallelCaptureStallError");
      expect(distributeCalls).toHaveLength(1);
    });
  });

  // fails without the fix with no kept frames: a pool stopped before its first frame named a frame mode.
  it.each([
    { stoppedKept: [], frames: ["beginframe"] },
    { stoppedKept: ["screenshot"], frames: ["beginframe", "screenshot"] },
  ])(
    "names the frames a stopped pool kept ($stoppedKept) beside the resumed pool's",
    async ({ stoppedKept, frames }) => {
      const twoFit = new CaptureFailure({
        kind: "memory_exhaustion",
        message:
          "[Parallel] capture memory limit reached: 4 browsers at 19000 MB of 24576 MB, largest 5000 MB",
      });
      // The first pool's workers fell back to screenshot alone; the resumed pool ran BeginFrame.
      parallelStops = [
        {
          after: 4,
          failure: twoFit,
          pool: new CaptureFailure({
            kind: "memory_exhaustion",
            message: "[Parallel] Capture failed: aborted",
            sessionModes: ["screenshot"],
            frameModes: stoppedKept,
          }),
        },
      ];
      parallelResults = [
        { workerId: 0, captureMode: "beginframe", frameCaptureMode: "beginframe" },
      ];
      parallelAttempts = 0;
      distributeCalls.length = 0;
      distributeWorkers.length = 0;
      const observedModes = new ObservedCaptureModes();
      try {
        const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
        const baseInput = createInput({
          forceScreenshot: false,
          ffmpegStreamingTimeout: 3_600_000,
        });
        await runCaptureStreamingStage({
          ...baseInput,
          totalFrames: 10,
          plan: { ...baseInput.plan, workerCount: 4, forceParallelStream: true },
          parallelCaptureLabel: "screenshot",
          observedModes,
        });
        expect([...observedModes.frames].sort()).toEqual(frames);
        expect([...observedModes.sessions].sort()).toEqual(["beginframe", "screenshot"]);
      } finally {
        parallelStops = null;
        parallelResults = [];
      }
    },
  );

  describe("a parallel capture resumed with fewer workers", () => {
    const stopped = (sizes: string) =>
      new CaptureFailure({
        kind: "memory_exhaustion",
        message: `[Parallel] capture memory limit reached: ${sizes}`,
      });
    // Half of 24 GiB holds two browsers of 5 GB.
    const twoFit = () => stopped("4 browsers at 19000 MB of 24576 MB, largest 5000 MB");
    const run = async (
      stops: Array<Error | "stall">,
      pool: { workers?: number; label?: string; abortSignal?: AbortSignal; runs?: number } = {},
    ) => {
      poolRuns = pool.runs;
      parallelStops = stops.map((failure) => {
        if (failure === "stall") return { after: 0 };
        // As the engine does: the hook gets the worker's failure, and the pool rejects with its own around it.
        const worker = isPageScriptBusyError(failure) ? failure.cause : undefined;
        if (worker instanceof Error) return { after: 4, failure: worker, pool: failure };
        return { after: 4, failure };
      });
      parallelAttempts = 0;
      distributeCalls.length = 0;
      distributeWorkers.length = 0;
      writeFrame.mockClear();
      spawnStreamingEncoder.mockClear();
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
      const warn = mock((_message: string, _data?: object) => {});
      const input = {
        ...baseInput,
        log: { ...baseInput.log, warn },
        totalFrames: 10,
        plan: { ...baseInput.plan, workerCount: pool.workers ?? 4, forceParallelStream: true },
        parallelCaptureLabel: pool.label ?? "screenshot",
        abortSignal: pool.abortSignal,
      };
      try {
        const caught = await runCaptureStreamingStage(input).then(
          () => undefined,
          (error: unknown) => error as CaptureStageError,
        );
        return { caught, warn };
      } finally {
        poolRuns = undefined;
        parallelStops = null;
        stallParallelAfterFrames = null;
      }
    };
    const written = () => writeFrame.mock.calls.map(([buffer]) => buffer.toString());

    // Guards: a memory stop failed the whole streamed render instead of finishing with fewer workers.
    it("captures the unwritten frames with the workers that fit, on the same encoder", async () => {
      const { caught, warn } = await run([twoFit()]);
      expect(caught).toBeUndefined();
      expect(distributeWorkers).toEqual([4, 2]);
      expect(distributeCalls).toEqual([
        { frames: 10, rangeStart: 0 },
        { frames: 6, rangeStart: 4 },
      ]);
      // Guards: a resume that redoes or reorders frames already sent to the encoder.
      expect(written()).toEqual(Array.from({ length: 10 }, (_, i) => `f${i}`));
      expect(spawnStreamingEncoder).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("stopped before memory ran out"),
        expect.objectContaining({ fromWorkers: 4, toWorkers: 2, resumeFrom: 4 }),
      );
    });

    // Guards: a retry at the same count when as many browsers would fit as the stage was running.
    it("resumes with one worker fewer when the fit is not below the running count", async () => {
      const { caught } = await run([twoFit()], { workers: 2 });
      expect(caught).toBeUndefined();
      expect(distributeWorkers).toEqual([2, 1]);
    });

    // Guards: a stop whose sizes cannot be read resuming with more than the one worker known to fit.
    it("resumes with one worker when the stop carries no sizes", async () => {
      const { caught } = await run([stopped("browsers over the mark")]);
      expect(caught).toBeUndefined();
      expect(distributeWorkers).toEqual([4, 1]);
    });

    // Guards: retrying a failure the pool did not raise as its own memory stop, or a caller's cancel.
    it.each([
      [
        "memory exhaustion that is not the pool's stop",
        () => new CaptureFailure({ kind: "memory_exhaustion", message: "Out of memory" }),
        {},
      ],
      [
        "another kind whose text quotes the stop",
        () =>
          new CaptureFailure({
            kind: "authoring",
            message: `Worker 0: page said "capture memory limit reached"`,
          }),
        {},
      ],
      ["a stop after the caller cancelled", twoFit, { abortSignal: AbortSignal.abort() }],
      // Guards: BeginFrame leaving its whole-render screenshot fallback for a resume in place.
      ["a stop in BeginFrame mode", twoFit, { label: "BeginFrame" }],
      ["a stop in drawElement mode", twoFit, { label: "drawElement" }],
    ])("does not resume after %s", async (_name, failure, pool) => {
      const stop = failure();
      const { caught } = await run([stop], pool);
      expect(caught?.cause).toBe(stop);
      expect(caught?.memoryRetryUsed).toBe(false);
      expect(distributeWorkers).toEqual([4]);
    });

    // Guards: a second stop starting another retry here or a whole re-render in the orchestrator.
    it("fails on a second stop and marks it as already retried", async () => {
      const second = stopped("2 browsers at 19000 MB of 24576 MB, largest 9500 MB");
      const { caught } = await run([twoFit(), second]);
      expect(caught?.cause).toBe(second);
      expect(caught?.memoryRetryUsed).toBe(true);
      expect(distributeWorkers).toEqual([4, 2]);
    });

    const busyPage = (pageBusy = true) =>
      new CaptureFailure({
        kind: "authoring",
        message: "[Parallel] Capture failed: Worker 0: busy",
        cause: new CaptureFailure({
          kind: "authoring",
          message: "busy",
          cause: new PageScriptBusyError(45_000),
        }),
        pageBusy,
      });

    // Guards: a slow page that only outlasts the limit while other browsers share the CPUs failed the whole render.
    it.each(["screenshot", "BeginFrame", "drawElement"])(
      "captures the unwritten frames with one worker after a busy page (%s)",
      async (label) => {
        const { caught, warn } = await run([busyPage()], { label });
        expect(caught).toBeUndefined();
        expect(distributeWorkers).toEqual([4, 1]);
        expect(distributeCalls[1]).toEqual({ frames: 6, rangeStart: 4 });
        expect(written()).toEqual(Array.from({ length: 10 }, (_, i) => `f${i}`));
        expect(spawnStreamingEncoder).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            "busy beside other browsers; resuming from the first unwritten frame",
          ),
          expect.objectContaining({ fromWorkers: 4, toWorkers: 1, resumeFrom: 4 }),
        );
      },
    );

    it("fails when the page is still busy with one worker", async () => {
      const { caught } = await run([busyPage(), busyPage()]);
      expect(isPageScriptBusyError(caught)).toBe(true);
      expect(distributeWorkers).toEqual([4, 1]);
    });

    it.each([
      ["another worker failed of something else", false, {}],
      ["the caller cancelled", true, { abortSignal: AbortSignal.abort() }],
      ["the engine ran one browser of four", true, { runs: 1 }],
    ])("does not resume a busy page when %s", async (_name, pageBusy, pool) => {
      const { caught } = await run([busyPage(pageBusy)], pool);
      expect(caught).toBeDefined();
      expect(distributeWorkers).toEqual([4]);
    });

    // Guards: a stall after the resume marked as a spent memory retry, which would skip the caller's stall retry.
    it("leaves a stall after the resume to the stall handling, unmarked", async () => {
      const prev = process.env.HF_DE_STALL_MS;
      process.env.HF_DE_STALL_MS = "50";
      try {
        const { caught } = await run([twoFit(), "stall"]);
        expect((caught as Error).name).toBe("ParallelCaptureStallError");
        expect((caught as { memoryRetryUsed?: boolean }).memoryRetryUsed).not.toBe(true);
        expect(distributeWorkers).toEqual([4, 2]);
      } finally {
        if (prev === undefined) delete process.env.HF_DE_STALL_MS;
        else process.env.HF_DE_STALL_MS = prev;
      }
    });
  });

  describe("a sequential capture stall after frames were written", () => {
    const run = async (
      mode: "beginframe" | "screenshot" | "drawelement",
      hangFrame: number,
      hangs = 1,
    ) => {
      hangAtFrame = hangFrame;
      hangsLeft = hangs;
      capturedFrames.length = 0;
      sessionsCreated = 0;
      captureSessionMode = mode;
      sessionWorkerEncodeEnabled = mode === "drawelement";
      sessionHasBeforeCapture = mode === "drawelement";
      writeFrame.mockClear();
      const prev = process.env.HF_DE_STALL_MS;
      process.env.HF_DE_STALL_MS = "50";
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      const input = {
        ...createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 }),
        totalFrames: 10,
        workerCount: 1,
      };
      try {
        return await runCaptureStreamingStage(input).then(
          (result) => ({ result, caught: undefined as unknown }),
          (caught: unknown) => ({ result: undefined, caught }),
        );
      } finally {
        hangAtFrame = null;
        hangsLeft = 0;
        captureSessionMode = "drawelement";
        sessionWorkerEncodeEnabled = false;
        sessionHasBeforeCapture = false;
        if (prev === undefined) delete process.env.HF_DE_STALL_MS;
        else process.env.HF_DE_STALL_MS = prev;
      }
    };

    it.each(["screenshot", "beginframe"] as const)(
      "resumes a %s capture at the first unwritten frame, not frame 0",
      async (mode) => {
        const { result, caught } = await run(mode, 4);
        expect(caught).toBeUndefined();
        expect(result?.success).toBe(true);
        expect(writeFrame).toHaveBeenCalledTimes(10);
        expect(capturedFrames).toEqual([0, 1, 2, 3, 4, 4, 5, 6, 7, 8, 9]);
        expect(sessionsCreated).toBe(2);
      },
    );

    it("resumes a drawElement worker-encode capture at the first frame not yet written", async () => {
      const { result, caught } = await run("drawelement", 4);
      expect(caught).toBeUndefined();
      expect(result?.success).toBe(true);
      expect(writeFrame).toHaveBeenCalledTimes(10);
      expect(capturedFrames).toEqual([0, 1, 2, 3, 4, 3, 4, 5, 6, 7, 8, 9]);
      expect(sessionsCreated).toBe(2);
    });

    it("fails with the stall when a resume lands no new frame", async () => {
      const { caught } = await run("screenshot", 4, 2);
      expect((caught as Error).message).toContain("Sequential screenshot capture stalled");
      expect(capturedFrames).toEqual([0, 1, 2, 3, 4, 4]);
      expect(sessionsCreated).toBe(2);
    });

    it("hands the fourth stall to the fallback after three resumes, even with new frames", async () => {
      for (const frame of [2, 4, 6, 8]) hangOnceAt.add(frame);
      const { caught } = await run("screenshot", -1, 0);
      hangOnceAt.clear();
      expect((caught as Error).message).toContain("Sequential screenshot capture stalled");
      expect(capturedFrames).toEqual([0, 1, 2, 2, 3, 4, 4, 5, 6, 6, 7, 8]);
      expect(sessionsCreated).toBe(4);
    });

    it("leaves a stall before any frame was written to the orchestrator's retry", async () => {
      const { caught } = await run("screenshot", 0);
      expect((caught as Error).message).toContain("Sequential screenshot capture stalled");
      expect(sessionsCreated).toBe(1);
    });
  });

  it("does not arm the watchdog while every worker is still initialising", async () => {
    // Browsers launching and sub-composition timelines settling can take
    // longer than the stall window on a heavy composition. Counting that as
    // no-progress made the watchdog fail exactly the long renders it guards.
    hangParallelUntilAbort = true;
    hangParallelPhase = "session_init";
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const controller = new AbortController();
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const baseInput = createInput(cfg);
    const input = {
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      abortSignal: controller.signal,
    };

    let caught: unknown;
    const run = runCaptureStreamingStage(input).catch((error: unknown) => {
      caught = error;
    });
    // Five stall windows with no frame and no phase change past init.
    await new Promise((resolve) => setTimeout(resolve, 250));
    controller.abort();
    await run;

    hangParallelUntilAbort = false;
    hangParallelPhase = "frame_capture";
    if (prev === undefined) delete process.env.HF_DE_STALL_MS;
    else process.env.HF_DE_STALL_MS = prev;

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain("stalled");
  });

  async function streamParallelFrames(frames: number, frameMs: number): Promise<string[]> {
    parallelFrames = frames;
    parallelFrameMs = frameMs;
    const stages: string[] = [];
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    try {
      await runCaptureStreamingStage({
        ...baseInput,
        totalFrames: frames,
        plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
        onProgress: (_job: unknown, stage: string) => {
          stages.push(stage);
        },
      });
    } finally {
      parallelFrames = 0;
    }
    return stages;
  }

  it("reports browser warm-up and the first frame of a slow capture, then steadily", async () => {
    const stages = await streamParallelFrames(40, 400);
    expect(stages.slice(0, 3)).toEqual([
      "Starting browsers (0/2 ready)",
      "Streaming frame 1/40 (2 workers)",
      "Streaming frame 2/40 (2 workers)",
    ]);
    expect(stages).toHaveLength(42);
    expect(stages.at(-1)).toBe("Encoding frame 40/40");
  });

  async function runSlowParallel(total: number, maxRenderMs: number | undefined) {
    slowParallel = true;
    slowTotal = total;
    virtualNow = 0;
    const controller = new AbortController();
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const { startRenderEtaGuard } = await import("../renderEtaGuard.js");
    const baseInput = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
    const input = {
      ...baseInput,
      totalFrames: total,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      abortSignal: controller.signal,
    };
    let tooSlow: Error | undefined;
    const stop = startRenderEtaGuard({
      maxRenderMs,
      job: input.job,
      totalFrames: total,
      pipelineStartMs: 0,
      now: () => virtualNow,
      pollMs: 1,
      onTooSlow: (error) => {
        tooSlow = error;
        controller.abort(error);
      },
    });
    try {
      await runCaptureStreamingStage(input);
      return { tooSlow, completed: true };
    } catch {
      return { tooSlow, completed: false };
    } finally {
      stop();
      slowParallel = false;
    }
  }

  it("stops a crawling parallel capture through the ETA guard", async () => {
    const { tooSlow, completed } = await runSlowParallel(1_000, 120_000);
    expect(completed).toBe(false);
    expect(tooSlow?.message).toMatch(/^render too slow: stage capture/);
  });

  it("does not stop the same slow capture without maxRenderMs", async () => {
    const { tooSlow, completed } = await runSlowParallel(60, undefined);
    expect(tooSlow).toBeUndefined();
    expect(completed).toBe(true);
  });

  it("does not flood the callback when frames arrive faster than the report interval", async () => {
    const stages = await streamParallelFrames(300, 1);
    const frames = stages.filter((stage) => stage.startsWith("Streaming frame"));
    expect(frames.length).toBeLessThan(5);
    // Frame 1 lands 1 ms after the start-up report and is still reported.
    expect(frames[0]).toBe("Streaming frame 1/300 (2 workers)");
    expect(frames.at(-1)).toBe("Streaming frame 300/300 (2 workers)");
  });

  it("releases the writer with the dead worker's own error, not a stall", async () => {
    // A transient Chrome death in one interleaved worker. Before, peers parked
    // in the ordered writer until the watchdog relabelled it a stall a minute
    // later; the original transient error — the one the orchestrator knows how
    // to retry — was lost.
    scriptedPoolFailure = rejectAfterWorkerTransient;
    reorderAbortCalls.length = 0;
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "600000";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const baseInput = createInput(cfg);
    const input = {
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
    };

    let caught: unknown;
    try {
      await runCaptureStreamingStage(input);
    } catch (error) {
      caught = error;
    } finally {
      scriptedPoolFailure = undefined;
      if (prev === undefined) delete process.env.HF_DE_STALL_MS;
      else process.env.HF_DE_STALL_MS = prev;
    }

    // The engine's own failure, not the pool's flattened "[Parallel] Capture failed: …"
    // string and not a stall, wrapped so the stage reports the page's console.
    expect(caught).toBeInstanceOf(CaptureStageError);
    expect((caught as CaptureStageError).cause).toBe(injectedWorkerFailure);
    expect((caught as CaptureStageError).kind).toBe("transient_browser");
    expect((caught as Error).message).not.toContain("stalled");
    // Parked peers were released with that same error.
    expect(reorderAbortCalls).toEqual([injectedWorkerFailure]);
  });

  it("reports the script's page errors when a worker dies in a streaming render", async () => {
    scriptedPoolFailure = rejectAfterWorkerTransient;
    workerFailurePageErrors = ["[Browser:PAGEERROR] ReferenceError: gsap is not defined"];
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const baseInput = createInput(cfg);
    const input = {
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
    };

    let caught: unknown;
    try {
      await runCaptureStreamingStage(input);
    } catch (error) {
      caught = error;
    } finally {
      scriptedPoolFailure = undefined;
      workerFailurePageErrors = [];
    }

    expect(caught).toBeInstanceOf(CaptureStageError);
    expect(getCaptureStageBrowserConsole(caught)).toContain(
      "[Browser:PAGEERROR] ReferenceError: gsap is not defined",
    );
  });

  it("does not relabel a genuine parent-abort as a stall", async () => {
    hangParallelUntilAbort = true;
    const prev = process.env.HF_DE_STALL_MS;
    // Huge window so the watchdog never trips; the parent abort is what ends it.
    process.env.HF_DE_STALL_MS = "600000";
    const controller = new AbortController();
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const baseInput = createInput(cfg);
    const input = {
      ...baseInput,
      totalFrames: 100,
      plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
      abortSignal: controller.signal,
    };

    let caught: unknown;
    const run = runCaptureStreamingStage(input).catch((error: unknown) => {
      caught = error;
    });
    controller.abort();
    await run;

    hangParallelUntilAbort = false;
    if (prev === undefined) delete process.env.HF_DE_STALL_MS;
    else process.env.HF_DE_STALL_MS = prev;

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain("stalled");
  });

  it.each([
    ["in batches", false],
    ["one frame at a time when the session injects video frames", true],
  ])(
    "captures risk frames in a screenshot session and every other frame with drawElement, in order, %s",
    async (_name, withBeforeCapture) => {
      sessionWorkerEncodeEnabled = true;
      sessionHasBeforeCapture = withBeforeCapture;
      sessionRiskFrames = new Set([2, 3, 25]);
      batchesRequested = [];
      writeFrame.mockClear();
      closeCaptureSession.mockClear();
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
      const observedModes = new ObservedCaptureModes();
      try {
        await runCaptureStreamingStage({
          ...createInput(cfg),
          totalFrames: 30,
          workerCount: 1,
          observedModes,
        });
      } finally {
        sessionWorkerEncodeEnabled = false;
        sessionHasBeforeCapture = false;
        sessionRiskFrames = undefined;
      }
      const written = writeFrame.mock.calls.map(([buffer]) => buffer.toString().split(":")[0]);
      expect(written).toEqual(
        Array.from({ length: 30 }, (_, i) =>
          [2, 3, 25].includes(i) ? `screenshot${i}` : `de${i}`,
        ),
      );
      // fails without the fix: the risk frames' screenshot mode went unrecorded
      expect([...observedModes.frames].sort()).toEqual(["drawelement", "screenshot"]);
      // drawElement was never asked for a risk frame
      expect(batchesRequested?.flat().filter((f) => [2, 3, 25].includes(f))).toEqual([]);
      // the drawElement session and the screenshot session both closed
      expect(closeCaptureSession).toHaveBeenCalledTimes(2);
      batchesRequested = null;
    },
  );

  describe("a wedge outside the capture call", () => {
    /** Runs the stage on a fake clock, a second at a time, until it settles or `maxMs` pass. */
    const settleOnFakeClock = async (run: Promise<unknown>, maxMs: number) => {
      const state = { done: false, error: undefined as unknown, elapsedMs: 0 };
      run.then(
        () => (state.done = true),
        (error: unknown) => Object.assign(state, { done: true, error }),
      );
      const flush = async () => {
        for (let i = 0; i < 200; i++) await Promise.resolve();
      };
      await flush();
      while (!state.done && state.elapsedMs < maxMs) {
        vi.advanceTimersByTime(1_000);
        state.elapsedMs += 1_000;
        await flush();
      }
      return state;
    };

    it("trips the watchdog when the screenshot session for an effect frame never opens", async () => {
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      sessionWorkerEncodeEnabled = true;
      sessionHasBeforeCapture = true;
      sessionRiskFrames = new Set([0]);
      hangRiskSessionOpen = true;
      const prev = process.env.HF_DE_STALL_MS;
      delete process.env.HF_DE_STALL_MS;
      delete process.env.HF_DE_PARALLEL_STALL_MS;
      vi.useFakeTimers();
      try {
        const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
        const state = await settleOnFakeClock(
          runCaptureStreamingStage({ ...createInput(cfg), totalFrames: 10 }),
          30 * 60_000,
        );
        expect(state.done).toBe(true);
        expect(state.elapsedMs).toBeLessThanOrEqual(65_000);
        expect((state.error as Error).message).toContain(
          "no frame progress for 60000ms (stuck at frame 0/10 while opening the screenshot session",
        );
      } finally {
        vi.useRealTimers();
        hangRiskSessionOpen = false;
        sessionWorkerEncodeEnabled = false;
        sessionHasBeforeCapture = false;
        sessionRiskFrames = undefined;
        if (prev !== undefined) process.env.HF_DE_STALL_MS = prev;
      }
    });

    it("trips the watchdog when the capture session never finishes opening, and closes it if it opens late", async () => {
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      let openLate: (session: unknown) => void = () => {};
      primaryOpen = new Promise((resolve) => (openLate = resolve));
      closeCaptureSession.mockClear();
      const prev = process.env.HF_DE_STALL_MS;
      delete process.env.HF_DE_STALL_MS;
      delete process.env.HF_DE_PARALLEL_STALL_MS;
      vi.useFakeTimers();
      try {
        const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
        const state = await settleOnFakeClock(
          runCaptureStreamingStage({ ...createInput(cfg), totalFrames: 10 }),
          30 * 60_000,
        );
        expect(state.done).toBe(true);
        expect(state.elapsedMs).toBeLessThanOrEqual(305_000);
        expect((state.error as Error).message).toContain(
          "no frame progress for 300000ms (stuck at frame 0/10 while opening the capture session",
        );

        const late = { browserConsoleBuffer: [] };
        openLate(late);
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(closeCaptureSession).toHaveBeenCalledWith(late);
      } finally {
        vi.useRealTimers();
        primaryOpen = null;
        if (prev !== undefined) process.env.HF_DE_STALL_MS = prev;
      }
    });

    it("trips the watchdog when the capture session never finishes initialising", async () => {
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      hangInitializeSession = true;
      const prev = process.env.HF_DE_STALL_MS;
      delete process.env.HF_DE_STALL_MS;
      delete process.env.HF_DE_PARALLEL_STALL_MS;
      vi.useFakeTimers();
      try {
        const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
        const state = await settleOnFakeClock(
          runCaptureStreamingStage({ ...createInput(cfg), totalFrames: 10 }),
          30 * 60_000,
        );
        expect(state.done).toBe(true);
        expect(state.elapsedMs).toBeLessThanOrEqual(305_000);
        expect((state.error as Error).message).toMatch(
          /^\[Render\] Sequential drawElement capture stalled: no frame progress for 300000ms/,
        );
      } finally {
        vi.useRealTimers();
        hangInitializeSession = false;
        if (prev !== undefined) process.env.HF_DE_STALL_MS = prev;
      }
    });
  });

  it("trips the stall watchdog on the single-worker worker-encode pipeline when capture makes no progress", async () => {
    hangSequentialUntilStall = true;
    sessionWorkerEncodeEnabled = true;
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const input = { ...createInput(cfg), totalFrames: 10, workerCount: 1 };

    let caught: unknown;
    try {
      await runCaptureStreamingStage(input);
    } catch (error) {
      caught = error;
    } finally {
      hangSequentialUntilStall = false;
      sessionWorkerEncodeEnabled = false;
      if (prev === undefined) delete process.env.HF_DE_STALL_MS;
      else process.env.HF_DE_STALL_MS = prev;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("stalled");
  });

  describe("a BeginFrame capture that never draws its first frame", () => {
    const sequential = async (mode: "beginframe" | "screenshot", stallMs: string) => {
      hangSequentialUntilStall = true;
      captureSessionMode = mode;
      const prev = process.env.HF_DE_STALL_MS;
      process.env.HF_DE_STALL_MS = stallMs;
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      const cfg = {
        forceScreenshot: false,
        ffmpegStreamingTimeout: 3_600_000,
        beginFrameFirstFrameDeadlineMs: 50,
      };
      try {
        return await runCaptureStreamingStage({ ...createInput(cfg), totalFrames: 10 }).catch(
          (error: unknown) => error,
        );
      } finally {
        hangSequentialUntilStall = false;
        captureSessionMode = "drawelement";
        if (prev === undefined) delete process.env.HF_DE_STALL_MS;
        else process.env.HF_DE_STALL_MS = prev;
      }
    };

    it("gives up on frame 0 at the first-frame deadline, not the ten-minute stall budget", async () => {
      const caught = await sequential("beginframe", "600000");
      expect((caught as Error).message).toContain(
        "BeginFrame capture stalled: no frame progress for 50ms",
      );
    });

    it("leaves a screenshot capture on the stall budget", async () => {
      const caught = await sequential("screenshot", "200");
      expect((caught as Error).message).toContain("no frame progress for 200ms");
    });

    it("gives up on a parallel BeginFrame capture at the first-frame deadline", async () => {
      hangParallelUntilAbort = true;
      const prev = process.env.HF_DE_STALL_MS;
      process.env.HF_DE_STALL_MS = "600000";
      const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
      const baseInput = createInput({
        forceScreenshot: false,
        ffmpegStreamingTimeout: 3_600_000,
        beginFrameFirstFrameDeadlineMs: 50,
      });
      try {
        const caught = await runCaptureStreamingStage({
          ...baseInput,
          totalFrames: 100,
          plan: { ...baseInput.plan, workerCount: 2, forceParallelStream: true },
          parallelCaptureLabel: "BeginFrame",
        }).catch((error: unknown) => error);
        expect((caught as Error).name).toBe("ParallelCaptureStallError");
        expect((caught as Error).message).toContain("50ms");
      } finally {
        hangParallelUntilAbort = false;
        if (prev === undefined) delete process.env.HF_DE_STALL_MS;
        else process.env.HF_DE_STALL_MS = prev;
      }
    });
  });

  it("trips the stall watchdog on the single-worker plain capture loop when capture makes no progress", async () => {
    hangSequentialUntilStall = true;
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const input = { ...createInput(cfg), totalFrames: 10, workerCount: 1 };

    let caught: unknown;
    try {
      await runCaptureStreamingStage(input);
    } catch (error) {
      caught = error;
    } finally {
      hangSequentialUntilStall = false;
      if (prev === undefined) delete process.env.HF_DE_STALL_MS;
      else process.env.HF_DE_STALL_MS = prev;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("stalled");
  });

  it("reports the actual screenshot mode and closes a wedged low-memory session", async () => {
    hangSequentialUntilStall = true;
    captureSessionMode = "screenshot";
    closeCaptureSession.mockClear();
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = {
      forceScreenshot: true,
      ffmpegStreamingTimeout: 3_600_000,
      lowMemoryMode: true,
    };
    const baseInput = createInput(cfg);
    const input = {
      ...baseInput,
      totalFrames: 10,
      plan: { ...baseInput.plan, forceScreenshot: true },
    };

    let caught: unknown;
    try {
      await runCaptureStreamingStage(input);
    } catch (error) {
      caught = error;
    } finally {
      hangSequentialUntilStall = false;
      captureSessionMode = "drawelement";
      if (prev === undefined) delete process.env.HF_DE_STALL_MS;
      else process.env.HF_DE_STALL_MS = prev;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error & { cause?: Error }).cause?.name).toBe("SequentialCaptureStallError");
    expect((caught as Error).message).toContain("Sequential screenshot capture stalled");
    expect((caught as Error).message).toContain("(stuck at frame 0/10 while capturing the frame)");
    expect((caught as Error).message).not.toContain("drawElement");
    expect(closeCaptureSession).toHaveBeenCalledTimes(1);
  });

  it("still honors the pre-rename HF_DE_PARALLEL_STALL_MS env var for one release", async () => {
    hangSequentialUntilStall = true;
    const prevNew = process.env.HF_DE_STALL_MS;
    const prevOld = process.env.HF_DE_PARALLEL_STALL_MS;
    delete process.env.HF_DE_STALL_MS;
    process.env.HF_DE_PARALLEL_STALL_MS = "50";
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const input = { ...createInput(cfg), totalFrames: 10, workerCount: 1 };

    let caught: unknown;
    try {
      await runCaptureStreamingStage(input);
    } catch (error) {
      caught = error;
    } finally {
      hangSequentialUntilStall = false;
      if (prevNew === undefined) delete process.env.HF_DE_STALL_MS;
      else process.env.HF_DE_STALL_MS = prevNew;
      if (prevOld === undefined) delete process.env.HF_DE_PARALLEL_STALL_MS;
      else process.env.HF_DE_PARALLEL_STALL_MS = prevOld;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("stalled");
  });

  it("does not relabel a genuine parent-abort as a stall on the sequential path", async () => {
    hangSequentialUntilStall = true;
    const prev = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "50";
    const controller = new AbortController();
    controller.abort();
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const input = {
      ...createInput(cfg),
      totalFrames: 10,
      workerCount: 1,
      abortSignal: controller.signal,
    };

    let caught: unknown;
    try {
      await runCaptureStreamingStage(input);
    } catch (error) {
      caught = error;
    } finally {
      hangSequentialUntilStall = false;
      if (prev === undefined) delete process.env.HF_DE_STALL_MS;
      else process.env.HF_DE_STALL_MS = prev;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain("stalled");
    expect((caught as Error).message).toContain("aborted");
  });

  it("aborts opening a sequential capture session immediately without waiting out the stall budget", async () => {
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    let openLate: (session: unknown) => void = () => {};
    primaryOpen = new Promise((resolve) => (openLate = resolve));
    lastCreateSessionSignal = undefined;
    closeCaptureSession.mockClear();
    const controller = new AbortController();
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const run = runCaptureStreamingStage({
      ...createInput(cfg),
      totalFrames: 10,
      abortSignal: controller.signal,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await Promise.resolve();
      controller.abort(new Error("audio failed"));
      const caught = await Promise.race([
        run,
        new Promise((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
      ]);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("aborted");
      expect(lastCreateSessionSignal?.aborted).toBe(true);

      const late = { browserConsoleBuffer: [] };
      openLate(late);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(closeCaptureSession).toHaveBeenCalledWith(late);
    } finally {
      primaryOpen = null;
    }
  });

  it("aborts initializing a sequential capture session immediately and closes it", async () => {
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    hangInitializeSession = true;
    closeCaptureSession.mockClear();
    const controller = new AbortController();
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const run = runCaptureStreamingStage({
      ...createInput(cfg),
      totalFrames: 10,
      abortSignal: controller.signal,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      for (let i = 0; i < 10; i++) await Promise.resolve();
      controller.abort(new Error("audio failed"));
      const caught = await Promise.race([
        run,
        new Promise((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
      ]);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("aborted");
      expect(closeCaptureSession).toHaveBeenCalled();
    } finally {
      hangInitializeSession = false;
    }
  });

  it("uses contiguous per-worker closed-GOP segment encoders for multi-worker webm even when forceParallelStream is set", async () => {
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const workDir = mkdtempSync(join(fixtureRoot, "webm-seg-"));
    const videoOnlyPath = join(workDir, "video_only.webm");
    const s0 = { id: 0, captureMode: "beginframe" };
    const s1 = { id: 1, captureMode: "beginframe" };
    parallelSegmentReplay = [
      { session: s1, start: 30, end: 60 },
      { session: s0, start: 0, end: 30 },
    ];
    distributeCalls.length = 0;

    const result = await runCaptureStreamingStage({
      ...createInput(cfg),
      workDir,
      videoOnlyPath,
      outputFormat: "webm",
      totalFrames: 60,
      plan: createCapturePlan({
        workerCount: 2,
        forceScreenshot: false,
        forceParallelStream: true,
        useStreamingEncode: true,
        useLayeredComposite: false,
        usePageSideCompositing: false,
        hasHdrContent: false,
        needsAlpha: true,
      }),
      streamingEncoderOptions: {
        fps: { num: 30, den: 1 },
        width: 1920,
        height: 1080,
        codec: "vp9",
        preset: "good",
        quality: 24,
        pixelFormat: "yuva420p",
        imageFormat: "png",
        useGpu: false,
      },
    });

    expect(result.success).toBe(true);
    expect(contiguousDistributeCalls).toHaveLength(1);
    expect(distributeCalls).toHaveLength(0);
    expect(spawnStreamingEncoder).toHaveBeenCalledTimes(2);
    for (const call of spawnStreamingEncoder.mock.calls) {
      expect(call[1]).toEqual(
        expect.objectContaining({
          codec: "vp9",
          lockGopForChunkConcat: true,
          gopSize: 30,
          softwareEncoderThreads: 4,
        }),
      );
    }
    expect(concatVideoFiles).toHaveBeenCalledTimes(1);
    const concatInputs = concatVideoFiles.mock.calls[0]![0] as string[];
    expect(concatInputs.map((p) => p.split("/").pop())).toEqual([
      "seg_0000000.webm",
      "seg_0000030.webm",
    ]);
  });

  it("restarts webm segments from frame 0 on new encoders with one worker after a busy page", async () => {
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const workDir = mkdtempSync(join(fixtureRoot, "webm-busy-"));
    const closedBefore = closeEncoder.mock.calls.length;
    let closedAtRestart = 0;
    let pools = 0;
    scriptedPoolFailure = async (hooks, onFrameBuffer) => {
      pools++;
      if (pools === 1) {
        await onFrameBuffer?.(0, Buffer.from("a0"), { id: 0 });
        await onFrameBuffer?.(30, Buffer.from("a30"), { id: 1 });
        return rejectWithBusyPage(hooks);
      }
      closedAtRestart = closeEncoder.mock.calls.length - closedBefore;
      for (let f = 0; f < 60; f++) await onFrameBuffer?.(f, Buffer.from(`b${f}`), { id: 2 });
      writeFileSync(join(workDir, "parallel-segments", "seg_0000000.webm"), "x");
      return [] as never;
    };
    try {
      const base = createInput({ forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 });
      const result = await runCaptureStreamingStage({
        ...base,
        workDir,
        videoOnlyPath: join(workDir, "video_only.webm"),
        outputFormat: "webm",
        totalFrames: 60,
        plan: { ...base.plan, workerCount: 2, forceParallelStream: true },
      });
      expect(result.success).toBe(true);
    } finally {
      scriptedPoolFailure = undefined;
    }
    expect(contiguousDistributeCalls).toEqual([
      { frames: 60, workers: 2, rangeStart: 0 },
      { frames: 60, workers: 1, rangeStart: 0 },
    ]);
    expect(closedAtRestart).toBe(2);
    const retried = writeFrame.mock.calls.map(([b]) => b.toString()).filter((b) => b[0] === "b");
    expect(retried).toEqual(Array.from({ length: 60 }, (_, f) => `b${f}`));
  });

  it("falls back to the single interleaved encoder for webm when captureOverrides.parallelWebmSegments is false", async () => {
    const { runCaptureStreamingStage } = await import("./captureStreamingStage.js");
    const cfg = {
      forceScreenshot: false,
      ffmpegStreamingTimeout: 3_600_000,
      captureOverrides: { parallelWebmSegments: false },
    };
    const workDir = mkdtempSync(join(fixtureRoot, "webm-single-"));
    distributeCalls.length = 0;

    const result = await runCaptureStreamingStage({
      ...createInput(cfg),
      workDir,
      videoOnlyPath: join(workDir, "video_only.webm"),
      outputFormat: "webm",
      totalFrames: 60,
      plan: createCapturePlan({
        workerCount: 2,
        forceScreenshot: false,
        forceParallelStream: true,
        useStreamingEncode: true,
        useLayeredComposite: false,
        usePageSideCompositing: false,
        hasHdrContent: false,
        needsAlpha: true,
      }),
      streamingEncoderOptions: {
        fps: { num: 30, den: 1 },
        width: 1920,
        height: 1080,
        codec: "vp9",
        preset: "good",
        quality: 24,
        pixelFormat: "yuva420p",
        imageFormat: "png",
        useGpu: false,
      },
    });

    expect(result.success).toBe(true);
    expect(distributeCalls).toHaveLength(1);
    expect(contiguousDistributeCalls).toHaveLength(0);
    expect(spawnStreamingEncoder).toHaveBeenCalledTimes(1);
    expect(concatVideoFiles).not.toHaveBeenCalled();
  });
});

describe("runCaptureStage", () => {
  it("closes a reused probe session when reuse preparation fails", async () => {
    failCaptureFrameToBuffer = false;
    failInitializeSession = false;
    failPrepareCaptureSessionForReuse = true;
    closeCaptureSession.mockClear();
    const { createCaptureSession } = await import("@hyperframes/engine");
    const { runCaptureStage } = await import("./captureStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const probeSession = await createCaptureSession(
      "http://127.0.0.1:4173",
      framesDir,
      {},
      null,
      cfg,
    );

    let caught: unknown;
    try {
      await runCaptureStage({
        ...createInput(cfg),
        plan: createCapturePlan({
          workerCount: 1,
          forceScreenshot: false,
          useStreamingEncode: false,
          useLayeredComposite: false,
          usePageSideCompositing: false,
          hasHdrContent: false,
          needsAlpha: false,
        }),
        probeSession,
        videoOnlyPath: undefined,
        outputFormat: undefined,
        streamingEncoderOptions: undefined,
        captureAttempts: [],
      });
    } catch (error) {
      caught = error;
    } finally {
      failPrepareCaptureSessionForReuse = false;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("prepare reuse failed: ENOSPC");
    expect(closeCaptureSession).toHaveBeenCalledTimes(1);
    expect(closeCaptureSession).toHaveBeenCalledWith(probeSession);
  });

  it("aborts opening a sequential disk capture session immediately when abortSignal fires", async () => {
    const { runCaptureStage } = await import("./captureStage.js");
    let openLate: (session: unknown) => void = () => {};
    primaryOpen = new Promise((resolve) => (openLate = resolve));
    lastCreateSessionSignal = undefined;
    closeCaptureSession.mockClear();
    const controller = new AbortController();
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };
    const run = runCaptureStage({
      ...createInput(cfg),
      plan: createCapturePlan({
        workerCount: 1,
        forceScreenshot: false,
        useStreamingEncode: false,
        useLayeredComposite: false,
        usePageSideCompositing: false,
        hasHdrContent: false,
        needsAlpha: false,
      }),
      probeSession: null,
      captureAttempts: [],
      abortSignal: controller.signal,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await Promise.resolve();
      controller.abort(new Error("audio failed"));
      const caught = await Promise.race([
        run,
        new Promise((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
      ]);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("aborted");
      expect(lastCreateSessionSignal?.aborted).toBe(true);

      const late = { browserConsoleBuffer: [] };
      openLate(late);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(closeCaptureSession).toHaveBeenCalledWith(late);
    } finally {
      primaryOpen = null;
    }
  });

  it("wraps sequential capture failures with the browser console buffer", async () => {
    failCaptureFrameToBuffer = false;
    failInitializeSession = true;
    initializeSessionErrorMessage = "Navigation timeout of 60000 ms exceeded";
    const { runCaptureStage } = await import("./captureStage.js");
    const cfg = { forceScreenshot: false, ffmpegStreamingTimeout: 3_600_000 };

    let caught: unknown;
    try {
      await runCaptureStage({
        ...createInput(cfg),
        plan: createCapturePlan({
          workerCount: 1,
          forceScreenshot: false,
          useStreamingEncode: false,
          useLayeredComposite: false,
          usePageSideCompositing: false,
          hasHdrContent: false,
          needsAlpha: false,
        }),
        videoOnlyPath: undefined,
        outputFormat: undefined,
        streamingEncoderOptions: undefined,
        captureAttempts: [],
      });
    } catch (error) {
      caught = error;
    } finally {
      failInitializeSession = false;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("Navigation timeout of 60000 ms exceeded");
    expect(getCaptureStageBrowserConsole(caught)).toEqual(browserConsoleBuffer);
    expect(closeCaptureSession).toHaveBeenCalled();
  });
});

describe("runCaptureHdrStage", () => {
  function createHdrInput(useGpu: boolean | undefined): CaptureHdrStageInput {
    const plan = createCapturePlan({
      workerCount: 1,
      forceScreenshot: true,
      useStreamingEncode: false,
      useLayeredComposite: true,
      usePageSideCompositing: false,
      hasHdrContent: true,
      needsAlpha: false,
    });
    if (plan.kind !== "hdr_layered") throw new Error("Expected an HDR layered capture plan");
    return {
      job: {
        id: "capture-hdr-stage-test",
        config: { fps: { num: 30, den: 1 }, quality: "draft", useGpu },
        status: "queued",
        progress: 0,
        currentStage: "HDR Capture",
        createdAt: new Date(0),
        duration: 1,
      },
      cfg: { forceScreenshot: true },
      plan,
      log: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
      projectDir: fixtureRoot,
      compiledDir: fixtureRoot,
      framesDir,
      videoOnlyPath: join(fixtureRoot, "video-only.mp4"),
      width: 64,
      height: 64,
      totalFrames: 1,
      composition: { duration: 1, videos: [], audios: [], images: [], width: 64, height: 64 },
      hasHdrContent: true,
      effectiveHdr: { transfer: "pq" },
      nativeHdrVideoIds: new Set<string>(),
      nativeHdrImageIds: new Set<string>(),
      videoTransfers: new Map(),
      imageTransfers: new Map(),
      hdrImageSrcPaths: new Map(),
      preset: {
        preset: "ultrafast",
        quality: 28,
        codec: "h265",
        pixelFormat: "yuv420p10le",
        hdr: { transfer: "pq" },
      },
      effectiveQuality: 28,
      effectiveBitrate: undefined,
      fileServer: {
        url: "http://127.0.0.1:4173",
        port: 4173,
        close: () => {},
        addPreHeadScript: () => {},
      },
      buildCaptureOptions: () => ({}),
      createRenderVideoFrameInjector: () => null,
      hdrDiagnostics: { videoExtractionFailures: 0, imageDecodeFailures: 0 },
      abortSignal: undefined,
      assertNotAborted: () => {},
    };
  }

  it.each([true, false, undefined])("forwards useGpu=%s to the HDR encoder", async (useGpu) => {
    failCaptureFrameToBuffer = false;
    failInitializeSession = false;
    spawnStreamingEncoder.mockClear();
    closeEncoder.mockClear();
    const { runCaptureHdrStage } = await import("./captureHdrStage.js");
    const input = createHdrInput(useGpu);

    const result = await runCaptureHdrStage(input);

    expect(spawnStreamingEncoder).toHaveBeenCalledTimes(1);
    expect(spawnStreamingEncoder).toHaveBeenCalledWith(
      input.videoOnlyPath,
      expect.objectContaining({
        useGpu,
        codec: "h265",
        hdr: { transfer: "pq" },
        rawInputFormat: "rgb48le",
        belowNormalPriority: true,
      }),
      undefined,
      { ffmpegStreamingTimeout: 3_600_000 },
    );
    expect(closeEncoder).toHaveBeenCalledTimes(1);
    expect(result.encodeMs).toBe(123);
    expect(result.encoderDrainWaitMs).toBe(7);
  });

  it("wraps HDR capture failures with the browser console buffer", async () => {
    failCaptureFrameToBuffer = false;
    failInitializeSession = true;
    initializeSessionErrorMessage = "HDR initialize failed";
    const { runCaptureHdrStage } = await import("./captureHdrStage.js");

    let caught: unknown;
    try {
      await runCaptureHdrStage({
        job: {
          id: "capture-hdr-stage-test",
          config: { fps: { num: 30, den: 1 }, quality: "draft" },
          status: "queued",
          progress: 0,
          currentStage: "HDR Capture",
          createdAt: new Date(0),
          duration: 1,
        },
        cfg: { forceScreenshot: true },
        plan: createCapturePlan({
          workerCount: 1,
          forceScreenshot: true,
          useStreamingEncode: false,
          useLayeredComposite: true,
          usePageSideCompositing: false,
          hasHdrContent: false,
          needsAlpha: false,
        }),
        log: {
          error: () => {},
          warn: () => {},
          info: () => {},
          debug: () => {},
        },
        projectDir: "/tmp/hf-test-project",
        compiledDir: "/tmp/hf-test-compiled",
        framesDir: framesDir,
        videoOnlyPath: "/tmp/hf-test-video-only.mp4",
        width: 1920,
        height: 1080,
        totalFrames: 1,
        composition: {
          duration: 1,
          videos: [],
          audios: [],
          images: [],
          width: 1920,
          height: 1080,
        },
        hasHdrContent: false,
        effectiveHdr: undefined,
        nativeHdrVideoIds: new Set<string>(),
        nativeHdrImageIds: new Set<string>(),
        videoTransfers: new Map(),
        imageTransfers: new Map(),
        hdrImageSrcPaths: new Map(),
        preset: {
          preset: "ultrafast",
          quality: 28,
          codec: "h264" as const,
          pixelFormat: "yuv420p",
        },
        effectiveQuality: 28,
        effectiveBitrate: undefined,
        fileServer: {
          url: "http://127.0.0.1:4173",
          port: 4173,
          close: () => {},
          addPreHeadScript: () => {},
        },
        buildCaptureOptions: () => ({}),
        createRenderVideoFrameInjector: () => null,
        hdrDiagnostics: {
          videoExtractionFailures: 0,
          imageDecodeFailures: 0,
        },
        abortSignal: undefined,
        assertNotAborted: () => {},
      });
    } catch (error) {
      caught = error;
    } finally {
      failInitializeSession = false;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("HDR initialize failed");
    expect(getCaptureStageBrowserConsole(caught)).toEqual(browserConsoleBuffer);
    expect(closeCaptureSession).toHaveBeenCalled();
  });
});
