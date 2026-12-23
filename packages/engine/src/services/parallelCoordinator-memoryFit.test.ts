import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import { preloadParallelCoordinator } from "./__test_utils__/preloadParallelCoordinator.js";

beforeAll(preloadParallelCoordinator, 60_000);

const GIB = 1024;

describe("a parallel capture whose page is heavier than the memory budget assumes", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("./frameCapture.js");
    vi.doUnmock("./systemMemory.js");
  });

  it("launches only the browsers that fit, measured from worker 0's loaded page, and captures every frame", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-memory-fit-"));
    const launched: string[] = [];
    const captured: number[] = [];
    vi.doMock("./systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./systemMemory.js")>()),
      getSystemTotalMb: () => 24 * GIB,
    }));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
        if (!outputDir.endsWith("memory-probe")) launched.push(outputDir.slice(-8));
        return {
          options: {},
          browserConsoleBuffer: [],
          chromeMemory: {
            sampleOnce: async () => {},
            stats: () => ({ samples: 1, rssLastMb: 3_700 }),
          },
        } as unknown as CaptureSession;
      }),
      initializeSession: vi.fn(async () => {}),
      captureFrame: vi.fn(async (_session: CaptureSession, frameIndex: number) => {
        captured.push(frameIndex);
        return { path: join(root, `frame_${frameIndex}.png`) };
      }),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn(async () => {}),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));

    try {
      const { distributeFrames, executeParallelCapture } = await import("./parallelCoordinator.js");
      const tasks = distributeFrames(60, 6, root);
      const results = await executeParallelCapture(
        "http://127.0.0.1",
        root,
        tasks,
        { width: 1920, height: 1080, fps: { num: 30, den: 1 } },
        () => null,
      );

      // 24 GiB x 0.5 / 3.7 GiB per browser = 3 browsers, not the 6 the split asked for.
      expect(launched).toEqual(["worker-0", "worker-1", "worker-2"]);
      expect(results.map((r) => [r.startFrame, r.endFrame])).toEqual([
        [0, 20],
        [20, 40],
        [40, 60],
      ]);
      expect(tasks).toHaveLength(3);
      expect([...captured].sort((a, b) => a - b)).toEqual(Array.from({ length: 60 }, (_, i) => i));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  interface Browser {
    dir: string;
    seeks: number[];
    closed: boolean;
  }

  // 24 GiB, 6 workers. A browser's memory is `loaded` until its page is sought, `drawn` after.
  async function capture(input: {
    loaded: number;
    drawn: number;
    seek?: () => Promise<void>;
    open?: () => Promise<void>;
    frames?: number;
    signal?: AbortSignal;
    browsers?: Browser[];
    /** Frames go to a buffer callback with drawElement on, the route whose page setup has a time limit. */
    streaming?: boolean;
  }) {
    const root = mkdtempSync(join(tmpdir(), "hf-memory-probe-"));
    const browsers = input.browsers ?? [];
    const probeOpenAtLaunch: boolean[] = [];
    const probeConfigs: Array<Record<string, unknown> | undefined> = [];
    const captured: number[] = [];
    const telemetry: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("./systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./systemMemory.js")>()),
      getSystemTotalMb: () => 24 * GIB,
    }));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(
        async (
          _url: string,
          outputDir: string,
          options: object,
          _hook?: unknown,
          config?: Record<string, unknown>,
        ) => {
          if ("onMemorySample" in options && options.onMemorySample)
            telemetry.push(outputDir.slice(root.length + 1));
          const browser: Browser = {
            dir: outputDir.slice(root.length + 1),
            seeks: [],
            closed: false,
          };
          if (browser.dir === "memory-probe") probeConfigs.push(config);
          if (browser.dir.startsWith("worker")) {
            const probe = browsers.find((b) => b.dir === "memory-probe");
            probeOpenAtLaunch.push(probe !== undefined && !probe.closed);
          } else await input.open?.();
          browsers.push(browser);
          return {
            options: {},
            browserConsoleBuffer: [],
            page: browser,
            browser,
            chromeMemory: {
              sampleOnce: async () => {},
              stats: () => ({
                samples: 1,
                rssLastMb: browser.seeks.length > 0 ? input.drawn : input.loaded,
              }),
            },
          } as unknown as CaptureSession;
        },
      ),
      initializeSession: vi.fn(async () => {}),
      seekDeVerifyTruth: vi.fn(async (page: unknown, t: number) => {
        await input.seek?.();
        (page as Browser).seeks.push(t);
      }),
      captureFrame: vi.fn(async (_session: CaptureSession, frameIndex: number) => {
        captured.push(frameIndex);
        return { path: join(root, `frame_${frameIndex}.png`) };
      }),
      captureFrameToBuffer: vi.fn(async (_session: CaptureSession, frameIndex: number) => {
        captured.push(frameIndex);
        return { buffer: Buffer.from([1]), captureTimeMs: 1 };
      }),
      captureFrameToBufferPipelined: vi.fn(async (_session: CaptureSession, frameIndex: number) => {
        captured.push(frameIndex);
        return { buffer: Buffer.from([1]), captureTimeMs: 1 };
      }),
      closeCaptureSession: vi.fn(async (session: CaptureSession) => {
        await new Promise((settle) => setImmediate(settle));
        (session.page as unknown as Browser).closed = true;
      }),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    try {
      const { distributeFrames, executeParallelCapture } = await import("./parallelCoordinator.js");
      const frames = input.frames ?? 60;
      await executeParallelCapture(
        "http://127.0.0.1",
        root,
        distributeFrames(frames, 6, root),
        { width: 1920, height: 1080, fps: { num: 30, den: 1 }, onMemorySample: () => {} },
        () => null,
        input.signal,
        undefined,
        input.streaming ? async () => {} : undefined,
        input.streaming ? { useDrawElement: true } : undefined,
      );
      expect([...captured].sort((a, b) => a - b)).toEqual(
        Array.from({ length: frames }, (_, i) => i),
      );
      return {
        workers: browsers.filter((b) => b.dir.startsWith("worker")),
        probes: browsers.filter((b) => b.dir === "memory-probe"),
        probeOpenAtLaunch,
        probeConfigs,
        telemetry,
      };
    } finally {
      warn.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  }

  // A page that holds 2.7 GB loaded and allocates as much again on its first drawn frame.
  it("counts a heavy page's browsers by their memory once drawn", async () => {
    const { workers, probes } = await capture({ loaded: 2_771, drawn: 5_154 });
    expect(workers.map((b) => b.dir)).toEqual(["worker-0", "worker-1"]);
    expect(probes).toEqual([{ dir: "memory-probe", seeks: [1], closed: true }]);
  });

  // A backward seek on a capture page changes the frames of a page with one-way callbacks.
  it("never seeks a capture page to measure it, and closes the probe before the others launch", async () => {
    const { workers, probeOpenAtLaunch, telemetry } = await capture({
      loaded: 2_771,
      drawn: 5_154,
    });
    expect(workers.flatMap((b) => b.seeks)).toEqual([]);
    expect(telemetry).toEqual(["worker-0", "worker-1"]);
    expect(probeOpenAtLaunch).toEqual([false, false]);
  });

  it("turns off static-frame dedup on the throwaway memory probe", async () => {
    const { probeConfigs } = await capture({ loaded: 2_771, drawn: 5_154 });
    expect(probeConfigs).toHaveLength(1);
    expect(probeConfigs[0]?.staticFrameDedup).toBe(false);
  });

  it("opens no probe for a page whose loaded browsers fit", async () => {
    const { workers, probes } = await capture({ loaded: 500, drawn: 5_154 });
    expect(workers).toHaveLength(6);
    expect(probes).toEqual([]);
  });

  // 7 GB loaded fits one browser in half of 24 GiB: a probe could not lower that, only add a browser beside it.
  it("opens no probe for a page whose loaded browser already fits only one", async () => {
    const { workers, probes } = await capture({ loaded: 7_000, drawn: 14_000 });
    expect(workers).toHaveLength(1);
    expect(probes).toEqual([]);
  });

  it("never keeps more than the loaded page allows", async () => {
    const { workers } = await capture({ loaded: 2_771, drawn: 1_000 });
    expect(workers).toHaveLength(4);
  });

  it("keeps the loaded page's count when the probe fails", async () => {
    const seekFails = await capture({
      loaded: 2_771,
      drawn: 5_154,
      seek: async () => {
        throw new Error("Execution context was destroyed");
      },
    });
    expect(seekFails.workers).toHaveLength(4);
    expect(seekFails.probes.map((b) => b.closed)).toEqual([true]);
    vi.resetModules();
    const openFails = await capture({
      loaded: 2_771,
      drawn: 5_154,
      open: async () => {
        throw new Error("Failed to launch the browser process");
      },
    });
    expect(openFails.workers).toHaveLength(4);
  });

  it("closes the probe without waiting when the render is cancelled", async () => {
    const cancel = new AbortController();
    const browsers: Browser[] = [];
    const done = capture({
      loaded: 2_771,
      drawn: 5_154,
      signal: cancel.signal,
      browsers,
      seek: () => {
        cancel.abort();
        return new Promise(() => {});
      },
    });
    await expect(done).rejects.toThrow();
    const probe = () => browsers.find((b) => b.dir === "memory-probe");
    await vi.waitFor(() => expect(probe()?.closed).toBe(true), { timeout: 3_000 });
  });

  it("does not wait for a probe whose seek never answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const done = capture({ loaded: 2_771, drawn: 5_154, seek: () => new Promise(() => {}) });
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0), { timeout: 5_000 });
      await vi.advanceTimersByTimeAsync(30_000);
      const { workers, probes } = await done;
      expect(workers).toHaveLength(4);
      expect(probes.map((b) => b.closed)).toEqual([true]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Worker 0's page setup has a 4 s limit on this route; the probe gives up at 2 s and leaves worker 0 inside it.
  it("gives up on the probe within worker 0's page setup limit", async () => {
    vi.stubEnv("HF_DE_PARALLEL_PHASE_TIMEOUT_MS", "4000");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const done = capture({
        loaded: 2_771,
        drawn: 5_154,
        streaming: true,
        seek: () => new Promise(() => {}),
      });
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(1), { timeout: 5_000 });
      await vi.advanceTimersByTimeAsync(2_000);
      const { workers, probes } = await done;
      expect(workers).toHaveLength(4);
      expect(probes.map((b) => b.closed)).toEqual([true]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("launches workers concurrently and skips the serial memory probe when calibration already measured browserRssMb", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-known-rss-"));
    const started: string[] = [];
    let releaseWorker0!: () => void;
    const worker0Init = new Promise<void>((resolve) => {
      releaseWorker0 = resolve;
    });
    vi.doMock("./systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./systemMemory.js")>()),
      getSystemTotalMb: () => 24 * GIB,
    }));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
        const tag = outputDir.slice(-8);
        started.push(tag);
        return {
          options: {},
          browserConsoleBuffer: [],
          outputDir,
        } as unknown as CaptureSession;
      }),
      initializeSession: vi.fn(async (session: CaptureSession) => {
        if ((session as unknown as { outputDir: string }).outputDir.endsWith("worker-0")) {
          await worker0Init;
        }
      }),
      captureFrame: vi.fn(async (_session: CaptureSession, frameIndex: number) => ({
        path: join(root, `frame_${frameIndex}.png`),
      })),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn(async () => {}),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { distributeFrames, executeParallelCapture } = await import("./parallelCoordinator.js");
      const tasks = distributeFrames(60, 6, root);
      const runPromise = executeParallelCapture(
        "http://127.0.0.1",
        root,
        tasks,
        { width: 1920, height: 1080, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        undefined,
        undefined,
        // 24 GiB * 0.5 / 3.7 GiB = 3 workers; all 3 must launch before worker-0 finishes initializeSession.
        { knownBrowserRssMb: 3_700 },
      );
      await vi.waitFor(() => expect(started).toEqual(["worker-0", "worker-1", "worker-2"]));
      releaseWorker0();
      const results = await runPromise;
      expect(results).toHaveLength(3);
      expect(tasks).toHaveLength(3);
    } finally {
      warn.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("launches workers concurrently with allowNoWebGlFallback when worker 0 GPU check is inactive", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-known-rss-auto-"));
    const started: string[] = [];
    let releaseWorker0!: () => void;
    const worker0Init = new Promise<void>((resolve) => {
      releaseWorker0 = resolve;
    });
    vi.doMock("./systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./systemMemory.js")>()),
      getSystemTotalMb: () => 24 * GIB,
    }));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
        started.push(outputDir.slice(-8));
        return {
          options: {},
          browserConsoleBuffer: [],
          outputDir,
        } as unknown as CaptureSession;
      }),
      initializeSession: vi.fn(async (session: CaptureSession) => {
        if ((session as unknown as { outputDir: string }).outputDir.endsWith("worker-0")) {
          await worker0Init;
        }
      }),
      captureFrame: vi.fn(async (_session: CaptureSession, frameIndex: number) => ({
        path: join(root, `frame_${frameIndex}.png`),
      })),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn(async () => {}),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    try {
      const { distributeFrames, executeParallelCapture } = await import("./parallelCoordinator.js");
      const tasks = distributeFrames(60, 3, root);
      const runPromise = executeParallelCapture(
        "http://127.0.0.1",
        root,
        tasks,
        { width: 1920, height: 1080, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        undefined,
        { allowNoWebGlFallback: true, browserGpuMode: "auto" },
        { knownBrowserRssMb: 500 },
      );
      await vi.waitFor(() => expect(started).toEqual(["worker-0", "worker-1", "worker-2"]));
      releaseWorker0();
      const results = await runPromise;
      expect(results).toHaveLength(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still launches worker 0 alone when allowNoWebGlFallback and software GPU check are both active", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-known-rss-sw-"));
    const started: string[] = [];
    let releaseWorker0!: () => void;
    const worker0Init = new Promise<void>((resolve) => {
      releaseWorker0 = resolve;
    });
    vi.doMock("./systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./systemMemory.js")>()),
      getSystemTotalMb: () => 24 * GIB,
    }));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
        started.push(outputDir.slice(-8));
        return {
          options: {},
          browserConsoleBuffer: [],
          outputDir,
          page: {
            goto: async () => {},
            evaluate: async () => ({
              vendor: "Google Inc. (Google)",
              renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))",
            }),
          },
          chromeMemory: {
            sampleOnce: async () => {},
            stats: () => ({ samples: 1, rssLastMb: 500 }),
          },
        } as unknown as CaptureSession;
      }),
      initializeSession: vi.fn(async (session: CaptureSession) => {
        if ((session as unknown as { outputDir: string }).outputDir.endsWith("worker-0")) {
          await worker0Init;
        }
      }),
      captureFrame: vi.fn(async (_session: CaptureSession, frameIndex: number) => ({
        path: join(root, `frame_${frameIndex}.png`),
      })),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn(async () => {}),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    try {
      const { distributeFrames, executeParallelCapture } = await import("./parallelCoordinator.js");
      const tasks = distributeFrames(60, 3, root);
      const runPromise = executeParallelCapture(
        "http://127.0.0.1",
        root,
        tasks,
        { width: 1920, height: 1080, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        undefined,
        { allowNoWebGlFallback: true, browserGpuMode: "software" },
        { knownBrowserRssMb: 500 },
      );
      await vi.waitFor(() => expect(started).toEqual(["worker-0"]));
      await new Promise((r) => setImmediate(r));
      expect(started).toEqual(["worker-0"]);
      releaseWorker0();
      const results = await runPromise;
      expect(results).toHaveLength(3);
      expect(started).toEqual(["worker-0", "worker-1", "worker-2"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("launches software-GPU workers concurrently and skips worker-0 GPU check when calibration already verified it", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-known-rss-sw-verified-"));
    const started: string[] = [];
    const gotoCalls: string[] = [];
    let releaseWorker0!: () => void;
    const worker0Init = new Promise<void>((resolve) => {
      releaseWorker0 = resolve;
    });
    vi.doMock("./systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./systemMemory.js")>()),
      getSystemTotalMb: () => 24 * GIB,
    }));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
        started.push(outputDir.slice(-8));
        return {
          options: {},
          browserConsoleBuffer: [],
          outputDir,
          page: {
            goto: async (url: string) => {
              gotoCalls.push(url);
            },
          },
        } as unknown as CaptureSession;
      }),
      initializeSession: vi.fn(async (session: CaptureSession) => {
        if ((session as unknown as { outputDir: string }).outputDir.endsWith("worker-0")) {
          await worker0Init;
        }
      }),
      captureFrame: vi.fn(async (_session: CaptureSession, frameIndex: number) => ({
        path: join(root, `frame_${frameIndex}.png`),
      })),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn(async () => {}),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    try {
      const { distributeFrames, executeParallelCapture } = await import("./parallelCoordinator.js");
      const tasks = distributeFrames(60, 3, root);
      const runPromise = executeParallelCapture(
        "http://127.0.0.1",
        root,
        tasks,
        { width: 1920, height: 1080, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        undefined,
        { allowNoWebGlFallback: true, browserGpuMode: "software" },
        { knownBrowserRssMb: 500, knownSoftwareGpuVerified: true },
      );
      await vi.waitFor(() => expect(started).toEqual(["worker-0", "worker-1", "worker-2"]));
      releaseWorker0();
      const results = await runPromise;
      expect(results).toHaveLength(3);
      expect(gotoCalls).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
