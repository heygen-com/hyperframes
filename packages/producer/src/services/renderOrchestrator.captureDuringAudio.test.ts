import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPageBusyOnly, PageScriptBusyError, resolveConfig } from "@hyperframes/engine";
import {
  createRenderJob,
  executeRenderJob,
  RenderCancelledError,
  RenderQualityError,
} from "./renderOrchestrator.js";
import { checkRenderEta, type RenderTooSlowError } from "./render/renderEtaGuard.js";
import { AUDIO_STAGE } from "./render/shared.js";

// Entry: executeRenderJob. The audio mix is held open; every capture stage records that it started, then waits for the
// test or for the render's signal, so the test sees whether frames are drawn while the mix runs and what stops them.
const trace = vi.hoisted(() => ({
  events: [] as string[],
  finishAudio: (_result: object): void => {},
  failAudio: (_error: Error): void => {},
  finishCapture: (_error?: Error): void => {},
  assertCaptureActive: (): void => {},
  cpus: 8,
  workersResolved: (): void => {},
  calibratedTooSlow: undefined as RenderTooSlowError | undefined,
}));

vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  resolveHeadlessShellPath: () => "/opt/chrome-headless-shell",
  cpuBudget: () => trace.cpus,
}));

vi.mock("./render/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/shared.js")>()),
  createMemorySampler: () => ({
    peakRssBytes: () => 0,
    peakHeapUsedBytes: () => 0,
    stop: () => {},
  }),
}));
vi.mock("./render/renderEtaGuard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/renderEtaGuard.js")>()),
  checkCalibratedRenderEta: () => trace.calibratedTooSlow,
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
      hasShaderTransitions: false,
      renderModeHints: { reasons: [] },
    },
    composition: { width: 16, height: 16, duration: 40 / 30, videos: [], images: [], audios: [] },
    deviceScaleFactor: 1,
    outputWidth: 16,
    outputHeight: 16,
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
    duration: 40 / 30,
    totalFrames: 40,
    browserProbeMs: 0,
    beginFrameStalled: false,
  }),
}));
vi.mock("./render/stages/extractVideosStage.js", () => ({
  runExtractVideosStage: async () => ({
    extractionResult: null,
    frameLookup: null,
    videoReadinessSkipIds: [],
    videoMetadataHints: [],
    nativeHdrVideoIds: new Set(),
    videoTransfers: new Map(),
    nativeHdrImageIds: new Set(),
    imageTransfers: new Map(),
    hdrImageSrcPaths: new Map(),
    imageColorSpaces: [],
    videoExtractMs: 0,
    failureToEnforce: null,
  }),
}));
vi.mock("./render/stages/audioStage.js", () => ({
  runAudioStage: () =>
    new Promise((resolve, reject) => {
      trace.events.push("audio started");
      trace.finishAudio = (result) => {
        trace.events.push("audio done");
        resolve(result);
      };
      trace.failAudio = reject;
    }),
}));
vi.mock("./render/captureCost.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/captureCost.js")>()),
  resolveRenderWorkerCount: () => {
    trace.workersResolved();
    return 1;
  },
}));

/** Started, then held until the test finishes it (it then stops the render) or the render's signal aborts it. */
function heldCapture({
  abortSignal,
  assertNotAborted,
}: {
  abortSignal?: AbortSignal;
  assertNotAborted?: () => void;
}): Promise<never> {
  trace.events.push("capture started");
  trace.assertCaptureActive = () => assertNotAborted?.();
  return new Promise((_resolve, reject) => {
    trace.finishCapture = (error = new Error("stop after capture")) => reject(error);
    abortSignal?.addEventListener("abort", () => {
      trace.events.push("capture aborted");
      reject(abortSignal.reason);
    });
  });
}
vi.mock("./render/stages/captureStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/captureStage.js")>()),
  runCaptureStage: heldCapture,
}));
vi.mock("./render/stages/captureStreamingStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/captureStreamingStage.js")>()),
  runCaptureStreamingStage: heldCapture,
}));
vi.mock("./render/stages/captureSegmentedStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/captureSegmentedStage.js")>()),
  runCaptureSegmentedStage: heldCapture,
}));

