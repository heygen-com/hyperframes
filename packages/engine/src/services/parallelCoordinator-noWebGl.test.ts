import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { EngineConfig } from "../config.js";
import { BROWSER_GPU_NOT_SOFTWARE } from "../utils/assertSwiftShader.js";
import type { CaptureSession } from "./frameCapture.js";
import { preloadParallelCoordinator } from "./__test_utils__/preloadParallelCoordinator.js";

beforeAll(preloadParallelCoordinator, 60_000);

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("./frameCapture.js");
  vi.doUnmock("../utils/readWebGlVendorInfoFromCanvas.js");
  vi.restoreAllMocks();
});

async function capture(input: {
  workers: number;
  config: Partial<EngineConfig>;
  backend?: { vendor: string; renderer: string };
}) {
  const root = mkdtempSync(join(tmpdir(), "hf-no-webgl-"));
  const launched: string[] = [];
  const captured: number[] = [];
  const gpuChecks = vi.fn(async () => input.backend ?? { vendor: "", renderer: "" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.doMock("../utils/readWebGlVendorInfoFromCanvas.js", () => ({
    readWebGlVendorInfoFromCanvas: gpuChecks,
  }));
  vi.doMock("./frameCapture.js", () => ({
    createCaptureSession: vi.fn(async (_url: string, outputDir: string) => {
      launched.push(outputDir.slice(-8));
      return { options: {}, browserConsoleBuffer: [] } as unknown as CaptureSession;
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
    const tasks = distributeFrames(60, input.workers, root);
    const outcome = await executeParallelCapture(
      "http://127.0.0.1",
      root,
      tasks,
      { width: 320, height: 180, fps: { num: 30, den: 1 } },
      () => null,
      undefined,
      undefined,
      undefined,
      { browserGpuMode: "software", ...input.config },
    ).then(
      (results) => ({ results, error: undefined }),
      (error: unknown) => ({ results: undefined, error }),
    );
    return { ...outcome, launched, captured, gpuChecks };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function codesIn(error: unknown): unknown[] {
  const codes: unknown[] = [];
  for (let seen = error; seen instanceof Error; seen = seen.cause) {
    if ("code" in seen) codes.push(seen.code);
  }
  return codes;
}

const allFrames = Array.from({ length: 60 }, (_, i) => i);

describe("parallel capture when Chrome has no WebGL context", () => {
  it("a local render captures every frame on one worker instead of refusing", async () => {
    const run = await capture({ workers: 5, config: { allowNoWebGlFallback: true } });

    expect(run.error).toBeUndefined();
    expect(run.launched).toEqual(["worker-0"]);
    expect(run.results?.map((r) => [r.startFrame, r.endFrame])).toEqual([[0, 60]]);
    expect([...run.captured].sort((a, b) => a - b)).toEqual(allFrames);
    expect(run.gpuChecks).toHaveBeenCalledTimes(1);
  });

  it("a local render's one-worker retry captures instead of refusing again", async () => {
    const run = await capture({ workers: 1, config: { allowNoWebGlFallback: true } });

    expect(run.error).toBeUndefined();
    expect([...run.captured].sort((a, b) => a - b)).toEqual(allFrames);
  });

  it("without the local opt-in (distributed chunks) it still refuses with BROWSER_GPU_NOT_SOFTWARE", async () => {
    const run = await capture({ workers: 5, config: {} });

    expect(codesIn(run.error)).toContain(BROWSER_GPU_NOT_SOFTWARE);
    expect(run.captured).toEqual([]);
  });

  it("a real non-SwiftShader backend still refuses a local render", async () => {
    const run = await capture({
      workers: 5,
      config: { allowNoWebGlFallback: true },
      backend: { vendor: "Google Inc. (Intel)", renderer: "ANGLE (Intel, D3D11)" },
    });

    expect(codesIn(run.error)).toContain(BROWSER_GPU_NOT_SOFTWARE);
    expect(run.captured).toEqual([]);
  });
});
