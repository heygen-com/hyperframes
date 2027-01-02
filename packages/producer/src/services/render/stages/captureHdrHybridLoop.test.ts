import {
  closeCaptureSession,
  createCaptureSession,
  initializeSession,
  PageScriptBusyError,
} from "@hyperframes/engine";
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
  writeFrame?: (frame: number, buf?: Buffer) => boolean;
  assertNotAborted?: () => void;
  firstFrame?: number;
  workerCount?: number;
  totalFrames?: number;
  transitionRanges?: HybridLoopInput["transitionRanges"];
}): HybridLoopInput {
  const first = overrides.firstFrame ?? 0;
  const totalFrames = overrides.totalFrames ?? 16;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  let frame = 0;
  const input = {
    job: {
      config: { fps: { num: 30, den: 1 } },
      totalFrames,
      framesRendered: 0,
      ...(first && { frameWindow: { startFrame: first, endFrame: first + totalFrames } }),
    },
    cfg: {},
    log,
    framesDir: "/tmp/unused",
    width: 1,
    height: 1,
    totalFrames,
    nativeHdrIds: new Set<string>(),
    keepsBackground: true,
    nativeHdrImageIds: new Set<string>(),
    hdrCompositeCtx: {},
    hdrPerf: undefined,
    hdrEncoder: {
      writeFrame: async (buf?: Buffer) => (overrides.writeFrame ?? (() => true))(frame++, buf),
      getExitError: () => "encoder exited",
    },
    domSession: { page: {} },
    fileServer: { url: "http://127.0.0.1:0" },
    buildCaptureOptions: () => ({}),
    createRenderVideoFrameInjector: () => undefined,
    transitionRanges: overrides.transitionRanges ?? [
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
    workerCount: overrides.workerCount ?? 2,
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
    vi.mocked(createCaptureSession).mockImplementation(async () => ({ page: {} }) as never);
    vi.mocked(initializeSession).mockImplementation(async () => {});
    vi.mocked(closeCaptureSession).mockClear();
    vi.mocked(captureTransitionFrameOnWorker).mockImplementation(async () => {});
    vi.mocked(seekInjectAndQueryStacking).mockImplementation(async () => [] as never);
    vi.mocked(compositeHdrFrame).mockImplementation(async () => {});
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  it("uses the second worker's busy verdict when its page closes", async () => {
    const busy = new PageScriptBusyError(5_000);
    const second = { page: {}, pageUnresponsive: busy } as Awaited<
      ReturnType<typeof createCaptureSession>
    >;
    vi.mocked(createCaptureSession).mockResolvedValueOnce(second);
    vi.mocked(captureTransitionFrameOnWorker).mockImplementation(async (args) => {
      if (args.session === second) throw new Error("Target closed");
    });
    await expect(runHybridLayeredFrameLoop(loopInput({}))).rejects.toBe(busy);
  });

  it("keeps an independent worker failure beside a busy page", async () => {
    const input = loopInput({});
    Object.assign(input.domSession, { pageUnresponsive: new PageScriptBusyError(5_000) });
    const other = new Error("disk is full");
    vi.mocked(seekInjectAndQueryStacking).mockImplementation(async (page) => {
      if (page === input.domSession.page) throw input.domSession.pageUnresponsive;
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

describe("runHybridLayeredFrameLoop parallel worker scheduling and launch", () => {
  beforeEach(() => {
    vi.mocked(createCaptureSession).mockImplementation(async () => ({ page: {} }) as never);
    vi.mocked(initializeSession).mockImplementation(async () => {});
    vi.mocked(closeCaptureSession).mockClear();
    vi.mocked(captureTransitionFrameOnWorker).mockImplementation(async () => {});
    vi.mocked(seekInjectAndQueryStacking).mockImplementation(async () => [] as never);
    vi.mocked(compositeHdrFrame).mockImplementation(async () => {});
  });

  it("keeps all workers capturing concurrently instead of serializing behind the reorder buffer", async () => {
    let activePostFirstWave = 0;
    let peakPostFirstWave = 0;
    const written: number[] = [];
    vi.mocked(seekInjectAndQueryStacking).mockImplementation(async (_page, time) => {
      const idx = Math.round(Number(time) * 30);
      if (idx >= 4) {
        activePostFirstWave += 1;
        peakPostFirstWave = Math.max(peakPostFirstWave, activePostFirstWave);
      }
      await new Promise((r) => setTimeout(r, 15));
      if (idx >= 4) activePostFirstWave -= 1;
      return [] as never;
    });
    vi.mocked(compositeHdrFrame).mockImplementation(async (_ctx, canvas, time) => {
      canvas.writeUInt16LE(Math.round(Number(time) * 30), 0);
    });
    const input = loopInput({
      workerCount: 4,
      totalFrames: 16,
      transitionRanges: [],
      writeFrame: (_seq, buf) => {
        written.push(buf!.readUInt16LE(0));
        return true;
      },
    });
    await runHybridLayeredFrameLoop(input);
    expect(peakPostFirstWave).toBe(4);
    expect(written).toEqual(Array.from({ length: 16 }, (_, i) => i));
  });

  it("launches extra worker sessions concurrently and closes every created session on init failure", async () => {
    let activeStarts = 0;
    let peakStarts = 0;
    const created: Array<{ page: object }> = [];
    vi.mocked(createCaptureSession).mockImplementation(async () => {
      activeStarts += 1;
      peakStarts = Math.max(peakStarts, activeStarts);
      await new Promise((r) => setTimeout(r, 15));
      activeStarts -= 1;
      const session = { page: { idx: created.length } };
      created.push(session);
      return session as never;
    });
    let initCalls = 0;
    vi.mocked(initializeSession).mockImplementation(async () => {
      if (++initCalls === 2) throw new Error("init failed");
    });

    await expect(
      runHybridLayeredFrameLoop(loopInput({ workerCount: 4, totalFrames: 16 })),
    ).rejects.toThrow(/init failed/);

    expect(peakStarts).toBe(3);
    expect(created).toHaveLength(3);
    expect(vi.mocked(closeCaptureSession)).toHaveBeenCalledTimes(3);
  });

  it("prefers an independent launch failure over a sibling worker's PageScriptBusyError", async () => {
    const busy = new PageScriptBusyError(5_000);
    const closed = new Error("Target closed");
    let idx = 0;
    vi.mocked(createCaptureSession).mockImplementation(async () => {
      const id = ++idx;
      return { page: { id }, ...(id === 1 ? { pageUnresponsive: busy } : {}) } as never;
    });
    vi.mocked(initializeSession).mockImplementation(async (session) => {
      const id = (session.page as { id?: number }).id;
      if (id === 1) throw new Error("timeout waiting for page");
      if (id === 2) throw closed;
    });

    await expect(
      runHybridLayeredFrameLoop(loopInput({ workerCount: 4, totalFrames: 16 })),
    ).rejects.toBe(closed);
    expect(vi.mocked(closeCaptureSession)).toHaveBeenCalledTimes(3);
  });
});
