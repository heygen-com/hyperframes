import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import { PageScriptBusyError } from "./pageResponsiveness.js";

type Stage = "setup" | "capture" | "together";
const pool = vi.hoisted(() => ({
  failures: [] as readonly Error[],
  stage: "setup" as Stage,
  capturing: 0,
  release: () => {},
  allCapturing: Promise.resolve(),
  closed: [] as PromiseWithResolvers<void>[],
}));

// Keeps the test off frameCapture's large module graph, as the peer-abort test does.
vi.mock("./frameCapture.js", () => ({
  createCaptureSession: vi.fn(async (_url: string, outputDir: string) => ({
    workerId: Number(outputDir.slice(-1)),
    browserConsoleBuffer: [],
  })),
  initializeSession: vi.fn(async (session: CaptureSession & { workerId: number }) => {
    if (pool.stage === "setup" && session.workerId === 0) throw pool.failures[0];
    await Promise.resolve();
  }),
  captureFrame: vi.fn(async (session: CaptureSession & { workerId: number }) => {
    if (++pool.capturing === pool.failures.length) pool.release();
    await pool.allCapturing;
    if (pool.stage === "capture") await pool.closed[session.workerId + 1]?.promise;
    const failure = pool.failures[session.workerId];
    if (pool.stage !== "together" || !(failure instanceof PageScriptBusyError)) throw failure;
    // As the page watchdog does: the busy verdict sits on the session, and the closed page throws its own error.
    Object.assign(session, { pageUnresponsive: failure });
    throw new Error("Protocol error: page closed");
  }),
  captureFrameToBuffer: vi.fn(),
  captureFrameToBufferPipelined: vi.fn(),
  closeCaptureSession: vi.fn(async (session: CaptureSession & { workerId: number }) => {
    pool.closed[session.workerId]?.resolve();
  }),
  getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
}));

import { executeParallelCapture } from "./parallelCoordinator.js";

/** The pool's failure for `failures`, one per worker. "setup": worker 0's setup throws its own, as the peer-abort test
 * does, and stops its peers. "together": every worker captures, then all fail at once, a busy one as a real page does.
 * "capture": every worker captures, then throws, the last first and each other once the one after it is closed. */
async function poolFailure(failures: readonly Error[], stage: Stage): Promise<unknown> {
  const root = mkdtempSync(join(tmpdir(), "hf-page-busy-"));
  const capturing = Promise.withResolvers<void>();
  Object.assign(pool, {
    failures,
    stage,
    capturing: 0,
    release: capturing.resolve,
    allCapturing: capturing.promise,
    closed: failures.map(() => Promise.withResolvers<void>()),
  });
  const tasks = failures.map((_, workerId) => ({
    workerId,
    startFrame: workerId,
    endFrame: workerId + 1,
    outputDir: join(root, `worker-${workerId}`),
  }));
  try {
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
  it("says the busy page is the whole failure when the worker that failed was busy and its peers stopped", async () => {
    const failure = await poolFailure(
      [new PageScriptBusyError(5_000), new PageScriptBusyError(5_000)],
      "setup",
    );
    expect(failure).toMatchObject({ name: "CaptureFailure", pageBusy: true });
  });

  it("says so when every worker's page went busy, each counted", async () => {
    const failure = await poolFailure(
      [new PageScriptBusyError(5_000), new PageScriptBusyError(5_000)],
      "together",
    );
    expect((failure as Error).message).toMatch(/Worker 0: .*; Worker 1: /);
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
