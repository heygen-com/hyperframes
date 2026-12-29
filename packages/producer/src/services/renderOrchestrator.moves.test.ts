import type { ParallelProgress } from "@hyperframes/engine";
import { afterEach, expect, it, vi } from "vitest";
import {
  observeRenderStage,
  RenderObservabilityRecorder,
  type RenderStageStalledError,
} from "./render/observability.js";
import { frameMoveCallbacks, reportWorkerStartup } from "./render/shared.js";
import { createRenderJob, frameStallRule } from "./renderOrchestrator.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// The workers finished drawing. Only completed file moves can advance the capture clock now.
function collectingFrames(drawn = 100) {
  vi.useFakeTimers();
  vi.stubEnv("HF_DE_STALL_MS", "60000");
  const job = createRenderJob({ fps: 30, quality: "draft", format: "mp4" });
  const recorder = new RenderObservabilityRecorder({
    pipelineStartMs: Date.now(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    renderJobId: job.id,
  });
  const total = 100;
  let signal!: AbortSignal;
  let finish!: () => void;
  const stage = observeRenderStage(
    recorder,
    "capture_disk",
    undefined,
    (openAttempt) => {
      signal = openAttempt();
      job.framesRendered = drawn;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
    { stall: frameStallRule(job, total, undefined) },
  );
  const outcome = stage.catch((error: unknown) => error);
  const callbacks = frameMoveCallbacks(job, undefined);
  const move = (done: number) => {
    vi.advanceTimersByTime(5_000);
    callbacks.onFrameMoveActivity();
    if (drawn === total) callbacks.onFramesMoved(done, total);
  };
  return { move, signal, finish, outcome };
}

// fails without the fix: the five-minute limit aborts the attempt despite a move every five seconds.
it("finishes collecting 100 slow frames after the final draw", async () => {
  const { move, signal, finish, outcome } = collectingFrames();
  for (let i = 1; i <= 100; i++) move(i);
  finish();
  expect(await outcome).toBeUndefined();
  expect(signal.aborted).toBe(false);
});

it("keeps collecting a partial batch without reaching the last frame", async () => {
  const { move, signal, finish, outcome } = collectingFrames(90);
  for (let i = 1; i <= 90; i++) move(i);
  finish();
  expect(await outcome).toBeUndefined();
  expect(signal.aborted).toBe(false);
});

it("still stops when the last move never finishes", async () => {
  const { move, signal, outcome } = collectingFrames();
  for (let i = 1; i < 100; i++) move(i);
  expect(signal.aborted).toBe(false);
  vi.advanceTimersByTime(305_000);
  expect(signal.aborted).toBe(true);
  vi.advanceTimersByTime(60_000);
  expect(await outcome).toMatchObject({ code: "RENDER_STAGE_STALLED", retryable: false });
});

// fails without the fix: a rerun that hung while opening its pages read as a page that never got ready.
it("says that a rerun stuck at 0 follows frames already drawn", () => {
  const job = createRenderJob({ fps: 30, quality: "draft", format: "mp4" });
  job.framesRendered = 0;
  const said = (drew: boolean) => frameStallRule(job, 100, undefined, () => drew).detail?.();
  expect(said(false)).toBeUndefined();
  const opening = { activeWorkers: 1, latestWorkerPhase: { workerId: 0, phase: "session_init" } };
  reportWorkerStartup(job, opening as unknown as ParallelProgress, undefined);
  const phases = "Last phase per worker: worker 0 session_init.";
  expect(said(false)).toBe(phases);
  expect(said(true)).toBe(`Frames had been drawn earlier in this try. ${phases}`);
  job.framesRendered = 5;
  expect(said(true)).toBe(phases);
});

// A service that reads the message stops retrying a page that never got ready, by the words up to the workers' full stop.
const NEVER_READY =
  /capture_chunk stalled: no progress for \d+ms \(stuck at 0\)\. Last phase per worker: worker \d+ session_init \(session preparation\)\.(?:\s|$)/;

// fails without the fix: the note is missing or follows the workers, so a rerun reads as a page that never got ready.
it.each([
  ["a rerun after drawn frames", true],
  ["a page that never got ready", false],
])("tells %s from the other in the whole message", async (_what, drew) => {
  vi.useFakeTimers();
  vi.stubEnv("HF_DE_STALL_MS", "60000");
  const job = createRenderJob({ fps: 30, quality: "draft", format: "mp4" });
  const recorder = new RenderObservabilityRecorder({
    pipelineStartMs: Date.now(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    renderJobId: job.id,
  });
  const stage = observeRenderStage(
    recorder,
    "capture_chunk",
    undefined,
    (openAttempt) => {
      const signal = openAttempt();
      const readStep = () => "session preparation";
      const opening = {
        activeWorkers: 1,
        capturedFrames: 0,
        latestWorkerPhase: { workerId: 0, phase: "session_init", readStep },
      };
      reportWorkerStartup(job, opening as unknown as ParallelProgress, undefined);
      return new Promise<void>((_, reject) =>
        signal.addEventListener("abort", () => {
          (signal.reason as RenderStageStalledError).notePage({
            elements: 9,
            shapes: 1,
            dashedShapes: 0,
            mostDashes: 0,
            filters: 0,
            canvases: 0,
            videos: 0,
            openRequests: {},
          });
          reject(signal.reason);
        }),
      );
    },
    { stall: frameStallRule(job, 100, undefined, () => drew) },
  );
  const outcome = stage.catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(400_000);
  const message = await outcome;
  expect(message).toContain("Page at the stall: 1 SVG shapes");
  expect(NEVER_READY.test(message as string)).toBe(!drew);
});
