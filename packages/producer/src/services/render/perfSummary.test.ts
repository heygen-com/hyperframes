import { describe, expect, it } from "vitest";
import {
  ObservedCaptureModes,
  buildRenderPerfSummary,
  capturedBeyondViewport,
  roundDb,
  observedCaptureMode,
  withObservedCapture,
} from "./perfSummary.js";
import { CaptureFailure, type CapturePerfSummary } from "@hyperframes/engine";
import type { RenderJob } from "../renderOrchestrator.js";

describe("roundDb", () => {
  it("rounds to 1 decimal", () => {
    expect(roundDb(28.4373)).toBe(28.4);
    expect(roundDb(28.45)).toBe(28.5);
  });

  it("clamps at 999 (an Infinity PSNR must never ship literally to telemetry)", () => {
    expect(roundDb(Infinity)).toBe(999);
    expect(roundDb(50000)).toBe(999);
  });

  it("passes undefined through unchanged", () => {
    expect(roundDb(undefined)).toBeUndefined();
  });

  it("is idempotent — rounding an already-rounded value is a no-op", () => {
    expect(roundDb(roundDb(28.4373))).toBe(28.4);
  });
});

// ponytail: minimal stub — only the fields buildRenderPerfSummary reads are real.
const baseInput = {
  job: { id: "r1", config: { fps: { num: 30, den: 1 }, quality: "high" } } as unknown as RenderJob,
  workerCount: 4,
  enableChunkedEncode: false,
  chunkedEncodeSize: 0,
  compositionDurationSeconds: 5,
  totalFrames: 150,
  outputWidth: 1920,
  outputHeight: 1080,
  videoCount: 0,
  audioCount: 0,
  totalElapsedMs: 1234,
  perfStages: {},
  videoExtractBreakdown: undefined,
  tmpPeakBytes: 0,
  captureAttempts: [],
  hdrDiagnostics: { videoExtractionFailures: 0, imageDecodeFailures: 0 },
  peakRssBytes: 0,
  peakHeapUsedBytes: 0,
  encoder: { codec: "h264", preset: "medium", crf: 18, bitrate: null },
  dedupPerfs: [],
};

describe("buildRenderPerfSummary host telemetry", () => {
  it("carries the settings the video encoder was given, so encode time can be split by them", () => {
    const encoder = { codec: "h264", preset: "fast", crf: 23, bitrate: null };
    expect(buildRenderPerfSummary({ ...baseInput, encoder }).encoder).toEqual(encoder);
  });

  it("captures host facts and threads gpuDisabled through", () => {
    const summary = buildRenderPerfSummary({ ...baseInput, gpuDisabled: true });
    expect(summary.host).toBeDefined();
    expect(summary.host?.gpuDisabled).toBe(true);
    expect(summary.host?.cpuCount).toBeGreaterThan(0);
    expect(summary.host?.totalMemMb).toBeGreaterThan(0);
    expect(summary.host?.platform).toBe(process.platform);
    expect(summary.host?.arch).toBe(process.arch);
    expect(summary.host?.nodeVersion).toBe(process.version);
  });

  it("reflects gpuDisabled=false", () => {
    const summary = buildRenderPerfSummary({ ...baseInput, gpuDisabled: false });
    expect(summary.host?.gpuDisabled).toBe(false);
    // workers vs cores is the headline correlation — both must be present.
    expect(summary.workers).toBe(4);
  });
});

describe("buildRenderPerfSummary drawElement gate reason", () => {
  it("keeps the probe's gate when the workers that captured report none", () => {
    const summary = buildRenderPerfSummary({
      ...baseInput,
      dedupPerfs: [{ captureMode: "screenshot" }, { captureMode: "screenshot" }],
      drawElement: { probeGateReason: "css_effect:filter", selfVerifyFallback: false },
    } as Parameters<typeof buildRenderPerfSummary>[0]);
    expect(summary.drawElement?.gateReason).toBe("css_effect:filter");
  });
});

