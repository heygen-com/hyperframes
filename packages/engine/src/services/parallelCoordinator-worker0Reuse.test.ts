import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";

describe("executeParallelCapture worker 0 probe session reuse", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("./frameCapture.js");
    vi.doUnmock("./screenshotService.js");
    vi.doUnmock("../utils/assertSwiftShader.js");
    vi.doUnmock("../utils/readWebGlVendorInfoFromCanvas.js");
  });

  it("reuses the initialized probe session for worker 0 without launching or navigating away", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-w0-reuse-"));
    const launched: string[] = [];
    const prepared: CaptureSession[] = [];
    const forgotten: unknown[] = [];
    const closed: CaptureSession[] = [];
    const captured: number[] = [];
    const probeGoto = vi.fn();

    const reusedProbe = {
      isInitialized: true,
      captureMode: "beginframe",
      launchCaptureMode: "beginframe",
      options: {},
      browserConsoleBuffer: [],
      browser: { connected: true, version: vi.fn(async () => "HeadlessChrome/160") },
      page: {
        goto: probeGoto,
        evaluate: vi.fn(async () => ({
          vendor: "Google Inc. (Google)",
          renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))",
        })),
      },
      chromeMemory: {
        sampleOnce: vi.fn(async () => {}),
        stats: () => ({ samples: 1, rssLastMb: 250 }),
      },
    } as unknown as CaptureSession;

    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
        launched.push(outputDir.slice(-8));
        return {
          isInitialized: false,
          captureMode: "beginframe",
          launchCaptureMode: "beginframe",
          options: {},
          browserConsoleBuffer: [],
          browser: { connected: true, version: vi.fn(async () => "HeadlessChrome/160") },
          page: { goto: vi.fn(), evaluate: vi.fn() },
          chromeMemory: {
            sampleOnce: async () => {},
            stats: () => ({ samples: 1, rssLastMb: 250 }),
          },
        } as unknown as CaptureSession;
      }),
      initializeSession: vi.fn(async () => {}),
      prepareCaptureSessionForReuse: vi.fn(async (session: CaptureSession) => {
        prepared.push(session);
      }),
      captureFrame: vi.fn(),
      captureFrameToBuffer: vi.fn(async (_session: CaptureSession, frameIndex: number) => {
        captured.push(frameIndex);
        return Buffer.from([frameIndex]);
      }),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn(async (session: CaptureSession) => {
        closed.push(session);
      }),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    vi.doMock("./screenshotService.js", () => ({
      forgetBeginFrameCapture: vi.fn((page: unknown) => forgotten.push(page)),
    }));

    try {
      const { distributeFramesInterleaved, executeParallelCapture } =
        await import("./parallelCoordinator.js");
      const { initializeSession } = await import("./frameCapture.js");
      const tasks = distributeFramesInterleaved(12, 3, root);

      await executeParallelCapture(
        "http://127.0.0.1",
        root,
        tasks,
        { width: 1920, height: 1080, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        async () => {},
        { browserGpuMode: "software" },
        { reusedWorker0Session: reusedProbe },
      );

      expect(launched).toEqual(["worker-1", "worker-2"]);
      expect(initializeSession).toHaveBeenCalledTimes(2);
      expect(prepared).toEqual([reusedProbe]);
      expect(forgotten).toEqual([reusedProbe.page]);
      expect(probeGoto).not.toHaveBeenCalled();
      expect(closed).toContain(reusedProbe);
      expect([...captured].sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("closes an unconsumed reusedWorker0Session if tasks omit worker 0", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-w0-unconsumed-"));
    const closed: CaptureSession[] = [];
    const reusedProbe = {
      isInitialized: true,
      options: {},
      browserConsoleBuffer: [],
      page: {},
    } as unknown as CaptureSession;

    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(async () => ({
        isInitialized: false,
        options: {},
        browserConsoleBuffer: [],
        browser: { connected: true, version: vi.fn(async () => "HeadlessChrome/160") },
        page: {},
      })),
      initializeSession: vi.fn(async () => {}),
      prepareCaptureSessionForReuse: vi.fn(async () => {}),
      captureFrame: vi.fn(async () => ({ path: join(root, "f.png") })),
      captureFrameToBuffer: vi.fn(async () => Buffer.alloc(1)),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn(async (session: CaptureSession) => {
        closed.push(session);
      }),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    vi.doMock("./screenshotService.js", () => ({
      forgetBeginFrameCapture: vi.fn(),
    }));

    try {
      const { executeParallelCapture } = await import("./parallelCoordinator.js");
      await executeParallelCapture(
        "http://127.0.0.1",
        root,
        [{ workerId: 1, startFrame: 0, endFrame: 2, outputDir: join(root, "worker-1") }],
        { width: 64, height: 64, fps: { num: 30, den: 1 } },
        () => null,
        undefined,
        undefined,
        async () => {},
        undefined,
        { reusedWorker0Session: reusedProbe },
      );

      expect(closed).toContain(reusedProbe);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
