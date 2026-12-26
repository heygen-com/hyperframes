import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import { CaptureFailure } from "./captureFailure.js";
import { PageScriptBusyError } from "./pageResponsiveness.js";
import type { CaptureOptions } from "../types.js";

type Stage = "setup" | "capture" | "together" | "peer abort" | "memory stop";
const pool = vi.hoisted(() => ({
  failures: [] as readonly Error[],
  stage: "setup" as Stage,
  capturing: 0,
  release: () => {},
  allCapturing: Promise.resolve(),
  closed: [] as PromiseWithResolvers<void>[],
  beforeFailing: (_session: { workerId: number; options?: CaptureOptions }): void => {},
}));

// Keeps the test off frameCapture's large module graph, as the peer-abort test does.
vi.mock("./frameCapture.js", () => ({
  createCaptureSession: vi.fn(async (_url: string, outputDir: string, options: CaptureOptions) => ({
    workerId: Number(outputDir.slice(-1)),
    options,
    browserConsoleBuffer: [],
  })),
  initializeSession: vi.fn(async (session: CaptureSession & { workerId: number }) => {
    if (pool.stage === "setup" && session.workerId === 0) throw pool.failures[0];
    await Promise.resolve();
  }),
  captureFrame: vi.fn(async (session: CaptureSession & { workerId: number }) => {
    if (++pool.capturing === pool.failures.length) pool.release();
    await pool.allCapturing;
    pool.beforeFailing(session);
    if (pool.stage === "capture") await pool.closed[session.workerId + 1]?.promise;
    const failure = pool.failures[session.workerId];
    // A busy page's verdict sits on its session, and a capture call that settles rethrows it. In "peer abort" a later
    // worker's page is marked busy but its call is still open when the pool stops it.
    if (failure instanceof PageScriptBusyError)
      Object.assign(session, { pageUnresponsive: failure });
    if (pool.stage === "peer abort" && session.workerId > 0) await new Promise(() => {});
    throw failure;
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
 * does, and stops its peers. "together": every worker captures, then all fail at once; "peer abort": the same, but a
 * later worker's busy call is still open when the pool stops it. "capture": the same, the last first and each other
 * once the one after it is closed. "memory stop": worker 0 uses up the memory just before they all fail. */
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
    beforeFailing: ({ workerId, options }: { workerId: number; options?: CaptureOptions }) => {
      if (stage === "memory stop" && workerId === 0)
        options?.onMemorySample?.({ samples: 1, rssLastMb: Number.MAX_SAFE_INTEGER });
    },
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

  it.each(["together", "peer abort"] as const)(
    "says so when every worker's page went busy at once (%s)",
    async (stage) => {
      const failure = await poolFailure(
        [new PageScriptBusyError(5_000), new PageScriptBusyError(5_000)],
        stage,
      );
      expect((failure as Error).message).toMatch(/Worker 0: .*; Worker 1: /);
      expect(failure).toMatchObject({ name: "CaptureFailure", pageBusy: true });
    },
  );

  it.each([
    ["first", [new PageScriptBusyError(5_000), new Error("Target closed")]],
    ["second", [new Error("Target closed"), new PageScriptBusyError(5_000)]],
  ] as const)(
    "does not when another page closed at the same moment (busy %s)",
    async (_, failures) => {
      const failure = await poolFailure(failures, "together");
      expect((failure as Error).message).toContain("Target closed");
      expect(failure).toMatchObject({ name: "CaptureFailure", pageBusy: false });
    },
  );

  it("does not when the failing worker's own verdict says other failures stood beside the busy page", async () => {
    const busy = new PageScriptBusyError(5_000);
    const mixed = new CaptureFailure({
      kind: "authoring",
      message: busy.message,
      cause: busy,
      pageBusy: false,
    });
    const failure = await poolFailure([mixed, busy], "setup");
    expect(failure).toMatchObject({ name: "CaptureFailure", pageBusy: false });
  });

  it("keeps an independent file error even if the path contains cancelled", async () => {
    const file = new Error("EACCES: permission denied, open '/tmp/cancelled/frame.png'");
    const failure = await poolFailure([new PageScriptBusyError(5_000), file], "capture");
    expect(failure).toMatchObject({ name: "CaptureFailure", pageBusy: false });
    expect((failure as Error).message).toContain("EACCES");
  });

  it("does not when the pool had stopped for memory", async () => {
    vi.spyOn(console, "warn").mockImplementationOnce(() => {});
    const failure = await poolFailure(
      [new PageScriptBusyError(5_000), new PageScriptBusyError(5_000)],
      "memory stop",
    );
    expect((failure as Error).message).toContain("capture memory limit reached");
    expect(failure).toMatchObject({ name: "CaptureFailure", pageBusy: false });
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