const dirs: string[] = [];
afterEach(() => {
  trace.events.length = 0;
  trace.cpus = 8;
  trace.calibratedTooSlow = undefined;
  trace.workersResolved = () => {};
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function until(condition: () => boolean): Promise<boolean> {
  for (let turn = 0; turn < 5_000 && !condition(); turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return condition();
}

function startRender(maxRenderMs?: number, signal?: AbortSignal) {
  const root = mkdtempSync(join(tmpdir(), "hf-capture-during-audio-"));
  dirs.push(root);
  writeFileSync(join(root, "index.html"), "<div></div>");
  const job = createRenderJob({
    fps: 30,
    quality: "draft",
    format: "mp4",
    hdrMode: "force-sdr",
    maxRenderMs,
    producerConfig: resolveConfig({ enablePageSideCompositing: false }),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const failure = executeRenderJob(job, root, join(root, "out.mp4"), undefined, signal).then(
    () => undefined,
    (error: unknown) => error,
  );
  return { job, root, failure };
}

it("draws frames while the audio still mixes", async () => {
  const { root, failure } = startRender();

  expect(await until(() => trace.events.includes("capture started"))).toBe(true);
  expect(trace.events).toEqual(["audio started", "capture started"]);

  trace.finishAudio({
    audioOutputPath: join(root, "audio.wav"),
    hasAudio: false,
    audioProcessMs: 0,
  });
  trace.finishCapture();
  expect(String(await failure)).toContain("stop after capture");
});

it("an audio mix that fails while frames are drawn stops them and fails the render with the mix's message", async () => {
  const { job, root, failure } = startRender();
  expect(await until(() => trace.events.includes("capture started"))).toBe(true);

  trace.finishAudio({
    audioOutputPath: join(root, "audio.wav"),
    hasAudio: false,
    audioProcessMs: 0,
    audioError: "the music track could not be read",
    audioFailures: [],
  });
  const error = await failure;

  expect(trace.events).toContain("capture aborted");
  expect(error).toBeInstanceOf(RenderQualityError);
  expect(String(error)).toContain(
    "Audio mix failed; output would be video-only: the music track could not be read",
  );
  expect(job.status).not.toBe("cancelled");
  expect(job.failedStage).toBe(AUDIO_STAGE);
});

it("an audio stage that throws while frames are drawn stops them and fails the render with its error", async () => {
  const { job, failure } = startRender();
  expect(await until(() => trace.events.includes("capture started"))).toBe(true);

  trace.failAudio(new Error("the mix's FFmpeg exited with code 1"));
  const error = await failure;

  expect(trace.events).toContain("capture aborted");
  expect(String(error)).toContain("the mix's FFmpeg exited with code 1");
  expect(job.status).not.toBe("cancelled");
  expect(job.failedStage).toBe(AUDIO_STAGE);
});

// fails without the fix: the render read the mix's result one turn too early and said only the page had failed.
it("a mix that fails after a busy page stopped the capture is still the render's error", async () => {
  const { job, root, failure } = startRender();
  expect(await until(() => trace.events.includes("capture started"))).toBe(true);

  trace.finishCapture(new PageScriptBusyError(5_000));
  let settled = false;
  void failure.then(() => (settled = true));
  expect(await until(() => settled)).toBe(false);
  trace.finishAudio({
    audioOutputPath: join(root, "audio.wav"),
    hasAudio: false,
    audioProcessMs: 0,
    audioError: "the music track could not be read",
    audioFailures: [],
  });
  const error = await failure;

  expect(error).toBeInstanceOf(RenderQualityError);
  expect(isPageBusyOnly(error)).toBe(false);
  expect(job.failedStage).toBe(AUDIO_STAGE);
});

const MAX_RENDER_MS = 600_000;
function calledTooSlow() {
  trace.calibratedTooSlow = checkRenderEta("capture_calibration", {
    maxRenderMs: MAX_RENDER_MS,
    elapsedMs: 0,
    framesCompleted: 0,
    totalFrames: 40,
    msPerFrame: MAX_RENDER_MS,
  });
  return trace.calibratedTooSlow;
}

it("a render that calibration called too slow says so even when its mix fails afterwards", async () => {
  const tooSlow = calledTooSlow();
  const { job, failure } = startRender(MAX_RENDER_MS);
  let settled = false;
  void failure.then(() => (settled = true));
  expect(await until(() => settled)).toBe(false);

  trace.failAudio(new Error("the mix's FFmpeg exited with code 1"));
  expect(tooSlow).toBeDefined();
  expect(await failure).toBe(tooSlow);
  expect(trace.events).toEqual(["audio started"]);
  expect(job.failedStage).not.toBe(AUDIO_STAGE);
});

it("a render cancelled before calibration calls it too slow is cancelled", async () => {
  calledTooSlow();
  const cancel = new AbortController();
  trace.workersResolved = () => {
    cancel.abort();
    trace.failAudio(new Error("stopped"));
  };
  const { job, failure } = startRender(MAX_RENDER_MS, cancel.signal);

  expect(await failure).toBeInstanceOf(RenderCancelledError);
  expect(job.status).toBe("cancelled");
});

it("on fewer than 4 CPUs draws frames only after the mix", async () => {
  trace.cpus = 2;
  const { root, failure } = startRender();
  expect(await until(() => trace.events.includes("audio started"))).toBe(true);
  expect(await until(() => trace.events.includes("capture started"))).toBe(false);

  trace.finishAudio({
    audioOutputPath: join(root, "audio.wav"),
    hasAudio: false,
    audioProcessMs: 0,
  });
  expect(await until(() => trace.events.includes("capture started"))).toBe(true);
  expect(trace.events).toEqual(["audio started", "audio done", "capture started"]);
  trace.finishCapture();
  expect(String(await failure)).toContain("stop after capture");
});

it("assertNotAborted inside a capture stage throws once the audio mix fails", async () => {
  const { root, failure } = startRender();
  expect(await until(() => trace.events.includes("capture started"))).toBe(true);

  trace.finishAudio({
    audioOutputPath: join(root, "audio.wav"),
    hasAudio: false,
    audioProcessMs: 0,
    audioError: "bad wav",
    audioFailures: [],
  });
  await failure;

  expect(() => trace.assertCaptureActive()).toThrow(RenderQualityError);
});
