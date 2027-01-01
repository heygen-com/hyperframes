import { describe, expect, it } from "vitest";
import { measureContrast, parseContrastCandidate } from "./contrast-measure.js";

const prepared = {
  selector: "#a",
  text: "Words",
  fg: [255, 255, 255, 1],
  fgStops: null,
  stroke: null,
  large: false,
  ownBg: null,
  solidBg: null,
  bbox: { x: 0, y: 0, w: 8, h: 8 },
};
const frame = (...pixel: number[]) => ({
  width: 10,
  height: 10,
  data: Uint8Array.from({ length: 400 }, (_, i) => pixel[i % 4] ?? 0),
});
const measure = (value: object, pixels: ReturnType<typeof frame> | null) => {
  const candidate = parseContrastCandidate({ ...prepared, ...value });
  return candidate && measureContrast(candidate, pixels, undefined);
};

describe("measureContrast", () => {
  it("judges text by the pixels behind it", () => {
    expect(measure({}, frame(0, 0, 0, 255))).toMatchObject({ ratio: 21, wcagAA: true });
    expect(measure({}, frame(255, 255, 255, 255))).toMatchObject({ ratio: 1, wcagAA: false });
  });

  it("judges a gradient fill by its weakest stop, and an outline that reads better instead", () => {
    const fgStops = [
      [255, 255, 255, 1],
      [0, 0, 0, 1],
    ];
    expect(measure({ fgStops }, frame(0, 0, 0, 255))?.fg).toBe("rgb(0,0,0)");
    expect(measure({ fgStops, stroke: [255, 255, 0, 1] }, frame(0, 0, 0, 255))?.fg).toBe(
      "rgb(255,255,0)",
    );
  });

  it("leaves text over a transparent backdrop alone", () => {
    expect(measure({}, frame(0, 0, 0, 0))).toBeNull();
  });

  it("reads no pixel where styles prove the backdrop", () => {
    const region = { clip: { x: 0, y: 0, width: 10, height: 10 }, frameWidth: 10, frameHeight: 10 };
    const candidate = parseContrastCandidate({ ...prepared, solidBg: [0, 0, 0] });
    expect(candidate && measureContrast(candidate, null, region)).toMatchObject({ ratio: 21 });
  });
});

describe("parseContrastCandidate", () => {
  it.each([
    ["no selector", { selector: "" }],
    ["a colour that is not numbers", { fg: ["x", 0, 0, 1] }],
    ["a gradient stop that is not a colour", { fgStops: [[0, 0, 0, 1], {}] }],
    ["a box without a height", { bbox: { x: 0, y: 0, w: 8 } }],
    ["a box that is not finite", { bbox: { x: 0, y: 0, w: Number.POSITIVE_INFINITY, h: 8 } }],
  ])("drops a candidate with %s", (_, value) => {
    expect(parseContrastCandidate({ ...prepared, ...value })).toBeNull();
  });
});
