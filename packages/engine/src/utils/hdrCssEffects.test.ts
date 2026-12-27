import { describe, expect, it } from "vitest";
import { blitRgba8OverRgb48le } from "./alphaBlit.js";
import {
  type CanvasTransfer,
  blendRgba8OverRgb48le,
  blitFilteredLayer,
  filterBackdropUnder,
  filterRgb48leColours,
  filterRgb48leLayer,
  parseCssFilters,
} from "./hdrCssEffects.js";

/** What an opaque 8-bit sRGB DOM pixel becomes on the canvas: the reference for "as Chrome draws it in SDR". */
function domSignal(rgb: [number, number, number], transfer: CanvasTransfer): number[] {
  const canvas = Buffer.alloc(6);
  blitRgba8OverRgb48le(Uint8Array.of(...rgb, 255), canvas, 1, 1, transfer);
  return [0, 1, 2].map((c) => canvas.readUInt16LE(c * 2));
}

function pixel(buf: Buffer, index: number): number[] {
  return [0, 1, 2].map((c) => buf.readUInt16LE(index * 6 + c * 2));
}

function fill(buf: Buffer, index: number, rgb: number[]): void {
  rgb.forEach((v, c) => buf.writeUInt16LE(Math.round(v), index * 6 + c * 2));
}

const expectClose = (got: number[], want: number[], tolerance: number) =>
  got.forEach((v, c) =>
    expect(Math.abs(v - want[c]!), `channel ${c}`).toBeLessThanOrEqual(tolerance),
  );

describe("parseCssFilters", () => {
  it("reads the element's functions, then each ancestor's, with blur scaled to canvas pixels", () => {
    expect(
      parseCssFilters([
        { value: "blur(4px) brightness(25%)", scale: 2 },
        { value: "none", scale: 1 },
        { value: "opacity(0.5)", scale: 1 },
      ]),
    ).toEqual([
      { kind: "blur", sigma: 8 },
      { kind: "colour", matrix: [0.25, 0, 0, 0, 0, 0.25, 0, 0, 0, 0, 0.25, 0] },
      { kind: "opacity", amount: 0.5 },
    ]);
  });

  it("reads hue-rotate in any angle unit", () => {
    const [turn] = parseCssFilters([{ value: "hue-rotate(0.5turn)", scale: 1 }])!;
    const [deg] = parseCssFilters([{ value: "hue-rotate(180deg)", scale: 1 }])!;
    expect(turn).toEqual(deg);
  });

  it.each(['url("#f")', "drop-shadow(rgb(0, 0, 0) 2px 2px 4px)", "blur(1em)", "brightness(-1)"])(
    "gives up on %s, which it does not draw",
    (value) => {
      expect(parseCssFilters([{ value, scale: 1 }])).toBeNull();
    },
  );
});

describe("filterRgb48leColours", () => {
  it.each<CanvasTransfer>(["hlg", "pq"])(
    "gives an SDR-range %s pixel what Chrome gives the same colour in SDR",
    (transfer) => {
      const frame = Buffer.alloc(12);
      fill(frame, 0, domSignal([200, 120, 40], transfer));
      fill(frame, 1, domSignal([200, 120, 40], transfer));
      filterRgb48leColours(
        frame,
        parseCssFilters([{ value: "brightness(0.5)", scale: 1 }])!,
        transfer,
      );
      expectClose(pixel(frame, 0), domSignal([100, 60, 20], transfer), 40);
      filterRgb48leColours(frame, parseCssFilters([{ value: "invert(1)", scale: 1 }])!, transfer);
      expectClose(pixel(frame, 1), domSignal([155, 195, 235], transfer), 40);
    },
  );

  it("keeps HLG highlights above SDR white through an identity filter", () => {
    const frame = Buffer.alloc(6);
    const highlight = Math.round(0.95 * 65535);
    fill(frame, 0, [highlight, highlight, highlight]);
    filterRgb48leColours(frame, parseCssFilters([{ value: "contrast(1)", scale: 1 }])!, "hlg");
    expectClose(pixel(frame, 0), [highlight, highlight, highlight], 8);
  });
});

