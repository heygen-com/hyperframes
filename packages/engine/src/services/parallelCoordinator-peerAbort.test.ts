import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import { preloadParallelCoordinator } from "./__test_utils__/preloadParallelCoordinator.js";

beforeAll(preloadParallelCoordinator, 60_000);

describe("executeParallelCapture peer abort", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("./frameCapture.js");
  });

  it("aborts peer workers on the first fatal classified failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-peer-abort-"));
    const captureFrame = vi.fn().mockResolvedValue(undefined);
    const closeCaptureSession = vi.fn().mockResolvedValue(undefined);
    const toHook: unknown[] = [];
    // Keep this regression isolated from frameCapture's very large module graph.
    // Importing the real module here made the test exceed Vitest's 5s budget
    // only when every workspace suite competed for CPU during the CI matrix.
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
        const workerId = outputDir.endsWith("worker-0") ? 0 : 1;
        return {
          workerId,
          browserConsoleBuffer: workerId === 0 ? ["[Browser:ERROR] bad source"] : [],
        } as unknown as CaptureSession & { workerId: number };
      }),
      initializeSession: vi.fn(async (session: CaptureSession & { workerId: number }) => {
        if (session.workerId === 0) {
          throw new Error("Composition has zero duration. Runtime ready: true");
        }
        await Promise.resolve();
      }),
      captureFrame,
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession,
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));

    try {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      const result = executeParallelCapture(
        "http://127.0.0.1",
        root,
        [
          { workerId: 0, startFrame: 0, endFrame: 1, outputDir: join(root, "worker-0") },
          { workerId: 1, startFrame: 1, endFrame: 2, outputDir: join(root, "worker-1") },
        ],
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        undefined,
        undefined,
        // A measured pool launches both browsers before the first failure.
        { knownBrowserRssMb: 1, onWorkerFailure: (handed) => toHook.push(handed) },
      );

      const failure = await result.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ name: "CaptureFailure", kind: "authoring" });
      // A streaming caller matches its recorded failure to the pool's verdict by this identity.
      expect(toHook).toHaveLength(1);
      expect((failure as Error).cause).toBe(toHook[0]);
      const message = (failure as Error).message;
      expect(message).toContain("Worker 0: Composition has zero duration");
      expect(message).toContain("(1 other worker was stopped after this failure)");
      expect(message).not.toContain("Worker 1");
      expect(captureFrame).not.toHaveBeenCalled();
      expect(closeCaptureSession).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("carries every worker's page-error lines on the failure, including a worker that did not fail", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-failure-page-errors-"));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
        const workerId = outputDir.endsWith("worker-0") ? 0 : 1;
        return {
          workerId,
          browserConsoleBuffer: [`[Browser:PAGEERROR] worker ${workerId} script threw`],
        } as unknown as CaptureSession & { workerId: number };
      }),
      initializeSession: vi.fn(async (session: CaptureSession & { workerId: number }) => {
        if (session.workerId === 1) throw new Error("Composition has zero duration.");
        await Promise.resolve();
      }),
      captureFrame: vi.fn().mockResolvedValue(undefined),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn().mockResolvedValue(undefined),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));

    try {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      const result = executeParallelCapture(
        "http://127.0.0.1",
        root,
        [
          { workerId: 0, startFrame: 0, endFrame: 1, outputDir: join(root, "worker-0") },
          { workerId: 1, startFrame: 1, endFrame: 2, outputDir: join(root, "worker-1") },
        ],
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
      );

      await expect(result).rejects.toMatchObject({
        name: "CaptureFailure",
        pageErrorLines: [
          "[Browser:PAGEERROR] worker 0 script threw",
          "[Browser:PAGEERROR] worker 1 script threw",
        ],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names every worker's session mode, and the mode of only the frames that landed", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-failure-modes-"));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
        const workerId = outputDir.endsWith("worker-0") ? 0 : 1;
        // Worker 1's BeginFrame check failed, so its browser fell back to screenshot alone.
        return {
          workerId,
          browserConsoleBuffer: [],
          captureMode: workerId === 0 ? "beginframe" : "screenshot",
          launchCaptureMode: workerId === 0 ? "beginframe" : "screenshot",
        } as unknown as CaptureSession & { workerId: number };
      }),
      initializeSession: vi.fn().mockResolvedValue(undefined),
      captureFrame: vi.fn(async (session: CaptureSession & { workerId: number }) => {
        if (session.workerId === 1) throw new Error("Composition has zero duration.");
        return { path: join(root, "frame_0.png") };
      }),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn().mockResolvedValue(undefined),
      getCapturePerfSummary: vi.fn(() => ({ frames: 1 })),
    }));

    try {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      const result = executeParallelCapture(
        "http://127.0.0.1",
        root,
        [
          { workerId: 0, startFrame: 0, endFrame: 1, outputDir: join(root, "worker-0") },
          { workerId: 1, startFrame: 1, endFrame: 2, outputDir: join(root, "worker-1") },
        ],
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
      );

      await expect(result).rejects.toMatchObject({
        name: "CaptureFailure",
        sessionModes: ["beginframe", "screenshot"],
        frameModes: ["beginframe"],
        launchModes: ["beginframe"],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the mode of a session that initialised when a hook after it fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-failure-hook-mode-"));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async () => ({
        browserConsoleBuffer: [],
        captureMode: "screenshot",
      })),
      initializeSession: vi.fn().mockResolvedValue(undefined),
      captureFrame: vi.fn(),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn().mockResolvedValue(undefined),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));

    try {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      const result = executeParallelCapture(
        "http://127.0.0.1",
        root,
        [{ workerId: 0, startFrame: 0, endFrame: 1, outputDir: join(root, "worker-0") }],
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          prepareSession: async () => {
            throw new Error("share measurement failed");
          },
        },
      );

      await expect(result).rejects.toMatchObject({ sessionModes: ["screenshot"], frameModes: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("hands the pool the failed worker's own page-error lines", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-worker-failure-lines-"));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async () => ({
        browserConsoleBuffer: ["[Browser:PAGEERROR] script threw at load"],
      })),
      initializeSession: vi.fn(async () => {
        throw new Error("Protocol error (Target.createTarget): Target closed");
      }),
      captureFrame: vi.fn(),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn().mockResolvedValue(undefined),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));

    try {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      const failures: { pageErrorLines: readonly string[] }[] = [];
      await executeParallelCapture(
        "http://127.0.0.1",
        root,
        [{ workerId: 0, startFrame: 0, endFrame: 1, outputDir: join(root, "worker-0") }],
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        async () => {},
        undefined,
        { onWorkerFailure: (failure) => failures.push(failure) },
      ).catch(() => {});

      expect(failures.map((failure) => failure.pageErrorLines)).toEqual([
        ["[Browser:PAGEERROR] script threw at load"],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["memory", "cancel"])(
    "leaves waiting browsers unopened after a %s stop during warmup",
    async (stop) => {
      const root = mkdtempSync(join(tmpdir(), "hf-stop-before-launch-"));
      const launch = vi.fn(async () => ({ browserConsoleBuffer: [] }));
      const controller = new AbortController();
      vi.doMock("./frameCapture.js", () => ({
        createCaptureSession: launch,
        initializeSession: async () => {
          if (stop === "cancel") controller.abort();
          throw new Error("Protocol error (HeadlessExperimental.beginFrame): Out of memory");
        },
        closeCaptureSession: async () => {},
        getCapturePerfSummary: () => ({ frames: 0 }),
      }));
      try {
        const { executeParallelCapture } = await import("./parallelCoordinator.js");
        const result = executeParallelCapture(
          "http://127.0.0.1",
          root,
          [0, 1, 2, 3].map((workerId) => ({
            workerId,
            startFrame: workerId,
            endFrame: workerId + 1,
            outputDir: join(root, `worker-${workerId}`),
          })),
          { width: 320, height: 180, fps: { num: 30, den: 1 } },
          () => null,
          controller.signal,
        );
        await expect(result).rejects.toMatchObject({
          kind: stop === "cancel" ? "cancelled" : "memory_exhaustion",
        });
        expect(launch).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("closes a browser whose launch finishes after the cancel before the render rejects", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-late-launch-"));
    const lateSession = {} as CaptureSession;
    let finishLaunch: (session: CaptureSession) => void = () => {};
    const closeCaptureSession = vi.fn().mockResolvedValue(undefined);
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(
        () => new Promise<CaptureSession>((settle) => (finishLaunch = settle)),
      ),
      initializeSession: vi.fn(async () => {}),
      captureFrame: vi.fn(),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession,
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));

    try {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      const controller = new AbortController();
      const result = executeParallelCapture(
        "http://127.0.0.1",
        root,
        [{ workerId: 0, startFrame: 0, endFrame: 3, outputDir: join(root, "worker-0") }],
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
        controller.signal,
      );
      controller.abort();
      setTimeout(() => finishLaunch(lateSession), 20);

      await expect(result).rejects.toMatchObject({ name: "CaptureFailure" });
      expect(closeCaptureSession).toHaveBeenCalledWith(lateSession);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // heygen-com/hyperframes#3441: a worker wedged INSIDE a native capture call
  // (WSL2 hangs the very first drawElement/BeginFrame call at frame 0 with no
  // error) must actually be unstuck once the caller's `signal` aborts — e.g.
  // the DE parallel-router stall watchdog in `captureStreamingStage.ts` firing
  // after HF_DE_STALL_MS. Before this fix, `captureFrameRange` only checked
  // `signal.aborted` BEFORE starting each frame's capture call, which is a
  // no-op for a call that is already in flight and never settles — the abort
  // had no way to reach it, so `executeParallelCapture`'s `Promise.all` (and
  // therefore the whole render) hung forever, and the CLI circuit breaker
  // (which only runs after `executeRenderJob` settles) never got a chance to
  // trip.
  it("rejects promptly when the signal aborts while a worker is wedged inside a capture call that never settles", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-stall-abort-"));
    // Simulates the native capture call hanging indefinitely (never resolves,
    // never rejects) — exactly the WSL2 shape from the field report.
    const captureFrame = vi.fn(() => new Promise<void>(() => {}));
    const closeCaptureSession = vi.fn().mockResolvedValue(undefined);
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(
        async () => ({ workerId: 0, browserConsoleBuffer: [] }) as unknown as CaptureSession,
      ),
      initializeSession: vi.fn(async () => {}),
      captureFrame,
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession,
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));

    try {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      const controller = new AbortController();
      const result = executeParallelCapture(
        "http://127.0.0.1",
        root,
        [{ workerId: 0, startFrame: 0, endFrame: 3, outputDir: join(root, "worker-0") }],
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
        controller.signal,
      );

      // Give the worker a tick to actually enter the (never-resolving)
      // capture call before simulating the watchdog's abort.
      await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();

      await expect(result).rejects.toMatchObject({ name: "CaptureFailure" });
      expect(captureFrame).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // fails without the fix: the stop was never told what the stuck page held.
  it("tells a stall's stop what the wedged worker's page held before closing it", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-stall-counts-"));
    const counts = {
      elements: 9,
      shapes: 3,
      dashedShapes: 2,
      mostDashes: 5_000,
      filters: 1,
      canvases: 0,
      videos: 0,
      waits: { "hf-seek": 1 },
      openRequests: {},
    };
    const order: string[] = [];
    const evaluate = vi.fn(async () => {
      order.push("read");
      return counts;
    });
    let wedge = () => {};
    const wedged = new Promise<void>((resolve) => (wedge = resolve));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async () => ({
        browserConsoleBuffer: [],
        page: { evaluate },
        pageSilence: async () => 0,
      })),
      initializeSession: vi.fn(async () => {}),
      captureFrame: vi.fn(() => {
        wedge();
        return new Promise<void>(() => {});
      }),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn(async () => {
        order.push("close");
      }),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));

    try {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      const controller = new AbortController();
      const result = executeParallelCapture(
        "http://127.0.0.1",
        root,
        [{ workerId: 0, startFrame: 0, endFrame: 3, outputDir: join(root, "worker-0") }],
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
        controller.signal,
      );
      await wedged;
      const notePage = vi.fn();
      controller.abort(Object.assign(new Error("stalled"), { stallMs: 60_000, notePage }));

      await expect(result).rejects.toMatchObject({ name: "CaptureFailure" });
      expect(notePage.mock.calls).toEqual([[counts]]);
      expect(order).toEqual(["read", "close"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("worker 0 verifies its session before any worker captures, and a failed check fails every worker", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-first-session-gate-"));
    const order: string[] = [];
    const captureFrame = vi.fn(async () => {
      order.push("frame");
      return { path: join(root, "frame.jpg") };
    });
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async () => ({ browserConsoleBuffer: [] })),
      initializeSession: vi.fn(async () => {
        order.push("init");
      }),
      captureFrame,
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn().mockResolvedValue(undefined),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    const tasks = [0, 1].map((workerId) => ({
      workerId,
      startFrame: workerId,
      endFrame: workerId + 1,
      outputDir: join(root, `worker-${workerId}`),
    }));
    const run = async (verifyFirstSession: () => Promise<void>) => {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      return executeParallelCapture(
        "http://127.0.0.1",
        root,
        tasks,
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        undefined,
        undefined,
        { verifyFirstSession },
      );
    };

    try {
      let pass!: () => void;
      const gated = run(
        () =>
          new Promise<void>((resolve) => {
            order.push("verify");
            pass = resolve;
          }),
      );
      await vi.waitFor(() => expect(order).toContain("verify"));
      for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
      expect(order.filter((step) => step === "frame")).toEqual([]);
      pass();
      await gated;
      expect(order.filter((step) => step === "verify")).toHaveLength(1);
      expect(order.filter((step) => step === "frame")).toHaveLength(2);

      order.length = 0;
      await expect(
        run(async () => {
          throw new Error("probe said no");
        }),
      ).rejects.toThrow(/probe said no/);
      expect(order).not.toContain("frame");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("every worker prepares its own session without waiting for worker 0's check, and a worker lost before that is reported", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-prepare-session-"));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
        if (outputDir.endsWith("worker-2")) throw new Error("Protocol error: Target closed");
        return { browserConsoleBuffer: [] };
      }),
      initializeSession: vi.fn(async () => {}),
      captureFrame: vi.fn(async () => ({ path: join(root, "frame.jpg") })),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn().mockResolvedValue(undefined),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    try {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      const prepared: { workerId: number; workerCount: number }[] = [];
      const unprepared: number[] = [];
      let pass!: () => void;
      const result = executeParallelCapture(
        "http://127.0.0.1",
        root,
        [0, 1, 2].map((workerId) => ({
          workerId,
          startFrame: workerId,
          endFrame: workerId + 1,
          outputDir: join(root, `worker-${workerId}`),
        })),
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          verifyFirstSession: () => new Promise<void>((resolve) => (pass = resolve)),
          prepareSession: async (_session, worker) => {
            prepared.push(worker);
          },
          onSessionUnprepared: (workerId) => unprepared.push(workerId),
        },
      ).catch(() => {});
      await vi.waitFor(() => expect(unprepared).toEqual([2]));
      expect(prepared.sort((a, b) => a.workerId - b.workerId)).toEqual([
        { workerId: 0, workerCount: 3 },
        { workerId: 1, workerCount: 3 },
      ]);
      pass();
      await result;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a worker 0 that fails before its check does not leave the other workers waiting", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-first-session-dead-"));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
        if (outputDir.endsWith("worker-0")) throw new Error("Protocol error: Target closed");
        return { browserConsoleBuffer: [] };
      }),
      initializeSession: vi.fn(async () => {}),
      captureFrame: vi.fn(),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn().mockResolvedValue(undefined),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    try {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      const result = executeParallelCapture(
        "http://127.0.0.1",
        root,
        [0, 1].map((workerId) => ({
          workerId,
          startFrame: workerId,
          endFrame: workerId + 1,
          outputDir: join(root, `worker-${workerId}`),
        })),
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        undefined,
        undefined,
        { verifyFirstSession: async () => {} },
      );
      await expect(result).rejects.toMatchObject({ name: "CaptureFailure" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