describe("observedCaptureMode with launch modes", () => {
  it("labels drawElement frames with the mode their browser launched in", () => {
    expect(observedCaptureMode([], "beginframe", ["drawelement"], ["screenshot"])).toBe(
      "screenshot",
    );
  });
});

describe("buildRenderPerfSummary drawElement mode", () => {
  it("labels the mode from the frames the output kept, not from the sessions that ran", () => {
    const summary = buildRenderPerfSummary({
      ...baseInput,
      dedupPerfs: [{ captureMode: "beginframe" }],
      capturedModes: new Set(["screenshot"]),
    } as Parameters<typeof buildRenderPerfSummary>[0]);
    expect(summary.drawElement?.mode).toBe("screenshot");
  });

  it("reports the resumed segments' mode when every segment was resumed and no session ran", () => {
    const summary = buildRenderPerfSummary({
      ...baseInput,
      dedupPerfs: [],
      capturedModes: new Set(["drawelement"]),
      drawElement: { selfVerifyFallback: false },
    } as Parameters<typeof buildRenderPerfSummary>[0]);
    expect(summary.drawElement).toMatchObject({ mode: "drawelement", workerEncode: false });
  });
});

describe("buildRenderPerfSummary capture phases", () => {
  it("weights each worker's phase averages by the frames it captured", () => {
    const summary = buildRenderPerfSummary({
      ...baseInput,
      perfStages: { encoderDrainWaitMs: 1500 },
      dedupPerfs: [
        { frames: 100, avgSeekMs: 10, avgBeforeCaptureMs: 4, avgScreenshotMs: 30 },
        { frames: 50, avgSeekMs: 40, avgBeforeCaptureMs: 1, avgScreenshotMs: 60 },
      ],
    } as Parameters<typeof buildRenderPerfSummary>[0]);
    expect(summary.captureSeekAvgMs).toBe(20);
    expect(summary.captureBeforeCaptureAvgMs).toBe(3);
    expect(summary.captureScreenshotAvgMs).toBe(40);
    expect(summary.encoderWaitAvgMs).toBe(10);
  });

  it("leaves the phases unset when no frames or no streaming encoder ran", () => {
    const summary = buildRenderPerfSummary(baseInput);
    expect(summary.captureSeekAvgMs).toBeUndefined();
    expect(summary.encoderWaitAvgMs).toBeUndefined();
  });
});

describe("buildRenderPerfSummary capture calibration", () => {
  it("reports each sampled frame's capture time next to its frame index", () => {
    const summary = buildRenderPerfSummary({
      ...baseInput,
      captureCalibration: {
        estimate: { multiplier: 4.06, reasons: ["calibration-p95=2435ms"], p95Ms: 2435 },
        samples: [
          { frameIndex: 0, captureTimeMs: 2434.6 },
          { frameIndex: 220, captureTimeMs: 310.2 },
          { frameIndex: 881, captureTimeMs: 295 },
        ],
      },
    } as Parameters<typeof buildRenderPerfSummary>[0]);
    expect(summary.captureCalibration?.sampledFrames).toEqual([0, 220, 881]);
    expect(summary.captureCalibration?.sampleMs).toEqual([2435, 310, 295]);
  });
});

describe("capturedBeyondViewport", () => {
  const perf = (captureBeyondViewport?: boolean) =>
    ({ captureBeyondViewport }) as CapturePerfSummary;

  it("reports off when every worker's session turned the requested capture off", () => {
    expect(capturedBeyondViewport([perf(false), perf(false)], true)).toBe(false);
  });

  it("reports on when any worker kept it", () => {
    expect(capturedBeyondViewport([perf(false), perf(true)], false)).toBe(true);
  });

  it("keeps the stage's value when no worker reported one", () => {
    expect(capturedBeyondViewport([perf()], true)).toBe(true);
    expect(capturedBeyondViewport([], undefined)).toBeUndefined();
  });
});

