import { describe, expect, it } from "vitest";
import { durationToFrameCount } from "../fps";
import { isClipOnScreenAt, isClipVisibleAt, isInClipWindow } from "./clipWindow";

describe("isInClipWindow", () => {
  it("includes the start and excludes the end", () => {
    expect([1, 1.5, 2].map((t) => isInClipWindow(t, 1, 2))).toEqual([true, true, false]);
  });

  it("hands the instant a float sum misses by a rounding step to the next clip only", () => {
    expect([isInClipWindow(26.2, 19.8, 19.8 + 6.4), isInClipWindow(26.2, 26.2, 28.2)]).toEqual([
      false,
      true,
    ]);
    expect(isInClipWindow(20 / 24, 0, 20 / 24 + 5e-7)).toBe(true);
  });

  it("keeps a clip with no known end in its window", () => {
    expect(isInClipWindow(5, 0, Number.POSITIVE_INFINITY)).toBe(true);
  });
});

describe("isClipVisibleAt", () => {
  it("hides a clip that ends before the composition does, from its end on", () => {
    expect([1.99, 2, 5].map((t) => isClipVisibleAt(t, 1, 2, 5))).toEqual([true, false, false]);
  });

  it("keeps a clip that runs to the composition end visible at and past it", () => {
    expect([4.99, 5, 6].map((t) => isClipVisibleAt(t, 4, 5, 5))).toEqual([true, true, true]);
  });

  it("does not show a clip before its start", () => {
    expect(isClipVisibleAt(3.99, 4, 5, 5)).toBe(false);
  });

  it("treats float noise in the summed end as reaching the composition end", () => {
    expect(isClipVisibleAt(0.35, 0.1, 0.3, 0.1 + 0.2)).toBe(true);
  });

  it("gives no terminal grace when the composition duration is unknown", () => {
    expect(isClipVisibleAt(5, 4, 5, 0)).toBe(false);
  });
});

describe("isClipOnScreenAt", () => {
  // fails without the fix: the clip's end was snapped to frame 500, the film's was not, and the film ended on black.
  it("rests on the last clip when it and the film end a hair past a frame", () => {
    const end = 16.6667;
    expect(isClipOnScreenAt(end, 10, end, 30, end)).toBe(true);
    expect(isClipOnScreenAt(end, 0, 10, 30, end)).toBe(false);
  });

  it("rests on the last clip when float noise puts only one of the two ends on the frame", () => {
    expect(isClipOnScreenAt(0.8333, 0.2333, 0.2333 + 0.6, 30, 0.8333)).toBe(true);
  });

  it("rests on the last clip when its end and the film's are written with different precision", () => {
    expect(isClipOnScreenAt(16.6667, 0, 500 / 30, 30, 16.6667)).toBe(true);
  });

  // fails without the fix: the export showed such a clip on its last frame, the preview ended on black.
  it.each([
    ["a hair", 1, 0.9999],
    ["half a frame", 5, 4.985],
  ])("rests on a last clip written %s short of the film, as the export does", (_, film, end) => {
    expect(isClipOnScreenAt(film, 0, end, 30, film)).toBe(true);
  });

  it.each([
    [8, 1.0002, 1.0001],
    [12, 1.0001, 1],
    [15, 1.0668, 1.0667],
  ])("keeps the last clip on the last exported frame at %s fps", (fps, film, end) => {
    const lastExportedFrame = (durationToFrameCount(film, fps) - 1) / fps;
    expect(isClipOnScreenAt(lastExportedFrame, 0, end, fps, film)).toBe(true);
    expect(isClipOnScreenAt(film, 0, end, fps, film)).toBe(true);
  });

  it("cuts a clip at its end in the motion blur of the last frame while the film still runs", () => {
    const blurSamples = [-0.25, 0, 0.05, 0.25].map((frames) => (149 + frames) / 30);
    expect(blurSamples.map((t) => isClipOnScreenAt(t, 0, 4.97, 30, 5))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(isClipOnScreenAt(blurSamples[3]!, 4.97, 5, 30, 5)).toBe(true);
  });

  it("rests on the last exported frame in motion blur that reaches past the film", () => {
    expect(isClipOnScreenAt(149.25 / 30, 0, 4.968, 30, 4.97)).toBe(true);
  });

  it("still hides a clip that ends a real frame before the film", () => {
    expect(isClipOnScreenAt(5, 0, 5 - 1 / 30, 30, 5)).toBe(false);
  });

  it("gives no terminal grace when the film's length is not finite", () => {
    expect(isClipOnScreenAt(5, 0, 5, 30, Number.POSITIVE_INFINITY)).toBe(false);
  });
});
