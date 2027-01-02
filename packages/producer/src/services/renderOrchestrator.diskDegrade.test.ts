import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "@hyperframes/engine";
import { estimateMeasuredCaptureCostMultiplier } from "./render/captureCost.js";
import { createRenderJob, executeRenderJob } from "./renderOrchestrator.js";

// Entry: executeRenderJob sized at five workers in screenshot capture (no parallel stream), with
// free disk space scripted so the pre-capture gate keeps the disk plan. The disk capture stage
// then fails with the measured-projection shortfall, and the streaming stage the orchestrator
// retries through is scripted to succeed, fail to start its encoder, or throw. Recovery
// (the disk_headroom_degraded checkpoint and clearing the capture_disk failure) must be recorded
// only once that streaming retry has succeeded.
const { state } = vi.hoisted(() => ({
  state: {
    streamingOutcome: "success" as "success" | "spawn-failed" | "throws",
    captured: [] as { route: "disk" | "streaming"; workers: number }[],
    trace: [] as { phase?: string; status?: string; message?: string }[],
  },
}));

vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  assertConfiguredFfmpegBinariesExist: () => {},
  resolveBrowserGpuMode: async (mode: string) => (mode === "software" ? "software" : "hardware"),
  probedHardwareGpu: async () => undefined,
  resolveHeadlessShellPath: () => "/opt/chrome-headless-shell",
  createCaptureSession: async () => ({ browserConsoleBuffer: [], options: {} }),
  initializeSession: async () => {},
  closeCaptureSession: async () => {},
  applyFaststart: async (videoOnlyPath: string, outputPath: string) => {
    copyFileSync(videoOnlyPath, outputPath);
    return { success: true };
  },
}));
vi.mock("./fileServer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./fileServer.js")>()),
  createFileServer: async () => ({
    url: "http://127.0.0.1:1",
    port: 1,
    close: () => {},
    addPreHeadScript: () => {},
  }),
}));
vi.mock("./render/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/shared.js")>()),
  createMemorySampler: () => ({
    peakRssBytes: () => 0,
    peakHeapUsedBytes: () => 0,
    stop: () => {},
  }),
}));
vi.mock("./render/stages/compileStage.js", () => ({
  runCompileStage: async () => ({
    compiled: {
      html: "<div></div>",
      renderModeHints: { reasons: [] },
      hasShaderTransitions: false,
      unresolvedCompositions: [],
    },
    composition: { width: 320, height: 180, duration: 4, videos: [], images: [], audios: [] },
    deviceScaleFactor: 1,
    outputWidth: 320,
    outputHeight: 180,
    compileOnlyMs: 0,
    forceScreenshot: true,
  }),
}));
vi.mock("./render/stages/probeStage.js", () => ({
  runProbeStage: async ({ compiled }: { compiled: object }) => ({
    compiled,
    fileServer: null,
    probeSession: null,
    lastBrowserConsole: [],
    duration: 4,
    totalFrames: 120,
    browserProbeMs: 0,
  }),
}));
vi.mock("./render/stages/extractVideosStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/extractVideosStage.js")>()),
  runExtractVideosStage: async () => ({
    extractionResult: null,
    frameLookup: null,
    videoReadinessSkipIds: new Set<string>(),
    videoMetadataHints: new Map(),
    nativeHdrVideoIds: new Set(),
    videoTransfers: new Map(),
    nativeHdrImageIds: new Set(),
    imageTransfers: new Map(),
    hdrImageSrcPaths: new Map(),
    imageColorSpaces: [],
    videoExtractMs: 0,
    failureToEnforce: undefined,
  }),
}));
vi.mock("./render/stages/audioStage.js", () => ({
  runAudioStage: async ({ workDir }: { workDir: string }) => ({
    audioOutputPath: join(workDir, "audio.m4a"),
    hasAudio: false,
    audioProcessMs: 0,
  }),
}));
vi.mock("./render/audioPadTrim.js", () => ({
  AAC_DELIVERY_TRUE_PEAK_DBFS: -1,
  padOrTrimAudioToVideoFrameCount: async ({ outputPath }: { outputPath: string }) => {
    writeFileSync(outputPath, "normalized-audio-bytes");
    return {
      success: true,
      outputPath,
      targetDurationSeconds: 4,
      sourceDurationSeconds: 4,
      operation: "copy",
    };
  },
}));
vi.mock("./render/captureCost.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/captureCost.js")>()),
  resolveRenderWorkerCount: () => 5,
  runCaptureCalibration: async (input: { forceScreenshot: boolean; probeSession: unknown }) => {
    const samples = [0, 30, 60, 90, 119].map((frameIndex) => ({
      frameIndex,
      captureTimeMs: 90,
      bytes: 1_000_000,
    }));
    return {
      calibration: { estimate: estimateMeasuredCaptureCostMultiplier(samples), samples },
      forceScreenshot: input.forceScreenshot,
      probeSession: input.probeSession,
      lastBrowserConsole: [],
      calibrationEvaluateTimedOut: false,
    };
  },
}));
vi.mock("./render/stages/captureStage.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./render/stages/captureStage.js")>();
  return {
    ...real,
    // Roomy at plan time, so the render starts on the five-worker disk plan; the shortfall below
    // is the measured projection tripping mid-capture, which is what degrades to streaming.
    freeDiskBytesAt: () => 10_000_000_000,
    runCaptureStage: async (input: { plan: { workerCount: number }; framesDir: string }) => {
      state.captured.push({ route: "disk", workers: input.plan.workerCount });
      throw real.diskCaptureShortfallError(10e9, 1e9, input.framesDir, "measured", "");
    },
  };
});
vi.mock("./render/stages/captureStreamingStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/captureStreamingStage.js")>()),
  runCaptureStreamingStage: async (input: {
    plan: { workerCount: number };
    videoOnlyPath: string;
  }) => {
    state.captured.push({ route: "streaming", workers: input.plan.workerCount });
    if (state.streamingOutcome === "spawn-failed") return { success: false };
    if (state.streamingOutcome === "throws") throw new Error("streaming capture exploded");
    writeFileSync(input.videoOnlyPath, "streamed-video-only-bytes");
    return {
      success: true,
      encodeMs: 5,
      videoEncoder: undefined,
      probeSession: null,
      lastBrowserConsole: [],
      workerCount: input.plan.workerCount,
    };
  },
}));
vi.mock("./render/stages/encodeStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/encodeStage.js")>()),
  canEncodeWhileCapturing: () => false,
}));
vi.mock("../utils/ffprobe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/ffprobe.js")>()),
  extractMediaMetadata: async () => ({ durationSeconds: 4, frames: 120, width: 320, height: 180 }),
}));

