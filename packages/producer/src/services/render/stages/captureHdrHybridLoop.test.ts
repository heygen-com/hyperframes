import { createCaptureSession, PageScriptBusyError } from "@hyperframes/engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShaderBlendRequest } from "../../shaderTransitionWorkerPool.js";
import { compositeHdrFrame } from "../../hdrCompositor.js";
import { type HybridLoopInput, runHybridLayeredFrameLoop } from "./captureHdrHybridLoop.js";
import {
  captureTransitionFrameOnWorker,
  seekInjectAndQueryStacking,
} from "./captureHdrFrameShared.js";

vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  createCaptureSession: vi.fn(async () => ({ page: {} })),
  initializeSession: vi.fn(async () => {}),
  initLayeredBackground: vi.fn(async () => {}),
  closeCaptureSession: vi.fn(async () => {}),
}));
vi.mock("./captureHdrFrameShared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./captureHdrFrameShared.js")>()),
  captureTransitionFrameOnWorker: vi.fn(async () => {}),
  seekInjectAndQueryStacking: vi.fn(async () => ({})),
}));
vi.mock("../../hdrCompositor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hdrCompositor.js")>()),
  compositeHdrFrame: vi.fn(async () => {}),
}));

let blendsInFlight = 0;
let blendsInFlightAtTerminate: number | undefined;
let failBlend = (_call: number) => false;
let blendCalls = 0;
const pool = {
  size: 2,
  run: vi.fn(async (req: ShaderBlendRequest) => {
    const call = ++blendCalls;
    blendsInFlight++;
    try {
      await new Promise((r) => setTimeout(r, 5));
      if (failBlend(call)) throw new Error("blend failed");
      return { bufferA: req.bufferA, bufferB: req.bufferB, output: req.output };
    } finally {
      blendsInFlight--;
    }
  }),
  terminate: vi.fn(async () => {
    blendsInFlightAtTerminate = blendsInFlight;
  }),
};
vi.mock("../../shaderTransitionWorkerPool.js", () => ({
  createShaderTransitionWorkerPool: vi.fn(async () => pool),
}));

function loopInput(overrides: {
  writeFrame?: (frame: number) => boolean;
  assertNotAborted?: () => void;
  firstFrame?: number;
}): HybridLoopInput {
  const first = overrides.firstFrame ?? 0;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  let frame = 0;
  const input = {
    job: {
      config: { fps: { num: 30, den: 1 } },
      totalFrames: 16,
      framesRendered: 0,
      ...(first && { frameWindow: { startFrame: first, endFrame: first + 16 } }),
    },
    cfg: {},
    log,
    framesDir: "/tmp/unused",
    width: 1,
    height: 1,
    totalFrames: 16,
    nativeHdrIds: new Set<string>(),
    keepsBackground: true,
    nativeHdrImageIds: new Set<string>(),
    hdrCompositeCtx: {},
    hdrPerf: undefined,
    hdrEncoder: {
      writeFrame: async () => (overrides.writeFrame ?? (() => true))(frame++),
      getExitError: () => "encoder exited",
    },
    domSession: { page: {} },
    fileServer: { url: "http://127.0.0.1:0" },
    buildCaptureOptions: () => ({}),
    createRenderVideoFrameInjector: () => undefined,
    transitionRanges: [
      {
        time: 0,
        duration: 0.5,
        shader: "crossfade",
        ease: "",
        fromScene: "a",
        toScene: "b",
        startFrame: first + 2,
        endFrame: first + 13,
      },
    ],
    sceneElements: { a: ["a"], b: ["b"] },
    compositeTransfer: "srgb",
    hdrTargetTransfer: undefined,
    workerCount: 2,
    debugDumpEnabled: false,
    debugDumpDir: null,
    assertNotAborted: overrides.assertNotAborted ?? (() => {}),
  };
  // The loop only touches the fields above; the rest of each type is not needed here.
  return input as unknown as HybridLoopInput;
}

