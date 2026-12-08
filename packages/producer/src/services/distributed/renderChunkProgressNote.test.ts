import { describe, expect, it, vi } from "vitest";
import { RenderObservabilityRecorder, observeRenderStage } from "../render/observability.js";
import { chunkCaptureObservationData } from "./renderChunk.js";

function makeLog() {
  return { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
}

describe("chunk capture notes", () => {
  it("say how many of the chunk's frames are captured each time one is written", async () => {
    vi.useFakeTimers();
    try {
      const log = makeLog();
      const job = { totalFrames: 504, framesRendered: 0 };
      let endStage: (() => void) | undefined;
      const stage = observeRenderStage(
        new RenderObservabilityRecorder({ pipelineStartMs: Date.now(), log }),
        "capture_chunk",
        chunkCaptureObservationData(7, job),
        () => new Promise<void>((resolve) => (endStage = resolve)),
      );

      await vi.advanceTimersByTimeAsync(30_000);
      job.framesRendered = 120;
      await vi.advanceTimersByTimeAsync(30_000);
      job.framesRendered = 300;
      await vi.advanceTimersByTimeAsync(60_000);

      const notes = log.info.mock.calls
        .filter(([message, meta]) => message === "[Render:trace]" && meta?.status === "checkpoint")
        .map(([, meta]) => meta);
      expect(notes.map((note) => note.framesCompleted)).toEqual([0, 120, 300]);
      expect(notes.map((note) => note.totalFrames)).toEqual([504, 504, 504]);
      expect(notes.map((note) => note.chunkIndex)).toEqual([7, 7, 7]);

      endStage?.();
      await stage;
    } finally {
      vi.useRealTimers();
    }
  });

  it("report no frames for a job that has not counted any", () => {
    const data = chunkCaptureObservationData(0, {});
    expect(data.totalFrames).toBe(0);
    expect(data.framesCompleted).toBe(0);
  });
});
