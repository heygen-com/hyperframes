import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureFrameToBufferPipelined,
  captureFramesBatchPipelined,
  createCaptureSession,
  prepareCaptureSessionForReuse,
  type CaptureSession,
} from "./frameCapture.js";
import { produceDrawElementFrame, produceDrawElementFrameBatch } from "./drawElementService.js";

vi.mock("./browserManager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browserManager.js")>()),
  resolveBrowserGpuMode: async () => "hardware",
  acquireBrowser: async () => ({
    captureMode: "screenshot",
    browser: {
      version: async () => "Chrome/150.0.0.0",
      newPage: async () => ({
        mainFrame: () => ({}),
        evaluateOnNewDocument: async () => {},
        setViewport: async () => {},
        evaluate: async () => undefined,
        screenshot: async () => Buffer.alloc(0),
      }),
    },
  }),
}));
vi.mock("./drawElementService.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./drawElementService.js")>()),
  produceDrawElementFrame: vi.fn(),
  produceDrawElementFrameBatch: vi.fn(),
}));

const dirs: string[] = [];

async function session(staticFrames: Set<number>): Promise<CaptureSession> {
  const dir = mkdtempSync(join(tmpdir(), "hf-static-dedup-worker-"));
  dirs.push(dir);
  const result = await createCaptureSession(
    "http://localhost:0",
    dir,
    { width: 1920, height: 1080, fps: { num: 30, den: 1 }, format: "jpeg" },
    null,
    { forceScreenshot: true },
  );
  result.isInitialized = true;
  result.captureMode = "drawelement";
  result.workerEncodeEnabled = true;
  result.staticFrames = staticFrames;
  result.staticDedupCount = 0;
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("HF_FAST_CAPTURE_BOUNDARY_SS", "false");
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("worker static-frame dedup anchor", () => {
  it("records the batched frame that produced the reusable encode result", async () => {
    vi.mocked(produceDrawElementFrameBatch).mockResolvedValueOnce({
      encodeResults: [
        Promise.resolve(Buffer.from("frame-8")),
        Promise.resolve(Buffer.from("frame-9")),
      ],
      failedAt: null,
      lateBackgrounds: [],
    });
    const s = await session(new Set([10]));

    await captureFramesBatchPipelined(s, [8, 9], [8 / 30, 9 / 30]);

    expect(s.lastEncodeResultFrame).toBe(9);
    await expect(s.lastEncodeResult).resolves.toEqual(Buffer.from("frame-9"));
  });

  it("does not reuse a batched frame across a non-static screenshot gap", async () => {
    vi.mocked(produceDrawElementFrameBatch).mockResolvedValueOnce({
      encodeResults: [
        Promise.resolve(Buffer.from("frame-8")),
        Promise.resolve(Buffer.from("frame-9")),
      ],
      failedAt: null,
      lateBackgrounds: [],
    });
    vi.mocked(produceDrawElementFrame).mockResolvedValueOnce({
      encodeResult: Promise.resolve(Buffer.from("frame-11")),
    });
    const s = await session(new Set([11]));

    await captureFramesBatchPipelined(s, [8, 9], [8 / 30, 9 / 30]);
    const result = await captureFrameToBufferPipelined(s, 11, 11 / 30);

    await expect(result.encodeResult).resolves.toEqual(Buffer.from("frame-11"));
    expect(produceDrawElementFrame).toHaveBeenCalledTimes(1);
    expect(s.staticDedupCount).toBe(0);
    expect(s.lastEncodeResultFrame).toBe(11);
  });

  it("does not reuse an encode result whose frame is unknown", async () => {
    vi.mocked(produceDrawElementFrame).mockResolvedValueOnce({
      encodeResult: Promise.resolve(Buffer.from("frame-11")),
    });
    const s = await session(new Set([11]));
    s.lastEncodeResult = Promise.resolve(Buffer.from("stale-frame"));

    const result = await captureFrameToBufferPipelined(s, 11, 11 / 30);

    await expect(result.encodeResult).resolves.toEqual(Buffer.from("frame-11"));
    expect(produceDrawElementFrame).toHaveBeenCalledTimes(1);
    expect(s.staticDedupCount).toBe(0);
  });

  it("still reuses across genuinely consecutive static frames", async () => {
    vi.mocked(produceDrawElementFrameBatch).mockResolvedValueOnce({
      encodeResults: [
        Promise.resolve(Buffer.from("frame-8")),
        Promise.resolve(Buffer.from("frame-9")),
      ],
      failedAt: null,
      lateBackgrounds: [],
    });
    const s = await session(new Set([10, 11]));

    await captureFramesBatchPipelined(s, [8, 9], [8 / 30, 9 / 30]);
    const first = await captureFrameToBufferPipelined(s, 10, 10 / 30);
    const second = await captureFrameToBufferPipelined(s, 11, 11 / 30);

    await expect(first.encodeResult).resolves.toEqual(Buffer.from("frame-9"));
    await expect(second.encodeResult).resolves.toEqual(Buffer.from("frame-9"));
    expect(produceDrawElementFrame).not.toHaveBeenCalled();
    expect(s.staticDedupCount).toBe(2);
    expect(s.lastEncodeResultFrame).toBe(11);
  });

  it("clears the worker dedup anchor when a session is prepared for reuse", async () => {
    const s = await session(new Set([10]));
    s.lastEncodeResult = Promise.resolve(Buffer.from("prior-render-frame"));
    s.lastEncodeResultFrame = 9;

    await prepareCaptureSessionForReuse(s, join(s.outputDir, "next"), null);

    expect(s.lastEncodeResult).toBeUndefined();
    expect(s.lastEncodeResultFrame).toBeUndefined();
  });
});
