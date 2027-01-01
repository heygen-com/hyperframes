import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CaptureFailure,
  DrawElementVerificationError,
  resolveConfig,
  type WorkerTask,
} from "@hyperframes/engine";
import { formatCaptureFrameName } from "../utils/paths.js";
import {
  createRenderJob,
  executeRenderJob,
  firstFrameWindowMs,
  type ProgressCallback,
} from "./renderOrchestrator.js";
import { OrderedRenderEventPublisher } from "./render/renderEventPublisher.js";

// Entry: executeRenderJob with the real disk capture stage and retry ladder. Each parallel attempt is
// scripted: "stall" lands three frames then hangs until its signal aborts; a pace lands every frame.
type AttemptScript =
  | "stall"
  | "dead"
  | "damaged"
  | "spread"
  | { firstFrameAfterMs: number; frameEveryMs: number; tailMs?: number };
const capture = vi.hoisted(() => ({
  scripts: [] as AttemptScript[],
  calls: 0,
  retriedWithWorkers: [] as number[],
  tileChoices: [] as (boolean | undefined)[],
  screenshots: [] as boolean[],
  hdrSignal: undefined as AbortSignal | undefined,
  workerCount: 4,
  shaderTransitions: false,
  blocked: 0,
  probeMs: 0,
  sequentialDead: false,
  streamSessions: 0,
  slowFreshSessionMs: 0,
  riskFrame: undefined as number | undefined,
  riskCaptureMs: 0,
  stageAttempts: [] as AbortSignal[],
}));

// The 250 ms memory sampler is a faked interval: left running it is the next timer on every jump.
vi.mock("./render/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/shared.js")>()),
  createMemorySampler: () => ({
    peakRssBytes: () => 0,
    peakHeapUsedBytes: () => 0,
    stop: () => {},
  }),
}));

type ScriptedFrame = { dir: string; index: number };

function listFrames(tasks: WorkerTask[]): ScriptedFrame[] {
  return tasks.flatMap((task) =>
    Array.from({ length: task.endFrame - task.startFrame }, (_, i) => ({
      dir: task.outputDir,
      index: task.startFrame + i,
    })),
  );
}

// "spread" lands the first frame of each worker's range, leaving four missing ranges.
function landedFrames(script: AttemptScript, frames: ScriptedFrame[]): ScriptedFrame[] {
  if (script === "spread") return frames.filter((frame) => frame.index % 10 === 0);
  return frames.slice(0, script === "stall" || script === "dead" ? 3 : frames.length);
}

function writeFrame(frame: ScriptedFrame, extension: string): string {
  mkdirSync(frame.dir, { recursive: true });
  const path = join(frame.dir, formatCaptureFrameName(frame.index, extension));
  writeFileSync(path, "frame bytes over the 8-byte placeholder floor");
  return path;
}

function neverSettlesUntilAborted(
  signal: AbortSignal,
  error = new Error("worker cancelled"),
): Promise<never> {
  return block(
    new Promise<never>((_, reject) =>
      signal?.addEventListener("abort", () => reject(error), {
        once: true,
      }),
    ),
  );
}

/** Holds the scripted attempt on `pending`; fake time only advances while an attempt is held. */
async function block<T>(pending: Promise<T>): Promise<T> {
  capture.blocked += 1;
  try {
    return await pending;
  } finally {
    capture.blocked -= 1;
  }
}

function wait(ms: number): Promise<unknown> {
  return block(new Promise((resolve) => setTimeout(resolve, ms)));
}

async function landFrame(
  frame: ScriptedFrame,
  extension: string,
  delayMs: number,
  signal: AbortSignal,
): Promise<string> {
  await wait(delayMs);
  if (signal?.aborted) throw new Error("worker cancelled");
  return writeFrame(frame, extension);
}

async function finishAttempt(script: AttemptScript, signal: AbortSignal): Promise<void> {
  // Chrome that stops answering a screenshot leaves the call pending whether or not the attempt is aborted.
  if (script === "dead") await block(new Promise<never>(() => {}));
  if (script === "damaged") {
    await neverSettlesUntilAborted(
      signal,
      new CaptureFailure({
        kind: "memory_exhaustion",
        message: "capture memory limit reached",
        cause: new DrawElementVerificationError("drawElement self-verify failed", {
          kind: "psnr",
          frameIndex: 1,
          failedDb: 1,
        }),
      }),
    );
  }
  if (typeof script !== "object") return neverSettlesUntilAborted(signal);
  if (script.tailMs) await wait(script.tailMs);
}

