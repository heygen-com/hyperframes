import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureFailure, isMemoryExhaustionError } from "./captureFailure.js";
import { createChromeMemorySampler, type ChromeMemorySampler } from "./chromeMemorySampler.js";
import { PageScriptBusyError } from "./pageResponsiveness.js";
import * as frameCapture from "./frameCapture.js";
import type { CaptureSession } from "./frameCapture.js";
import { captureMemoryRetryWorkers, createCaptureMemoryWatch } from "./parallelCoordinator.js";
import type { CaptureOptions } from "../types.js";

const GIB = 1024;

interface StandInSession {
  worker: number;
  chromeMemory: ChromeMemorySampler;
  grow: () => Promise<void>;
  close: () => Promise<void>;
}

describe("createCaptureMemoryWatch", () => {
  it("stops once, when the workers' latest samples together pass three quarters of memory", () => {
    const failures: CaptureFailure[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const watch = createCaptureMemoryWatch(
      (failure) => failures.push(failure),
      () => 3,
      24 * GIB,
    );

    watch.record(0, { samples: 1, rssLastMb: 6_000 });
    watch.record(1, { samples: 1, rssLastMb: 6_000 });
    watch.record(2, { samples: 1, rssLastMb: 6_000 });
    // A newer sample replaces that worker's last one: 18,000 MB is under the 18,432 MB mark.
    watch.record(0, { samples: 2, rssLastMb: 6_000 });
    watch.record(1, { samples: 2 });
    expect(failures).toHaveLength(0);

    watch.record(2, { samples: 2, rssLastMb: 6_500 });
    watch.record(2, { samples: 3, rssLastMb: 9_000 });

    expect(failures).toHaveLength(1);
    expect(failures[0]?.kind).toBe("memory_exhaustion");
    expect(failures[0]?.message).toBe(
      "[Parallel] capture memory limit reached: 3 browsers at 18500 MB of 24576 MB, largest 6500 MB",
    );
    expect(isMemoryExhaustionError(new Error(failures[0]?.message))).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("does not count a finished worker's closed browser against the ones still capturing", () => {
    const failures: CaptureFailure[] = [];
    const watch = createCaptureMemoryWatch(
      (failure) => failures.push(failure),
      () => 3,
      24 * GIB,
    );

    watch.record(0, { samples: 1, rssLastMb: 9_000 });
    watch.record(1, { samples: 1, rssLastMb: 9_000 });
    watch.release(0);
    watch.record(1, { samples: 2, rssLastMb: 9_500 });
    // The closing session's last sample arrives after the release and is not put back in the sum.
    watch.record(0, { samples: 2, rssLastMb: 9_000 });
    watch.record(2, { samples: 1, rssLastMb: 100 });

    expect(failures).toHaveLength(0);
  });

  it("never stops the last worker left running", () => {
    const failures: CaptureFailure[] = [];
    const watch = createCaptureMemoryWatch(
      (failure) => failures.push(failure),
      () => 2,
      24 * GIB,
    );

    watch.record(0, { samples: 1, rssLastMb: 3_000 });
    watch.release(0);
    watch.record(1, { samples: 1, rssLastMb: 20_000 });

    expect(failures).toHaveLength(0);
  });
});

// The retry is sized from the browsers named in the stop: a finished worker's closed browser must not be among them.
it("names only the started browsers still running in the stop", () => {
  const failures: CaptureFailure[] = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const watch = createCaptureMemoryWatch(
    (failure) => failures.push(failure),
    () => 3,
    24 * GIB,
  );
  watch.record(0, { samples: 1, rssLastMb: 2_000 });
  watch.record(1, { samples: 1, rssLastMb: 9_500 });
  watch.release(0);
  watch.record(2, { samples: 1, rssLastMb: 9_500 });
  vi.restoreAllMocks();

  expect(failures[0]?.message).toBe(
    "[Parallel] capture memory limit reached: 2 browsers at 19000 MB of 24576 MB, largest 9500 MB",
  );
});

describe("captureMemoryRetryWorkers", () => {
  const stopped = (sizes: string) =>
    new Error(`[Parallel] Capture failed: [Parallel] capture memory limit reached: ${sizes}; `);

  it.each([
    [
      "as many as fit at the largest browser",
      "4 browsers at 19000 MB of 24576 MB, largest 5000 MB",
      2,
    ],
    [
      "one fewer when all would fit again",
      "4 browsers at 19000 MB of 24576 MB, largest 3000 MB",
      3,
    ],
    ["one when none fits the share", "2 browsers at 19000 MB of 24576 MB, largest 13000 MB", 1],
    ["one when the sizes cannot be read", "browsers over the mark", 1],
  ])("gives %s", (_case, sizes, workers) => {
    expect(captureMemoryRetryWorkers(stopped(sizes))).toBe(workers);
  });

  // Guards: reading the sizes taking time that grows with the square of a long run of digits in the message.
  it("gives one, promptly, when the message carries a very long run of digits", () => {
    const started = performance.now();
    expect(captureMemoryRetryWorkers(stopped(`${"0".repeat(200_000)} MB`))).toBe(1);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("gives nothing for a failure that is not the pool's own stop", () => {
    expect(captureMemoryRetryWorkers(new Error("JavaScript heap out of memory"))).toBeUndefined();
    expect(captureMemoryRetryWorkers("capture memory limit reached")).toBeUndefined();
  });

  it("reads the stop the watch raises", () => {
    const failures: CaptureFailure[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const watch = createCaptureMemoryWatch(
      (failure) => failures.push(failure),
      () => 4,
      24 * GIB,
    );
    for (const worker of [0, 1, 2, 3]) watch.record(worker, { samples: 1, rssLastMb: 5_000 });
    vi.restoreAllMocks();

    expect(captureMemoryRetryWorkers(failures[0])).toBe(2);
  });
});

describe("a parallel capture whose browsers keep growing while they capture", () => {
  // The pool is loaded fresh, so it picks up the stand-in capture session below.
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("./frameCapture.js");
    vi.doUnmock("./systemMemory.js");
    vi.doUnmock("../utils/psnr.js");
    vi.restoreAllMocks();
  });

  /**
   * `nextMb` gives a worker's browser memory after each frame; `beforeFrame` can hold a worker's frames back. With
   * `end.closingMb` every browser holds that much once all of them are closing; `end.streaming` hands frames back.
   */
  async function capture(
    workers: number,
    nextMb: (worker: number, mb: number) => number,
    beforeFrame: (worker: number) => Promise<void> | void = () => {},
    loadedMb = 3_000,
    end: { closingMb?: number; streaming?: boolean } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "hf-memory-watch-"));
    const captured: number[] = [];
    const failures: CaptureFailure[] = [];
    let closing = 0;
    let allClosing!: () => void;
    const everyBrowserClosing = new Promise<void>((resolve) => (allClosing = resolve));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const captureOneFrame = async (session: CaptureSession, frameIndex: number) => {
      captured.push(frameIndex);
      const standIn = session as unknown as StandInSession;
      await beforeFrame(standIn.worker);
      await standIn.grow();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { path: join(root, `frame_${frameIndex}.png`), buffer: Buffer.alloc(0) };
    };
    vi.doMock("./systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./systemMemory.js")>()),
      getSystemTotalMb: () => 24 * GIB,
    }));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, dir: string, options: CaptureOptions) => {
        const worker = Number(dir.slice(dir.lastIndexOf("-") + 1));
        let rssMb = loadedMb;
        // The sampler a real session carries, reading this stand-in browser's memory.
        const chromeMemory = createChromeMemorySampler({
          intervalMs: 60_000,
          onSample: options.onMemorySample,
          getPids: async () => ({ browser: worker + 1, renderers: [], gpu: [] }),
          sampleRss: async (pids) => pids.map((pid) => ({ pid, rssMb })),
        });
        chromeMemory.start();
        const standIn: StandInSession = {
          worker,
          chromeMemory,
          grow: () => {
            rssMb = nextMb(worker, rssMb);
            return chromeMemory.sampleOnce();
          },
          close: async () => {
            chromeMemory.stop();
            if (end.closingMb !== undefined) {
              if (++closing === workers) allClosing();
              await everyBrowserClosing;
              rssMb = end.closingMb;
            }
            await chromeMemory.sampleOnce();
          },
        };
        return { ...standIn, options, browserConsoleBuffer: [] } as unknown as CaptureSession;
      }),
      initializeSession: vi.fn(async () => {}),
      captureFrame: vi.fn(captureOneFrame),
      captureFrameToBuffer: vi.fn(captureOneFrame),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn((session: CaptureSession) =>
        (session as unknown as StandInSession).close(),
      ),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    try {
      const { distributeFrames, executeParallelCapture } = await import("./parallelCoordinator.js");
      const outcome = await executeParallelCapture(
        "http://127.0.0.1",
        root,
        distributeFrames(120, workers, root),
        { width: 1920, height: 1080, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        end.streaming ? async () => {} : undefined,
        undefined,
        { onWorkerFailure: (failure) => failures.push(failure) },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      return { outcome, captured, failures };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  async function failDiskComparison(first: "memory" | "frame 1" | "busy page") {
    const root = mkdtempSync(join(tmpdir(), "hf-memory-verify-"));
    const failures: CaptureFailure[] = [];
    const samples: CaptureOptions["onMemorySample"][] = [];
    const compared: string[] = [];
    let checking!: CaptureSession;
    let release!: () => void;
    const bothChecking = new Promise<void>((resolve) => (release = resolve));
    let stopped!: () => void;
    const poolStopped = new Promise<void>((resolve) => (stopped = resolve));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.doMock("./systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./systemMemory.js")>()),
      getSystemTotalMb: () => 24 * GIB,
    }));
    vi.doMock("./frameCapture.js", () => ({
      ...frameCapture,
      createCaptureSession: async (_url: string, outputDir: string, options: CaptureOptions) => {
        samples.push(options.onMemorySample);
        return {
          outputDir,
          options,
          captureMode: "drawelement",
          deVerifyFrames: new Map(),
          browserConsoleBuffer: [],
        };
      },
      initializeSession: vi.fn(),
      closeCaptureSession: vi.fn(async () => {}),
      captureFrame: async (session: CaptureSession, frame: number) => {
        const path = join(session.outputDir, `frame_${String(frame).padStart(6, "0")}.jpg`);
        if (frame === 1) checking = session;
        session.deVerifyFrames?.set(frame, Buffer.from(`truth-${frame}`));
        writeFileSync(path, `captured-${frame}`);
        return { path };
      },
      getCapturePerfSummary: () => ({ frames: 1 }),
    }));
    vi.doMock("../utils/psnr.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../utils/psnr.js")>()),
      psnrDb: async (bytes: Buffer) => {
        compared.push(bytes.toString());
        if (compared.length === 2) {
          if (first === "busy page") checking.pageUnresponsive = new PageScriptBusyError(5_000);
          if (first === "memory") {
            for (const sample of samples) sample?.({ samples: 1, rssLastMb: 10 * GIB });
          }
          release();
        }
        await bothChecking;
        if (bytes.toString() === "captured-1") return 1;
        await poolStopped;
        return first === "frame 1" ? 2 : Infinity;
      },
    }));

    try {
      const { distributeFrames, executeParallelCapture } = await import("./parallelCoordinator.js");
      const error = await executeParallelCapture(
        "http://127.0.0.1",
        root,
        distributeFrames(2, 2, root),
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          knownBrowserRssMb: 1,
          onWorkerFailure: (failure) => {
            failures.push(failure);
            stopped();
          },
        },
      ).catch((reason: unknown) => reason);
      expect(compared.sort()).toEqual(["captured-0", "captured-1"]);
      expect(failures).toHaveLength(1);
      expect((error as Error).message).toContain(failures[0]!.message);

      return { error, firstFailure: failures[0]! };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("keeps a failed disk comparison when memory stops the pool during verification", async () => {
    const { error, firstFailure } = await failDiskComparison("memory");
    expect(firstFailure.kind).toBe("memory_exhaustion");
    expect((error as Error).message).toContain("self-verify failed at frame 1");
    expect(error).toMatchObject({ kind: "memory_exhaustion" });
    expect(frameCapture.isDrawElementVerificationError(error)).toBe(true);
    expect(frameCapture.getDrawElementVerificationDetails(error)).toMatchObject({
      kind: "psnr",
      frameIndex: 1,
      failedDb: 1,
    });
  });

  it("preserves disk damage when the page stops responding during comparison", async () => {
    const { error } = await failDiskComparison("busy page");
    expect(frameCapture.getDrawElementVerificationDetails(error)?.frameIndex).toBe(1);
  });

  it("keeps the first failed comparison even when a lower frame fails later", async () => {
    const { error, firstFailure } = await failDiskComparison("frame 1");
    expect(frameCapture.getDrawElementVerificationDetails(firstFailure)?.frameIndex).toBe(1);
    expect((error as Error).cause).toBe(firstFailure);
  });

  it("fails the pool as memory exhaustion before every frame is captured", async () => {
    // 4 browsers fit at 3 GiB each; at 500 MB a frame they pass 18 GiB together after a few frames each.
    const { outcome, captured } = await capture(4, (_worker, mb) => mb + 500);

    // The pool was loaded as a fresh module, so its error is told by kind and wording, not by class.
    expect(outcome).toMatchObject({ kind: "memory_exhaustion" });
    expect((outcome as Error).message).toMatch(
      /^\[Parallel\] Capture failed: \[Parallel\] capture memory limit reached: \d browsers at \d+ MB of 24576 MB, largest \d+ MB; /,
    );
    expect(captured.length).toBeLessThan(120);
  });

  it("captures every frame when the browsers stay under the mark", async () => {
    const { outcome, captured } = await capture(4, (_worker, mb) => mb + 10);

    expect(outcome).toBeUndefined();
    expect(captured).toHaveLength(120);
  });

  it("stops counting a worker's browser once that worker has finished and closed it", async () => {
    // Worker 0 sits at 10 GB and captures its 40 frames first; workers 1 and 2 then climb to 7 GB each, under
    // the 18 GiB mark together but over it with worker 0's closed browser. They are held back by the frame count,
    // not by a timer, so the order is the same everywhere.
    let firstWorkerFrames = 0;
    let firstWorkerDone!: () => void;
    const afterFirstWorker = new Promise<void>((resolve) => (firstWorkerDone = resolve));
    const { outcome, captured } = await capture(
      3,
      (worker, mb) => {
        if (worker !== 0) return mb + 100;
        if (++firstWorkerFrames === 40) firstWorkerDone();
        return 10_000;
      },
      (worker) => (worker === 0 ? undefined : afterFirstWorker),
    );

    expect(outcome).toBeUndefined();
    expect(captured).toHaveLength(120);
  });

  it("does not stop a pool that memory fitted down to one worker", async () => {
    // Worker 0 loads at 13 GB, so only one browser fits in 24 GiB; it then grows past the 18 GiB mark alone.
    const { outcome, captured } = await capture(4, (_worker, mb) => mb + 500, undefined, 13_000);

    expect(outcome).toBeUndefined();
    expect(captured).toHaveLength(120);
  });

  // Worker 0's load-time sample arrives before the pool is fitted: it must not be judged against the requested count.
  it("captures every frame when the page loads over the mark and only one browser fits", async () => {
    const { outcome, captured, failures } = await capture(
      4,
      (_worker, mb) => mb,
      undefined,
      19_000,
    );

    expect(outcome).toBeUndefined();
    expect(failures).toEqual([]);
    expect(captured).toHaveLength(120);
  });

  it("captures every frame when the one browser that fits loads under the mark", async () => {
    const { outcome, captured, failures } = await capture(
      4,
      (_worker, mb) => mb,
      undefined,
      13_000,
    );

    expect(outcome).toBeUndefined();
    expect(failures).toEqual([]);
    expect(captured).toHaveLength(120);
  });

  // A browser's closing sample comes after its last frame: it must not fail a capture that already delivered them all.
  it("reports no failure when the closing samples pass the mark after every frame was delivered", async () => {
    const { outcome, captured, failures } = await capture(
      2,
      (_worker, mb) => mb,
      undefined,
      3_000,
      {
        closingMb: 9_500,
        streaming: true,
      },
    );

    expect(outcome).toBeUndefined();
    expect(failures).toEqual([]);
    expect(captured).toHaveLength(120);
  });

  it("reports no failure when the closing samples stay under the mark", async () => {
    const { outcome, captured, failures } = await capture(
      2,
      (_worker, mb) => mb,
      undefined,
      3_000,
      {
        closingMb: 8_000,
        streaming: true,
      },
    );

    expect(outcome).toBeUndefined();
    expect(failures).toEqual([]);
    expect(captured).toHaveLength(120);
  });

  it("lets a single worker run on: there is no smaller pool to retry with", async () => {
    const { outcome, captured } = await capture(1, (_worker, mb) => mb + 500);

    expect(outcome).toBeUndefined();
    expect(captured).toHaveLength(120);
  });
});