describe("runHybridLayeredFrameLoop failures with 2 workers", () => {
  const escaped: unknown[] = [];
  const onUnhandled = (reason: unknown) => escaped.push(reason);
  beforeEach(() => {
    escaped.length = 0;
    blendCalls = 0;
    blendsInFlight = 0;
    blendsInFlightAtTerminate = undefined;
    failBlend = () => false;
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  it("uses the second worker's busy verdict when its page closes", async () => {
    const busy = new PageScriptBusyError(5_000);
    vi.mocked(createCaptureSession).mockResolvedValueOnce({
      page: {},
      pageUnresponsive: busy,
    } as Awaited<ReturnType<typeof createCaptureSession>>);
    vi.mocked(captureTransitionFrameOnWorker).mockRejectedValueOnce(new Error("Target closed"));
    await expect(runHybridLayeredFrameLoop(loopInput({}))).rejects.toBe(busy);
  });

  it("keeps an independent worker failure beside a busy page", async () => {
    const input = loopInput({});
    Object.assign(input.domSession, { pageUnresponsive: new PageScriptBusyError(5_000) });
    const other = new Error("disk is full");
    vi.mocked(seekInjectAndQueryStacking).mockRejectedValueOnce(input.domSession.pageUnresponsive);
    vi.mocked(captureTransitionFrameOnWorker).mockImplementationOnce(async () => {
      await Promise.resolve();
      throw other;
    });
    await expect(runHybridLayeredFrameLoop(input)).rejects.toBe(other);
  });

  it("preserves an encoder exit when the second worker's page goes busy during a write", async () => {
    const session = { page: {} } as Awaited<ReturnType<typeof createCaptureSession>>;
    vi.mocked(createCaptureSession).mockResolvedValueOnce(session);
    const input = loopInput({
      writeFrame: (frame) => {
        if (frame !== 14) return true;
        session.pageUnresponsive = new PageScriptBusyError(5_000);
        return false;
      },
    });
    await expect(runHybridLayeredFrameLoop(input)).rejects.toThrow(/Streaming encoder exited/);
  });

  it("writes every frame and settles every blend when nothing fails", async () => {
    const input = loopInput({});
    await runHybridLayeredFrameLoop(input);
    expect(input.job.framesRendered).toBe(16);
    expect(blendsInFlightAtTerminate).toBe(0);
    expect(escaped).toEqual([]);
  });

  it("seeks film frames and finds the film's transition inside a window", async () => {
    vi.mocked(seekInjectAndQueryStacking).mockClear();
    vi.mocked(captureTransitionFrameOnWorker).mockClear();
    const input = loopInput({ firstFrame: 100 });
    await runHybridLayeredFrameLoop(input);
    expect(input.job.framesRendered).toBe(16);
    const transitions = vi
      .mocked(captureTransitionFrameOnWorker)
      .mock.calls.map(([args]) => args as { frameIdx: number; time: number });
    const normalTimes = vi.mocked(seekInjectAndQueryStacking).mock.calls.map((call) => call[1]);
    const seekedFrames = [...normalTimes, ...transitions.map((t) => t.time)]
      .map((time) => Math.round(Number(time) * 30))
      .sort((a, b) => a - b);
    expect(seekedFrames).toEqual(Array.from({ length: 16 }, (_, k) => 100 + k));
    expect(transitions.map((t) => t.frameIdx).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 12 }, (_, k) => 102 + k),
    );
  });

  it("pairs each worker's own beforeCaptureHook with its session on normal frames", async () => {
    vi.mocked(compositeHdrFrame).mockClear();
    const primaryHook = vi.fn(async () => {});
    const workerHook = vi.fn(async () => {});
    const workerSession = {
      page: { worker: 1 },
      onBeforeCapture: workerHook,
    } as unknown as Awaited<ReturnType<typeof createCaptureSession>>;
    vi.mocked(createCaptureSession).mockResolvedValueOnce(workerSession);
    const input = loopInput({});
    Object.assign(input.domSession, { page: { worker: 0 }, onBeforeCapture: primaryHook });
    Object.assign(input.hdrCompositeCtx, {
      domSession: input.domSession,
      beforeCaptureHook: primaryHook,
    });

    await runHybridLayeredFrameLoop(input);

    const calls = vi.mocked(compositeHdrFrame).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const workerCalls = calls.filter(([ctx]) => ctx.domSession === workerSession);
    expect(workerCalls.length).toBeGreaterThan(0);
    for (const [ctx] of calls) {
      expect(ctx.beforeCaptureHook).toBe(ctx.domSession.onBeforeCapture);
    }
  });

  let aborts = 0;
  it.each([
    {
      name: "a blend fails",
      setup: () => {
        failBlend = (call) => call === 2;
        return loopInput({});
      },
      error: /blend failed/,
    },
    {
      name: "the encoder exits",
      setup: () => loopInput({ writeFrame: (frame) => frame < 5 }),
      error: /Streaming encoder exited/,
    },
    {
      name: "the render is cancelled mid-transition",
      setup: () => {
        aborts = 0;
        return loopInput({
          assertNotAborted: () => {
            if (++aborts === 9) throw new Error("render cancelled");
          },
        });
      },
      error: /render cancelled/,
    },
  ])(
    "$name: the loop fails with it, settles every blend, and leaves no rejection unobserved",
    async ({ setup, error }) => {
      await expect(runHybridLayeredFrameLoop(setup())).rejects.toThrow(error);
      await new Promise((r) => setTimeout(r, 50));
      expect(escaped).toEqual([]);
      expect(blendsInFlightAtTerminate).toBe(0);
    },
  );
});
