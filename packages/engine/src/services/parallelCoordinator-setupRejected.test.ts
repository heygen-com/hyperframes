import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import { preloadParallelCoordinator } from "./__test_utils__/preloadParallelCoordinator.js";

beforeAll(preloadParallelCoordinator, 60_000);

const CODE = "COMPOSITION_SETUP_REJECTED";

function codesIn(error: unknown): unknown[] {
  const codes: unknown[] = [];
  for (let seen = error; seen instanceof Error; seen = seen.cause) {
    if ("code" in seen && seen.code !== undefined) codes.push(seen.code);
  }
  return codes;
}

describe("a setup rejection in a parallel capture", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("./frameCapture.js");
  });

  // Rejects the setup of every worker in `rejecting`, and returns what the pool threw.
  async function capture(rejecting: string[]): Promise<unknown> {
    const root = mkdtempSync(join(tmpdir(), "hf-setup-rejected-"));
    vi.doMock("./frameCapture.js", () => ({
      createCaptureSession: vi.fn(
        async (_url: string, outputDir: string) =>
          ({ options: {}, browserConsoleBuffer: [], outputDir }) as unknown as CaptureSession,
      ),
      initializeSession: vi.fn(async (session: { outputDir: string }) => {
        if (rejecting.some((worker) => session.outputDir.endsWith(worker))) {
          throw Object.assign(new Error("setup rejected"), { code: CODE });
        }
      }),
      captureFrame: vi.fn(async (_session: CaptureSession, frameIndex: number) => ({
        path: join(root, `frame_${frameIndex}.png`),
      })),
      captureFrameToBuffer: vi.fn(),
      captureFrameToBufferPipelined: vi.fn(),
      closeCaptureSession: vi.fn(async () => {}),
      getCapturePerfSummary: vi.fn(() => ({ frames: 0 })),
    }));
    try {
      const { distributeFrames, executeParallelCapture } = await import("./parallelCoordinator.js");
      return await executeParallelCapture(
        "http://127.0.0.1",
        root,
        distributeFrames(20, 2, root),
        { width: 320, height: 180, fps: { num: 30, den: 1 } },
        () => null,
      ).catch((error: unknown) => error);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("gives no code to a later worker's setup failure once another session of the render was ready", async () => {
    const error = await capture(["worker-1"]);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("setup rejected");
    expect(codesIn(error)).toEqual([]);
  });

  it("keeps the code when the first session of the render is the one rejected", async () => {
    expect(codesIn(await capture(["worker-0", "worker-1"]))).toContain(CODE);
  });
});
