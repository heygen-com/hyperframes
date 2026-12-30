import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import {
  chromeCoresUsed,
  createCaptureCalibrationConfig,
  createFailedCaptureCalibrationEstimate,
  resolveRenderWorkerCount,
  runCaptureCalibration,
  type CaptureCostEstimate,
} from "./captureCost.js";

const { state, sizing } = vi.hoisted(() => ({
  state: {
    cpu: [] as (Map<number, number> | Error)[],
    reads: 0,
    rssMb: 420 as number | undefined,
    samples: 3,
    sampled: true,
    gpuMode: "software" as "software" | "hardware",
    webglOk: true,
    created: 0,
    createdConfigs: [] as Array<Record<string, unknown> | undefined>,
    closed: 0,
  },
  sizing: vi.fn(),
}));
vi.mock("@hyperframes/engine", async (importOriginal) => {
  const engine = await importOriginal<typeof import("@hyperframes/engine")>();
  return {
    ...engine,
    computeWorkerSizing: (frames: number, requested: number | undefined, config: never) => {
      sizing(config);
      return engine.computeWorkerSizing(frames, requested, config);
    },
    assertSwiftShader: async (page: { webglOk?: boolean }) => {
      if (page?.webglOk === false) throw new Error("no webgl");
    },
    resolveBrowserGpuMode: async () => state.gpuMode,
    createCaptureSession: async (
      _url: string,
      _dir: string,
      _opts: unknown,
      _hook: unknown,
      cfg?: Record<string, unknown>,
    ) => {
      state.created += 1;
      state.createdConfigs.push(cfg);
      return {
        isInitialized: true,
        page: { webglOk: state.webglOk },
        browser: { target: () => ({ createCDPSession: async () => ({}) }) },
        chromeMemory: {
          sampleOnce: async () => {
            if (state.sampled) state.samples += 1;
          },
          stats: () => ({ rssLastMb: state.rssMb, samples: state.samples }),
        },
      };
    },
    closeCaptureSession: async () => {
      state.closed += 1;
    },
    captureFrameToBuffer: async () => {
      vi.advanceTimersByTime(2_000);
      return { buffer: Buffer.alloc(1), captureTimeMs: 2_000 };
    },
    readChromeCpuSeconds: async () => {
      state.reads += 1;
      const next = state.cpu.shift();
      if (!next || next instanceof Error) throw next ?? new Error("no reading left");
      return next;
    },
  };
});

const silent = { info() {}, warn() {}, error() {}, debug() {} };

async function calibrate() {
  const { calibration } = await runCaptureCalibration({
    cfg: resolveConfig({ forceScreenshot: true }),
    fileServer: { url: "http://127.0.0.1:1" } as never,
    workDir: "/tmp/unused",
    log: silent,
    job: { config: { fps: 30 } } as never,
    totalFrames: 1800,
    forceScreenshot: true,
    probeSession: null,
    buildCaptureOptions: () => ({}) as never,
    createRenderVideoFrameInjector: () => null,
    assertNotAborted: () => {},
  });
  return calibration!.estimate;
}

describe("chromeCoresUsed", () => {
  it("is the CPU Chrome's processes used over the wall time, a new process included", () => {
    const before = new Map([[1, 5]]);
    expect(
      chromeCoresUsed(
        before,
        new Map([
          [1, 12],
          [2, 3],
        ]),
        10_000,
      ),
    ).toBeCloseTo(1);
  });

  it("is unknown when a process is gone, a reading is missing, or nothing was used", () => {
    expect(chromeCoresUsed(new Map([[1, 5]]), new Map([[2, 9]]), 10_000)).toBeUndefined();
    expect(chromeCoresUsed(undefined, new Map([[1, 9]]), 10_000)).toBeUndefined();
    expect(chromeCoresUsed(new Map([[1, 5]]), undefined, 10_000)).toBeUndefined();
    expect(chromeCoresUsed(new Map([[1, 5]]), new Map([[1, 5]]), 10_000)).toBeUndefined();
    expect(chromeCoresUsed(new Map([[1, 5]]), new Map([[1, 9]]), 0)).toBeUndefined();
  });
});

