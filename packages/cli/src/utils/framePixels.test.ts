import { encodePng } from "@hyperframes/engine/alpha-blit";
import { describe, expect, it } from "vitest";
import type { Rgba } from "../commands/contrast-bg.js";
import { createFrameComparer, cropFrame, framePixels, isOneColor } from "./framePixels.js";

// A 20x20 frame of one colour, its first `marked` pixels another.
function frame(color: Rgba, marked = 0, mark: Rgba = [255, 255, 255, 255], width = 20): string {
  const data = Uint8Array.from({ length: width * 20 * 4 }, (_, i) =>
    Math.floor(i / 4) < marked ? (mark[i % 4] ?? 0) : (color[i % 4] ?? 0),
  );
  return encodePng(width, 20, data).toString("base64");
}

const BLACK: Rgba = [0, 0, 0, 255];

describe("createFrameComparer", () => {
  it.each([
    ["the same frame", frame(BLACK), frame(BLACK), false],
    ["15 changed pixels, as render noise", frame(BLACK), frame(BLACK, 15), false],
    ["16 changed pixels", frame(BLACK), frame(BLACK, 16), true],
    ["a change of 24, as render noise", frame(BLACK), frame([24, 24, 24, 255]), false],
    ["a change of 25", frame(BLACK), frame([0, 25, 0, 255]), true],
    ["paint told from the cleared page only by alpha", frame(BLACK), frame([0, 0, 0, 0]), true],
    ["a frame of another size", frame(BLACK), frame(BLACK, 0, BLACK, 21), true],
    ["nothing captured, then a frame", "", frame(BLACK), true],
    ["nothing captured twice", "", "", false],
  ])("reads %s", (_, first, second, differ) => {
    expect(createFrameComparer()(first, second)).toBe(differ);
  });

  it("compares each frame with the reference it is given", () => {
    const differ = createFrameComparer();
    const white = frame([255, 255, 255, 255]);
    expect(differ(frame(BLACK), white)).toBe(true);
    expect(differ(white, frame(BLACK))).toBe(true);
    expect(differ(white, frame([250, 250, 250, 255]))).toBe(false);
  });
});

describe("isOneColor", () => {
  it.each([
    ["the stage's own colour", frame([10, 20, 30, 255]), true],
    ["another colour", frame([10, 80, 30, 255]), false],
    ["something on the stage", frame([10, 20, 30, 255], 16), false],
  ])("reads %s", (_, png, empty) => {
    expect(isOneColor(framePixels(png), [10, 20, 30, 255])).toBe(empty);
  });
});

describe("cropFrame", () => {
  it("draws each pixel of the box scale times as wide and tall", () => {
    const crop = cropFrame(
      framePixels(frame(BLACK, 1, [10, 20, 30, 255])),
      { x: 0.4, y: 0, width: 1.2, height: 1 },
      3,
    );
    const { width, height, data } = framePixels(crop.toString("base64"));
    expect([width, height]).toEqual([6, 3]);
    for (let y = 0; y < 3; y++) {
      const at = y * 6 * 4;
      expect([...data.subarray(at + 8, at + 12)]).toEqual([10, 20, 30, 255]);
      expect([...data.subarray(at + 12, at + 16)]).toEqual(BLACK);
    }
  });

  it("keeps a box that spills over the frame inside it", () => {
    const pixels = framePixels(frame(BLACK));
    const crop = cropFrame(pixels, { x: 15, y: -5, width: 50, height: 500 }, 1);
    const { width, height } = framePixels(crop.toString("base64"));
    expect([width, height]).toEqual([5, 20]);
  });
});
