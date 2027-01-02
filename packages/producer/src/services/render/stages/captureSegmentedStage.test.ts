import { afterAll, describe, expect, it, mock, vi } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixtureRoot = mkdtempSync(join(tmpdir(), "hf-segmented-test-"));
const framesDir = join(fixtureRoot, "frames");
afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));
import { PageScriptBusyError, isPageBusyOnly } from "@hyperframes/engine";
import { createCapturePlan } from "../capturePlan.js";
import { segmentOutputPath } from "../segmentPlan.js";
import { runCaptureSegmentedStage } from "./captureSegmentedStage.js";
import { MixedCaptureModesError, ObservedCaptureModes } from "../perfSummary.js";

const writeFrame = mock((_buffer: Buffer) => true);
const closeEncoder = mock(async () => ({ success: true, durationMs: 123, fileSize: 42 }));
const spawnStreamingEncoder = mock(async () => ({
  writeFrame,
  close: closeEncoder,
  getExitStatus: () => "success",
  getExitError: () => undefined,
}));
let failCaptureFrameToBuffer = false;
let failInitializeSession = false;
let hangParallelUntilAbort = false;
let hangSequentialUntilStall = false;
let sessionWorkerEncodeEnabled = false;
let captureSessionMode: "drawelement" | "screenshot" = "drawelement";
let failPrepareCaptureSessionForReuse = false;
let initializeSessionErrorMessage = "initialize failed";
let hangDeferredDrawElementInit = false;
/** While set, opening a session waits for this promise instead of returning a fresh one. */
let pendingOpen: Promise<unknown> | null = null;
const browserConsoleBuffer = ["[FrameCapture:ERROR] page.goto failed"];
const closeCaptureSession = mock(async () => {});
const createdSessionConfigs: Array<{ enableBrowserPool?: boolean }> = [];
const createdSessionHooks: unknown[] = [];
const reusedSessionHooks: unknown[] = [];
class DrawElementVerificationError extends Error {}
/** PSNR the fake comparison reports for a frame; every call is recorded. */
let samplePsnr = (_frame: Buffer) => 50;
const psnrCalls: Array<{ frame: Buffer; truth: Buffer }> = [];

mock.module("@hyperframes/engine", () => ({
  calculateOptimalWorkers: () => 1,
  convertTransfer: () => {},
  captureFrame: async () => {},
  captureFrameToBufferPipelined: async () => {
    if (hangSequentialUntilStall) {
      return new Promise(() => {});
    }
    return { encodeResult: Promise.resolve(Buffer.from("frame")) };
  },
  captureFramesBatchPipelined: async () => {
    if (hangSequentialUntilStall) {
      return new Promise(() => {});
    }
    return [];
  },
  captureFrameToBuffer: async () => {
    if (failCaptureFrameToBuffer) {
      throw new Error("captureFrameToBuffer failed");
    }
    if (hangSequentialUntilStall) {
      return new Promise(() => {});
    }
    return { buffer: Buffer.from("frame"), captureTimeMs: 1 };
  },
  closeCaptureSession,
  completeDeferredDrawElementInit: () =>
    hangDeferredDrawElementInit ? new Promise<void>(() => {}) : Promise.resolve(),
  createCaptureSession: async (...args: unknown[]) => {
    createdSessionConfigs.push(args[4] as { enableBrowserPool?: boolean });
    createdSessionHooks.push(args[3]);
    if (pendingOpen) return pendingOpen;
    return {
      isInitialized: false,
      browserConsoleBuffer,
      options: { captureBeyondViewport: false },
      workerEncodeEnabled: sessionWorkerEncodeEnabled,
      captureMode: captureSessionMode,
      launchCaptureMode: "screenshot" as const,
    };
  },
  createFrameReorderBuffer: () => ({
    waitForFrame: async () => {},
    advanceTo: () => {},
    abort: () => {},
  }),
  distributeFrames: () => [],
  distributeFramesInterleaved: () => [],
  DrawElementVerificationError,
  executeParallelCapture: async (
    _url: string,
    _workDir: string,
    _tasks: unknown,
    _opts: unknown,
    _hook: unknown,
    signal?: AbortSignal,
    onProgress?: (progress: unknown) => void,
  ) => {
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
          phase: "session_init",
          browserExecutable: "C:/Chrome/chrome.exe",
          browserVersion: "Chrome/152.0.7977.30",
          canvasDrawElement: true,
          gpuBackend: "d3d11/nvidia",
        },
      });
      // Simulate a wedged worker: make no frame progress, then reject with the
      // pool's generic string once aborted (by the parent or the watchdog).
      await new Promise<void>((_resolve, reject) => {
        const fail = () => reject(new Error("[Parallel] Capture failed: aborted"));
        if (signal?.aborted) return fail();
        signal?.addEventListener("abort", fail, { once: true });
      });
    }
    return [];
  },
  getCapturePerfSummary: () => ({}),
  getFfmpegBinary: () => "ffmpeg",
  initializeSession: async (session: { isInitialized: boolean }) => {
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
  prepareCaptureSessionForReuse: (_session: unknown, _framesDir: string, hook: unknown) => {
    reusedSessionHooks.push(hook);
    if (failPrepareCaptureSessionForReuse) {
      throw new Error("prepare reuse failed: ENOSPC");
    }
  },
  DE_VERIFY_MIN_AREA_DB: 15,
  assertThreeDRedrawVerifiable: () => {},
  compareWithDeVerifyTruth: async (
    _session: unknown,
    _frameIndex: number,
    frame: Buffer,
    truth: Buffer,
  ) => {
    psnrCalls.push({ frame, truth });
    return { db: samplePsnr(frame), worstAreaDb: Infinity };
  },
  recaptureDrawElementFrameForVerify: async () => Buffer.from("frame"),
  resolveDeVerifyMinDb: () => 32,
  resolveHeadlessShellPath: () => "/headless-shell",
  shouldDisableBrowserPoolForParallelWorker: ({ parallel }: { parallel?: boolean }) =>
    Boolean(parallel),
  spawnStreamingEncoder,
  writeCapturedFrame: async () => {},
  isPageCrashedError: (error: unknown) =>
    error instanceof Error && error.name === "PageCrashedError",
  isTransientScreenshotRefusal: (error: unknown) =>
    error instanceof Error &&
    /Protocol error \(Page\.captureScreenshot\): Unable to capture screenshot/i.test(error.message),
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
  resolveCompositeTransfer: () => "srgb",
}));