const dirs: string[] = [];
beforeEach(() => {
  state.streamingOutcome = "success";
  state.captured = [];
  state.trace = [];
  vi.stubEnv("HF_SEGMENTED_CAPTURE", "false");
  vi.stubEnv("HF_CAPTURE_PARALLEL_STREAM", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function render() {
  const root = mkdtempSync(join(tmpdir(), "hf-disk-degrade-"));
  dirs.push(root);
  writeFileSync(join(root, "index.html"), "<div></div>");
  const outputPath = join(root, "output.mp4");
  const job = createRenderJob({
    fps: 30,
    quality: "standard",
    hdrMode: "force-sdr",
    producerConfig: resolveConfig({ browserGpuMode: "software", lowMemoryMode: false }),
    logger: {
      info: (message: string, meta?: { phase?: string; status?: string; message?: string }) => {
        if (message === "[Render:trace]" && meta) state.trace.push(meta);
      },
      warn() {},
      error() {},
      debug() {},
    },
  });
  return { job, outputPath, run: () => executeRenderJob(job, root, outputPath) };
}

function degradedCheckpointIndex(): number {
  return state.trace.findIndex(
    (event) => event.phase === "capture_strategy" && event.message === "disk_headroom_degraded",
  );
}

it("records recovery only after the streaming retry succeeds when disk capture runs out of headroom", async () => {
  const { job, outputPath, run } = render();

  await run();

  expect(state.captured).toEqual([
    { route: "disk", workers: 5 },
    { route: "streaming", workers: 1 },
  ]);
  expect(existsSync(outputPath)).toBe(true);
  const streamingEnd = state.trace.findIndex(
    (event) => event.phase === "capture_streaming" && event.status === "end",
  );
  expect(streamingEnd).toBeGreaterThanOrEqual(0);
  expect(degradedCheckpointIndex()).toBeGreaterThan(streamingEnd);
  // The disk attempt's failure was cleared by the recovery, not left branding the render.
  expect(job.perfSummary?.observability?.failedPhase).toBeUndefined();
});

it("records no recovery when the streaming encoder fails to start", async () => {
  state.streamingOutcome = "spawn-failed";
  const { job, run } = render();

  await expect(run()).rejects.toThrow(/streaming encoder failed to start/);

  expect(state.captured).toEqual([
    { route: "disk", workers: 5 },
    { route: "streaming", workers: 1 },
  ]);
  expect(degradedCheckpointIndex()).toBe(-1);
  // A spawn failure is not a stage error, so the disk attempt's failure still brands the render.
  expect(job.errorDetails?.observability?.failedPhase).toBe("capture_disk");
});

it("records no recovery when the streaming retry throws", async () => {
  state.streamingOutcome = "throws";
  const { job, run } = render();

  await expect(run()).rejects.toThrow("streaming capture exploded");

  expect(degradedCheckpointIndex()).toBe(-1);
  // The streaming attempt's own failure brands the render; nothing cleared it.
  expect(job.errorDetails?.observability?.failedPhase).toBe("capture_streaming");
});
