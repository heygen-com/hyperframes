import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderChunk } from "./renderChunk.js";

// Entry: renderChunk on a 4-worker BeginFrame chunk that encodes while it captures. The first capture
// reports its kept frames' modes only through `observedModes`, as a pool whose failed batch kept frames does;
// the screenshot retry ends the test.
const stage = vi.hoisted(() => ({
  events: [] as string[],
  calls: 0,
  encoders: 0,
  deferredSignals: [] as Array<AbortSignal | undefined>,
  /** Kept frames in both modes, or only screenshot frames beside a BeginFrame session that wrote none. */
  first: "mixed" as "mixed" | "unused-session",
  /** Holds the first encoder's stop until `releaseStop`. */
  holdStop: false,
  releaseStop: undefined as undefined | (() => void),
}));

vi.mock("../render/deferredVideoFrames.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../render/deferredVideoFrames.js")>()),
  extractDeferredFrames: async (input: { signal?: AbortSignal }) => {
    stage.deferredSignals.push(input.signal);
    return [];
  },
}));

vi.mock("../render/stages/captureStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../render/stages/captureStage.js")>()),
  runCaptureStage: async (input: {
    plan: { forceScreenshot: boolean };
    observedModes?: { frame: (mode: string) => void; session: (mode: string) => void };
  }) => {
    stage.calls += 1;
    stage.events.push(`capture ${stage.calls}${input.plan.forceScreenshot ? " screenshot" : ""}`);
    if (stage.calls > 1) throw STOP;
    if (stage.first === "unused-session") input.observedModes?.session("beginframe");
    else input.observedModes?.frame("beginframe");
    input.observedModes?.frame("screenshot");
  },
}));
vi.mock("../render/stages/encodeStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../render/stages/encodeStage.js")>()),
  canEncodeWhileCapturing: () => true,
  encodeWhileCapturing: (input: { outputPath: string }) => {
    stage.encoders += 1;
    const encoder = stage.encoders;
    stage.events.push(`encoder ${encoder} started`);
    return {
      onFrameLanded: () => {},
      finish: async () => {
        writeFileSync(input.outputPath, "encoded chunk");
        return { encodeMs: 1 };
      },
      abort: async () => {
        if (stage.holdStop && encoder === 1)
          await new Promise<void>((release) => (stage.releaseStop = release));
        stage.events.push(`encoder ${encoder} stopped`);
      },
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

const STOP = new Error("stop at the screenshot retry");
let planDir = "";

beforeEach(() => {
  stage.events = [];
  stage.calls = 0;
  stage.encoders = 0;
  stage.deferredSignals = [];
  stage.first = "mixed";
  stage.holdStop = false;
  stage.releaseStop = undefined;
  planDir = mkdtempSync(join(tmpdir(), "hf-chunk-mixed-"));
  const write = (path: string, value: unknown) =>
    writeFileSync(join(planDir, path), typeof value === "string" ? value : JSON.stringify(value));
  mkdirSync(join(planDir, "meta"));
  mkdirSync(join(planDir, "compiled"));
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
});
afterEach(() => {
  rmSync(planDir, { recursive: true, force: true });
});

it("stops the first encoder before the screenshot retry of a chunk whose sessions mixed modes", async () => {
  stage.holdStop = true;
  const render = renderChunk(planDir, 0, join(planDir, "chunk.mp4"), { maxCaptureWorkers: 4 });
  await vi.waitFor(() => expect(stage.releaseStop).toBeDefined());
  await new Promise((settle) => setImmediate(settle));
  expect(stage.events).not.toContain("capture 2 screenshot");
  stage.releaseStop?.();
  expect(await render.catch((error: unknown) => error)).toBe(STOP);
  expect(stage.events).toEqual([
    "encoder 1 started",
    "capture 1",
    "encoder 1 stopped",
    "encoder 2 started",
    "capture 2 screenshot",
    "encoder 2 stopped",
  ]);
});

// fails without the fix: a BeginFrame session that wrote no frame made a one-mode chunk retry from scratch.
it("keeps a chunk whose kept frames share one mode, though a session that wrote none ran another", async () => {
  stage.first = "unused-session";
  const result = await renderChunk(planDir, 0, join(planDir, "chunk.mp4"), {
    maxCaptureWorkers: 4,
  });
  expect(result.captureMode).toBe("screenshot");
  expect(stage.calls).toBe(1);
});

// fails without the fix: renderChunk drops options.signal before extractDeferredVideoFramesForChunk.
it("forwards options.signal into deferred video extraction during renderChunk", async () => {
  stage.first = "unused-session";
  writeFileSync(join(planDir, "meta/videos.json"), JSON.stringify({ videos: [], extracted: [] }));
  const cancel = new AbortController();
  await renderChunk(planDir, 0, join(planDir, "chunk.mp4"), {
    maxCaptureWorkers: 4,
    signal: cancel.signal,
  });
  expect(stage.deferredSignals).toEqual([cancel.signal]);
});
