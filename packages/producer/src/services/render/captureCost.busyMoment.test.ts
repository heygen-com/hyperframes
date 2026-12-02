import { beforeEach, describe, expect, it, vi } from "vitest";
import { calculateOptimalWorkers, resolveConfig } from "@hyperframes/engine";
import {
  measureCaptureCostFromSession,
  resolveRenderWorkerCount,
  runCaptureCalibration,
} from "./captureCost.js";

// Each captured frame takes the next time in `frames`, or throws it.
const { state } = vi.hoisted(() => ({
  state: {
    frames: [] as (number | Error)[],
    captured: [] as number[],
    chromeCpuSeconds: 0,
    cpuReads: 0,
    gpuMode: "software" as "software" | "hardware",
    memorySamples: 0,
  },
}));
// Sized as on a 32-core, 64 GB host, whatever machine runs the test.
vi.mock("../../../../engine/src/services/systemMemory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../engine/src/services/systemMemory.js")>()),
  usableCpuCount: () => 32,
  cpuBudget: () => 32,
  getCgroupCpuLimit: () => null,
  getSystemTotalMb: () => 65_536,
}));
vi.mock("v8", async (importOriginal) => {
  const v8 = await importOriginal<typeof import("v8")>();
  const getHeapStatistics = () => ({ ...v8.getHeapStatistics(), heap_size_limit: 8 * 1024 ** 3 });
  return { ...v8, default: { ...v8, getHeapStatistics }, getHeapStatistics };
});
vi.mock("@hyperframes/engine", async (importOriginal) => {
  const engine = await importOriginal<typeof import("@hyperframes/engine")>();
  return {
    ...engine,
    resolveBrowserGpuMode: async () => state.gpuMode,
    createCaptureSession: async () => ({
      isInitialized: true,
      browserConsoleBuffer: [],
      browser: { target: () => ({ createCDPSession: async () => ({}) }) },
      chromeMemory: {
        sampleOnce: async () => {
          state.memorySamples += 1;
        },
        stats: () => ({ rssLastMb: 420, samples: state.memorySamples }),
      },
    }),
    closeCaptureSession: async () => {},
    captureFrameToBuffer: async (_session: unknown, frameIndex: number) => {
      const next = state.frames.shift();
      if (next === undefined) throw new Error("no frame time left");
      if (next instanceof Error) throw next;
      state.captured.push(frameIndex);
      vi.advanceTimersByTime(next);
      return { buffer: Buffer.alloc(1), captureTimeMs: next };
    },
    // Chrome's CPU, read before and after the samples: `chromeCpuSeconds` used in between.
    readChromeCpuSeconds: async () =>
      new Map([[1, state.cpuReads++ % 2 === 0 ? 0 : state.chromeCpuSeconds]]),
  };
});

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const compiled = { hasShaderTransitions: false, renderModeHints: { reasons: [] } } as never;
const FRAMES = 1800;
const light = [300, 300, 300, 300, 300];

async function size(frames: (number | Error)[], chromeCpuSeconds = 1.5, forceScreenshot = true) {
  state.frames = [...frames];
  state.captured = [];
  state.chromeCpuSeconds = chromeCpuSeconds;
  state.cpuReads = 0;
  const cfg = resolveConfig({ forceScreenshot });
  const { calibration } = await runCaptureCalibration({
    cfg,
    fileServer: { url: "http://127.0.0.1:1" } as never,
    workDir: "/tmp/unused",
    log: silent,
    job: { config: { fps: 30 } } as never,
    totalFrames: FRAMES,
    forceScreenshot,
    probeSession: null,
    buildCaptureOptions: () => ({}) as never,
    createRenderVideoFrameInjector: () => null,
    assertNotAborted: () => {},
  });
  const baseline = calculateOptimalWorkers(FRAMES, undefined, cfg);
  expect(baseline).toBeGreaterThan(1);
  return {
    calibration: calibration!,
    workers: resolveRenderWorkerCount(
      FRAMES,
      undefined,
      cfg,
      compiled,
      silent,
      calibration!.estimate,
    ),
    baseline,
  };
}

describe.each(["software", "hardware"] as const)("a moment the host was busy (%s GPU)", (gpu) => {
  beforeEach(() => {
    state.gpuMode = gpu;
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    return () => vi.useRealTimers();
  });

  it("does not size a light page down when it slowed one sample", async () => {
    const { workers, baseline } = await size([300, 300, 4_000, 300, 300, 300]);
    expect(workers).toBe(baseline);
  });

  it("does not size a light page down when it failed calibration once", async () => {
    const { workers, baseline } = await size([new Error("Target closed"), ...light]);
    expect(workers).toBe(baseline);
  });

  it("does not size a light page down when it failed the screenshot calibration once", async () => {
    const beginFrameTimeout = new Error("HeadlessExperimental.beginFrame timed out");
    const { workers, baseline } = await size(
      [beginFrameTimeout, new Error("Target closed"), ...light],
      1.5,
      false,
    );
    expect(workers).toBe(baseline);
  });

  it("moves to screenshot capture when the retry times out on BeginFrame", async () => {
    const beginFrameTimeout = new Error("HeadlessExperimental.beginFrame timed out");
    const { workers, baseline } = await size(
      [new Error("Target closed"), beginFrameTimeout, ...light],
      1.5,
      false,
    );
    expect(workers).toBe(baseline);
  });

  it("keeps the five timings when measuring the slowest frame again fails", async () => {
    const { calibration } = await size([300, 300, 4_000, 300, 300, new Error("Target closed")]);
    expect(calibration.samples.map((s) => s.captureTimeMs)).toEqual([300, 300, 4_000, 300, 300]);
  });

  it("still sizes down a page whose next frame is slow too", async () => {
    const { workers, baseline } = await size([300, 300, 4_000, 300, 300, 3_900], 320);
    expect(workers).toBeLessThan(baseline);
  });

  it("still sizes down a page slow on every sample and busy on many cores", async () => {
    const { workers, baseline } = await size([4_000, 4_000, 4_000, 4_000, 4_000, 4_000], 320);
    expect(workers).toBeLessThan(baseline);
  });

  it("still sizes down when calibration fails twice", async () => {
    const { workers, baseline } = await size([
      new Error("Target closed"),
      new Error("Target closed"),
    ]);
    expect(workers).toBeLessThan(baseline);
  });

  it("measures no extra frame on a page that is fast", async () => {
    await size(light);
    expect(state.captured).toEqual([0, 450, 900, 1350, 1799]);
  });

  it("measures the frame before the last one when the last one was slowest", async () => {
    await size([300, 300, 300, 300, 4_000, 300]);
    expect(state.captured).toEqual([0, 450, 900, 1350, 1799, 1798]);
  });
});

describe("a short range, where every frame is a sample", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    return () => vi.useRealTimers();
  });

  async function measure(totalFrames: number, frames: number[]) {
    state.frames = [...frames];
    state.captured = [];
    await measureCaptureCostFromSession({} as never, totalFrames, 30, silent);
    return state.captured;
  }

  // fails without the fix: a short range measured its last frame again while the page still showed it.
  it("measures again a frame the page must draw, not the last one it still shows", async () => {
    expect(await measure(5, [300, 300, 300, 4_000, 300, 300])).toEqual([0, 1, 2, 3, 4, 2]);
  });

  it("measures nothing again when no other frame is left to draw", async () => {
    expect(await measure(2, [4_000, 300, 300])).toEqual([0, 1]);
  });
});
