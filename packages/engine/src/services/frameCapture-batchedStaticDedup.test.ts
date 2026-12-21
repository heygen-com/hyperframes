import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureFrameToBufferPipelined,
  captureFramesBatchPipelined,
  clearStaticDedupAnchor,
  createCaptureSession,
  discardWarmupCapture,
  prepareCaptureSessionForReuse,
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
        screenshot: async () => Buffer.from("ss"),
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

async function makeSession(staticFrames: Set<number>) {
  const dir = mkdtempSync(join(tmpdir(), "hf-batch-dedup-"));
  dirs.push(dir);
  const s = await createCaptureSession(
    "http://localhost:0",
    dir,
    { width: 640, height: 360, fps: { num: 30, den: 1 }, format: "jpeg", requiresWebGpu: false },
    null,
    { forceScreenshot: true },
  );
  s.isInitialized = true;
  s.captureMode = "drawelement";
  s.staticFrames = staticFrames;
  return s;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("batched pipelined capture static-frame dedup watermark", () => {
  it("does not reuse a pre-gap batched frame on the first static frame after an at-risk range", async () => {
    // Clip A batch (frames 94..97), at-risk clip-path reveal (98..117, omitted from staticFrames),
    // then a no-tween stretch in Clip B (frames 118..120 in staticFrames).
    const s = await makeSession(new Set([118, 119, 120]));
    const clipABuf = Buffer.from("clip-A-frame-97");
    const clipBBuf = Buffer.from("clip-B-frame-118");

    vi.mocked(produceDrawElementFrameBatch).mockResolvedValueOnce({
      encodeResults: [
        Promise.resolve(Buffer.from("clip-A-94")),
        Promise.resolve(Buffer.from("clip-A-95")),
        Promise.resolve(Buffer.from("clip-A-96")),
        Promise.resolve(clipABuf),
      ],
      failedAt: null,
      error: null,
      lateBackgrounds: [],
    });
    vi.mocked(produceDrawElementFrame).mockResolvedValueOnce({
      encodeResult: Promise.resolve(clipBBuf),
      produceTimeMs: 1,
    });

    await captureFramesBatchPipelined(s, [94, 95, 96, 97], [94 / 30, 95 / 30, 96 / 30, 97 / 30]);
    expect(s.lastEncodeResultFrame).toBe(97);

    // At-risk frames 98..117 are captured outside drawElement by the screenshot session.
    // Frame 118 starts the static stretch and must capture fresh (Clip B), not reuse frame 97 (Clip A).
    const f118 = await captureFrameToBufferPipelined(s, 118, 118 / 30);
    expect(await f118.encodeResult).toEqual(clipBBuf);
    expect(produceDrawElementFrame).toHaveBeenCalledTimes(1);
    expect(s.lastEncodeResultFrame).toBe(118);

    // Frame 119 is contiguous static after fresh frame 118, so it reuses Clip B (not Clip A).
    const f119 = await captureFrameToBufferPipelined(s, 119, 119 / 30);
    expect(await f119.encodeResult).toEqual(clipBBuf);
    expect(produceDrawElementFrame).toHaveBeenCalledTimes(1);
    expect(s.staticDedupCount).toBe(1);
    expect(s.lastEncodeResultFrame).toBe(119);
  });

  it("refuses static reuse when lastEncodeResultFrame is missing instead of assuming frameIndex - 1", async () => {
    const s = await makeSession(new Set([50]));
    s.lastEncodeResult = Promise.resolve(Buffer.from("stale-unindexed"));
    s.lastEncodeResultFrame = undefined;
    const freshBuf = Buffer.from("fresh-frame-50");
    vi.mocked(produceDrawElementFrame).mockResolvedValueOnce({
      encodeResult: Promise.resolve(freshBuf),
      produceTimeMs: 1,
    });

    const f50 = await captureFrameToBufferPipelined(s, 50, 50 / 30);
    expect(await f50.encodeResult).toEqual(freshBuf);
    expect(produceDrawElementFrame).toHaveBeenCalledTimes(1);
    expect(s.staticDedupCount ?? 0).toBe(0);
    expect(s.lastEncodeResultFrame).toBe(50);
  });

  it("keys pipelined static dedup on absolute frame index derived from time even when frameIndex is chunk-relative", async () => {
    const s = await makeSession(new Set([92]));
    const anchorBuf = Buffer.from("abs-91");
    vi.mocked(produceDrawElementFrameBatch).mockResolvedValueOnce({
      encodeResults: [Promise.resolve(Buffer.from("abs-90")), Promise.resolve(anchorBuf)],
      failedAt: null,
      error: null,
      lateBackgrounds: [],
    });

    await captureFramesBatchPipelined(s, [0, 1], [90 / 30, 91 / 30]);
    expect(s.lastEncodeResultFrame).toBe(91);

    const f92 = await captureFrameToBufferPipelined(s, 2, 92 / 30);
    expect(await f92.encodeResult).toEqual(anchorBuf);
    expect(produceDrawElementFrame).not.toHaveBeenCalled();
    expect(s.staticDedupCount).toBe(1);
    expect(s.lastEncodeResultFrame).toBe(92);
  });

  it("clears lastEncodeResult and lastEncodeResultFrame when preparing a session for reuse", async () => {
    const s = await makeSession(new Set([10]));
    s.lastEncodeResult = Promise.resolve(Buffer.from("prior-render"));
    s.lastEncodeResultFrame = 9;
    const outDir = mkdtempSync(join(tmpdir(), "hf-reuse-out-"));
    dirs.push(outDir);

    await prepareCaptureSessionForReuse(s, outDir, null);
    expect(s.lastEncodeResult).toBeUndefined();
    expect(s.lastEncodeResultFrame).toBeUndefined();
  });

  it("refuses static reuse on backward or equal frame index instead of passing an empty range vacuously", async () => {
    const s = await makeSession(new Set([10]));
    const freshBack = Buffer.from("fresh-frame-10-back");
    const freshEq = Buffer.from("fresh-frame-10-eq");
    vi.mocked(produceDrawElementFrame)
      .mockResolvedValueOnce({ encodeResult: Promise.resolve(freshBack), produceTimeMs: 1 })
      .mockResolvedValueOnce({ encodeResult: Promise.resolve(freshEq), produceTimeMs: 1 });

    // Backward: lastEncodeResultFrame > absFrameIndex
    s.lastEncodeResult = Promise.resolve(Buffer.from("future-frame-20"));
    s.lastEncodeResultFrame = 20;
    const back = await captureFrameToBufferPipelined(s, 10, 10 / 30);
    expect(await back.encodeResult).toEqual(freshBack);
    expect(s.lastEncodeResultFrame).toBe(10);

    // Equal: lastEncodeResultFrame === absFrameIndex
    const eq = await captureFrameToBufferPipelined(s, 10, 10 / 30);
    expect(await eq.encodeResult).toEqual(freshEq);
    expect(produceDrawElementFrame).toHaveBeenCalledTimes(2);
    expect(s.staticDedupCount ?? 0).toBe(0);
    expect(s.lastEncodeResultFrame).toBe(10);
  });

  it("keeps the true per-frame watermark after a partial batch failure even when batch encodeResults is short", async () => {
    const s = await makeSession(new Set([14]));
    const frame12 = Buffer.from("fallback-12");
    const frame13 = Buffer.from("fallback-13");
    vi.mocked(produceDrawElementFrameBatch).mockResolvedValueOnce({
      encodeResults: [Promise.resolve(Buffer.from("prefix-10"))],
      failedAt: 2,
      error: "transient produce error",
      lateBackgrounds: [],
    });
    vi.mocked(produceDrawElementFrame)
      .mockResolvedValueOnce({ encodeResult: Promise.resolve(frame12), produceTimeMs: 1 })
      .mockResolvedValueOnce({ encodeResult: Promise.resolve(frame13), produceTimeMs: 1 });

    await captureFramesBatchPipelined(s, [10, 11, 12, 13], [10 / 30, 11 / 30, 12 / 30, 13 / 30]);
    expect(s.lastEncodeResultFrame).toBe(13);

    const f14 = await captureFrameToBufferPipelined(s, 14, 14 / 30);
    expect(await f14.encodeResult).toEqual(frame13);
    expect(s.staticDedupCount).toBe(1);
    expect(s.lastEncodeResultFrame).toBe(14);
  });

  it("restores lastEncodeResult and lastEncodeResultFrame after a discarded warmup capture", async () => {
    const s = await makeSession(new Set([10]));
    const prior = Promise.resolve(Buffer.from("prior"));
    s.lastFrameBuffer = Buffer.from("prior-buf");
    s.lastFrameAbsoluteIndex = 5;
    s.lastEncodeResult = prior;
    s.lastEncodeResultFrame = 5;

    await discardWarmupCapture(s, 0, 0, async (session) => {
      session.lastEncodeResult = Promise.resolve(Buffer.from("warmup"));
      session.lastEncodeResultFrame = 0;
      return { buffer: Buffer.from("warmup"), quantizedTime: 0, captureTimeMs: 1 };
    });

    expect(s.lastEncodeResult).toBe(prior);
    expect(s.lastEncodeResultFrame).toBe(5);
    clearStaticDedupAnchor(s);
    expect(s.lastFrameBuffer).toBeUndefined();
    expect(s.lastFrameAbsoluteIndex).toBeUndefined();
    expect(s.lastEncodeResult).toBeUndefined();
    expect(s.lastEncodeResultFrame).toBeUndefined();
  });
});