describe("calibration's CPU reading", () => {
  beforeEach(() => {
    state.gpuMode = "software";
    state.webglOk = true;
    state.reads = 0;
    state.created = 0;
    state.createdConfigs = [];
    state.closed = 0;
    state.rssMb = 420;
    state.sampled = true;
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    return () => vi.useRealTimers();
  });

  // Five sampled frames and the slowest measured again: 12 s of 2 s frames.
  it("is taken around the sampled frames on a software GPU", async () => {
    state.cpu = [new Map([[1, 3]]), new Map([[1, 13.1]])];
    expect((await calibrate()).coresPerWorker).toBeCloseTo(10.1 / 12);
  });

  it("comes with the browser's memory once the samples are drawn", async () => {
    state.cpu = [new Map([[1, 3]]), new Map([[1, 13.1]])];
    expect((await calibrate()).browserRssMb).toBe(420);
  });

  // The sampler swallows its failures: the last number is then from before the page drew.
  it("has no memory when the sample after the frames did not run", async () => {
    state.sampled = false;
    state.cpu = [new Map([[1, 3]]), new Map([[1, 13.1]])];
    expect((await calibrate()).browserRssMb).toBeUndefined();
  });

  it("leaves the estimate without one when Chrome does not answer", async () => {
    state.cpu = [new Error("refused"), new Map([[1, 13]])];
    const first = await calibrate();
    expect(first).toMatchObject({ multiplier: 3.33 });
    expect(first.coresPerWorker).toBeUndefined();
    state.cpu = [new Map([[1, 3]]), new Error("refused")];
    expect((await calibrate()).coresPerWorker).toBeUndefined();
  });

  it("is not taken on a hardware GPU, whose work a CPU reading cannot see, while still sampling browser memory", async () => {
    state.gpuMode = "hardware";
    state.cpu = [new Map([[1, 3]]), new Map([[1, 13.1]])];
    const estimate = await calibrate();
    expect(estimate.coresPerWorker).toBeUndefined();
    expect(estimate.browserRssMb).toBe(420);
    expect(state.reads).toBe(0);
  });

  it("still samples browser memory when the CPU reading fails", async () => {
    state.cpu = [new Error("refused"), new Map([[1, 13]])];
    const estimate = await calibrate();
    expect(estimate.coresPerWorker).toBeUndefined();
    expect(estimate.browserRssMb).toBe(420);
  });

  it("marks softwareGpuVerified true on SwiftShader pass and false when verification throws", async () => {
    state.cpu = [new Map([[1, 3]]), new Map([[1, 13.1]])];
    const ok = await runCaptureCalibration({
      cfg: resolveConfig({ forceScreenshot: true, browserGpuMode: "software" }),
      fileServer: { url: "http://127.0.0.1:1" } as never,
      workDir: "/tmp/unused",
      log: silent,
      job: { config: { fps: 30 } } as never,
      totalFrames: 1800,
      forceScreenshot: true,
      probeSession: null,
      buildCaptureOptions: () => ({}) as never,
      createRenderVideoFrameInjector: () => null,
      assertNotAborted: () => {},
    });
    expect(ok.calibration?.estimate.softwareGpuVerified).toBe(true);

    state.webglOk = false;
    state.cpu = [new Map([[1, 3]]), new Map([[1, 13.1]])];
    const failed = await runCaptureCalibration({
      cfg: resolveConfig({ forceScreenshot: true, browserGpuMode: "software" }),
      fileServer: { url: "http://127.0.0.1:1" } as never,
      workDir: "/tmp/unused",
      log: silent,
      job: { config: { fps: 30 } } as never,
      totalFrames: 1800,
      forceScreenshot: true,
      probeSession: null,
      buildCaptureOptions: () => ({}) as never,
      createRenderVideoFrameInjector: () => null,
      assertNotAborted: () => {},
    });
    expect(failed.calibration?.estimate.softwareGpuVerified).toBe(false);
  });

  it("reuses a matching initialized probe session instead of launching a second browser", async () => {
    state.cpu = [new Map([[1, 3]]), new Map([[1, 13.1]])];
    const probeSession = {
      isInitialized: true,
      launchCaptureMode: "beginframe",
      options: { format: "jpeg" },
      browserConsoleBuffer: ["probe-line"],
      browser: { target: () => ({ createCDPSession: async () => ({}) }) },
      chromeMemory: {
        sampleOnce: async () => {
          state.samples += 1;
        },
        stats: () => ({ rssLastMb: 512, samples: state.samples }),
      },
    } as never;

    const outcome = await runCaptureCalibration({
      cfg: resolveConfig({ forceScreenshot: false }),
      fileServer: { url: "http://127.0.0.1:1" } as never,
      workDir: "/tmp/unused",
      log: silent,
      job: { config: { fps: 30 } } as never,
      totalFrames: 1800,
      forceScreenshot: false,
      probeSession,
      buildCaptureOptions: () => ({ format: "jpeg" }) as never,
      createRenderVideoFrameInjector: () => null,
      assertNotAborted: () => {},
    });

    expect(state.created).toBe(0);
    expect(state.closed).toBe(1);
    expect(outcome.probeSession).toBeNull();
    expect(outcome.calibration?.estimate.browserRssMb).toBe(512);
    expect(outcome.lastBrowserConsole).toEqual(["probe-line"]);
  });

  it("launches a fresh calibration browser when a video frame injector is required", async () => {
    state.cpu = [new Map([[1, 3]]), new Map([[1, 13.1]])];
    const probeSession = {
      isInitialized: true,
      launchCaptureMode: "beginframe",
      options: { format: "jpeg" },
      browserConsoleBuffer: [],
    } as never;

    const outcome = await runCaptureCalibration({
      cfg: resolveConfig({ forceScreenshot: false }),
      fileServer: { url: "http://127.0.0.1:1" } as never,
      workDir: "/tmp/unused",
      log: silent,
      job: { config: { fps: 30 } } as never,
      totalFrames: 1800,
      forceScreenshot: false,
      probeSession,
      buildCaptureOptions: () => ({ format: "jpeg" }) as never,
      createRenderVideoFrameInjector: () => (async () => {}) as never,
      assertNotAborted: () => {},
    });

    expect(state.created).toBe(1);
    expect(outcome.probeSession).toBe(probeSession);
  });

  it("turns off static-frame dedup on calibration sessions without mutating the render config", async () => {
    const baseCfg = resolveConfig({ forceScreenshot: true, staticFrameDedup: true });
    expect(createCaptureCalibrationConfig(baseCfg).staticFrameDedup).toBe(false);
    expect(baseCfg.staticFrameDedup).toBe(true);

    state.cpu = [new Map([[1, 3]]), new Map([[1, 13.1]])];
    await calibrate();
    expect(state.createdConfigs).toHaveLength(1);
    expect(state.createdConfigs[0]?.staticFrameDedup).toBe(false);
  });
});