async function runScriptedAttempt(
  tasks: WorkerTask[],
  extension: string,
  signal: AbortSignal,
  onProgress: (progress: object) => void,
): Promise<[]> {
  capture.calls += 1;
  const script = capture.scripts.shift() ?? "stall";
  const pace = typeof script === "object" ? script : null;
  const frames = listFrames(tasks);
  let captured = 0;
  for (const frame of landedFrames(script, frames)) {
    const delayMs = pace && captured === 0 ? pace.firstFrameAfterMs : 1_000;
    const path = await landFrame(frame, extension, delayMs, signal);
    captured += 1;
    // As the engine reports a landed disk frame, so the producer keeps it.
    onProgress({
      capturedFrames: captured,
      totalFrames: frames.length,
      activeWorkers: 1,
      landedFrame: { index: frame.index, path },
    });
    if (pace) await wait(pace.frameEveryMs - 1_000);
  }
  await finishAttempt(script, signal);
  return [];
}

vi.mock("@hyperframes/engine", async (importOriginal) => {
  const engine = await importOriginal<typeof import("@hyperframes/engine")>();
  return {
    ...engine,
    resolveHeadlessShellPath: () => "/opt/chrome-headless-shell",
    assertConfiguredFfmpegBinariesExist: () => {},
    resolveBrowserGpuMode: async () => "software",
    createCaptureSession: async () => {
      capture.streamSessions += 1;
      if (capture.streamSessions > 1 && capture.slowFreshSessionMs) {
        await wait(capture.slowFreshSessionMs);
      }
      const id = capture.streamSessions;
      const risk = id === 1 && capture.riskFrame !== undefined;
      return {
        browserConsoleBuffer: [],
        options: {},
        id,
        ...(risk && { workerEncodeEnabled: true, deRiskFrames: new Set([capture.riskFrame]) }),
      };
    },
    captureFrameToBufferPipelined: async () => {
      await wait(1_000);
      return { encodeResult: Promise.resolve(Buffer.alloc(30_000, 1)) };
    },
    // Streaming, one worker: the first session's fourth frame never answers; a fresh session's frames do.
    captureFrameToBuffer: async (session: { id: number }, index: number) => {
      if (session.id === 1 && index >= 3) await block(new Promise<never>(() => {}));
      await wait(session.id === 2 && capture.riskCaptureMs ? capture.riskCaptureMs : 1_000);
      return { buffer: Buffer.alloc(30_000, 1) };
    },
    initializeSession: async () => {},
    closeCaptureSession: async () => {},
    verifyDiskDrawElementSamples: async () => {},
    getCapturePerfSummary: () => ({}),
    // Sequential disk: three quick frames, then every frame takes 70 s.
    captureFrame: (_session: unknown, index: number) =>
      index >= 3 && capture.sequentialDead
        ? block(new Promise<never>(() => {}))
        : wait(index < 3 ? 1_000 : 70_000),
    executeParallelCapture: (
      _url: string,
      _workDir: string,
      tasks: WorkerTask[],
      options: { format?: "jpeg" | "png"; largeRasterTiles?: boolean },
      _hook: unknown,
      signal: AbortSignal,
      onProgress: (progress: object) => void,
      _stream: unknown,
      cfg: { forceScreenshot?: boolean },
    ) => {
      capture.screenshots.push(cfg.forceScreenshot === true);
      capture.tileChoices.push(options.largeRasterTiles);
      return runScriptedAttempt(
        tasks,
        engine.frameFileExtension(options.format),
        signal,
        onProgress,
      );
    },
  };
});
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
      hasShaderTransitions: capture.shaderTransitions,
      renderModeHints: { reasons: [] },
    },
    composition: { width: 16, height: 16, duration: 40 / 30, videos: [], images: [], audios: [] },
    deviceScaleFactor: 1,
    outputWidth: 16,
    outputHeight: 16,
    compileOnlyMs: 0,
    forceScreenshot: capture.scripts[0] !== "damaged",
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
    browserProbeMs: capture.probeMs,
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
  runAudioStage: async ({ workDir }: { workDir: string }) => ({
    audioOutputPath: join(workDir, "audio.wav"),
    hasAudio: false,
    audioProcessMs: 0,
  }),
}));
vi.mock("./render/captureCost.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/captureCost.js")>()),
  resolveRenderWorkerCount: () => capture.workerCount,
}));
// Records every attempt a stage opens on its stall rule, so a test can see the rule trip.
vi.mock("./render/observability.js", async (importOriginal) => {
  const observability = await importOriginal<typeof import("./render/observability.js")>();
  return {
    ...observability,
    observeRenderStage: ((recorder, phase, data, fn, options) =>
      observability.observeRenderStage(
        recorder,
        phase,
        data,
        (openAttempt) =>
          fn((parent) => {
            const attempt = openAttempt(parent);
            capture.stageAttempts.push(attempt);
            return attempt;
          }),
        options,
      )) as typeof observability.observeRenderStage,
  };
});
vi.mock("./render/stages/captureEncoder.js", () => ({
  spawnCaptureEncoder: async () => ({
    writeFrame: async () => true,
    close: async () => ({ success: true, durationMs: 0, drainWaitMs: 0 }),
    getExitStatus: () => "running",
    getExitError: () => undefined,
  }),
}));
vi.mock("./render/stages/captureHdrStage.js", () => ({
  runCaptureHdrStage: (input: { abortSignal: AbortSignal }) => {
    capture.hdrSignal = input.abortSignal;
    return block(new Promise<never>(() => {}));
  },
}));
vi.mock("./render/stages/encodeStage.js", () => ({
  canEncodeWhileCapturing: () => false,
  runEncodeStage: async ({ outputPath }: { outputPath: string }) => {
    mkdirSync(outputPath, { recursive: true });
    for (let frame = 1; frame <= 40; frame++) {
      writeFileSync(join(outputPath, formatCaptureFrameName(frame, "png")), "encoded");
    }
    return { encodeMs: 0 };
  },
}));
vi.mock("./render/perfSummary.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/perfSummary.js")>()),
  buildRenderPerfSummary: (..._args: unknown[]) => ({}),
}));

