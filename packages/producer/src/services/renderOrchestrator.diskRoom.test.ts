import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "@hyperframes/engine";
import { estimateMeasuredCaptureCostMultiplier } from "./render/captureCost.js";
import { createRenderJob, executeRenderJob } from "./renderOrchestrator.js";

// Entry: executeRenderJob sized at five workers in screenshot capture (no parallel stream), with the
// calibration frames' sizes and the free disk space scripted. Either capture stage records the
// route it was given and ends the render there.
const { state, CAPTURE_REACHED } = vi.hoisted(() => ({
  state: {
    frameBytes: 1_000_000,
    freeBytes: 0 as number | null,
    captured: [] as { route: "disk" | "streaming"; workers: number }[],
    gpu: undefined as string | undefined,
  },
  CAPTURE_REACHED: "capture reached",
}));

vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  assertConfiguredFfmpegBinariesExist: () => {},
  resolveBrowserGpuMode: async (mode: string) => (mode === "software" ? "software" : "hardware"),
  probedHardwareGpu: async () => state.gpu,
  resolveHeadlessShellPath: () => "/opt/chrome-headless-shell",
  createCaptureSession: async () => ({ browserConsoleBuffer: [], options: {} }),
  initializeSession: async () => {},
  closeCaptureSession: async () => {},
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
    nativeHdrVideoIds: new Set<string>(),
    videoTransfers: new Map(),
    nativeHdrImageIds: new Set<string>(),
    imageTransfers: new Map(),
    hdrImageSrcPaths: new Map(),
    imageColorSpaces: [],
    videoExtractMs: 0,
    failureToEnforce: undefined,
  }),
}));
vi.mock("./render/stages/audioStage.js", () => ({
  runAudioStage: async () => ({ audioOutputPath: undefined, hasAudio: false, audioProcessMs: 0 }),
}));
vi.mock("./render/captureCost.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/captureCost.js")>()),
  resolveRenderWorkerCount: () => 5,
  runCaptureCalibration: async (input: { forceScreenshot: boolean; probeSession: unknown }) => {
    const samples = [0, 30, 60, 90, 119].map((frameIndex) => ({
      frameIndex,
      captureTimeMs: 90,
      bytes: state.frameBytes,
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
vi.mock("./render/stages/captureStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/captureStage.js")>()),
  freeDiskBytesAt: () => state.freeBytes,
  runCaptureStage: async (input: { plan: { workerCount: number } }) => {
    state.captured.push({ route: "disk", workers: input.plan.workerCount });
    throw new Error(CAPTURE_REACHED);
  },
}));
vi.mock("./render/stages/captureStreamingStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/captureStreamingStage.js")>()),
  runCaptureStreamingStage: async (input: { plan: { workerCount: number } }) => {
    state.captured.push({ route: "streaming", workers: input.plan.workerCount });
    throw new Error(CAPTURE_REACHED);
  },
}));

const dirs: string[] = [];
beforeEach(() => {
  state.frameBytes = 1_000_000;
  state.captured = [];
  vi.stubEnv("HF_SEGMENTED_CAPTURE", "false");
  vi.stubEnv("HF_CAPTURE_PARALLEL_STREAM", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function render(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "hf-disk-room-"));
  dirs.push(root);
  writeFileSync(join(root, "index.html"), "<div></div>");
  const job = createRenderJob({
    fps: 30,
    quality: "standard",
    hdrMode: "force-sdr",
    producerConfig: resolveConfig({ browserGpuMode: "software", lowMemoryMode: false }),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  return executeRenderJob(job, root, join(root, "output.mp4"));
}

it("streams on one worker, before any frame is stored, when the disk has no room for five workers' frames", async () => {
  state.freeBytes = 50_000_000; // 120 frames of 1 MB need 120 MB
  await expect(render()).rejects.toThrow(CAPTURE_REACHED);
  expect(state.captured).toEqual([{ route: "streaming", workers: 1 }]);
});

it("keeps five workers on disk when their frames fit", async () => {
  state.freeBytes = 10_000_000_000;
  await expect(render()).rejects.toThrow(CAPTURE_REACHED);
  expect(state.captured).toEqual([{ route: "disk", workers: 5 }]);
});

it("keeps five workers on disk when the free space cannot be read", async () => {
  state.freeBytes = null;
  await expect(render()).rejects.toThrow(CAPTURE_REACHED);
  expect(state.captured).toEqual([{ route: "disk", workers: 5 }]);
});
