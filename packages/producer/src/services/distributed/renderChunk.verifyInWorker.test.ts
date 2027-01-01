import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BeginFrameWarmupError, type CaptureSession } from "@hyperframes/engine";
import {
  createSharedBoxMeasure,
  distributedCaptureSessionDependencies as browser,
  renderChunk,
  runCaptureWithScreenshotFallback,
} from "./renderChunk.js";

// Entry: renderChunk on a BeginFrame chunk with 4 workers. The capture stage is a stand-in that calls the
// check worker 0 would run on its own session; the BeginFrame liveness verdict is a fake the test sets.
const probe = vi.hoisted(() => ({ liveness: undefined as undefined | (() => Promise<boolean>) }));
const stage = vi.hoisted(() => ({
  calls: [] as {
    screenshot: boolean;
    verify: ((session: unknown) => Promise<void>) | undefined;
    prepare: ((session: unknown, worker: unknown) => Promise<void>) | undefined;
    landed?: (frame: { index: number; path: string }) => void;
  }[],
  run: undefined as
    | undefined
    | ((
        call: number,
        input: {
          observedModes?: { frame: (mode: string) => void };
          buildCaptureOptions: () => { onSetupPassed?: () => void };
          abortSignal?: AbortSignal;
        },
      ) => Promise<never>),
}));

vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  probeBeginFrameLiveness: () => probe.liveness?.(),
}));
vi.mock("../render/stages/captureStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../render/stages/captureStage.js")>()),
  runCaptureStage: (input: {
    plan: { forceScreenshot: boolean };
    buildCaptureOptions: () => { onSetupPassed?: () => void };
    abortSignal?: AbortSignal;
    observedModes?: { frame: (mode: string) => void };
    verifyFirstSession?: (session: unknown) => Promise<void>;
    prepareSession?: (session: unknown, worker: unknown) => Promise<void>;
    onFrameLanded?: (frame: { index: number; path: string }) => void;
  }) => {
    stage.calls.push({
      screenshot: input.plan.forceScreenshot,
      verify: input.verifyFirstSession,
      prepare: input.prepareSession,
      landed: input.onFrameLanded,
    });
    return stage.run?.(stage.calls.length, input) ?? Promise.reject(new Error("no stage"));
  },
}));
vi.mock("../render/stages/encodeStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../render/stages/encodeStage.js")>()),
  canEncodeWhileCapturing: () => false,
}));
vi.mock("../fileServer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fileServer.js")>()),
  createFileServer: async () => ({ url: "http://127.0.0.1:1", port: 1, close: () => {} }),
}));
vi.mock("../render/stages/freezePlan.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../render/stages/freezePlan.js")>()),
  recomputePlanHashFromPlanDir: () => "plan-hash",
}));
vi.mock("./shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared.js")>()),
  readFfmpegVersion: async () => "ffmpeg-test",
}));

const STOP = new Error("stop after capture");
let planDir = "";

const firstWorkerSession = {
  page: {},
  launchCaptureMode: "beginframe",
  beginFrameTimeTicks: 0,
  beginFrameIntervalMs: 33,
};
const render = () => renderChunk(planDir, 0, join(planDir, "chunk.mp4"), { maxCaptureWorkers: 4 });

beforeEach(() => {
  stage.calls = [];
  stage.run = undefined;
  planDir = mkdtempSync(join(tmpdir(), "hf-chunk-overlap-"));
  const write = (path: string, value: unknown) =>
    writeFileSync(join(planDir, path), typeof value === "string" ? value : JSON.stringify(value));
  mkdirSync(join(planDir, "meta"));
  mkdirSync(join(planDir, "compiled"));
  write("plan.json", {
    planHash: "plan-hash",
    producerVersion: "test",
    ffmpegVersion: "ffmpeg-test",
    dimensions: { fpsNum: 30, fpsDen: 1, width: 16, height: 16, format: "mp4" },
  });
  write("meta/encoder.json", {
    browserGpuMode: "software",
    forceScreenshot: false,
    deviceScaleFactor: 1,
    encoder: "libx264-software",
    quality: "standard",
    runtimeEnv: {},
  });
  write("meta/chunks.json", [{ index: 0, startFrame: 0, endFrame: 240 }]);
  write("compiled/index.html", "<div></div>");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(planDir, { recursive: true, force: true });
});