describe("observedCaptureMode", () => {
  const perf = (captureMode: string) => ({ captureMode }) as CapturePerfSummary;

  it("reports screenshot when any worker fell back to it, even if the route chose BeginFrame", () => {
    expect(observedCaptureMode([perf("beginframe"), perf("screenshot")], "beginframe")).toBe(
      "screenshot",
    );
  });

  it("reports BeginFrame only when the workers ran it", () => {
    expect(observedCaptureMode([perf("beginframe")], "screenshot")).toBe("beginframe");
  });

  it("keeps the stage's mode when no worker reported a screenshot or BeginFrame one", () => {
    expect(observedCaptureMode([perf("drawelement")], "beginframe")).toBe("beginframe");
    expect(observedCaptureMode([], "screenshot")).toBe("screenshot");
  });

  // fails without the fix: an unused screenshot session's perf relabelled a BeginFrame render.
  it("names the recorded modes over the sessions' perf", () => {
    expect(observedCaptureMode([perf("screenshot")], "screenshot", ["beginframe"])).toBe(
      "beginframe",
    );
  });
});

describe("ObservedCaptureModes", () => {
  it("counts a frame's mode as a session's too, and a session's alone as no frame", () => {
    const modes = new ObservedCaptureModes();
    modes.session("screenshot");
    modes.frame("beginframe");
    expect([...modes.sessions].sort()).toEqual(["beginframe", "screenshot"]);
    expect([...modes.frames]).toEqual(["beginframe"]);
    modes.reset();
    expect([...modes.sessions, ...modes.frames]).toEqual([]);
  });

  it("reads a pool's modes from its results and from the failure it threw", () => {
    const modes = new ObservedCaptureModes();
    modes.addPool([
      { captureMode: "screenshot", launchCaptureMode: "screenshot" },
      {
        captureMode: "drawelement",
        frameCaptureMode: "drawelement",
        launchCaptureMode: "beginframe",
      },
    ]);
    expect([...modes.frames]).toEqual(["drawelement"]);
    expect([...modes.launches]).toEqual(["beginframe"]);
    const failed = new ObservedCaptureModes();
    failed.addPool(
      new CaptureFailure({
        kind: "io",
        message: "pool failed",
        sessionModes: ["drawelement"],
        frameModes: ["drawelement"],
        launchModes: ["beginframe"],
      }),
    );
    expect([...failed.sessions]).toEqual(["drawelement"]);
    expect([...failed.launches]).toEqual(["beginframe"]);
  });
});

describe("withObservedCapture", () => {
  const perf = (captureBeyondViewport?: boolean) =>
    ({ captureBeyondViewport }) as CapturePerfSummary;

  it("replaces the requested value with the one the sessions used", () => {
    const capture = {
      forceScreenshot: true,
      captureMode: "screenshot" as const,
      captureBeyondViewport: true,
    };
    expect(withObservedCapture(capture, [perf(false), perf(false)])).toEqual({
      ...capture,
      captureBeyondViewport: false,
    });
  });

  it("leaves the facts as they are when no session reported", () => {
    const capture = { forceScreenshot: true, captureMode: "screenshot" as const };
    expect(withObservedCapture(capture, [])).toBe(capture);
  });

  // fails without the fix: the summary kept the routed label after the workers fell back to screenshots.
  it("reports the mode the workers captured in, not the one the route asked for", () => {
    const capture = { forceScreenshot: false, captureMode: "beginframe" as const };
    const fellBack = { captureMode: "screenshot" } as CapturePerfSummary;
    expect(withObservedCapture(capture, [fellBack]).captureMode).toBe("screenshot");
  });

  it("reports the mode a failed capture's sessions ran, though no session returned perf", () => {
    const capture = { forceScreenshot: false, captureMode: "beginframe" as const };
    expect(withObservedCapture(capture, [], ["screenshot"]).captureMode).toBe("screenshot");
  });
});
