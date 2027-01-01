import { describe, expect, it } from "bun:test";
import { buildChunkCaptureOptions, getChunkStaticDedupMemo } from "./chunkFrames.js";

const input = {
  dimensions: { width: 320, height: 240, fpsNum: 30, fpsDen: 1, format: "mp4" as const },
  encoder: { quality: "standard" as const, deviceScaleFactor: 1, variables: undefined },
  videoCount: 0,
  html: "<html></html>",
};

describe("buildChunkCaptureOptions", () => {
  it("honors the explicit off value frozen by the planner", () => {
    expect(
      buildChunkCaptureOptions({
        ...input,
        encoder: { ...input.encoder, pageMotionBlur: "off" },
      }).pageMotionBlur,
    ).toBe("off");
  });

  it("leaves the composition's own data-motion-blur in charge when the planner froze no value", () => {
    expect(buildChunkCaptureOptions(input).pageMotionBlur).toBeUndefined();
  });

  // fails without the fix: the option is absent, so a chunk keeps a dash pattern that stalls its frame
  it("guards against very fine dash patterns, as the in-process renderer does", () => {
    expect(buildChunkCaptureOptions(input).solidFineDashes).toBe(true);
  });

  it("asks for no engine motion blur either", () => {
    expect(buildChunkCaptureOptions(input).motionBlur).toBeUndefined();
  });

  // fails without the fix: chunk capture options omitted compositionHash, staticDedupMemo, and staticDedupFrameRange.
  it("forwards compositionHash, shared staticDedupMemo, and chunk staticDedupFrameRange", () => {
    const memo = getChunkStaticDedupMemo("plan-hash-a");
    expect(getChunkStaticDedupMemo("plan-hash-a")).toBe(memo);
    expect(getChunkStaticDedupMemo("plan-hash-b")).not.toBe(memo);

    const opts = buildChunkCaptureOptions({
      ...input,
      compositionHash: "plan-hash-a",
      staticDedupMemo: memo,
      staticDedupFrameRange: { start: 40, end: 80 },
    });
    expect(opts.compositionHash).toBe("plan-hash-a");
    expect(opts.staticDedupMemo).toBe(memo);
    expect(opts.staticDedupFrameRange).toEqual({ start: 40, end: 80 });
  });

  it("evicts the oldest static-dedup memo past the LRU cap", () => {
    const first = getChunkStaticDedupMemo("lru-0");
    for (let i = 1; i <= 16; i++) getChunkStaticDedupMemo(`lru-${i}`);
    expect(getChunkStaticDedupMemo("lru-0")).not.toBe(first);
  });
});