function singleBrowser(first?: Error, second?: Error) {
  writeFileSync(
    join(planDir, "meta/chunks.json"),
    JSON.stringify([{ index: 0, startFrame: 0, endFrame: 1 }]),
  );
  const opens = vi.spyOn(browser, "createCaptureSession").mockImplementation(
    async (_url, _dir, _options, _hook, cfg) =>
      ({
        ...firstWorkerSession,
        launchCaptureMode: cfg?.forceScreenshot ? "screenshot" : "beginframe",
      }) as CaptureSession,
  );
  const verified = vi.spyOn(browser, "assertSwiftShader").mockResolvedValue(undefined);
  const closed = vi.spyOn(browser, "closeCaptureSession").mockResolvedValue(undefined);
  const init = vi.spyOn(browser, "initializeSession").mockImplementationOnce(async () => {
    if (!first) return;
    if (first instanceof BeginFrameWarmupError) opens.mock.calls[0]?.[2].onSetupPassed?.();
    throw first;
  });
  if (second) init.mockRejectedValueOnce(second);
  else init.mockResolvedValue(undefined);
  stage.run = async () => {
    throw STOP;
  };
  return { opens, verified, closed };
}

const closedTarget = new Error("Protocol error (HeadlessExperimental.beginFrame): Target closed");

it("a single browser that cannot warm up is closed and replaced by a verified screenshot browser", async () => {
  const { opens, verified, closed } = singleBrowser(new BeginFrameWarmupError(closedTarget));
  await expect(render()).rejects.toBe(STOP);
  expect(opens.mock.calls.map((args) => args[4]?.forceScreenshot)).toEqual([false, true]);
  expect(verified).toHaveBeenCalledTimes(2);
  expect(closed).toHaveBeenCalledTimes(1);
  expect(stage.calls.map((call) => call.screenshot)).toEqual([true]);
});

it("a single browser never retries the replacement", async () => {
  const second = new BeginFrameWarmupError(closedTarget);
  const { opens, closed } = singleBrowser(new BeginFrameWarmupError(closedTarget), second);
  await expect(render()).rejects.toBe(second);
  expect(opens).toHaveBeenCalledTimes(2);
  expect(closed).toHaveBeenCalledTimes(2);
});

it.each([
  closedTarget,
  new BeginFrameWarmupError(new Error("render_cancelled during HeadlessExperimental.beginFrame")),
  new BeginFrameWarmupError(
    new Error("Protocol error (HeadlessExperimental.beginFrame): Out of memory"),
  ),
])("leaves other setup errors, cancellation and memory errors alone: %s", async (failure) => {
  const { opens } = singleBrowser(failure);
  await expect(render()).rejects.toBe(failure);
  expect(opens).toHaveBeenCalledTimes(1);
});

it.each(["single", "parallel"])(
  "remembers passed setup across a %s warmup failure",
  async (mode) => {
    const second = Object.assign(new Error("setup rejected"), {
      code: "COMPOSITION_SETUP_REJECTED",
    });
    if (mode === "single") {
      singleBrowser(new BeginFrameWarmupError(closedTarget), second);
    } else {
      stage.run = async (call, input) => {
        if (call === 1) {
          input.buildCaptureOptions().onSetupPassed?.();
          throw new Error("[Parallel] Worker 0: HeadlessExperimental.beginFrame timed out");
        }
        throw second;
      };
    }
    await expect(render()).rejects.toBe(second);
    expect(second.code).toBeUndefined();
  },
);

it("does not open a replacement when cancelled during the single browser probe", async () => {
  const { opens } = singleBrowser();
  const controller = new AbortController();
  probe.liveness = async () => {
    controller.abort(STOP);
    return false;
  };
  const result = renderChunk(planDir, 0, join(planDir, "chunk.mp4"), { signal: controller.signal });
  await expect(result).rejects.toBe(STOP);
  expect(opens).toHaveBeenCalledTimes(1);
  expect(stage.calls).toHaveLength(0);
});

