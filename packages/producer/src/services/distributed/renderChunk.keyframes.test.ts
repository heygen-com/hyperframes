import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderChunk } from "./renderChunk.js";

// Entry: renderChunk on an mp4 chunk that encodes while it captures; the capture ends the test once the
// chunk's encoder has been started with its keyframe lock.
const stage = vi.hoisted(() => ({
  lock: undefined as undefined | { gopSize?: number; sceneCutKeyframes?: boolean },
}));

vi.mock("../render/stages/captureStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../render/stages/captureStage.js")>()),
  runCaptureStage: async () => {
    throw STOP;
  },
}));
vi.mock("../render/stages/encodeStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../render/stages/encodeStage.js")>()),
  canEncodeWhileCapturing: () => true,
  encodeWhileCapturing: (input: { gopSize?: number; sceneCutKeyframes?: boolean }) => {
    stage.lock = { gopSize: input.gopSize, sceneCutKeyframes: input.sceneCutKeyframes };
    return {
      onFrameLanded: () => {},
      finish: async () => ({ encodeMs: 1 }),
      abort: async () => {},
    };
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

function writePlan(encoderExtras: Record<string, unknown>): void {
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
    ...encoderExtras,
  });
  write("meta/chunks.json", [{ index: 0, startFrame: 0, endFrame: 240 }]);
  write("compiled/index.html", "<div></div>");
}

async function chunkLock() {
  const render = renderChunk(planDir, 0, join(planDir, "chunk.mp4"), { maxCaptureWorkers: 4 });
  expect(await render.catch((error: unknown) => error)).toBe(STOP);
  return stage.lock;
}

beforeEach(() => {
  stage.lock = undefined;
  planDir = mkdtempSync(join(tmpdir(), "hf-chunk-keyframes-"));
  mkdirSync(join(planDir, "meta"));
  mkdirSync(join(planDir, "compiled"));
});
afterEach(() => {
  rmSync(planDir, { recursive: true, force: true });
});

it("lets a scene cut add a keyframe inside an mp4 chunk with no keyframe interval", async () => {
  writePlan({});
  expect(await chunkLock()).toEqual({ gopSize: 240, sceneCutKeyframes: true });
});

it("keeps the strict cadence when the render asks for a keyframe interval", async () => {
  writePlan({ keyframeIntervalFrames: 60 });
  expect(await chunkLock()).toEqual({ gopSize: 60, sceneCutKeyframes: false });
});
