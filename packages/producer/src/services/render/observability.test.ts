import { describe, expect, it, vi } from "vitest";
import {
  CaptureStageError,
  getCaptureStageBrowserConsole,
  wrapCaptureStageError,
} from "./captureStageError.js";
import { EncoderInterruptedError } from "./encoderInterruption.js";
import {
  computeCompositionObservabilityHash,
  observeRenderStage,
  type RenderStageStalledError,
  RenderObservabilityRecorder,
  sanitizeObservationMessage,
  summarizeBrowserDiagnostics,
} from "./observability.js";
import { createConsoleLogger } from "../../logger.js";

function makeLog() {
  return { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
}

function makeExtractionObservability() {
  return {
    videoCount: 6,
    extractedVideoCount: 6,
    totalFramesExtracted: 167_400,
    maxFramesPerVideo: 27_900,
    avgFramesPerExtractedVideo: 27_900,
    vfrProbeMs: 120,
    vfrPreflightMs: 2400,
    vfrPreflightCount: 6,
    cacheHits: 0,
    cacheMisses: 6,
  };
}

describe("summarizeBrowserDiagnostics", () => {
  it("classifies navigation, page, request, HTTP, and console diagnostics", () => {
    const summary = summarizeBrowserDiagnostics([
      "[FrameCapture:NAV] page.goto start mode=screenshot timeoutMs=60000 url=http://127.0.0.1:4173/index.html",
      "[FrameCapture:ERROR] page.goto failed mode=screenshot timeoutMs=60000 elapsedMs=60001 url=http://127.0.0.1:4173/index.html error=Navigation timeout",
      "[Browser:PAGEERROR] ReferenceError: gsap is not defined",
      "[Browser:REQUESTFAILED] GET http://127.0.0.1:4173/video.mp4 resource=media error=net::ERR_FAILED",
      "[Browser:HTTP404] GET http://127.0.0.1:4173/missing.png resource=image",
      "[warn] parser-blocking script",
      "[error] failed to load resource",
    ]);

    expect(summary).toEqual({
      total: 7,
      errors: 0,
      pageErrors: 1,
      requestFailed: 1,
      httpErrors: 1,
      navigationStarts: 1,
      navigationFailures: 1,
      consoleErrors: 1,
      consoleWarnings: 1,
    });
  });

  it("keeps generic error counts exclusive from specific diagnostic buckets", () => {
    const summary = summarizeBrowserDiagnostics([
      "[Browser:PAGEERROR] ReferenceError: gsap is not defined",
      "[FrameCapture:ERROR] page.goto failed",
      "Unhandled ERROR outside browser diagnostic buckets",
    ]);

    expect(summary.errors).toBe(1);
    expect(summary.pageErrors).toBe(1);
    expect(summary.navigationFailures).toBe(1);
  });
});

describe("sanitizeObservationMessage", () => {
  it("redacts local paths and URL query strings before telemetry/log forwarding", () => {
    expect(
      sanitizeObservationMessage(
        "ENOENT: open '/home/ubuntu/project/media/video.mp4' https://example.com/video.mp4?X-Amz-Signature=secret",
      ),
    ).toBe("ENOENT: open '[path]' https://example.com/video.mp4?…");
  });

  it("computes a stable short hash for compiled composition correlation", () => {
    expect(computeCompositionObservabilityHash("<html><body>Hello</body></html>")).toBe(
      "03ee66f1452916b4",
    );
  });
});

describe("CaptureStageError", () => {
  it("preserves a typed encoder interruption through capture wrapping", () => {
    const cause = new EncoderInterruptedError("Streaming encode failed", "private stderr");
    expect(wrapCaptureStageError(cause, ["console output"])).toBe(cause);
  });

  it("preserves the original message and browser console diagnostics", () => {
    const cause = new Error("Navigation timeout of 60000 ms exceeded");
    const browserConsole = ["[FrameCapture:ERROR] page.goto failed"];
    const error = new CaptureStageError({ cause, browserConsole });

    browserConsole.push("mutated after wrap");

    expect(error.message).toBe("Navigation timeout of 60000 ms exceeded");
    expect(getCaptureStageBrowserConsole(error)).toEqual(["[FrameCapture:ERROR] page.goto failed"]);
    expect(getCaptureStageBrowserConsole(cause)).toEqual([]);
  });
});

describe("RenderObservabilityRecorder", () => {
  it("emits capped heartbeats while a stage is still running and stops after settlement", async () => {
    vi.useFakeTimers();
    const log = makeLog();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log,
      renderJobId: "render-hang",
    });
    let resolveStage: (() => void) | undefined;
    let framesCompleted = 0;
    const stage = observeRenderStage(
      recorder,
      "capture_streaming",
      {
        workerCount: 1,
        captureMode: "screenshot",
        captureOperation: "captureScreenshot",
        totalFrames: 900,
        get framesCompleted() {
          return framesCompleted;
        },
      },
      () =>
        new Promise<void>((resolve) => {
          resolveStage = resolve;
        }),
    );

    framesCompleted = 12;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log.info).toHaveBeenCalledWith(
      "[Render:trace]",
      expect.objectContaining({
        phase: "capture_streaming",
        status: "checkpoint",
        message: "stage still running",
        heartbeatIndex: 1,
        stageElapsedMs: 30_000,
        captureMode: "screenshot",
        captureOperation: "captureScreenshot",
        framesCompleted: 12,
        totalFrames: 900,
      }),
    );

    await vi.advanceTimersByTimeAsync(90_000);
    const heartbeatCalls = log.info.mock.calls.filter(
      ([message, meta]) => message === "[Render:trace]" && meta?.message === "stage still running",
    );
    expect(heartbeatCalls).toHaveLength(3);

    resolveStage?.();
    await stage;
    const endCall = log.info.mock.calls.find(
      // fallow-ignore-next-line complexity
      ([message, meta]) =>
        message === "[Render:trace]" &&
        meta?.phase === "capture_streaming" &&
        meta?.status === "end",
    );
    expect(endCall?.[1]).toEqual(
      expect.objectContaining({
        framesCompleted: 12,
        totalFrames: 900,
        captureMode: "screenshot",
        captureOperation: "captureScreenshot",
        workerCount: 1,
      }),
    );
    await vi.advanceTimersByTimeAsync(240_000);
    expect(
      log.info.mock.calls.filter(
        ([message, meta]) =>
          message === "[Render:trace]" && meta?.message === "stage still running",
      ),
    ).toHaveLength(3);
    vi.useRealTimers();
  });

  it("puts where the stage was waiting in its stall message", async () => {
    vi.useFakeTimers();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log: makeLog(),
      renderJobId: "render-stall-detail",
    });
    const stage = observeRenderStage(
      recorder,
      "capture_disk",
      undefined,
      () => new Promise<void>(() => {}),
      {
        stall: {
          progress: () => 0,
          noProgressMs: 10_000,
          firstProgressMs: 10_000,
          detail: () => "Last phase per worker: worker 1 session_init.",
        },
      },
    );
    const caught = stage.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(((await caught) as Error).message).toBe(
      "[Render] capture_disk stalled: no progress for 10000ms (stuck at 0). Last phase per worker: worker 1 session_init.",
    );
    vi.useRealTimers();
  });

  it("keeps the first-frame window open while bounded check work goes on, and stalls once it stops", async () => {
    vi.useFakeTimers();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log: makeLog(),
      renderJobId: "render-stall-activity",
    });
    let activity = 0;
    const checking = setInterval(() => (activity += 1), 1_000);
    let outcome: unknown = "pending";
    const stage = observeRenderStage(
      recorder,
      "capture_disk",
      undefined,
      () => new Promise<void>(() => {}),
      {
        stall: {
          progress: () => 0,
          noProgressMs: 10_000,
          firstProgressMs: 10_000,
          activity: () => activity,
        },
      },
    );
    stage.catch((error: unknown) => (outcome = error));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(outcome).toBe("pending");
    clearInterval(checking);
    await vi.advanceTimersByTimeAsync(20_000);
    expect((outcome as Error).message).toBe(
      "[Render] capture_disk stalled: no progress for 10000ms (stuck at 0).",
    );
    vi.useRealTimers();
  });

  describe("the stall watchdog across a system sleep", () => {
    const watch = () => {
      const recorder = new RenderObservabilityRecorder({
        pipelineStartMs: Date.now(),
        log: makeLog(),
        renderJobId: "render-stall-sleep",
      });
      const outcome: { error?: unknown } = {};
      observeRenderStage(recorder, "capture_disk", undefined, () => new Promise<void>(() => {}), {
        stall: { progress: () => 0, noProgressMs: 10_000, firstProgressMs: 10_000 },
      }).catch((error: unknown) => {
        outcome.error = error;
      });
      return outcome;
    };

    it("does not read a ten-hour sleep as no progress", async () => {
      vi.useFakeTimers();
      const outcome = watch();
      await vi.advanceTimersByTimeAsync(3_000);
      vi.setSystemTime(Date.now() + 10 * 3_600_000);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(outcome.error).toBeUndefined();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(outcome.error).toBeInstanceOf(Error);
      vi.useRealTimers();
    });

    it("still stalls when the process runs on time and no progress lands", async () => {
      vi.useFakeTimers();
      const outcome = watch();
      await vi.advanceTimersByTimeAsync(11_000);
      expect((outcome.error as Error).message).toContain("no progress for 10000ms");
      vi.useRealTimers();
    });
  });

  // fails without the fix: once a stall had been forgiven by progress, a later error was reported as that stall.
  it("reports a stage's own error as itself once frames landed again after a stall", async () => {
    vi.useFakeTimers();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log: makeLog(),
      renderJobId: "render-stall-forgiven",
    });
    let frames = 0;
    let fail: (error: Error) => void = () => {};
    const stage = observeRenderStage(
      recorder,
      "capture_streaming",
      undefined,
      (openAttempt) => {
        openAttempt();
        return new Promise<void>((_, reject) => (fail = reject));
      },
      { stall: { progress: () => frames, noProgressMs: 10_000, firstProgressMs: 10_000 } },
    );
    const caught = stage.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(12_000);
    frames = 1;
    await vi.advanceTimersByTimeAsync(5_000);
    fail(new Error("frame 13 is blank"));
    expect(((await caught) as Error).message).toBe("frame 13 is blank");
    vi.useRealTimers();
  });

  describe("the stuck page's counts", () => {
    const counts = {
      elements: 29,
      shapes: 3,
      dashedShapes: 2,
      mostDashes: 578_072,
      filters: 1,
      canvases: 0,
      videos: 4,
      waits: { "hf-seek": 1 },
      openRequests: { image: 2, font: 1 },
    };
    const described =
      "Page at the stall: 3 SVG shapes, 2 dashed (most dashes on one: 578072), 1 CSS filters, 0 canvases, 4 videos, 29 elements. " +
      "Seek still waits for: hf-seek=1. Files with no answer yet: image=2 font=1.";
    const timeout = () => new Error("Page.captureScreenshot timed out.");

    /** A stage that stalls once; `during` acts on the stop, `fail` then ends the stage's own work. */
    async function stallThenFail(
      during: (stop: RenderStageStalledError) => void,
      failure: Error,
      retry: { lands: boolean; stallsAgain?: boolean } | undefined,
    ): Promise<string> {
      vi.useFakeTimers();
      try {
        let frames = 0;
        let fail: (error: Error) => void = () => {};
        const caught = observeRenderStage(
          new RenderObservabilityRecorder({
            pipelineStartMs: Date.now(),
            log: makeLog(),
            renderJobId: "render-stall-counts",
          }),
          "capture_disk",
          undefined,
          (openAttempt) => {
            const open = (attemptsLeft: number) => {
              const attempt = openAttempt();
              attempt.addEventListener("abort", () => {
                during(attempt.reason as RenderStageStalledError);
                if (attemptsLeft > 0) open(attemptsLeft - 1);
              });
            };
            open(retry ? 1 : 0);
            return new Promise<void>((_, reject) => (fail = reject));
          },
          {
            stall: {
              progress: () => frames,
              noProgressMs: 10_000,
              firstProgressMs: 10_000,
              complete: () => frames === 1,
            },
          },
        ).catch((error: Error) => error.message);
        await vi.advanceTimersByTimeAsync(12_000);
        if (retry?.lands) frames = 1;
        await vi.advanceTimersByTimeAsync(retry?.stallsAgain ? 15_000 : 2_000);
        fail(failure);
        return (await caught) as string;
      } finally {
        vi.useRealTimers();
      }
    }

    it("follow the stall's message", async () => {
      const message = await stallThenFail((stop) => stop.notePage(counts), timeout(), undefined);
      expect(message).toBe(
        `[Render] capture_disk stalled: no progress for 10000ms (stuck at 0). ${described}`,
      );
    });

    it("name no wait when the page's runtime cannot tell", async () => {
      const unknown = { ...counts, waits: undefined };
      const message = await stallThenFail((stop) => stop.notePage(unknown), timeout(), undefined);
      expect(message).toBe(
        `[Render] capture_disk stalled: no progress for 10000ms (stuck at 0). ${described.replace("Seek still waits for: hf-seek=1. ", "")}`,
      );
    });

    it("keep the highest number when several workers were stuck", async () => {
      const message = await stallThenFail(
        (stop) => {
          stop.notePage({ ...counts, mostDashes: 7, videos: 4 });
          stop.notePage({ ...counts, videos: 1, waits: {}, openRequests: { image: 1 } });
        },
        timeout(),
        undefined,
      );
      expect(message.endsWith(`(stuck at 0). ${described}`)).toBe(true);
    });

    // fails without the fix: the retry's own call timed out on the same frame, and its message had no counts.
    it("follow the timeout of a retry that landed nothing", async () => {
      const message = await stallThenFail((stop) => stop.notePage(counts), timeout(), {
        lands: false,
      });
      expect(message).toBe(`Page.captureScreenshot timed out. ${described}`);
    });

    it("follow a second stall whose own page gave none", async () => {
      let stops = 0;
      const note = (stop: RenderStageStalledError) => {
        if (stops++ === 0) stop.notePage(counts);
      };
      const message = await stallThenFail(note, timeout(), { lands: false, stallsAgain: true });
      expect(stops).toBe(2);
      expect(message).toMatch(/^\[Render\] capture_disk stalled: /);
      expect(message.endsWith(`(stuck at 0). ${described}`)).toBe(true);
    });

    // fails without the fix: the tail's window began without forgetting the page that had recovered.
    it("are left out of a stall in the work after the last frame", async () => {
      let stops = 0;
      const note = (stop: RenderStageStalledError) => {
        if (stops++ === 0) stop.notePage(counts);
      };
      const message = await stallThenFail(note, timeout(), { lands: true, stallsAgain: true });
      expect(stops).toBe(2);
      expect(message).toBe("[Render] capture_disk stalled: no progress for 10000ms (stuck at 1).");
    });

    it.each([
      ["a timeout after the retry landed a frame", timeout(), true],
      ["a retry's failure of another kind", new Error("frame 13 is blank"), false],
    ])("are left out of %s", async (_what, failure, lands) => {
      const plain = failure.message;
      expect(await stallThenFail((stop) => stop.notePage(counts), failure, { lands })).toBe(plain);
    });
  });

  it("reports a page whose script never returned as itself when the stage stall tripped first", async () => {
    vi.useFakeTimers();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log: makeLog(),
      renderJobId: "render-page-busy",
    });
    let fail: (error: Error) => void = () => {};
    const stage = observeRenderStage(
      recorder,
      "capture_streaming",
      undefined,
      (openAttempt) => {
        openAttempt();
        return new Promise<void>((_, reject) => (fail = reject));
      },
      { stall: { progress: () => 0, noProgressMs: 10_000, firstProgressMs: 10_000 } },
    );
    const caught = stage.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(12_000);
    const busy =
      "[Render] The composition's script kept the page busy for 10000ms (stuck at frame 60/180).";
    fail(new Error(busy));
    expect(((await caught) as Error).message).toBe(busy);
    vi.useRealTimers();
  });

  // fails without the fix: after one stall and fresh progress, the next quiet window failed the stage outright.
  it("gives a stage whose frames landed again after a stall its full two windows once more", async () => {
    vi.useFakeTimers();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log: makeLog(),
      renderJobId: "render-stall-second-chance",
    });
    let frames = 0;
    let outcome: unknown = "pending";
    observeRenderStage(
      recorder,
      "capture_streaming",
      undefined,
      (openAttempt) => {
        openAttempt();
        return new Promise<void>(() => {});
      },
      { stall: { progress: () => frames, noProgressMs: 10_000, firstProgressMs: 10_000 } },
    ).catch((error: unknown) => (outcome = error));
    await vi.advanceTimersByTimeAsync(12_000);
    frames = 1;
    await vi.advanceTimersByTimeAsync(18_000);
    expect(outcome).toBe("pending");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(outcome).toMatchObject({ code: "RENDER_STAGE_STALLED" });
    vi.useRealTimers();
  });

  // fails without the fix: a capture that answered after its stage had failed opened a fresh attempt.
  it("gives an attempt opened after the stage stalled out an already aborted signal", async () => {
    vi.useFakeTimers();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log: makeLog(),
      renderJobId: "render-late-attempt",
    });
    let open: ((parent?: AbortSignal) => AbortSignal) | undefined;
    const stage = observeRenderStage(
      recorder,
      "capture_streaming",
      undefined,
      (openAttempt) => {
        open = openAttempt;
        openAttempt();
        return new Promise<void>(() => {});
      },
      { stall: { progress: () => 0, noProgressMs: 10_000, firstProgressMs: 10_000 } },
    );
    const caught = stage.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(25_000);
    const error = await caught;
    expect(error).toMatchObject({ code: "RENDER_STAGE_STALLED" });
    const late = open?.();
    expect(late?.aborted).toBe(true);
    expect(late?.reason).toBe(error);
    vi.useRealTimers();
  });

  it("tells the stall rule each time a capture attempt opens", async () => {
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log: makeLog(),
      renderJobId: "render-attempt-opened",
    });
    const attemptOpened = vi.fn();
    await observeRenderStage(
      recorder,
      "capture_disk",
      undefined,
      async (openAttempt) => {
        openAttempt();
        openAttempt();
      },
      {
        stall: { progress: () => 0, noProgressMs: 10_000, firstProgressMs: 10_000, attemptOpened },
      },
    );
    expect(attemptOpened).toHaveBeenCalledTimes(2);
  });

  it("keeps emitting heartbeats every 120s once the initial ramp is exhausted", async () => {
    vi.useFakeTimers();
    const log = makeLog();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log,
      renderJobId: "render-long-hang",
    });
    let resolveStage: (() => void) | undefined;
    const stage = observeRenderStage(
      recorder,
      "capture_streaming",
      { captureMode: "screenshot" },
      () =>
        new Promise<void>((resolve) => {
          resolveStage = resolve;
        }),
    );

    // Ramp: 30s, 60s, 120s → 3 heartbeats. Then steady 120s cadence: 240s, 360s.
    await vi.advanceTimersByTimeAsync(360_000);
    const heartbeatCalls = log.info.mock.calls.filter(
      ([message, meta]) => message === "[Render:trace]" && meta?.message === "stage still running",
    );
    expect(heartbeatCalls.map(([, meta]) => meta?.heartbeatIndex)).toEqual([1, 2, 3, 4, 5]);
    expect(heartbeatCalls.map(([, meta]) => meta?.stageElapsedMs)).toEqual([
      30_000, 60_000, 120_000, 240_000, 360_000,
    ]);

    resolveStage?.();
    await stage;
    vi.useRealTimers();
  });

  // Field signal ts=1784019503: a healthy ~64s browser calibration
  // pre-capture emitted heartbeats saying "stage still running /
  // framesCompleted: 0" and read as broken to downstream consumers. The
  // calibration call sites now pass `heartbeatMessage: "browser calibrating
  // (frames not started)"` so operator-facing logs and metrics can
  // distinguish healthy calibration waits from actual zero-frame stalls
  // once capture is meant to be underway.
  it("uses a custom heartbeat message during calibration stages", async () => {
    vi.useFakeTimers();
    const log = makeLog();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log,
      renderJobId: "render-calibrating",
    });
    let resolveStage: (() => void) | undefined;
    const stage = observeRenderStage(
      recorder,
      "capture_calibration",
      { stagePhase: "calibrating", framesCompleted: 0, totalFrames: 900 },
      () =>
        new Promise<void>((resolve) => {
          resolveStage = resolve;
        }),
      { heartbeatMessage: "browser calibrating (frames not started)" },
    );

    await vi.advanceTimersByTimeAsync(30_000);
    const heartbeatCalls = log.info.mock.calls.filter(
      ([message, meta]) =>
        message === "[Render:trace]" &&
        meta?.phase === "capture_calibration" &&
        meta?.status === "checkpoint",
    );
    expect(heartbeatCalls).toHaveLength(1);
    expect(heartbeatCalls[0]?.[1]).toEqual(
      expect.objectContaining({
        message: "browser calibrating (frames not started)",
        stagePhase: "calibrating",
        framesCompleted: 0,
        heartbeatIndex: 1,
      }),
    );
    // No "stage still running" for this stage — the calibration override
    // must fully replace the default, not sit alongside it.
    expect(
      log.info.mock.calls.some(
        ([message, meta]) =>
          message === "[Render:trace]" && meta?.message === "stage still running",
      ),
    ).toBe(false);

    resolveStage?.();
    await stage;
    vi.useRealTimers();
  });

  it("keeps the default heartbeat message when no override is passed", async () => {
    vi.useFakeTimers();
    const log = makeLog();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log,
      renderJobId: "render-default",
    });
    let resolveStage: (() => void) | undefined;
    const stage = observeRenderStage(
      recorder,
      "capture_streaming",
      { stagePhase: "capturing", framesCompleted: 42, totalFrames: 900 },
      () =>
        new Promise<void>((resolve) => {
          resolveStage = resolve;
        }),
    );

    await vi.advanceTimersByTimeAsync(30_000);
    const heartbeatCalls = log.info.mock.calls.filter(
      ([message, meta]) => message === "[Render:trace]" && meta?.message === "stage still running",
    );
    expect(heartbeatCalls).toHaveLength(1);
    expect(heartbeatCalls[0]?.[1]).toEqual(
      expect.objectContaining({
        stagePhase: "capturing",
        framesCompleted: 42,
      }),
    );
    resolveStage?.();
    await stage;
    vi.useRealTimers();
  });

  it("clears pending heartbeats when a stage rejects", async () => {
    vi.useFakeTimers();
    const log = makeLog();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now(),
      log,
      renderJobId: "render-error",
    });

    await expect(
      observeRenderStage(
        recorder,
        "capture_disk",
        {
          workerCount: 2,
          totalFrames: 42,
          framesCompleted: 7,
          captureMode: "screenshot",
          captureOperation: "captureScreenshot",
        },
        async () => {
          throw new Error("capture failed");
        },
      ),
    ).rejects.toThrow("capture failed");
    const errorCall = log.info.mock.calls.find(
      // fallow-ignore-next-line complexity
      ([message, meta]) =>
        message === "[Render:trace]" && meta?.phase === "capture_disk" && meta?.status === "error",
    );
    expect(errorCall?.[1]).toEqual(
      expect.objectContaining({
        framesCompleted: 7,
        totalFrames: 42,
        captureMode: "screenshot",
        captureOperation: "captureScreenshot",
        workerCount: 2,
      }),
    );
    await vi.advanceTimersByTimeAsync(240_000);

    expect(
      log.info.mock.calls.some(
        ([message, meta]) =>
          message === "[Render:trace]" && meta?.message === "stage still running",
      ),
    ).toBe(false);
    vi.useRealTimers();
  });

  // fallow-ignore-next-line complexity
  it("records bounded phase events and summarizes browser diagnostics", () => {
    const log = makeLog();
    const recorder = new RenderObservabilityRecorder({
      pipelineStartMs: Date.now() - 100,
      log,
      renderJobId: "render-123",
    });
    const startedAt = recorder.stageStart("capture_hdr_layered", { workerCount: 1 });

    recorder.stageError(
      "capture_hdr_layered",
      startedAt - 5,
      new Error("Navigation timeout of 60000 ms exceeded for /Users/alice/project/video.mp4"),
      { projectPath: "/Users/alice/project", workerCount: 1 },
    );

    const summary = recorder.summary({
      lastBrowserConsole: [
        "[FrameCapture:NAV] page.goto start",
        "[FrameCapture:ERROR] page.goto failed",
        "[FrameCapture:INIT] complete initDurationMs=1234 tweenCount=42",
      ],
      capture: {
        forceScreenshot: true,
        captureMode: "screenshot",
        workerCount: 1,
        useLayeredComposite: true,
      },
      extraction: makeExtractionObservability(),
      compositionHash: "abc123",
    });

    expect(summary.eventCount).toBe(2);
    expect(summary.renderJobId).toBe("render-123");
    expect(summary.compositionHash).toBe("abc123");
    expect(summary.failedPhase).toBe("capture_hdr_layered");
    expect(summary.lastEvent?.status).toBe("error");
    expect(summary.lastEvent?.message).toBe("Navigation timeout of 60000 ms exceeded for [path]");
    expect(summary.lastEvent?.data).toEqual({ workerCount: 1 });
    expect(summary.browserDiagnostics.navigationStarts).toBe(1);
    expect(summary.browserDiagnostics.navigationFailures).toBe(1);
    expect(summary.capture.captureMode).toBe("screenshot");
    expect(summary.extraction?.totalFramesExtracted).toBe(167_400);
    expect(summary.extraction?.vfrPreflightCount).toBe(6);
    expect(summary.init).toEqual({ initDurationMs: 1234, tweenCount: 42 });
    expect(log.info).toHaveBeenCalledWith(
      "[Render:trace]",
      expect.objectContaining({
        renderJobId: "render-123",
        phase: "capture_hdr_layered",
        status: "error",
      }),
    );
  });
});

