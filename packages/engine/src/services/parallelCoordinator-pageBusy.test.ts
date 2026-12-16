import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import { PageScriptBusyError } from "./pageResponsiveness.js";

/** The pool's failure when every worker, once all are capturing, throws what `failures` names for it, the last worker
 * first and each other only once the one after it is closed: worker 0 sets up before its peers, and a fatal failure
 * stops every worker that has not failed yet. */
async function poolFailure(failures: readonly Error[]): Promise<unknown> {
  const root = mkdtempSync(join(tmpdir(), "hf-page-busy-"));
  let release = () => {};
  const allCapturing = new Promise<void>((done) => (release = done));
  let capturing = 0;
  const closed = failures.map(() => Promise.withResolvers<void>());
  // Keeps the test off frameCapture's large module graph, as the peer-abort test does.
  vi.doMock("./frameCapture.js", () => ({
    createCaptureSession: vi.fn(async (_url: string, outputDir: string) => ({
      workerId: Number(outputDir.slice(-1)),
      browserConsoleBuffer: [],
    })),
    initializeSession: vi.fn().mockResolvedValue(undefined),
    captureFrame: vi.fn(async (session: CaptureSession & { workerId: number }) => {
      if (++capturing === failures.length) release();
      await allCapturing;
      await closed[session.workerId + 1]?.promise;
      throw failures[session.workerId];
    }),
    captureFrameToBuffer: vi.fn(),
    captureFrameToBufferPipelined: vi.fn(),
    closeCaptureSession: vi.fn(async (session: CaptureSession & { workerId: number }) => {
      closed[session.workerId]?.resolve();
    }),
    getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
  }));
  try {
    const { executeParallelCapture } = await import("./parallelCoordinator.js");
    const tasks = failures.map((_, workerId) => ({
      workerId,
      startFrame: workerId,
      endFrame: workerId + 1,
      outputDir: join(root, `worker-${workerId}`),
    }));
    return await executeParallelCapture(
      "http://127.0.0.1",
      root,
      tasks,
      { width: 320, height: 180, fps: { num: 30, den: 1 } },
      () => null,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("a pool whose page script kept a page busy", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("./frameCapture.js");
  });

  it("says the busy page is the whole failure when every worker failed of it", async () => {
    const failure = await poolFailure([
      new PageScriptBusyError(5_000),
      new PageScriptBusyError(5_000),
    ]);
    expect(failure).toMatchObject({ name: "CaptureFailure", pageBusy: true });
  });

  it("does not when another worker failed of something else", async () => {
    const failure = await poolFailure([new PageScriptBusyError(5_000), new Error("Target closed")]);
    expect((failure as Error).message).toContain("Target closed");
    expect(failure).toMatchObject({ name: "CaptureFailure", pageBusy: false });
  });
});