it("does not restart a cancelled parallel warmup", async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  stage.run = async (_call, input) => {
    received = input.abortSignal;
    controller.abort(STOP);
    throw new Error("HeadlessExperimental.beginFrame timed out");
  };
  const result = renderChunk(planDir, 0, join(planDir, "chunk.mp4"), {
    maxCaptureWorkers: 4,
    signal: controller.signal,
  });
  await expect(result).rejects.toBe(STOP);
  expect(stage.calls).toHaveLength(1);
  expect(received).toBe(controller.signal);
});

it("does not open a new browser if stopped while removing partial frames", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const capture = runCaptureWithScreenshotFallback({
    forceScreenshot: false,
    signal: controller.signal,
    run: async () => {
      attempts++;
      throw new Error("HeadlessExperimental.beginFrame timed out");
    },
    resetForScreenshotRetry: () => controller.abort(STOP),
  });
  await expect(capture).rejects.toBe(STOP);
  expect(attempts).toBe(1);
});

it("a parallel BeginFrame chunk is checked on worker 0's own session, with no separate probe browser", async () => {
  probe.liveness = async () => true;
  stage.run = async () => {
    await stage.calls[0]?.verify?.(firstWorkerSession);
    throw STOP;
  };
  expect(await render().catch((error: unknown) => error)).toBe(STOP);
  expect(stage.calls).toHaveLength(1);
  expect(stage.calls[0]?.verify).toBeTypeOf("function");
});

it("a probe that finds BeginFrame stalled sends the whole chunk to screenshot capture", async () => {
  probe.liveness = async () => false;
  stage.run = async (call) => {
    if (call === 1) {
      await stage.calls[0]?.verify?.(firstWorkerSession).catch((error: Error) => {
        throw new Error(`[Parallel] Capture failed: worker 0: ${error.message}`);
      });
    }
    throw STOP;
  };
  expect(await render().catch((error: unknown) => error)).toBe(STOP);
  expect(stage.calls.map((call) => call.screenshot)).toEqual([false, true]);
  expect(stage.calls[1]?.verify).toBeUndefined();
  // only the BeginFrame attempt has its workers measure
  expect(stage.calls.map((call) => call.prepare?.name)).toEqual(["measureShare", "rememberSetup"]);
});

it("a check that itself fails surfaces its own error, even one that looks like a BeginFrame failure, and is not retried", async () => {
  const failure = new Error("HeadlessExperimental.beginFrame: boom");
  probe.liveness = async () => {
    throw failure;
  };
  stage.run = async () => {
    await stage.calls[0]?.verify?.(firstWorkerSession).catch((error: Error) => {
      throw new Error(`[Parallel] Capture failed: worker 0: ${error.message}`);
    });
    throw STOP;
  };
  expect(await render().catch((error: unknown) => error)).toBe(failure);
  expect(stage.calls).toHaveLength(1);
});

it("a chunk whose first worker dies before its check still settles, failing with that error", async () => {
  const failure = new Error("Protocol error: Target closed");
  stage.run = async () => {
    throw failure;
  };
  expect(await render().catch((error: unknown) => error)).toBe(failure);
  expect(stage.calls).toHaveLength(1);
});

it("a BeginFrame failure before the check retries the chunk in screenshot mode and carries on instead of hanging", async () => {
  stage.run = async (call, input) => {
    if (call === 1) {
      throw new Error("[Parallel] Capture failed: worker 0: HeadlessExperimental.beginFrame boom");
    }
    input.observedModes?.frame("screenshot");
    return undefined as never;
  };
  const outcome = await render().catch((error: unknown) => error);
  expect(stage.calls.map((call) => call.screenshot)).toEqual([false, true]);
  // The screenshot attempt's capture passed, so the chunk went on to encode its (absent) frames.
  expect(outcome).toBeInstanceOf(Error);
  expect((outcome as Error).message).toContain("No frame files found");
});