mock.module("../../hdrCompositor.js", () => ({
  closeHdrVideoFrameSource: () => {},
  resolveCompositeTransfer: () => "srgb",
  sanitizeTransitionMeta: (raw: unknown) => (Array.isArray(raw) ? raw : []),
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

function segmentedPlan() {
  const plan = createCapturePlan({
    workerCount: 1,
    forceScreenshot: false,
    useStreamingEncode: true,
    useLayeredComposite: false,
    usePageSideCompositing: false,
    hasHdrContent: false,
    needsAlpha: false,
    useSegmentedCapture: true,
  });
  if (plan.kind !== "sdr_segmented") throw new Error(`expected sdr_segmented, got ${plan.kind}`);
  return plan;
}

function fakeStageInput(overrides: { totalFrames: number }) {
  return {
    fileServer: {
      url: "http://127.0.0.1:4173",
      port: 4173,
      close: () => {},
      addPreHeadScript: () => {},
    },
    workDir: fixtureRoot,
    framesDir,
    videoOnlyPath: join(fixtureRoot, "video-only.mp4"),
    job: {
      id: "segmented-test",
      config: { fps: { num: 30, den: 1 }, quality: "draft" as const },
      status: "queued" as const,
      progress: 0,
      currentStage: "Segmented",
      createdAt: new Date(0),
      duration: 1,
    },
    cfg: { forceScreenshot: false, ffmpegStreamingTimeout: 1000 },
    plan: segmentedPlan(),
    log: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    // Already-initialized fake session: the stage must not reach the real
    // createCaptureSession, and the per-frame loop only reads captureMode.
    probeSession: {
      isInitialized: true,
      browserConsoleBuffer,
      options: { captureBeyondViewport: false },
      workerEncodeEnabled: false,
      captureMode: captureSessionMode,
      launchCaptureMode: "screenshot" as const,
    },
    outputFormat: "mp4",
    streamingEncoderOptions: { fps: { num: 30, den: 1 }, width: 16, height: 16 },
    buildCaptureOptions: () => ({ width: 16, height: 16 }),
    createRenderVideoFrameInjector: () => null,
    abortSignal: undefined,
    assertNotAborted: () => {},
    dedupPerfs: [],
    resumedModes: { captureMode: captureSessionMode, launchCaptureMode: "screenshot" as const },
    ...overrides,
  };
}

describe("segmentOutputPath", () => {
  it("zero-pads so lexical order equals frame order", () => {
    expect(segmentOutputPath("/w/segments", 7, ".mp4")).toBe("/w/segments/segment_00007.mp4");
  });
});

describe("runCaptureSegmentedStage", () => {
  it.each(["mov", "webm"])(
    "uses the resolved %s container for capture, retry, manifest and concat",
    async (format) => {
      const segmentDir = join(fixtureRoot, `container-${format}`);
      const expected = [
        join(segmentDir, `segment_00000.${format}`),
        join(segmentDir, `segment_00001.${format}`),
      ];
      const spawned: string[] = [];
      const removed: string[] = [];
      const completed: string[] = [];
      let failed = false;
      let nextSession = 0;
      const concat = mock(async () => ({ success: true as const }));
      const input = fakeStageInput({ totalFrames: 4 });
      const result = await runCaptureSegmentedStage({
        ...input,
        outputFormat: format,
        videoOnlyPath: join(fixtureRoot, `video-only.${format}`),
        segmentFrames: 2,
        segmentDir,
        sessionFactory: { create: async () => fakeSession(nextSession++) },
        onSegmentComplete: (entry) => completed.push(entry.path),
        deps: {
          spawnEncoder: mock(async (path: string) => {
            spawned.push(path);
            return okEncoder();
          }),
          captureFrame: mock(async (_session: unknown, frame: number) => {
            if (frame === 2 && !failed) {
              failed = true;
              throw new Error("Protocol error (Page.captureScreenshot): Target closed");
            }
            return { buffer: Buffer.alloc(1) };
          }),
          removeFile: (path) => removed.push(path),
          closeSession: mock(async () => {}),
          concat,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) throw new Error("Expected segmented capture to complete");
      expect(spawned).toEqual([expected[0], expected[1], expected[1]]);
      expect(removed).toEqual([expected[1]!]);
      expect(completed).toEqual(expected);
      expect(result.segmentPaths).toEqual(expected);
      expect(concat).toHaveBeenCalledWith(
        expected,
        join(fixtureRoot, `video-only.${format}`),
        undefined,
        input.cfg,
      );
    },
  );

  it.each(["mov", "webm"])(
    "resumes completed %s segments without capturing again",
    async (format) => {
      const segmentDir = join(fixtureRoot, `resume-${format}`);
      const concat = mock(async () => ({ success: true as const }));
      const create = mock(async () => fakeSession(0));
      const input = fakeStageInput({ totalFrames: 2 });
      const result = await runCaptureSegmentedStage({
        ...input,
        outputFormat: format,
        videoOnlyPath: join(fixtureRoot, `video-only.${format}`),
        segmentFrames: 1,
        segmentDir,
        completedSegments: new Set([0, 1]),
        sessionFactory: { create },
        deps: { concat },
      });
      expect(result.success).toBe(true);
      expect(create).not.toHaveBeenCalled();
      expect(concat).toHaveBeenCalledWith(
        [join(segmentDir, `segment_00000.${format}`), join(segmentDir, `segment_00001.${format}`)],
        join(fixtureRoot, `video-only.${format}`),
        undefined,
        input.cfg,
      );
    },
  );

  it("spawns one encoder per segment, writes every frame once in order, then concats", async () => {
    const written: Array<{ segment: string; frame: number }> = [];
    const encoders: string[] = [];
    const spawnEncoder = mock(async (outputPath: string) => {
      encoders.push(outputPath);
      return {
        writeFrame: async (buf: Buffer) => {
          written.push({ segment: outputPath, frame: buf.readUInt32BE(0) });
          return true;
        },
        close: async () => ({ success: true, durationMs: 5, fileSize: 1, drainWaitMs: 2 }),
        getExitStatus: () => "success" as const,
        getExitError: () => undefined,
      };
    });
    const captureFrame = mock(async (_session: unknown, frameIndex: number) => {
      const buffer = Buffer.alloc(4);
      buffer.writeUInt32BE(frameIndex, 0);
      return { buffer };
    });
    const concat = mock(async () => ({ success: true as const }));
    const observed: unknown[] = [];

    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 7 }),
      segmentFrames: 3,
      deps: { spawnEncoder, captureFrame, concat },
      updateCaptureObservability: (p) => observed.push(p),
    });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.encodeMs).toBe(15);
    expect(result.encoderDrainWaitMs).toBe(6);
    expect(encoders).toEqual([
      segmentOutputPath(join(fixtureRoot, "segments"), 0, ".mp4"),
      segmentOutputPath(join(fixtureRoot, "segments"), 1, ".mp4"),
      segmentOutputPath(join(fixtureRoot, "segments"), 2, ".mp4"),
    ]);
    // Every frame exactly once, in order, across the segment boundaries.
    expect(written.map((w) => w.frame)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(
      written.filter((w) => w.segment.endsWith("segment_00001.mp4")).map((w) => w.frame),
    ).toEqual([3, 4, 5]);
    expect(concat).toHaveBeenCalledWith(
      encoders,
      join(fixtureRoot, "video-only.mp4"),
      undefined,
      expect.anything(),
    );
    expect(observed[0]).toEqual({ capturePath: "segmented", segmentIndex: 0 });
    // The GOP is the segment's own length, so every boundary is an IDR — the
    // tail segment is shorter and must say so.
    expect(spawnEncoder.mock.calls[1]?.[1]).toMatchObject({
      lockGopForChunkConcat: true,
      gopSize: 3,
    });
    expect(spawnEncoder.mock.calls[2]?.[1]).toMatchObject({
      lockGopForChunkConcat: true,
      gopSize: 1,
    });
  });

  it("does not capture on a probe that left frames to a screenshot session", async () => {
    closeCaptureSession.mockClear();
    const probeSession = {
      ...fakeStageInput({ totalFrames: 1 }).probeSession,
      captureMode: "drawelement" as const,
      workerEncodeEnabled: true,
      deRiskFrames: new Set([2]),
    };
    const capturedOn = new Set<unknown>();
    const captureFrame = mock(async (session: unknown) => {
      capturedOn.add(session);
      return { buffer: Buffer.alloc(1) };
    });
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      probeSession: probeSession as never,
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "risk-probe"),
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame,
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async () => {}),
        removeFile: () => {},
      },
    });
    expect(result.success).toBe(true);
    expect(capturedOn.has(probeSession)).toBe(false);
    expect(closeCaptureSession.mock.calls.map((c) => c[0])).toContain(probeSession);
  });

  it("skips completed segments and still concats all of them in order", async () => {
    const stableDir = join(fixtureRoot, "stable");
    const spawned: string[] = [];
    const spawnEncoder = mock(async (outputPath: string) => {
      spawned.push(outputPath);
      return {
        writeFrame: async () => true,
        close: async () => ({ success: true, durationMs: 1, fileSize: 1 }),
        getExitStatus: () => "success" as const,
        getExitError: () => undefined,
      };
    });
    const captured: number[] = [];
    const captureFrame = mock(async (_s: unknown, i: number) => {
      captured.push(i);
      return { buffer: Buffer.alloc(1) };
    });
    const concat = mock(async () => ({ success: true as const }));
    const completed: number[] = [];

    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 9 }),
      segmentFrames: 3,
      segmentDir: stableDir,
      completedSegments: new Set([0]),
      onSegmentComplete: (e) => completed.push(e.index),
      deps: { spawnEncoder, captureFrame, concat },
    });

    expect(result.success).toBe(true);
    // Segment 0's frames are not re-captured, and no encoder is spawned for it.
    expect(captured).toEqual([3, 4, 5, 6, 7, 8]);
    expect(spawned).toEqual([
      segmentOutputPath(stableDir, 1, ".mp4"),
      segmentOutputPath(stableDir, 2, ".mp4"),
    ]);
    expect(completed).toEqual([1, 2]);
    // The skipped segment is still concatenated, in order.
    expect(concat).toHaveBeenCalledWith(
      [
        segmentOutputPath(stableDir, 0, ".mp4"),
        segmentOutputPath(stableDir, 1, ".mp4"),
        segmentOutputPath(stableDir, 2, ".mp4"),
      ],
      join(fixtureRoot, "video-only.mp4"),
      undefined,
      expect.anything(),
    );
  });

  it("concats without opening a browser when every segment is already complete", async () => {
    const create = mock(async () => fakeSession(99));
    const closeSession = mock(async () => {});
    const concat = mock(async () => ({ success: true as const }));
    const input = fakeStageInput({ totalFrames: 3 });
    const stableDir = join(fixtureRoot, "stable-all");
    const result = await runCaptureSegmentedStage({
      ...input,
      segmentFrames: 1,
      segmentDir: stableDir,
      completedSegments: new Set([0, 1, 2]),
      sessionFactory: { create },
      deps: { concat, closeSession },
    });
    expect(result.success).toBe(true);
    expect(create).not.toHaveBeenCalled();
    // The probe handed in by the orchestrator is still closed on this path.
    expect(closeSession).toHaveBeenCalledWith(input.probeSession);
    expect(concat).toHaveBeenCalledWith(
      [0, 1, 2].map((i) => segmentOutputPath(stableDir, i, ".mp4")),
      join(fixtureRoot, "video-only.mp4"),
      undefined,
      expect.anything(),
    );
  });

  it("asks for the checkpoints that match its first session's modes, and captures only the rest", async () => {
    const captured: number[] = [];
    const asked: unknown[] = [];
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 9 }),
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "candidates"),
      sessionFactory: { create: async () => fakeSession(1, "beginframe", "drawelement") },
      resumeCandidates: {
        indices: new Set([0, 1]),
        resolve: (modes) => {
          asked.push(modes);
          return new Set([0]);
        },
      },
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async (_s: unknown, i: number) => {
          captured.push(i);
          return { buffer: Buffer.alloc(1) };
        }),
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async () => {}),
      },
    });
    expect(result.success).toBe(true);
    expect(asked).toEqual([{ captureMode: "drawelement", launchCaptureMode: "beginframe" }]);
    expect(captured).toEqual([3, 4, 5, 6, 7, 8]);
  });

  it("opens a session to learn its modes when every segment is a checkpoint, then joins without capturing", async () => {
    const create = mock(async () => fakeSession(1));
    const captureFrame = mock(async () => ({ buffer: Buffer.alloc(1) }));
    const concat = mock(async () => ({ success: true as const }));
    const stableDir = join(fixtureRoot, "candidates-all");
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 3 }),
      segmentFrames: 1,
      segmentDir: stableDir,
      sessionFactory: { create },
      resumeCandidates: { indices: new Set([0, 1, 2]), resolve: () => new Set([0, 1, 2]) },
      deps: { captureFrame, concat, closeSession: mock(async () => {}) },
    });
    expect(result.success).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(captureFrame).not.toHaveBeenCalled();
    expect(concat).toHaveBeenCalledWith(
      [0, 1, 2].map((i) => segmentOutputPath(stableDir, i, ".mp4")),
      join(fixtureRoot, "video-only.mp4"),
      undefined,
      expect.anything(),
    );
  });

  it("can fall back when the first PENDING segment fails to spawn on a resume", async () => {
    // Segment 0 is already done, so segment 1 is the first one this run has to
    // capture; nothing new is on disk yet, so the plain streaming path is
    // still a safe replan target.
    const spawnEncoder = mock(async () => {
      throw new Error("ffmpeg missing");
    });
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "stable2"),
      completedSegments: new Set([0]),
      deps: { spawnEncoder },
    });
    expect(result).toEqual({ success: false });
  });

  it("can fall back when the first segment left to capture fails to spawn after a resume kept a checkpoint", async () => {
    const spawnEncoder = mock(async () => {
      throw new Error("ffmpeg missing");
    });
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "stable3"),
      resumeCandidates: { indices: new Set([0]), resolve: () => new Set([0]) },
      deps: { spawnEncoder },
    });
    expect(result).toEqual({ success: false });
  });

  /** Runs the stage on a fake clock, a second at a time, until it settles or 30 minutes pass. */
  const settleOnFakeClock = async (run: Promise<unknown>) => {
    const state = { done: false, error: undefined as unknown, elapsedMs: 0 };
    run.then(
      () => (state.done = true),
      (error: unknown) => Object.assign(state, { done: true, error }),
    );
    const flush = async () => {
      for (let i = 0; i < 200; i++) await Promise.resolve();
    };
    await flush();
    while (!state.done && state.elapsedMs < 30 * 60_000) {
      vi.advanceTimersByTime(1_000);
      state.elapsedMs += 1_000;
      await flush();
    }
    return state;
  };

  it("gives up on a deferred drawElement init that never finishes, within the session-init budget", async () => {
    hangDeferredDrawElementInit = true;
    closeCaptureSession.mockClear();
    const prev = process.env.HF_DE_STALL_MS;
    delete process.env.HF_DE_STALL_MS;
    vi.useFakeTimers();
    try {
      const input = fakeStageInput({ totalFrames: 3 });
      const state = await settleOnFakeClock(
        runCaptureSegmentedStage({ ...input, segmentFrames: 3 }),
      );
      expect(state.done).toBe(true);
      expect(state.elapsedMs).toBeLessThanOrEqual(305_000);
      expect((state.error as Error).message).toContain(
        "no frame progress for 300000ms (stuck at frame 0/3)",
      );
      expect(closeCaptureSession.mock.calls.map((c) => c[0])).toContain(input.probeSession);
    } finally {
      vi.useRealTimers();
      hangDeferredDrawElementInit = false;
      if (prev !== undefined) process.env.HF_DE_STALL_MS = prev;
    }
  });

  it("gives up on a session that never finishes opening, and closes it when it opens late", async () => {
    let openLate: (session: unknown) => void = () => {};
    pendingOpen = new Promise((resolve) => (openLate = resolve));
    closeCaptureSession.mockClear();
    const prev = process.env.HF_DE_STALL_MS;
    delete process.env.HF_DE_STALL_MS;
    vi.useFakeTimers();
    try {
      const state = await settleOnFakeClock(
        runCaptureSegmentedStage({
          ...fakeStageInput({ totalFrames: 3 }),
          probeSession: undefined,
          segmentFrames: 3,
        }),
      );
      expect(state.done).toBe(true);
      expect(state.elapsedMs).toBeLessThanOrEqual(305_000);
      expect((state.error as Error).message).toContain(
        "no frame progress for 300000ms (stuck at frame 0/3 while opening the capture session)",
      );

      const late = { browserConsoleBuffer: [] };
      openLate(late);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(closeCaptureSession).toHaveBeenCalledWith(late);
    } finally {
      vi.useRealTimers();
      pendingOpen = null;
      if (prev !== undefined) process.env.HF_DE_STALL_MS = prev;
    }
  });

  it("returns success:false when the first encoder cannot spawn, and has closed the probe", async () => {
    const spawnEncoder = mock(async () => {
      throw new Error("ffmpeg missing");
    });
    closeCaptureSession.mockClear();
    const input = fakeStageInput({ totalFrames: 3 });
    const result = await runCaptureSegmentedStage({
      ...input,
      segmentFrames: 3,
      deps: { spawnEncoder },
    });
    expect(result).toEqual({ success: false });
    // The orchestrator falls through to the streaming plan on this result and
    // must not hand it the same session: the stage's finally has closed it.
    expect(closeCaptureSession.mock.calls.map((c) => c[0])).toContain(input.probeSession);
  });

  it("keeps a segment encoder failure when the page goes busy during close", async () => {
    const input = fakeStageInput({ totalFrames: 2 });
    await expect(
      runCaptureSegmentedStage({
        ...input,
        segmentFrames: 2,
        deps: {
          captureFrame: async () => ({ buffer: Buffer.alloc(4) }),
          spawnEncoder: async () => ({
            writeFrame: async () => true,
            close: async () => {
              Object.assign(input.probeSession, {
                pageUnresponsive: new PageScriptBusyError(5_000),
              });
              return { success: false, durationMs: 1, fileSize: 0, error: "disk full" };
            },
            getExitStatus: () => "error" as const,
            getExitError: () => "disk full",
          }),
        },
      }),
    ).rejects.toThrow(/disk full/);
  });

  it("throws when a later encoder fails to close cleanly", async () => {
    // A later segment cannot fall back: earlier segments are already encoded,
    // so the failure has to surface rather than silently drop frames.
    let closes = 0;
    const spawnEncoder = mock(async () => ({
      writeFrame: async () => true,
      close: async () =>
        closes++ === 1
          ? { success: false, durationMs: 1, fileSize: 0, error: "boom" }
          : { success: true, durationMs: 1, fileSize: 1 },
      getExitStatus: () => "success" as const,
      getExitError: () => undefined,
    }));
    const captureFrame = mock(async () => ({ buffer: Buffer.alloc(4) }));
    await expect(
      runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 4 }),
        segmentFrames: 2,
        deps: { spawnEncoder, captureFrame },
      }),
    ).rejects.toThrow(/[Ss]egment 1/);
  });

  it("does not concat when a later encoder fails to spawn", async () => {
    let spawns = 0;
    const spawnEncoder = mock(async () => {
      if (spawns++ === 1) throw new Error("ffmpeg vanished");
      return {
        writeFrame: async () => true,
        close: async () => ({ success: true, durationMs: 1, fileSize: 1 }),
        getExitStatus: () => "success" as const,
        getExitError: () => undefined,
      };
    });
    const captureFrame = mock(async () => ({ buffer: Buffer.alloc(4) }));
    const concat = mock(async () => ({ success: true as const }));
    await expect(
      runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 4 }),
        segmentFrames: 2,
        deps: { spawnEncoder, captureFrame, concat },
      }),
    ).rejects.toThrow(/ffmpeg vanished/);
    expect(concat).not.toHaveBeenCalled();
  });

  function okEncoder() {
    return {
      writeFrame: async () => true,
      close: async () => ({ success: true, durationMs: 1, fileSize: 1 }),
      getExitStatus: () => "success" as const,
      getExitError: () => undefined,
    };
  }

  function fakeSession(
    id: number,
    launchCaptureMode: "beginframe" | "screenshot" = "screenshot",
    captureMode: "beginframe" | "screenshot" | "drawelement" = launchCaptureMode,
  ) {
    return {
      id,
      isInitialized: true,
      browserConsoleBuffer,
      options: { captureBeyondViewport: false },
      workerEncodeEnabled: false,
      captureMode,
      launchCaptureMode,
    };
  }

  it("recycles the browser on the configured cadence", async () => {
    const created: number[] = [];
    const closed: number[] = [];
    let next = 0;
    const sessionFactory = {
      create: async () => {
        const s = fakeSession(next++);
        created.push(s.id);
        return s;
      },
    };
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      segmentFrames: 2,
      segmentDir: join(fixtureRoot, "recycle"),
      sessionFactory,
      browserRecycleEverySegments: 1,
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async () => ({ buffer: Buffer.alloc(1) })),
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async (s: { id: number }) => {
          closed.push(s.id);
        }),
        removeFile: () => {},
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    // One session per segment: the first, then a recycle before segments 2 and 3.
    expect(created).toEqual([0, 1, 2]);
    expect(closed).toEqual([0, 1, 2]);
    expect(result.browserRecycles).toBe(2);
    expect(result.segmentRetries).toBe(0);
  });

  it("keeps one session when the cadence is 0", async () => {
    const created: number[] = [];
    let next = 0;
    await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      segmentFrames: 2,
      segmentDir: join(fixtureRoot, "norecycle"),
      sessionFactory: {
        create: async () => {
          const s = fakeSession(next++);
          created.push(s.id);
          return s;
        },
      },
      browserRecycleEverySegments: 0,
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async () => ({ buffer: Buffer.alloc(1) })),
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async () => {}),
        removeFile: () => {},
      },
    });
    expect(created).toEqual([0]);
  });

  it("retries a segment once on a fresh session after a target loss", async () => {
    let next = 0;
    const captured: number[] = [];
    let failed = false;
    const removed: string[] = [];
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 4 }),
      segmentFrames: 2,
      segmentDir: join(fixtureRoot, "retry"),
      sessionFactory: { create: async () => fakeSession(next++) },
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async (_s: unknown, i: number) => {
          if (i === 2 && !failed) {
            failed = true;
            throw new Error("Protocol error (Page.captureScreenshot): Target closed");
          }
          captured.push(i);
          return { buffer: Buffer.alloc(1) };
        }),
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async () => {}),
        removeFile: (p: string) => removed.push(p),
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.segmentRetries).toBe(1);
    // Segment 1 restarts from its first frame on the fresh session.
    expect(captured).toEqual([0, 1, 2, 3]);
    // The partial segment file is deleted so a later resume cannot see it.
    expect(removed).toEqual([segmentOutputPath(join(fixtureRoot, "retry"), 1, ".mp4")]);
    expect(next).toBe(2);
  });

  it("retries a segment once on a fresh session after a transient Page.captureScreenshot refusal", async () => {
    let next = 0;
    const captured: number[] = [];
    let failed = false;
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 4 }),
      segmentFrames: 2,
      segmentDir: join(fixtureRoot, "retry-screenshot-refusal"),
      sessionFactory: { create: async () => fakeSession(next++) },
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async (_s: unknown, i: number) => {
          if (i === 2 && !failed) {
            failed = true;
            throw new Error(
              "Protocol error (Page.captureScreenshot): Unable to capture screenshot",
            );
          }
          captured.push(i);
          return { buffer: Buffer.alloc(1) };
        }),
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async () => {}),
        removeFile: () => {},
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.segmentRetries).toBe(1);
    expect(captured).toEqual([0, 1, 2, 3]);
    expect(next).toBe(2);
  });

  it("retries a segment once after a page crash or the Target closed that follows it", async () => {
    for (const failure of [
      new Error("Page crashed!"),
      Object.assign(new Error("[Render] Page crashed: the browser page process crashed"), {
        name: "PageCrashedError",
      }),
      new Error("Protocol error (Runtime.callFunctionOn): Target closed"),
    ]) {
      let next = 0;
      const captured: number[] = [];
      let failed = false;
      const removed: string[] = [];
      const segmentDir = join(fixtureRoot, `retry-crash-${failure.name}-${next}`);
      const result = await runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 4 }),
        segmentFrames: 2,
        segmentDir,
        sessionFactory: { create: async () => fakeSession(next++) },
        deps: {
          spawnEncoder: mock(async () => okEncoder()),
          captureFrame: mock(async (_s: unknown, i: number) => {
            if (i === 2 && !failed) {
              failed = true;
              throw failure;
            }
            captured.push(i);
            return { buffer: Buffer.alloc(1) };
          }),
          concat: mock(async () => ({ success: true as const })),
          closeSession: mock(async () => {}),
          removeFile: (p: string) => removed.push(p),
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) throw new Error("unreachable");
      expect(result.segmentRetries).toBe(1);
      expect(captured).toEqual([0, 1, 2, 3]);
      expect(removed).toEqual([segmentOutputPath(segmentDir, 1, ".mp4")]);
      expect(next).toBe(2);
    }
  });

  it("does not open a third session when the crash retry also fails", async () => {
    let next = 0;
    await expect(
      runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 4 }),
        segmentFrames: 2,
        segmentDir: join(fixtureRoot, "retry-crash-fail"),
        sessionFactory: { create: async () => fakeSession(next++) },
        deps: {
          spawnEncoder: mock(async () => okEncoder()),
          captureFrame: mock(async (_s: unknown, i: number) => {
            if (i === 2) {
              throw Object.assign(new Error("[Render] Page crashed"), { name: "PageCrashedError" });
            }
            return { buffer: Buffer.alloc(1) };
          }),
          concat: mock(async () => ({ success: true as const })),
          closeSession: mock(async () => {}),
          removeFile: () => {},
        },
      }),
    ).rejects.toThrow(/Page crashed/);
    expect(next).toBe(2);
  });

  it("does not retry a non-target-loss failure", async () => {
    let next = 0;
    await expect(
      runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 4 }),
        segmentFrames: 2,
        segmentDir: join(fixtureRoot, "noretry"),
        sessionFactory: { create: async () => fakeSession(next++) },
        deps: {
          spawnEncoder: mock(async () => okEncoder()),
          captureFrame: mock(async (_s: unknown, i: number) => {
            if (i === 2) throw new Error("media_start_out_of_range");
            return { buffer: Buffer.alloc(1) };
          }),
          concat: mock(async () => ({ success: true as const })),
          closeSession: mock(async () => {}),
          removeFile: () => {},
        },
      }),
    ).rejects.toThrow(/media_start_out_of_range/);
    // No recycle: the session count never grew past the initial one.
    expect(next).toBe(1);
  });

  it("fails when the retry fails too", async () => {
    let next = 0;
    await expect(
      runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 4 }),
        segmentFrames: 2,
        segmentDir: join(fixtureRoot, "retryfail"),
        sessionFactory: { create: async () => fakeSession(next++) },
        deps: {
          spawnEncoder: mock(async () => okEncoder()),
          captureFrame: mock(async (_s: unknown, i: number) => {
            if (i === 2) throw new Error("Protocol error: Session closed.");
            return { buffer: Buffer.alloc(1) };
          }),
          concat: mock(async () => ({ success: true as const })),
          closeSession: mock(async () => {}),
          removeFile: () => {},
        },
      }),
    ).rejects.toThrow(/Session closed/);
    // Exactly one retry: initial session + one recycle, not a loop.
    expect(next).toBe(2);
  });

  it("never joins segments whose sessions launched in different capture modes", async () => {
    // Worker 1's BeginFrame check failed, so its browser fell back to screenshot alone.
    const concat = mock(async () => ({ success: true as const }));
    const recorded: string[] = [];
    const run = runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 12 }),
      resumedModes: { captureMode: "beginframe", launchCaptureMode: "beginframe" },
      probeSession: null,
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "mixed-workers"),
      workerCount: 2,
      sessionFactoryForWorker: (workerId: number) => ({
        create: async () => fakeSession(workerId, workerId === 1 ? "screenshot" : "beginframe"),
      }),
      onSegmentComplete: (e) => recorded.push(e.captureMode),
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async () => {
          await new Promise((r) => setTimeout(r, 1));
          return { buffer: Buffer.alloc(1) };
        }),
        concat,
        closeSession: mock(async () => {}),
        removeFile: () => {},
      },
    });

    await expect(run).rejects.toThrow(MixedCaptureModesError);
    expect(new Set(recorded)).toEqual(new Set(["beginframe", "screenshot"]));
    expect(concat).not.toHaveBeenCalled();
  });

  it.each([
    [
      "drawElement and screenshot frames from browsers that both launched in screenshot",
      "screenshot",
      "drawelement",
      "screenshot",
      "screenshot",
    ],
    [
      "drawElement frames from browsers that launched in different modes",
      "drawelement",
      "drawelement",
      "beginframe",
      "screenshot",
    ],
  ] as const)("never joins %s", async (_name, mode0, mode1, launch0, launch1) => {
    const concat = mock(async () => ({ success: true as const }));
    const run = runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 12 }),
      probeSession: null,
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, `effective-${mode0}-${launch0}`),
      workerCount: 2,
      sessionFactoryForWorker: (workerId: number) => ({
        create: async () =>
          workerId === 0 ? fakeSession(0, launch0, mode0) : fakeSession(1, launch1, mode1),
      }),
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async () => {
          await new Promise((r) => setTimeout(r, 1));
          return { buffer: Buffer.alloc(1) };
        }),
        concat,
        closeSession: mock(async () => {}),
        removeFile: () => {},
      },
    });
    await expect(run).rejects.toThrow(MixedCaptureModesError);
    expect(concat).not.toHaveBeenCalled();
  });

  it("labels a video joined only from resumed segments with their recorded mode", async () => {
    const observedModes = new ObservedCaptureModes();
    await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 3 }),
      segmentFrames: 1,
      segmentDir: join(fixtureRoot, "resumed-label"),
      completedSegments: new Set([0, 1, 2]),
      resumedModes: { captureMode: "drawelement", launchCaptureMode: "screenshot" },
      observedModes,
      deps: {
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async () => {}),
      },
    });
    expect([...observedModes.frames]).toEqual(["drawelement"]);
    expect([...observedModes.launches]).toEqual(["screenshot"]);
  });

  it("never joins a fresh segment to resumed segments captured in another mode", async () => {
    // The resumed segment was validated against the plan's BeginFrame mode; this run's browser fell back.
    const concat = mock(async () => ({ success: true as const }));
    const run = runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      resumedModes: { captureMode: "beginframe", launchCaptureMode: "beginframe" },
      probeSession: null,
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "mixed-resume"),
      completedSegments: new Set([0]),
      sessionFactory: { create: async () => fakeSession(0, "screenshot") },
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async () => ({ buffer: Buffer.alloc(1) })),
        concat,
        closeSession: mock(async () => {}),
        removeFile: () => {},
      },
    });

    await expect(run).rejects.toThrow(MixedCaptureModesError);
    expect(concat).not.toHaveBeenCalled();
  });

  it("distributes 7 segments over 3 workers, each frame once, concat in index order", async () => {
    const perWorkerSessions = new Map<number, number>();
    const sessionFactoryForWorker = (workerId: number) => ({
      create: async () => {
        perWorkerSessions.set(workerId, (perWorkerSessions.get(workerId) ?? 0) + 1);
        return fakeSession(workerId);
      },
    });
    const captured: number[] = [];
    const captureFrame = mock(async (_s: unknown, i: number) => {
      captured.push(i);
      // Yield so the workers actually interleave rather than running serially.
      await new Promise((r) => setTimeout(r, 1));
      return { buffer: Buffer.alloc(1) };
    });
    const concat = mock(async () => ({ success: true as const }));
    const stableDir = join(fixtureRoot, "workers");

    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 20 }),
      probeSession: null,
      segmentFrames: 3,
      segmentDir: stableDir,
      workerCount: 3,
      sessionFactoryForWorker,
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame,
        concat,
        closeSession: mock(async () => {}),
        removeFile: () => {},
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.workerCount).toBe(3);
    expect(result.segments).toBe(7);
    // Every frame exactly once across all workers, none duplicated.
    expect([...captured].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(new Set(captured).size).toBe(20);
    expect(perWorkerSessions.size).toBe(3);
    const concatInputs = concat.mock.calls[0]?.[0];
    expect(concatInputs).toEqual(
      Array.from({ length: 7 }, (_, i) => segmentOutputPath(stableDir, i, ".mp4")),
    );
  });

  for (const phase of ["open", "capture"]) {
    for (const other of [0, 1, null]) {
      it(`reports a busy page only when every segment worker was busy at ${phase} (other: ${other})`, async () => {
        const failure = (id: number) =>
          id === other ? new Error("disk is full") : new PageScriptBusyError(5_000);
        const caught = await runCaptureSegmentedStage({
          ...fakeStageInput({ totalFrames: 6 }),
          probeSession: null,
          segmentFrames: 3,
          segmentDir: join(fixtureRoot, `busy-${phase}-${other}`),
          workerCount: 2,
          sessionFactoryForWorker: (id: number) => ({
            create: async () => {
              if (phase === "open") throw failure(id);
              return fakeSession(id);
            },
          }),
          deps: {
            spawnEncoder: async () => okEncoder(),
            captureFrame: async (session: unknown) => {
              throw failure((session as { id: number }).id);
            },
            closeSession: async () => {},
          },
        }).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(isPageBusyOnly(caught)).toBe(other === null);
        if (other !== null) expect(String(caught)).toContain("disk is full");
      });
    }
  }

  // fails without the fix: the session that opened was closed before its mode was recorded.
  it("names the mode of a session that opened when another worker's failed to", async () => {
    const observedModes = new ObservedCaptureModes();
    const closeSession = mock(async () => {});
    await expect(
      runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 6 }),
        probeSession: null,
        segmentFrames: 3,
        segmentDir: join(fixtureRoot, "open-fails"),
        workerCount: 2,
        observedModes,
        sessionFactoryForWorker: (workerId: number) => ({
          create: async () => {
            if (workerId === 1) throw new Error("browser failed to launch");
            return fakeSession(workerId);
          },
        }),
        deps: {
          spawnEncoder: mock(async () => okEncoder()),
          captureFrame: mock(async () => ({ buffer: Buffer.alloc(1) })),
          concat: mock(async () => ({ success: true as const })),
          closeSession,
          removeFile: () => {},
        },
      }),
    ).rejects.toThrow("browser failed to launch");
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect([...observedModes.sessions]).toEqual(["screenshot"]);
    expect([...observedModes.frames]).toEqual([]);
  });

  it("names a segment's mode once its encode finished", async () => {
    const observedModes = new ObservedCaptureModes();
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      probeSession: null,
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "segment-modes"),
      observedModes,
      sessionFactory: { create: async () => fakeSession(0) },
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async () => ({ buffer: Buffer.alloc(1) })),
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async () => {}),
        removeFile: () => {},
      },
    });
    expect(result.success).toBe(true);
    expect([...observedModes.frames]).toEqual(["screenshot"]);
  });

  it("gives each parallel worker its own browser and the probe session to one worker", async () => {
    createdSessionConfigs.length = 0;
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "own-browser"),
      workerCount: 2,
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async () => ({ buffer: Buffer.alloc(1) })),
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async () => {}),
        removeFile: () => {},
      },
    });
    expect(result.success).toBe(true);
    expect(createdSessionConfigs).toEqual([expect.objectContaining({ enableBrowserPool: false })]);
  });

  it("opens every worker's session together, so readiness waits overlap", async () => {
    let opening = 0;
    let mostOpeningAtOnce = 0;
    let id = 0;
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 9 }),
      probeSession: null,
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "concurrent-open"),
      workerCount: 3,
      sessionFactory: {
        create: async () => {
          mostOpeningAtOnce = Math.max(mostOpeningAtOnce, ++opening);
          await new Promise((resolve) => setImmediate(resolve));
          opening--;
          return fakeSession(id++);
        },
      },
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async () => ({ buffer: Buffer.alloc(1) })),
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async () => {}),
        removeFile: () => {},
      },
    });
    expect(result.success).toBe(true);
    expect(mostOpeningAtOnce).toBe(3);
  });

  it("closes a fresh session whose initialization fails", async () => {
    closeCaptureSession.mockClear();
    failInitializeSession = true;
    try {
      await expect(
        runCaptureSegmentedStage({
          ...fakeStageInput({ totalFrames: 3 }),
          probeSession: null,
          segmentFrames: 3,
          segmentDir: join(fixtureRoot, "initfail"),
        }),
      ).rejects.toThrow(/initialize failed/);
    } finally {
      failInitializeSession = false;
    }
    expect(closeCaptureSession.mock.calls.map((c) => c[0])).toEqual([
      expect.objectContaining({ isInitialized: false }),
    ]);
  });

  it("closes the workers already opened when a later worker fails to launch", async () => {
    const closed: number[] = [];
    let id = 0;
    const result = runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 9 }),
      probeSession: null,
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "launchfail"),
      workerCount: 3,
      sessionFactory: {
        create: async () => {
          if (id === 2) throw new Error("browser launch timed out");
          return fakeSession(id++);
        },
      },
      deps: {
        closeSession: mock(async (s: { id: number }) => {
          closed.push(s.id);
        }),
      },
    });
    await expect(result).rejects.toThrow(/browser launch timed out/);
    expect(closed.sort()).toEqual([0, 1]);
  });

  it("closes every worker session when one worker fails hard", async () => {
    const closed: number[] = [];
    let id = 0;
    const result = runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 9 }),
      probeSession: null,
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "workerfail"),
      workerCount: 3,
      sessionFactoryForWorker: () => ({ create: async () => fakeSession(id++) }),
      deps: {
        spawnEncoder: mock(async () => okEncoder()),
        captureFrame: mock(async (_s: unknown, i: number) => {
          if (i === 4) throw new Error("media_start_out_of_range");
          return { buffer: Buffer.alloc(1) };
        }),
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async (s: { id: number }) => {
          closed.push(s.id);
        }),
        removeFile: () => {},
      },
    });
    await expect(result).rejects.toThrow(/media_start_out_of_range/);
    // A leaked Chrome per worker is the failure mode this guards.
    expect(closed.length).toBe(3);
  });

  it("does not fall back to streaming when several workers are in flight", async () => {
    // Only the first segment's encoder fails; the others spawn fine. With one
    // worker that is the documented fallback, but here other workers are
    // already encoding, so discarding the render would throw away their work.
    let id = 0;
    let spawns = 0;
    await expect(
      runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 9 }),
        probeSession: null,
        segmentFrames: 3,
        segmentDir: join(fixtureRoot, "nofallback"),
        workerCount: 3,
        sessionFactoryForWorker: () => ({ create: async () => fakeSession(id++) }),
        deps: {
          spawnEncoder: mock(async () => {
            if (spawns++ === 0) throw new Error("ffmpeg missing");
            return okEncoder();
          }),
          captureFrame: mock(async () => ({ buffer: Buffer.alloc(1) })),
          concat: mock(async () => ({ success: true as const })),
          closeSession: mock(async () => {}),
          removeFile: () => {},
        },
      }),
    ).rejects.toThrow(/ffmpeg missing/);
  });

  it("still falls back when a single worker cannot spawn its first encoder", async () => {
    let id = 0;
    let spawns = 0;
    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 9 }),
      probeSession: null,
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "singlefallback"),
      workerCount: 1,
      sessionFactoryForWorker: () => ({ create: async () => fakeSession(id++) }),
      deps: {
        spawnEncoder: mock(async () => {
          if (spawns++ === 0) throw new Error("ffmpeg missing");
          return okEncoder();
        }),
        captureFrame: mock(async () => ({ buffer: Buffer.alloc(1) })),
        concat: mock(async () => ({ success: true as const })),
        closeSession: mock(async () => {}),
        removeFile: () => {},
      },
    });
    expect(result).toEqual({ success: false });
  });

  it("lets every worker stop before closing any session", async () => {
    // Closing a session out from under a worker that is still capturing
    // orphans its ffmpeg and races the CDP connection, so the stage waits for
    // all of them to settle even though one has already failed.
    let id = 0;
    let closedAny = false;
    let capturedAfterClose = 0;
    await expect(
      runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 9 }),
        probeSession: null,
        segmentFrames: 3,
        segmentDir: join(fixtureRoot, "settle"),
        workerCount: 3,
        sessionFactoryForWorker: () => ({ create: async () => fakeSession(id++) }),
        deps: {
          spawnEncoder: mock(async () => okEncoder()),
          captureFrame: mock(async (_s: unknown, i: number) => {
            if (closedAny) capturedAfterClose += 1;
            // Segment 0's first frame fails immediately; the other workers are
            // mid-flight on slow frames when it does.
            if (i === 0) throw new Error("media_start_out_of_range");
            await new Promise((r) => setTimeout(r, 5));
            return { buffer: Buffer.alloc(1) };
          }),
          concat: mock(async () => ({ success: true as const })),
          closeSession: mock(async () => {
            closedAny = true;
          }),
          removeFile: () => {},
        },
      }),
    ).rejects.toThrow(/media_start_out_of_range/);
    // Give any worker the stage abandoned time to resume and capture again;
    // without the wait this assertion passes before they would have.
    await new Promise((r) => setTimeout(r, 40));
    expect(capturedAfterClose).toBe(0);
  });

  describe("drawElement self-verify", () => {
    const truths = new Map([
      [2, Buffer.from("truth-2")],
      [7, Buffer.from("truth-7")],
    ]);
    const frameBuffer = (i: number) => Buffer.from(`frame-${i}`);

    function verifiedRun(dir: string, written: number[]) {
      return runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 9 }),
        probeSession: null,
        segmentFrames: 3,
        segmentDir: join(fixtureRoot, dir),
        workerCount: 2,
        sessionFactoryForWorker: (id) => ({
          create: async () => ({
            ...fakeSession(id),
            captureMode: "drawelement" as const,
            deVerifyFrames: truths,
          }),
        }),
        deps: {
          spawnEncoder: mock(async () => ({
            ...okEncoder(),
            writeFrame: async (buf: Buffer) => {
              written.push(Number(buf.toString().split("-")[1]));
              return true;
            },
          })),
          captureFrame: mock(async (_s: unknown, i: number) => ({ buffer: frameBuffer(i) })),
          concat: mock(async () => ({ success: true as const })),
          closeSession: mock(async () => {}),
          removeFile: () => {},
        },
      });
    }

    it("compares every armed sample against its ground truth", async () => {
      psnrCalls.length = 0;
      samplePsnr = () => 50;
      const result = await verifiedRun("verify-pass", []);
      expect(result.success).toBe(true);
      const checked = psnrCalls
        .map((c) => ({ frame: c.frame.toString(), truth: c.truth.toString() }))
        .sort((a, b) => a.frame.localeCompare(b.frame));
      expect(checked).toEqual([
        { frame: "frame-2", truth: "truth-2" },
        { frame: "frame-7", truth: "truth-7" },
      ]);
    });

    it("fails the render before a sample below the floor is encoded", async () => {
      psnrCalls.length = 0;
      samplePsnr = (frame) => (frame.toString() === "frame-7" ? 20 : 50);
      const written: number[] = [];
      const error = await verifiedRun("verify-breach", written).catch((e: unknown) => e);
      expect((error as { cause?: unknown }).cause).toBeInstanceOf(DrawElementVerificationError);
      expect(written).not.toContain(7);
      samplePsnr = () => 50;
    });
  });
});