describe("filterRgb48leLayer", () => {
  it("blurs a layer past its edges and keeps its colour where it spreads", () => {
    const size = 41;
    const layer = Buffer.alloc(size * size * 6);
    const alpha = new Uint16Array(size * size);
    const orange = domSignal([200, 120, 40], "hlg");
    for (let y = 15; y <= 25; y++) {
      for (let x = 15; x <= 25; x++) {
        fill(layer, y * size + x, orange);
        alpha[y * size + x] = 65535;
      }
    }
    const before = alpha.reduce((sum, a) => sum + a, 0);
    filterRgb48leLayer(
      layer,
      alpha,
      size,
      size,
      parseCssFilters([{ value: "blur(3px)", scale: 1 }])!,
      "hlg",
    );

    const outside = 20 * size + 12;
    expect(alpha[outside]).toBeGreaterThan(0);
    expect(alpha[outside]).toBeLessThan(65535 / 2);
    expect(alpha[20 * size + 20]! / 65535).toBeCloseTo(0.82, 1);
    expect(alpha.reduce((sum, a) => sum + a, 0) / before).toBeCloseTo(1, 2);
    const share = alpha[outside]! / 65535;
    expectClose(
      pixel(layer, outside).map((v) => v / share),
      orange,
      200,
    );
  });
});

describe("blitFilteredLayer", () => {
  it("lays the layer's colour in through Chrome's coverage rather than its own", () => {
    const canvas = Buffer.alloc(6);
    const layer = Buffer.alloc(6);
    fill(layer, 0, [20000, 10000, 5000]);
    blitFilteredLayer(canvas, layer, Uint16Array.of(32768), Uint16Array.of(65535), 1);
    expectClose(pixel(canvas, 0), [40000, 20000, 10000], 2);
  });
});

describe("blendRgba8OverRgb48le", () => {
  const yellow = Uint8Array.of(255, 255, 0, 255);

  it("blends an SDR-range backdrop as Chrome blends the same colours in SDR", () => {
    const canvas = Buffer.alloc(6);
    fill(canvas, 0, domSignal([40, 80, 200], "hlg"));
    blendRgba8OverRgb48le(yellow, canvas, "hlg", "difference");
    expectClose(pixel(canvas, 0), domSignal([215, 175, 200], "hlg"), 40);
  });

  it("draws the layer as it is where the canvas is clear", () => {
    const canvas = Buffer.alloc(6);
    const alpha = Uint16Array.of(0);
    blendRgba8OverRgb48le(yellow, canvas, "hlg", "multiply", alpha);
    expectClose(pixel(canvas, 0), domSignal([255, 255, 0], "hlg"), 40);
    expect(alpha[0]).toBe(65535);
  });
});

describe("filterBackdropUnder", () => {
  const width = 20;
  const height = 4;
  const [black, white] = [domSignal([0, 0, 0], "hlg"), domSignal([255, 255, 255], "hlg")];

  function stripes(): Buffer {
    const canvas = Buffer.alloc(width * height * 6);
    for (let i = 0; i < width * height; i++) fill(canvas, i, (i % width) % 2 ? white : black);
    return canvas;
  }

  it("blurs the canvas inside the element's shape only, and leaves what its own pixels cover", () => {
    const canvas = stripes();
    const shape = new Uint16Array(width * height);
    const content = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 5; x < 15; x++) shape[y * width + x] = 65535;
    content[(0 * width + 10) * 4 + 3] = 255;
    filterBackdropUnder(
      canvas,
      width,
      height,
      "hlg",
      parseCssFilters([{ value: "blur(2px)", scale: 1 }])!,
      shape,
      content,
    );

    const inside = pixel(canvas, 2 * width + 10)[0]!;
    expect(inside).toBeGreaterThan(black[0]! + 5000);
    expect(inside).toBeLessThan(white[0]! - 5000);
    expect(pixel(canvas, 2 * width + 2)).toEqual(black);
    expect(pixel(canvas, 2 * width + 17)).toEqual(white);
    expect(pixel(canvas, 0 * width + 10)).toEqual(black);
  });

  function glassOver(filter: string): Buffer {
    const canvas = stripes();
    const shape = new Uint16Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 5; x < 15; x++) shape[y * width + x] = 65535;
    const ops = parseCssFilters([{ value: filter, scale: 1 }])!;
    const content = new Uint8Array(width * height * 4);
    filterBackdropUnder(canvas, width, height, "hlg", ops, shape, content);
    return canvas;
  }

  it("keeps the backdrop where the filter leaves it transparent, as Chrome does", () => {
    expect(glassOver("opacity(0)")).toEqual(stripes());
    expectClose(pixel(glassOver("opacity(0.5)"), 2 * width + 11), white, 1);
  });

  it("lays a partly transparent filtered backdrop over the original", () => {
    const half = black.map((v, c) => (v + white[c]!) / 2);
    expectClose(pixel(glassOver("brightness(0) opacity(0.5)"), 2 * width + 11), half, 2);
    expect(pixel(glassOver("brightness(0) opacity(0.5)"), 2 * width + 10)).toEqual(black);
  });
});