it("a rejected setup is final for a multi-worker chunk only while none of its sessions has passed setup", async () => {
  const rejected = async (): Promise<never> => {
    throw Object.assign(new Error("setup rejected"), { code: "COMPOSITION_SETUP_REJECTED" });
  };
  const outcome = () => render().catch((thrown: unknown) => thrown);
  stage.run = rejected;
  expect(await outcome()).toMatchObject({ code: "COMPOSITION_SETUP_REJECTED" });

  // Worker 0's session passed setup and found BeginFrame stalled; the screenshot pool then rejects setup.
  probe.liveness = async () => false;
  stage.calls = [];
  stage.run = async (call) => {
    if (call === 2) return rejected();
    await stage.calls[0]?.prepare?.(firstWorkerSession, { workerId: 0, workerCount: 4 });
    await stage.calls[0]?.verify?.(firstWorkerSession);
    throw STOP;
  };
  expect(await outcome()).toMatchObject({ message: "setup rejected", code: undefined });
  // A pool that landed a frame passed setup, so the pool the same capture stage starts after it is not the first.
  stage.run = async () => {
    stage.calls.at(-1)?.landed?.({ index: 0, path: "frame_000000.jpg" });
    return rejected();
  };
  expect(await outcome()).toMatchObject({ message: "setup rejected", code: undefined });
});

it("a screenshot chunk with several workers remembers a session that passed setup before any frame landed", async () => {
  const locked = {
    browserGpuMode: "software",
    forceScreenshot: true,
    deviceScaleFactor: 1,
    encoder: "libx264-software",
    quality: "standard",
    runtimeEnv: {},
  };
  writeFileSync(join(planDir, "meta/encoder.json"), JSON.stringify(locked));
  const rejected = async (): Promise<never> => {
    throw Object.assign(new Error("setup rejected"), { code: "COMPOSITION_SETUP_REJECTED" });
  };
  const outcome = () => render().catch((thrown: unknown) => thrown);
  stage.run = rejected;
  expect(await outcome()).toMatchObject({ code: "COMPOSITION_SETUP_REJECTED" });

  // A worker passed setup, the pool died before its first frame, and the pool started after it rejects setup.
  stage.run = async () => {
    await stage.calls.at(-1)?.prepare?.(firstWorkerSession, { workerId: 0, workerCount: 4 });
    return rejected();
  };
  expect(await outcome()).toMatchObject({ message: "setup rejected", code: undefined });
  expect(stage.calls.map((call) => call.screenshot)).toEqual([true, true]);
});

const share = (width: number, fullSize: string[] = []) => ({
  largest: [["clip", { width, height: width / 2 }]] as [
    string,
    { width: number; height: number },
  ][],
  fullSize,
  everyFullSize: false,
});
const cost = { frames: 10, durationMs: 5 };

it("the workers' shares of the box measuring merge once every worker of the pool has reported", () => {
  const done = vi.fn();
  const boxes = createSharedBoxMeasure(done);
  boxes.add({ workerId: 0, workerCount: 2 }, share(400), cost);
  expect(done).not.toHaveBeenCalled();
  boxes.add({ workerId: 1, workerCount: 2 }, share(800), cost);
  expect(done).toHaveBeenCalledTimes(1);
  expect(Object.fromEntries(done.mock.calls[0]?.[0])).toEqual({
    clip: { width: 800, height: 400 },
  });
  expect(done.mock.calls[0]?.[1]).toMatchObject({ workers: 2, frames: 20, slowestShareMs: 5 });
});

it("a retried pool with fewer workers does not merge the shares of the pool before it", () => {
  const done = vi.fn();
  const boxes = createSharedBoxMeasure(done);
  boxes.add({ workerId: 1, workerCount: 4 }, share(800), cost);
  boxes.add({ workerId: 0, workerCount: 2 }, share(400), cost);
  expect(done).not.toHaveBeenCalled();
  boxes.add({ workerId: 1, workerCount: 2 }, share(300), cost);
  expect(Object.fromEntries(done.mock.calls[0]?.[0])).toEqual({
    clip: { width: 400, height: 200 },
  });
});

it("a worker lost before its share settles the chunk at full size, once, and later shares are dropped", () => {
  const done = vi.fn();
  const boxes = createSharedBoxMeasure(done);
  boxes.add({ workerId: 0, workerCount: 2 }, share(400), cost);
  boxes.fullSize();
  boxes.fullSize();
  boxes.add({ workerId: 1, workerCount: 2 }, share(800), cost);
  expect(done.mock.calls).toEqual([[undefined]]);
  expect(boxes.settled()).toBe(true);
});