describe("what the worker count is sized by", () => {
  const measured = {
    multiplier: 8,
    reasons: ["calibration-p95=8234ms"],
    p95Ms: 8_234,
    browserRssMb: 420,
  };
  const coresGiven = (
    estimate: CaptureCostEstimate,
    hasShaderTransitions = false,
    protocolTimeout = 300_000,
  ) => {
    sizing.mockClear();
    resolveRenderWorkerCount(
      1800,
      undefined,
      resolveConfig({ protocolTimeout, lowMemoryMode: false }),
      { hasShaderTransitions, renderModeHints: { recommendScreenshot: false, reasons: [] } },
      silent,
      estimate,
    );
    return sizing.mock.calls[0]![0].measuredCoresPerWorker;
  };

  it("is the measured CPU when calibration was slow", () => {
    expect(coresGiven({ ...measured, coresPerWorker: 1.01 })).toBe(1.01);
  });

  // The page #525 is about: its transitions can fall between the sampled frames.
  it("is today's rule when the page has shader transitions, however slow it measured", () => {
    for (const multiplier of [2, 8]) {
      expect(coresGiven({ ...measured, multiplier, coresPerWorker: 1.01 }, true)).toBeUndefined();
    }
  });

  it("is today's rule when the browser's memory is unknown", () => {
    expect(
      coresGiven({ ...measured, coresPerWorker: 1.01, browserRssMb: undefined }),
    ).toBeUndefined();
  });

  it("is today's rule when calibration failed", () => {
    expect(
      coresGiven(createFailedCaptureCalibrationEstimate("calibration-failed").estimate),
    ).toBeUndefined();
  });

  it("is today's rule when calibration was fast or read no CPU", () => {
    expect(coresGiven({ multiplier: 1, reasons: [], p95Ms: 90, coresPerWorker: 1 }, true)).toBe(
      undefined,
    );
    expect(coresGiven(measured)).toBeUndefined();
  });

  // The CDP call that captures a frame dies at protocolTimeout. Workers sized by CPU can each run at half speed.
  it("is today's rule when a frame at half speed would reach the protocol timeout", () => {
    const slow = { ...measured, coresPerWorker: 1.01 };
    expect(coresGiven({ ...slow, p95Ms: 14_999 }, false, 30_000)).toBe(1.01);
    expect(coresGiven({ ...slow, p95Ms: 15_000 }, false, 30_000)).toBeUndefined();
    expect(coresGiven({ ...slow, p95Ms: 45_000 }, false, 30_000)).toBeUndefined();
  });
});
