import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import type { ParallelWorkerPhaseDiagnostic } from "./parallelCoordinator.js";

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
