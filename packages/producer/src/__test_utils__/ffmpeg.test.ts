import { describe, expect, it } from "vitest";
import { skipsWithoutFfmpeg } from "./ffmpeg.js";

describe("the shared FFmpeg guard", () => {
  it("runs the test on CI with no FFmpeg, so it fails there", () => {
    expect(skipsWithoutFfmpeg(false, "true")).toBe(false);
    expect(skipsWithoutFfmpeg(false, "false")).toBe(false);
  });

  it("skips the test on a machine with no FFmpeg", () => {
    expect(skipsWithoutFfmpeg(false, undefined)).toBe(true);
    expect(skipsWithoutFfmpeg(false, "")).toBe(true);
  });

  it("runs the test wherever FFmpeg runs", () => {
    expect(skipsWithoutFfmpeg(true, undefined)).toBe(false);
  });
});
