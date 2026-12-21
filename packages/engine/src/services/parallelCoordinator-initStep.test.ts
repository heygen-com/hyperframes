import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import type { ParallelWorkerPhaseDiagnostic } from "./parallelCoordinator.js";
import { preloadParallelCoordinator } from "./__test_utils__/preloadParallelCoordinator.js";

beforeAll(preloadParallelCoordinator, 60_000);

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("./frameCapture.js");
});

const held = () => {
  let release!: () => void;
  const until = new Promise<void>((resolve) => (release = resolve));
  return { until, release };
};

it("names the step a worker's session init is in, so a stall there says which one", async () => {
  const root = mkdtempSync(join(tmpdir(), "hf-init-step-"));
  const pageLoad = held();
  const preparation = held();
  const check = held();
  vi.doMock("./frameCapture.js", () => ({
    createCaptureSession: vi.fn(async (_url: string, outputDir: string) => ({
      workerId: outputDir.endsWith("worker-0") ? 0 : 1,
      browserConsoleBuffer: [],
    })),
    initializeSession: vi.fn(async (session: CaptureSession & { workerId: number }) => {
      if (session.workerId === 0) await pageLoad.until;
    }),
    captureFrame: vi.fn(async () => ({ path: join(root, "frame.png") })),
    captureFrameToBuffer: vi.fn(),
    captureFrameToBufferPipelined: vi.fn(),
    closeCaptureSession: vi.fn().mockResolvedValue(undefined),
    getCapturePerfSummary: vi.fn(() => ({ frames: 1 })),
  }));
  try {
    const { executeParallelCapture } = await import("./parallelCoordinator.js");
    const init = new Map<number, ParallelWorkerPhaseDiagnostic>();
    const step = (workerId: number) => init.get(workerId)?.readStep?.();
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
      (progress) => {
        const phase = progress.latestWorkerPhase;
        if (phase?.phase === "session_init") init.set(phase.workerId, phase);
      },
      undefined,
      undefined,
      {
        prepareSession: async (_session, worker) => {
          if (worker.workerId === 0) await preparation.until;
        },
        verifyFirstSession: () => check.until,
      },
    );
    await vi.waitFor(() => expect(step(0)).toBe("page load"));
    pageLoad.release();
    await vi.waitFor(() => expect(step(0)).toBe("session preparation"));
    preparation.release();
    await vi.waitFor(() => expect(step(0)).toBe("verify gate"));
    await vi.waitFor(() => expect(step(1)).toBe("waiting for worker 0's check"));
    check.release();
    await result.catch(() => {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("releases the capture session and before-capture hook from emitted phase diagnostics once capture ends", async () => {
  const root = mkdtempSync(join(tmpdir(), "hf-phase-retainer-"));
  const kept: ParallelWorkerPhaseDiagnostic[] = [];
  let sessionRef!: WeakRef<object>;
  let hookCacheRef!: WeakRef<object>;

  // Plain functions (not vi.fn) so Vitest's mock.calls/mock.results arrays do not pin `session`.
  vi.doMock("./frameCapture.js", () => ({
    createCaptureSession: async (_url: string, _dir: string, _opts: unknown, hook: unknown) => {
      const session = {
        captureStep: "capturing the frame",
        onBeforeCapture: hook,
        browserConsoleBuffer: [],
      };
      sessionRef = new WeakRef(session);
      return session;
    },
    initializeSession: async () => undefined,
    captureFrame: async () => ({ path: join(root, "frame.png") }),
    captureFrameToBuffer: async () => undefined,
    captureFrameToBufferPipelined: async () => undefined,
    closeCaptureSession: async () => undefined,
    getCapturePerfSummary: () => ({ frames: 1 }),
  }));
  try {
    const { executeParallelCapture } = await import("./parallelCoordinator.js");
    const run = async () => {
      const hookCache = { frames: new Array<string>(1024).fill("data:image/jpeg;base64,AAAA") };
      hookCacheRef = new WeakRef(hookCache);
      const createHook = () => async () => {
        void hookCache.frames.length;
      };
      await executeParallelCapture(
        "http://127.0.0.1",
        root,
        [{ workerId: 0, startFrame: 0, endFrame: 1, outputDir: join(root, "worker-0") }],
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        createHook,
        undefined,
        (progress) => {
          if (progress.latestWorkerPhase) kept.push(progress.latestWorkerPhase);
        },
        undefined,
        undefined,
        {
          onWorkerOperation: (diag) => kept.push(diag),
        },
      );
    };
    await run();
    expect(kept.length).toBeGreaterThan(0);

    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();

    expect(sessionRef.deref()).toBeUndefined();
    expect(hookCacheRef.deref()).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