describe("runCaptureSegmentedStage with segmentVideoFrames", () => {
  type Slice = { index: number; startFrame: number; endFrame: number };

  /** A stand-in for the windowed frames: every call is logged, and prepare makes a real folder so release is observable. */
  function fakeVideoFrames(
    events: string[],
    options: { prepare?: (segment: Slice) => Promise<void>; folderRoot?: string } = {},
  ) {
    const hooks: Array<(...args: unknown[]) => Promise<void>> = [];
    const prepared: number[] = [];
    let current: string | null = null;
    return {
      hooks,
      prepared,
      segmentVideoFrames: {
        forWorker: () => {
          const hook = async () => {};
          hooks.push(hook);
          return {
            hook,
            prepare: async (segment: Slice) => {
              events.push(`prepare ${segment.index}`);
              prepared.push(segment.index);
              if (options.folderRoot) {
                current = join(options.folderRoot, `segment_${segment.index}`);
                mkdirSync(current, { recursive: true });
              }
              await options.prepare?.(segment);
            },
            release: () => {
              events.push("release");
              if (current) rmSync(current, { recursive: true, force: true });
            },
          };
        },
      },
    };
  }

  function loggingEncoder(events: string[]) {
    let segment = -1;
    return mock(async (outputPath: string) => {
      segment = Number(/segment_(\d+)/.exec(outputPath)![1]);
      events.push(`spawn ${segment}`);
      const own = segment;
      return {
        writeFrame: async (buffer: Buffer) => {
          events.push(`frame ${buffer.readUInt32BE(0)}`);
          return true;
        },
        close: async () => {
          events.push(`close ${own}`);
          return { success: true, durationMs: 1, fileSize: 1 };
        },
        getExitStatus: () => "success" as const,
        getExitError: () => undefined,
      };
    });
  }

  const frameBuffer = async (_s: unknown, frameIndex: number) => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(frameIndex, 0);
    return { buffer };
  };

  function stageDeps(overrides: Record<string, unknown> = {}) {
    return {
      captureFrame: mock(frameBuffer),
      concat: mock(async () => ({ success: true as const })),
      closeSession: mock(async () => {}),
      removeFile: () => {},
      ...overrides,
    };
  }

  it("prepares before the encoder's first frame and releases after the segment closes, in order, for each segment", async () => {
    const events: string[] = [];
    const input = fakeStageInput({ totalFrames: 4 });
    const { segmentVideoFrames } = fakeVideoFrames(events, {
      prepare: async () => {
        events.push(`stage "${input.job.currentStage}"`);
      },
    });

    await runCaptureSegmentedStage({
      ...input,
      segmentFrames: 2,
      segmentDir: join(fixtureRoot, "windowed-order"),
      segmentVideoFrames,
      deps: stageDeps({ spawnEncoder: loggingEncoder(events) }),
    });

    expect(events).toEqual([
      "prepare 0",
      'stage "Reading video for segment 1/2"',
      "spawn 0",
      "frame 0",
      "frame 1",
      "close 0",
      "release",
      "prepare 1",
      'stage "Reading video for segment 2/2"',
      "spawn 1",
      "frame 2",
      "frame 3",
      "close 1",
      "release",
    ]);
  });

  it("a retried segment prepares again from a released state", async () => {
    const events: string[] = [];
    let next = 0;
    let failed = false;
    const { segmentVideoFrames } = fakeVideoFrames(events);

    await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 4 }),
      segmentFrames: 2,
      segmentDir: join(fixtureRoot, "windowed-retry"),
      sessionFactory: {
        create: async () => ({ ...fakeStageInput({ totalFrames: 1 }).probeSession, id: next++ }),
      },
      segmentVideoFrames,
      deps: stageDeps({
        spawnEncoder: loggingEncoder(events),
        captureFrame: mock(async (session: unknown, i: number) => {
          if (i === 2 && !failed) {
            failed = true;
            throw new Error("Protocol error (Page.captureScreenshot): Target closed");
          }
          return frameBuffer(session, i);
        }),
      }),
    });

    expect(events.filter((e) => e.startsWith("prepare") || e === "release")).toEqual([
      "prepare 0",
      "release",
      "prepare 1",
      "release",
      "prepare 1",
      "release",
    ]);
  });

  it("a segment skipped on resume never prepares", async () => {
    const events: string[] = [];
    const frames = fakeVideoFrames(events);

    await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      segmentFrames: 2,
      segmentDir: join(fixtureRoot, "windowed-resume"),
      completedSegments: new Set([0]),
      segmentVideoFrames: frames.segmentVideoFrames,
      deps: stageDeps({ spawnEncoder: loggingEncoder(events) }),
    });

    expect(frames.prepared).toEqual([1, 2]);
  });

  it("an abort mid-segment releases its folder", async () => {
    const folderRoot = join(fixtureRoot, "windowed-abort-folders");
    const folderOf = (index: number) => join(folderRoot, `segment_${index}`);

    const midCapture = new AbortController();
    await expect(
      runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 4 }),
        segmentFrames: 4,
        segmentDir: join(fixtureRoot, "windowed-abort-capture"),
        abortSignal: midCapture.signal,
        assertNotAborted: () => {
          if (midCapture.signal.aborted) throw new Error("render cancelled");
        },
        segmentVideoFrames: fakeVideoFrames([], { folderRoot }).segmentVideoFrames,
        deps: stageDeps({
          spawnEncoder: loggingEncoder([]),
          captureFrame: mock(async (session: unknown, i: number) => {
            if (i === 1) midCapture.abort();
            return frameBuffer(session, i);
          }),
        }),
      }),
    ).rejects.toThrow("render cancelled");
    expect(existsSync(folderOf(0))).toBe(false);

    const midExtraction = new AbortController();
    const extraction = runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 4 }),
      segmentFrames: 4,
      segmentDir: join(fixtureRoot, "windowed-abort-extraction"),
      abortSignal: midExtraction.signal,
      assertNotAborted: () => {
        if (midExtraction.signal.aborted) throw new Error("render cancelled");
      },
      segmentVideoFrames: fakeVideoFrames([], {
        folderRoot,
        prepare: () =>
          new Promise((_resolve, reject) => {
            expect(existsSync(folderOf(0))).toBe(true);
            midExtraction.signal.addEventListener("abort", () => reject(new Error("aborted")));
            setTimeout(() => midExtraction.abort(), 5);
          }),
      }).segmentVideoFrames,
      deps: stageDeps({ spawnEncoder: loggingEncoder([]) }),
    });
    await expect(extraction).rejects.toThrow("aborted");
    expect(existsSync(folderOf(0))).toBe(false);
  });

  it("a recycled session keeps the worker's hook", async () => {
    createdSessionHooks.length = 0;
    const frames = fakeVideoFrames([]);

    await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      probeSession: null,
      segmentFrames: 2,
      segmentDir: join(fixtureRoot, "windowed-recycle"),
      browserRecycleEverySegments: 1,
      segmentVideoFrames: frames.segmentVideoFrames,
      deps: stageDeps({ spawnEncoder: loggingEncoder([]) }),
    });

    expect(frames.hooks).toHaveLength(1);
    expect(createdSessionHooks).toEqual([frames.hooks[0], frames.hooks[0], frames.hooks[0]]);
  });

  it("gives each worker its own hook, on the reused probe session and on a fresh one", async () => {
    createdSessionHooks.length = 0;
    reusedSessionHooks.length = 0;
    const frames = fakeVideoFrames([]);

    await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      segmentFrames: 3,
      segmentDir: join(fixtureRoot, "windowed-two-workers"),
      workerCount: 2,
      segmentVideoFrames: frames.segmentVideoFrames,
      deps: stageDeps({ spawnEncoder: loggingEncoder([]) }),
    });

    expect(frames.hooks).toHaveLength(2);
    expect(reusedSessionHooks).toHaveLength(1);
    expect(createdSessionHooks).toHaveLength(1);
    expect(new Set([...reusedSessionHooks, ...createdSessionHooks])).toEqual(new Set(frames.hooks));
  });

  it("time spent preparing does not count toward the capture stall timeout", async () => {
    // The stall clock runs inside the frame loop, which starts once the encoder is
    // open. Preparing happens before it, so a slow read of the source video is not a stall.
    const previous = process.env.HF_DE_STALL_MS;
    process.env.HF_DE_STALL_MS = "60";
    try {
      const frames = fakeVideoFrames([], {
        prepare: () => new Promise((resolve) => setTimeout(resolve, 250)),
      });
      const result = await runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 2 }),
        segmentFrames: 2,
        segmentDir: join(fixtureRoot, "windowed-stall"),
        segmentVideoFrames: frames.segmentVideoFrames,
        deps: stageDeps({ spawnEncoder: loggingEncoder([]) }),
      });
      expect(result.success).toBe(true);
      expect(frames.prepared).toEqual([0]);
    } finally {
      if (previous === undefined) delete process.env.HF_DE_STALL_MS;
      else process.env.HF_DE_STALL_MS = previous;
    }
  });

  it("with segmentVideoFrames, segment files are removed after the join succeeds", async () => {
    const events: string[] = [];
    const segmentDir = join(fixtureRoot, "windowed-join");

    await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 6 }),
      segmentFrames: 2,
      segmentDir,
      segmentVideoFrames: fakeVideoFrames([]).segmentVideoFrames,
      deps: stageDeps({
        spawnEncoder: loggingEncoder([]),
        concat: mock(async () => {
          events.push("concat");
          return { success: true as const };
        }),
        removeFile: (path: string) => events.push(`remove ${path}`),
      }),
    });

    expect(events).toEqual([
      "concat",
      ...[0, 1, 2].map((i) => `remove ${segmentOutputPath(segmentDir, i, ".mp4")}`),
    ]);
  });

  it("with segmentVideoFrames, a resume that only joins removes the segment files too", async () => {
    const removed: string[] = [];
    const segmentDir = join(fixtureRoot, "windowed-resume-join");

    await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 4 }),
      segmentFrames: 2,
      segmentDir,
      completedSegments: new Set([0, 1]),
      segmentVideoFrames: fakeVideoFrames([]).segmentVideoFrames,
      deps: stageDeps({ removeFile: (path: string) => removed.push(path) }),
    });

    expect(removed).toEqual([0, 1].map((i) => segmentOutputPath(segmentDir, i, ".mp4")));
  });

  it("a failed join removes no segment files", async () => {
    const removed: string[] = [];

    await expect(
      runCaptureSegmentedStage({
        ...fakeStageInput({ totalFrames: 4 }),
        segmentFrames: 2,
        segmentDir: join(fixtureRoot, "windowed-join-fails"),
        segmentVideoFrames: fakeVideoFrames([]).segmentVideoFrames,
        deps: stageDeps({
          spawnEncoder: loggingEncoder([]),
          concat: mock(async () => ({ success: false as const, error: "concat failed" })),
          removeFile: (path: string) => removed.push(path),
        }),
      }),
    ).rejects.toThrow(/concat failed/);

    expect(removed).toEqual([]);
  });

  it("with keepSegments, a windowed render keeps its segment files", async () => {
    const removed: string[] = [];
    const input = fakeStageInput({ totalFrames: 4 });

    const result = await runCaptureSegmentedStage({
      ...input,
      job: { ...input.job, config: { ...input.job.config, keepSegments: true } },
      segmentFrames: 2,
      segmentDir: join(fixtureRoot, "windowed-keep-segments"),
      segmentVideoFrames: fakeVideoFrames([]).segmentVideoFrames,
      deps: stageDeps({
        spawnEncoder: loggingEncoder([]),
        removeFile: (path: string) => removed.push(path),
      }),
    });

    expect(result.success).toBe(true);
    expect(removed).toEqual([]);
  });

  it("a segment file that will not delete is logged and does not fail the stage", async () => {
    const attempted: string[] = [];
    const warnings: string[] = [];
    const segmentDir = join(fixtureRoot, "windowed-remove-throws");
    const input = fakeStageInput({ totalFrames: 6 });

    const result = await runCaptureSegmentedStage({
      ...input,
      log: { ...input.log, warn: (message: string) => void warnings.push(message) },
      segmentFrames: 2,
      segmentDir,
      segmentVideoFrames: fakeVideoFrames([]).segmentVideoFrames,
      deps: stageDeps({
        spawnEncoder: loggingEncoder([]),
        removeFile: (path: string) => {
          attempted.push(path);
          if (path === segmentOutputPath(segmentDir, 0, ".mp4")) throw new Error("EPERM");
        },
      }),
    });

    expect(result.success).toBe(true);
    expect(attempted).toEqual([0, 1, 2].map((i) => segmentOutputPath(segmentDir, i, ".mp4")));
    expect(warnings).toEqual(["[Render] could not remove a joined segment file"]);
  });

  it("without segmentVideoFrames, segment files are kept", async () => {
    const removed: string[] = [];

    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 4 }),
      segmentFrames: 2,
      segmentDir: join(fixtureRoot, "plain-keeps-files"),
      deps: stageDeps({
        spawnEncoder: loggingEncoder([]),
        removeFile: (path: string) => removed.push(path),
      }),
    });

    expect(result.success).toBe(true);
    expect(removed).toEqual([]);
  });

  it("with joinInAssemble, hands the segments on unjoined, and joins and removes them only when asked", async () => {
    const events: string[] = [];
    const segmentDir = join(fixtureRoot, "windowed-unjoined");

    const result = await runCaptureSegmentedStage({
      ...fakeStageInput({ totalFrames: 4 }),
      segmentFrames: 2,
      segmentDir,
      joinInAssemble: true,
      segmentVideoFrames: fakeVideoFrames([]).segmentVideoFrames,
      deps: stageDeps({
        spawnEncoder: loggingEncoder([]),
        concat: mock(async () => {
          events.push("concat");
          return { success: true as const };
        }),
        removeFile: (path: string) => events.push(`remove ${path}`),
      }),
    });

    const paths = [0, 1].map((i) => segmentOutputPath(segmentDir, i, ".mp4"));
    if (!result.success) throw new Error("capture fell back");
    expect(result.unjoined).toMatchObject({ segmentPaths: paths, frames: 4 });
    expect(events).toEqual([]);

    await result.unjoined?.join();
    expect(events).toEqual(["concat", ...paths.map((path) => `remove ${path}`)]);
  });
});
