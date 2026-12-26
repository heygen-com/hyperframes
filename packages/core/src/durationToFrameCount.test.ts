import { describe, expect, it } from "vitest";
import { durationToFrameCount } from "./index";

describe("durationToFrameCount", () => {
  it("covers a partial final frame", () => {
    expect(durationToFrameCount(1.001, 30)).toBe(31);
  });

  it("ignores decimal rounding at a frame boundary", () => {
    expect(durationToFrameCount(1.033334, 30)).toBe(31);
  });

  it("uses the exact rational frame rate", () => {
    expect(durationToFrameCount(1001, { num: 30000, den: 1001 })).toBe(30000);
  });
});
