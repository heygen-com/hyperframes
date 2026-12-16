import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import { PageScriptBusyError } from "./pageResponsiveness.js";

/** The pool's failure for `failures`, one per worker. "setup": worker 0's setup throws its own, as the peer-abort test
 * does, and stops its peers. "capture": every worker captures, then throws, the last first and each other once the
 * one after it is closed, so a non-fatal failure is in before a fatal one stops the rest. */
async function poolFailure(
  failures: readonly Error[],
  stage: "setup" | "capture",
): Promise<unknown> {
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
    initializeSession: vi.fn(async (session: CaptureSession & { workerId: number }) => {
      if (stage === "setup" && session.workerId === 0) throw failures[0];
      await Promise.resolve();
    }),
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
    const failure = await poolFailure(
      [new PageScriptBusyError(5_000), new PageScriptBusyError(5_000)],
      "setup",
    );
    expect(failure).toMatchObject({ name: "CaptureFailure", pageBusy: true });
  });

  it("does not when another worker failed of something else", async () => {
    const failure = await poolFailure(
      [new PageScriptBusyError(5_000), new Error("Target closed")],
      "capture",
    );
    expect((failure as Error).message).toContain("Target closed");
    expect(failure).toMatchObject({ name: "CaptureFailure", pageBusy: false });
  });
});
