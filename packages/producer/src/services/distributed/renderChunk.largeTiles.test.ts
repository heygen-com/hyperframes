import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CaptureStageInput } from "../render/stages/captureStage.js";
import { RenderObservabilityRecorder } from "../render/observability.js";
import {
  chunkCaptureObservationData,
  type LargeRasterTilesReason,
  renderChunk,
  type RenderChunkOptions,
} from "./renderChunk.js";

// Entry: renderChunk on an mp4 chunk; the capture stage is where the test ends, with what it was given.
const stage = vi.hoisted(() => ({ input: undefined as CaptureStageInput | undefined }));

vi.mock("../render/stages/captureStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../render/stages/captureStage.js")>()),
  runCaptureStage: async (input: CaptureStageInput) => {
    stage.input = input;
    throw STOP;
  },
}));
vi.mock("../fileServer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fileServer.js")>()),
  createFileServer: async () => ({ url: "http://127.0.0.1:1", port: 1, close: () => {} }),
}));
vi.mock("../render/stages/freezePlan.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../render/stages/freezePlan.js")>()),
  recomputePlanHashFromPlanDir: () => "plan-hash",
}));
vi.mock("./shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared.js")>()),
  readFfmpegVersion: async () => "ffmpeg-test",
}));

const STOP = new Error("stop at the capture");
let planDir = "";

function writePlan(): void {
  const write = (path: string, value: unknown) =>
    writeFileSync(join(planDir, path), typeof value === "string" ? value : JSON.stringify(value));
  write("plan.json", {
    planHash: "plan-hash",
    producerVersion: "test",
    ffmpegVersion: "ffmpeg-test",
    dimensions: { fpsNum: 30, fpsDen: 1, width: 16, height: 16, format: "mp4" },
  });
  write("meta/encoder.json", {
    browserGpuMode: "software",
    forceScreenshot: false,
    deviceScaleFactor: 1,
    encoder: "libx264-software",
    quality: "standard",
    runtimeEnv: {},
  });
  write("meta/chunks.json", [{ index: 0, startFrame: 0, endFrame: 240 }]);
  write("compiled/index.html", "<div></div>");
}

/** The tile choice a chunk's first capture attempt launches with, and the one its retry after a stall does. */
async function tiles(options: RenderChunkOptions) {
  const render = renderChunk(planDir, 0, join(planDir, "chunk.mp4"), {
    maxCaptureWorkers: 4,
    ...options,
  });
  expect(await render.catch((error: unknown) => error)).toBe(STOP);
  const first = stage.input?.buildCaptureOptions().largeRasterTiles;
  return { first, afterStall: stage.input?.captureOptionsAfterStall?.().largeRasterTiles };
}

beforeEach(() => {
  planDir = mkdtempSync(join(tmpdir(), "hf-chunk-tiles-"));
  mkdirSync(join(planDir, "meta"));
  mkdirSync(join(planDir, "compiled"));
  writePlan();
});
afterEach(() => {
  stage.input = undefined;
  rmSync(planDir, { recursive: true, force: true });
});

const frameRange = { startFrame: 120, endFrame: 240 };

it("draws a part of a split chunk in large tiles from the start when asked to", async () => {
  expect(await tiles({ frameRange, largeRasterTiles: true })).toEqual({
    first: true,
    afterStall: true,
  });
});

it("draws a whole chunk in Chrome's own tiles until a capture stalls when asked to", async () => {
  expect(await tiles({ largeRasterTiles: true })).toEqual({ first: undefined, afterStall: true });
});

// fails without the fix: a caller that only passes a frame range gets large tiles it never asked for
it("never draws in large tiles for a caller that does not ask, not even after a stall", async () => {
  const never = { first: undefined, afterStall: undefined };
  expect(await tiles({})).toEqual(never);
  expect(await tiles({ frameRange })).toEqual(never);
  expect(await tiles({ frameRange, largeRasterTiles: false })).toEqual(never);
});

// fails without the fix: the reason is text, and a trace line drops text under a name it does not know
it("writes on the chunk's trace lines why it was drawn in large tiles", () => {
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const recorder = new RenderObservabilityRecorder({ pipelineStartMs: Date.now(), log });
  let reason: LargeRasterTilesReason | undefined;
  const data = chunkCaptureObservationData(3, {}, () => reason);
  for (const next of [undefined, "split", "stall_retry"] as const) {
    reason = next;
    recorder.checkpoint("capture_chunk", "stage still running", data);
  }
  const written = log.info.mock.calls.map(([, line]) => line.largeRasterTiles);
  expect(written).toEqual([null, "split", "stall_retry"]);
});
