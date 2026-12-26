import { describe, expect, it, vi } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import { measurePlanSecondsPerFrame } from "./planFrameCost.js";

const { state } = vi.hoisted(() => ({
  state: {
    frames: [] as number[],
    captured: [] as number[],
    prepared: [] as number[],
    signals: [] as Array<AbortSignal | undefined>,
  },
}));
vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  createCaptureSession: async () => ({}),
  initializeSession: async () => {},
  closeCaptureSession: async () => {},
  createFrameLookupTable: () => null,
  captureFrameToBuffer: async (_session: unknown, frameIndex: number) => {
    state.captured.push(frameIndex);
    return { buffer: Buffer.alloc(1), captureTimeMs: state.frames.shift() ?? 300 };
  },
}));
vi.mock("../fileServer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fileServer.js")>()),
  createFileServer: async () => ({ url: "http://127.0.0.1:1" }),
  closeFileServerSafely: () => {},
}));
vi.mock("./chunkFrames.js", () => ({
  buildChunkCaptureOptions: () => ({}),
  createChunkVideoFrameInjectorFactory: () => () => null,
  rebuildExtractedFramesFromPlanDir: () => [],
  extractDeferredVideoFramesForChunk: async (input: { frames: number[]; signal?: AbortSignal }) => {
    state.prepared = [...input.frames];
    state.signals.push(input.signal);
    return [];
  },
}));

const silent = { info() {}, warn() {}, error() {}, debug() {} };

describe("a plan's frame cost", () => {
  it("prepares the deferred video of the frame it measures again", async () => {
    state.frames = [300, 300, 4_000, 300, 300, 300];
    state.captured = [];
    await measurePlanSecondsPerFrame({
      planDir: "/tmp/unused",
      workDir: "/tmp/unused",
      html: "",
      planVideos: { videos: [], extracted: [] } as never,
      totalFrames: 1800,
      fps: 30,
      width: 1920,
      height: 1080,
      format: "mp4",
      quality: "standard",
      deviceScaleFactor: 1,
      cfg: resolveConfig({}),
      log: silent,
    });
    expect(state.captured).toContain(901);
    for (const frame of state.captured) expect(state.prepared).toContain(frame);
  });

  // fails without the fix: measurePlanSecondsPerFrame drops signal before deferred video extraction.
  it("forwards signal into extractDeferredVideoFramesForChunk", async () => {
    state.frames = [300, 300, 300, 300, 300, 300];
    state.captured = [];
    state.signals = [];
    const cancel = new AbortController();
    await measurePlanSecondsPerFrame({
      planDir: "/tmp/unused",
      workDir: "/tmp/unused",
      html: "",
      planVideos: { videos: [], extracted: [] } as never,
      totalFrames: 1800,
      fps: 30,
      width: 1920,
      height: 1080,
      format: "mp4",
      quality: "standard",
      deviceScaleFactor: 1,
      cfg: resolveConfig({}),
      log: silent,
      signal: cancel.signal,
    });
    expect(state.signals).toEqual([cancel.signal]);
  });
});
