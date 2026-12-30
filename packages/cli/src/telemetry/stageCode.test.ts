import { describe, expect, it } from "vitest";
import { normalizeStageCode } from "./stageCode.js";

describe("normalizeStageCode", () => {
  it("maps every known updateJobStatus stage string to its code", () => {
    expect(normalizeStageCode("Queued")).toBe("queued");
    expect(normalizeStageCode("Compiling composition")).toBe("compiling_composition");
    expect(normalizeStageCode("Extracting video frames")).toBe("extracting_video_frames");
    expect(normalizeStageCode("Processing audio tracks")).toBe("processing_audio_tracks");
    expect(normalizeStageCode("Starting frame capture")).toBe("starting_frame_capture");
    expect(normalizeStageCode("Render complete")).toBe("render_complete");
    expect(normalizeStageCode("Render cancelled")).toBe("render_cancelled");
    expect(normalizeStageCode("pipeline")).toBe("pipeline");
  });

  it("keeps one code for the producer's browser start-up counts", () => {
    expect(normalizeStageCode("Starting browsers (0/6 ready)")).toBe("starting_browsers");
    expect(normalizeStageCode("Starting browsers (5/6 ready)")).toBe("starting_browsers");
  });

  it("keeps one code per stage whatever its live frame counts", () => {
    expect(normalizeStageCode("Encoding frame 600/600")).toBe("encoding_video");
    expect(normalizeStageCode("Encoding frame 12/90")).toBe("encoding_video");
    expect(normalizeStageCode("Capturing frame 120/600 (6 workers)")).toBe("capturing_frame");
    expect(normalizeStageCode("Checking effects, 240 of 240 frames")).toBe(
      normalizeStageCode("Checking effects, 12 of 90 frames"),
    );
    expect(normalizeStageCode("Streaming frame 3/40 (segment 1/2, 2 workers)")).toBe(
      "streaming_frame",
    );
    expect(normalizeStageCode("Assembling final video")).toBe("assembling_final_video");
  });

  it("slugifies an unrecognized stage string instead of bucketing it as unknown", () => {
    expect(normalizeStageCode("Some New Stage!")).toBe("some_new_stage");
  });

  it("falls back to unknown only when slugifying produces nothing usable", () => {
    expect(normalizeStageCode("")).toBe("unknown");
    expect(normalizeStageCode("!!!")).toBe("unknown");
  });
});