const PENDING = Symbol("pending");
const dirs: string[] = [];
// A test over SLOW_TEST_MS prints where its real time went, so a slow CI run names the step.
const SLOW_TEST_MS = 2_000;
// A render's cold start (module loads, temp dirs) can take over a second on a loaded CI runner. Fake time that
// moves before the first attempt is held spends the test's window early. Kept under vitest's 5 s test timeout.
const START_BUDGET_MS = 4_000;
const spent = new Map<string, number>();
let testStarted = 0;
let budgetRanOut = 0;
async function timed<T>(step: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await run();
  } finally {
    spent.set(step, (spent.get(step) ?? 0) + performance.now() - started);
  }
}
function resetCapture(): void {
  capture.scripts = [];
  capture.calls = 0;
  capture.retriedWithWorkers = [];
  capture.tileChoices = [];
  capture.screenshots = [];
  capture.hdrSignal = undefined;
  capture.shaderTransitions = false;
  capture.workerCount = 4;
  capture.blocked = 0;
  capture.probeMs = 0;
  capture.sequentialDead = false;
  capture.streamSessions = 0;
  capture.slowFreshSessionMs = 0;
  capture.riskFrame = undefined;
  capture.riskCaptureMs = 0;
  capture.stageAttempts = [];
}
// A worker's first render pays a one-time start-up cost: tens of ms on an idle host, up to 6 s on a loaded CI
// runner. One finished render here pays it outside the tests, so each test's 5 s covers only its own rule.
beforeAll(async () => {
  resetCapture();
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  capture.scripts = [{ firstFrameAfterMs: 1_000, frameEveryMs: 1_000 }];
  const outcome = startRender();
  await runFor(60_000, outcome);
  await settled(outcome);
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  spent.clear();
  testStarted = performance.now();
  budgetRanOut = 0;
  resetCapture();
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
});
afterEach((context) => {
  const total = performance.now() - testStarted;
  if (total > SLOW_TEST_MS) {
    const steps = [...spent].map(([step, ms]) => `${step} ${Math.round(ms)} ms`).join(", ");
    console.warn(`[stall test] ${context.task.name}: ${Math.round(total)} ms (${steps})`);
  }
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Starts a render; `outcome()` is "completed", the thrown error, or PENDING. */
function startRender(
  progressSink?: ProgressCallback,
  format: "png-sequence" | "mp4" = "png-sequence",
): () => unknown {
  const root = mkdtempSync(join(tmpdir(), "hf-stage-stall-"));
  dirs.push(root);
  writeFileSync(join(root, "index.html"), "<div></div>");
  const job = createRenderJob({
    fps: 30,
    quality: "draft",
    format,
    hdrMode: "force-sdr",
    producerConfig: resolveConfig({ enablePageSideCompositing: false }),
    logger: {
      info() {},
      error() {},
      debug() {},
      warn(message: string, meta?: Record<string, unknown>) {
        if (message.includes("retrying missing frames")) {
          capture.retriedWithWorkers.push(meta?.toWorkers as number);
        }
      },
    },
  });
  let settled: unknown = PENDING;
  void executeRenderJob(job, root, join(root, "frames"), progressSink).then(
    () => (settled = "completed"),
    (error: unknown) => (settled = error),
  );
  return () => settled;
}

async function ioTurns(): Promise<void> {
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** Real file IO after the last frame takes a varying number of turns: wait for the render to settle. */
async function settled(outcome: () => unknown): Promise<unknown> {
  await timed("settle", async () => {
    for (let turn = 0; turn < 20_000 && outcome() === PENDING; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
  return outcome();
}

/** Real file IO outlasts any fixed number of turns on a slow host: wait, within a budget, until an attempt is held. */
async function untilHeld(outcome: () => unknown, budget: { ms: number }): Promise<void> {
  const started = performance.now();
  while (
    outcome() === PENDING &&
    capture.blocked === 0 &&
    performance.now() - started < budget.ms
  ) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  budget.ms -= performance.now() - started;
  if (outcome() === PENDING && capture.blocked === 0) budgetRanOut += 1;
}

/** Jumps fake time to the next timer while the scripted attempt waits, with real IO between steps. */
async function runFor(ms: number, outcome: () => unknown): Promise<void> {
  await timed("wait for held", () => untilHeld(outcome, { ms: START_BUDGET_MS }));
  const budget = { ms: 1_000 };
  for (let elapsed = 0; elapsed < ms && outcome() === PENDING; ) {
    await timed("io turns", ioTurns);
    await timed("wait for held", () => untilHeld(outcome, budget));
    const before = Date.now();
    await timed("advance timers", () => vi.advanceTimersToNextTimerAsync());
    const jumped = Date.now() - before;
    if (jumped > 0) elapsed += jumped;
    else {
      await timed("advance timers", () => vi.advanceTimersByTimeAsync(1_000));
      elapsed += 1_000;
    }
  }
  await timed("io turns", ioTurns);
}

it("retries a stalled attempt on fewer workers, with a fresh window, and the render completes", async () => {
  capture.scripts = ["stall", { firstFrameAfterMs: 200_000, frameEveryMs: 1_000 }];
  const outcome = startRender();
  await runFor(400_000, outcome);
  expect(capture.retriedWithWorkers).toEqual([2]);
  expect(await settled(outcome)).toBe("completed");
});

it("gives each retry batch its own first-frame window", async () => {
  // Four missing ranges on two workers: two batches; the second pool lands its first frame after 100 s.
  capture.scripts = [
    "spread",
    { firstFrameAfterMs: 1_000, frameEveryMs: 1_000 },
    { firstFrameAfterMs: 100_000, frameEveryMs: 1_000 },
  ];
  const outcome = startRender();
  await runFor(600_000, outcome);
  expect(capture.retriedWithWorkers).toEqual([2]);
  expect(capture.calls).toBe(3);
  expect(await settled(outcome)).toBe("completed");
});

it("fails typed and non-retryable once every attempt down the ladder stalls", async () => {
  const outcome = startRender();
  await runFor(3 * (3_000 + 60_000 + 5_000) + 10_000, outcome);
  expect(capture.retriedWithWorkers).toEqual([2, 1]);
  expect(outcome()).toMatchObject({
    name: "RenderStageStalledError",
    code: "RENDER_STAGE_STALLED",
    owner: "system",
    retryable: false,
  });
  // A render on the user's own machine keeps Chrome's own tiles on every retry.
  expect(capture.tileChoices).toEqual([undefined, undefined, undefined]);
});

it("never kills a capture that keeps landing frames", async () => {
  capture.scripts = [{ firstFrameAfterMs: 250_000, frameEveryMs: 50_000 }];
  const outcome = startRender();
  await runFor(250_000 + 40 * 50_000 + 10_000, outcome);
  expect(capture.calls).toBe(1);
  expect(await settled(outcome)).toBe("completed");
});

it("fails a sequential disk capture at the first frame after its window ran out", async () => {
  capture.workerCount = 1;
  const outcome = startRender();
  await runFor(3_000 + 70_000 + 5_000, outcome);
  expect(outcome()).toMatchObject({ code: "RENDER_STAGE_STALLED", retryable: false });
});

it("fails a disk capture whose worker Chrome never answers, even after the attempt is aborted", async () => {
  capture.scripts = ["dead", "dead", "dead"];
  const outcome = startRender();
  await runFor(3_000 + 2 * (60_000 + 5_000) + 10_000, outcome);
  expect(outcome()).toMatchObject({ code: "RENDER_STAGE_STALLED", retryable: false });
});

// fails without the fix: the streaming watchdog tripped, then waited forever on a worker Chrome never answered.
it("fails a streaming capture whose worker Chrome never answers, even after the attempt is aborted", async () => {
  vi.stubEnv("HF_DE_PARALLEL_STREAM", "true");
  onTestFinished(() => void vi.unstubAllEnvs());
  capture.scripts = ["dead", "dead", "dead"];
  const outcome = startRender(undefined, "mp4");
  await runFor(3_000 + 2 * (60_000 + 5_000) + 10_000, outcome);
  expect(outcome()).toMatchObject({ code: "RENDER_STAGE_STALLED" });
});

it("fails a sequential disk capture whose frame Chrome never answers", async () => {
  capture.workerCount = 1;
  capture.sequentialDead = true;
  const outcome = startRender();
  await runFor(3_000 + 2 * (60_000 + 5_000) + 10_000, outcome);
  expect(outcome()).toMatchObject({ code: "RENDER_STAGE_STALLED", retryable: false });
});

// fails without the fix: the stage rule failed a sequential resume whose fresh session took longer than one window.
it("lets a one-worker streaming capture resume on a fresh session slower than one stall window", async () => {
  capture.workerCount = 1;
  capture.slowFreshSessionMs = 90_000;
  let streamed = 0;
  const outcome = startRender((job) => {
    const frame = /^Streaming frame (\d+)\//.exec(job.currentStage ?? "");
    if (frame) streamed = Number(frame[1]);
  }, "mp4");
  await runFor(3_000 + 70_000 + 90_000 + 40_000 + 10_000, outcome);
  expect(capture.streamSessions).toBe(2);
  expect(streamed).toBe(40);
  expect(outcome()).not.toMatchObject({ code: "RENDER_STAGE_STALLED" });
});

it("finishes a one-worker frame whose screenshot session opens slowly, then captures", async () => {
  vi.stubEnv("HF_DE_BATCH", "1");
  onTestFinished(() => void vi.unstubAllEnvs());
  capture.workerCount = 1;
  capture.riskFrame = 5;
  capture.slowFreshSessionMs = 40_000;
  capture.riskCaptureMs = 30_000;
  let streamed = 0;
  const outcome = startRender((job) => {
    const frame = /^Streaming frame (\d+)\//.exec(job.currentStage ?? "");
    if (frame) streamed = Number(frame[1]);
  }, "mp4");
  await runFor(5_000 + 40_000 + 30_000 + 40_000 + 10_000, outcome);
  expect(streamed).toBe(40);
  expect(outcome()).not.toMatchObject({ code: "RENDER_STAGE_STALLED" });
});

it("fails an HDR capture that stops, the only attempt it has, and aborts that attempt", async () => {
  capture.shaderTransitions = true;
  const outcome = startRender(undefined, "mp4");
  await runFor(300_000 + 10_000, outcome);
  expect(capture.hdrSignal?.aborted).toBe(true);
  await runFor(60_000 + 10_000, outcome);
  expect(outcome()).toMatchObject({ code: "RENDER_STAGE_STALLED" });
});

it("does not fail a capture that landed every frame for the work that follows its last frame", async () => {
  capture.scripts = [{ firstFrameAfterMs: 1_000, frameEveryMs: 1_000, tailMs: 130_000 }];
  const outcome = startRender();
  await runFor(40 * 1_000 + 130_000 + 10_000, outcome);
  expect(capture.retriedWithWorkers).toEqual([]);
  expect(await settled(outcome)).toBe("completed");
});

it("recaptures complete files when a failed comparison arrives after the tail abort", async () => {
  vi.stubEnv("PRODUCER_EXPERIMENTAL_FAST_CAPTURE", "true");
  vi.stubEnv("PRODUCER_FORCE_SCREENSHOT", "false");
  vi.stubEnv("PRODUCER_LOW_MEMORY_MODE", "false");
  onTestFinished(() => void vi.unstubAllEnvs());
  capture.scripts = ["damaged", { firstFrameAfterMs: 1_000, frameEveryMs: 1_000 }];
  const outcome = startRender();
  await runFor(400_000, outcome);
  expect(await settled(outcome)).toBe("completed");
  expect(capture.screenshots).toEqual([false, true]);
});

it("still fails a capture whose tail outlasts the tail budget", async () => {
  capture.scripts = [{ firstFrameAfterMs: 1_000, frameEveryMs: 1_000, tailMs: 700_000 }];
  const outcome = startRender();
  await runFor(40 * 1_000 + 2 * 300_000 + 20_000, outcome);
  expect(outcome()).toMatchObject({ code: "RENDER_STAGE_STALLED", retryable: false });
});

it("waits for a first frame that comes after a start-up as slow as the probe's", async () => {
  capture.probeMs = 304_000;
  capture.scripts = [{ firstFrameAfterMs: 304_000, frameEveryMs: 1_000 }];
  const outcome = startRender();
  await runFor(304_000 + 40 * 1_000 + 10_000, outcome);
  expect(capture.retriedWithWorkers).toEqual([]);
  expect(await settled(outcome)).toBe("completed");
});

it("after a slow start, still retries a capture that stops once frames flow, on the same window", async () => {
  capture.probeMs = 304_000;
  capture.scripts = ["stall", { firstFrameAfterMs: 1_000, frameEveryMs: 1_000 }];
  const outcome = startRender();
  await runFor(3_000 + 60_000 + 10_000, outcome);
  expect(capture.retriedWithWorkers).toEqual([2]);
});

it("with no probe start-up, treats a first frame later than 300 s as a stall", async () => {
  capture.scripts = [{ firstFrameAfterMs: 400_000, frameEveryMs: 1_000 }];
  const outcome = startRender();
  await runFor(290_000, outcome);
  expect(outcome()).toBe(PENDING);
  await runFor(20_000 + 60_000 + 10_000, outcome);
  expect(await settled(outcome)).toMatchObject({ code: "RENDER_STAGE_STALLED" });
});

it("never waits past the ceiling for a first frame, however slow the probe was", async () => {
  capture.probeMs = 600_000;
  capture.scripts = [{ firstFrameAfterMs: 1_300_000, frameEveryMs: 1_000 }];
  const outcome = startRender();
  await runFor(880_000, outcome);
  expect(outcome()).toBe(PENDING);
  await runFor(30_000 + 60_000 + 10_000, outcome);
  expect(await settled(outcome)).toMatchObject({ code: "RENDER_STAGE_STALLED" });
});

it.each([
  [undefined, 300_000],
  [0, 300_000],
  [Number.NaN, 300_000],
  [100_000, 300_000],
  [304_000, 608_000],
  [600_000, 900_000],
])("gives a probe start-up of %s ms a first-frame window of %s ms", (probeMs, windowMs) => {
  expect(firstFrameWindowMs(probeMs)).toBe(windowMs);
});

it("completes even when the progress sink never drains", async () => {
  capture.scripts = [{ firstFrameAfterMs: 1_000, frameEveryMs: 1_000 }];
  const sinkNeverDrains: ProgressCallback = () => new Promise<void>(() => {});
  // The render then waits out the flush's fake timeout: held, so fake time jumps to it at once.
  const flush = OrderedRenderEventPublisher.prototype.flush;
  const held = vi
    .spyOn(OrderedRenderEventPublisher.prototype, "flush")
    .mockImplementation(function (this: OrderedRenderEventPublisher) {
      return block(flush.call(this));
    });
  onTestFinished(() => held.mockRestore());
  const outcome = startRender(sinkNeverDrains);
  await runFor(120_000, outcome);
  expect(await settled(outcome)).toBe("completed");
  expect(budgetRanOut).toBe(0);
});