describe("[Render:trace] on the console", () => {
  // A plain render parses these lines for progress; --quiet uses the warn level.
  it("prints at the info level a plain render uses and not at the --quiet warn level", () => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const traceLines = (level: "info" | "warn") => {
      printed.mockClear();
      const recorder = new RenderObservabilityRecorder({
        pipelineStartMs: Date.now(),
        log: createConsoleLogger(level),
        renderJobId: "render-plain",
      });
      recorder.stageEnd("capture_streaming", recorder.stageStart("capture_streaming"));
      return printed.mock.calls.filter(([line]) =>
        String(line).startsWith("[INFO] [Render:trace] "),
      );
    };

    try {
      expect(traceLines("info")).toHaveLength(2);
      expect(traceLines("warn")).toHaveLength(0);
    } finally {
      printed.mockRestore();
    }
  });
});

describe("init observability fallback (parallel workers)", () => {
  const makeRecorder = () =>
    new RenderObservabilityRecorder({ renderJobId: "render-par", pipelineStartMs: Date.now() });

  it("uses the structured fallback when the console has no INIT line — the parallel success path", () => {
    const summary = makeRecorder().summary({
      lastBrowserConsole: ["[FrameCapture:NAV] page.goto start"],
      capture: { forceScreenshot: false, captureMode: "screenshot" },
      initFallback: { initDurationMs: 850, tweenCount: 1200, elementCount: 3400 },
    });
    expect(summary.init).toEqual({ initDurationMs: 850, tweenCount: 1200, elementCount: 3400 });
  });

  it("max-merges console INIT lines over the fallback, matching multi-session semantics", () => {
    const summary = makeRecorder().summary({
      lastBrowserConsole: [
        "[FrameCapture:INIT] complete initDurationMs=1234 tweenCount=42 elementCount=5000",
      ],
      capture: { forceScreenshot: false, captureMode: "screenshot" },
      initFallback: { initDurationMs: 850, tweenCount: 1200, elementCount: 3400 },
    });
    expect(summary.init).toEqual({ initDurationMs: 1234, tweenCount: 1200, elementCount: 5000 });
  });

  // The single-session path has no structured fallback — it parses the console
  // line only. This is the path that covers renders the routing gate cannot
  // measure, so the element count must survive it.
  // The collector omits `elementCount=` entirely when the page.evaluate that
  // measures it failed, rather than emitting 0 — a 0 there is
  // indistinguishable from a legitimately empty comp, and evaluate failures
  // concentrate on exactly the huge-DOM tail this field exists to observe.
  it("leaves elementCount absent when the INIT line omits it (measurement failed)", () => {
    const summary = makeRecorder().summary({
      lastBrowserConsole: ["[FrameCapture:INIT] complete initDurationMs=90 tweenCount=7"],
      capture: { forceScreenshot: false, captureMode: "screenshot" },
    });
    expect(summary.init).toEqual({ initDurationMs: 90, tweenCount: 7, elementCount: undefined });
    expect(summary.init?.elementCount).not.toBe(0);
  });

  it("parses elementCount from the console INIT line with no fallback at all", () => {
    const summary = makeRecorder().summary({
      lastBrowserConsole: [
        "[FrameCapture:INIT] complete initDurationMs=90 tweenCount=7 elementCount=1420",
      ],
      capture: { forceScreenshot: false, captureMode: "screenshot" },
    });
    expect(summary.init).toEqual({ initDurationMs: 90, tweenCount: 7, elementCount: 1420 });
  });

  it("stays undefined when neither source has anything", () => {
    const summary = makeRecorder().summary({
      lastBrowserConsole: [],
      capture: { forceScreenshot: false, captureMode: "screenshot" },
    });
    expect(summary.init).toBeUndefined();
  });
});
