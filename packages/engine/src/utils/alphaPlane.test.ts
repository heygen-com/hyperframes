import { describe, expect, it } from "vitest";
import {
  type AlphaPlane,
  alphaPlaneToGrey,
  blitRgba8OverRgb48le,
  greyToAlphaPlane,
  premultipliedToRgba64le,
} from "./alphaBlit.js";
import { TRANSITIONS } from "./shaderTransitions.js";

const W = 64;
const H = 36;

/** A straight-alpha RGBA8 layer: a coloured box with a soft 4 px edge on a transparent page. */
function softBox(x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) {
  const rgba = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const inside = Math.min(x - x0, x1 - x, y - y0, y1 - y);
      if (inside < 0) continue;
      const i = (y * W + x) * 4;
      rgba.set(rgb, i);
      rgba[i + 3] = Math.min(255, Math.round(((inside + 1) / 4) * 255));
    }
  }
  return rgba;
}

function scene(rgba: Uint8Array): { colour: Buffer; alpha: AlphaPlane } {
  const colour = Buffer.alloc(W * H * 6);
  const alpha = new Uint16Array(W * H);
  blitRgba8OverRgb48le(rgba, colour, W, H, "srgb", alpha);
  return { colour, alpha };
}

/** The layered blend's transition step: colour, then alpha as grey through the same shader. */
function blendScenes(shader: string, progress: number) {
  const fn = TRANSITIONS[shader]!;
  const a = scene(softBox(8, 6, 40, 26, [230, 40, 90]));
  const b = scene(softBox(24, 10, 58, 32, [20, 200, 120]));
  const colour = Buffer.alloc(W * H * 6);
  fn(a.colour, b.colour, colour, W, H, progress);
  const greyA = Buffer.alloc(W * H * 6);
  const greyB = Buffer.alloc(W * H * 6);
  const greyOut = Buffer.alloc(W * H * 6);
  alphaPlaneToGrey(a.alpha, greyA);
  alphaPlaneToGrey(b.alpha, greyB);
  fn(greyA, greyB, greyOut, W, H, progress);
  const alpha = new Uint16Array(W * H);
  const clamped = greyToAlphaPlane(greyOut, alpha, colour);
  return { colour, alpha, clamped };
}

describe("alpha plane in the layered blend", () => {
  it("covers a pixel as 'over': two half layers leave a quarter uncovered", () => {
    const half = new Uint8Array(W * H * 4).fill(0);
    for (let i = 3; i < half.length; i += 4) half[i] = 128;
    const colour = Buffer.alloc(W * H * 6);
    const alpha = new Uint16Array(W * H);
    blitRgba8OverRgb48le(half, colour, W, H, "srgb", alpha);
    blitRgba8OverRgb48le(half, colour, W, H, "srgb", alpha);
    const a = 128 / 255;
    expect(alpha[0]! / 65535).toBeCloseTo(a + a * (1 - a), 3);
  });

  it("leaves the colour exactly as it was without a plane", () => {
    const rgba = softBox(8, 6, 40, 26, [230, 40, 90]);
    const without = Buffer.alloc(W * H * 6);
    blitRgba8OverRgb48le(rgba, without, W, H, "srgb");
    expect(scene(rgba).colour.equals(without)).toBe(true);
  });

  it.each(["glitch", "chromatic-split", "crossfade", "whip-pan", "sdf-iris"])(
    "%s keeps every colour channel at or under its alpha without clamping",
    (shader) => {
      for (const progress of [0.2, 0.5, 0.8]) {
        const { colour, alpha, clamped } = blendScenes(shader, progress);
        expect(clamped).toBe(0);
        for (let i = 0; i < W * H; i++) {
          for (let c = 0; c < 3; c++) {
            expect(colour.readUInt16LE(i * 6 + c * 2)).toBeLessThanOrEqual(alpha[i]!);
          }
        }
      }
    },
  );

  it("un-premultiplies the soft edges of a glitch frame to colours in range", () => {
    const { colour, alpha } = blendScenes("glitch", 0.5);
    const rgba = Buffer.alloc(W * H * 8);
    premultipliedToRgba64le(colour, alpha, rgba);
    let edges = 0;
    for (let i = 0; i < W * H; i++) {
      const a = alpha[i]!;
      if (a === 0 || a === 65535) continue;
      edges++;
      for (let c = 0; c < 3; c++) {
        const straight = rgba.readUInt16LE(i * 8 + c * 2);
        expect(straight).toBeLessThanOrEqual(65535);
        expect(Math.abs((straight * a) / 65535 - colour.readUInt16LE(i * 6 + c * 2))).toBeLessThan(
          2,
        );
      }
    }
    expect(edges).toBeGreaterThan(0);
  });

  it("writes colour 0 where alpha is 0, whatever the colour held", () => {
    const colour = Buffer.alloc(6);
    colour.writeUInt16LE(500, 0);
    colour.writeUInt16LE(65535, 2);
    const rgba = Buffer.alloc(8, 0xff);
    premultipliedToRgba64le(colour, new Uint16Array([0]), rgba);
    expect([...rgba]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("clamps a channel a non-linear effect pushed above its alpha, and counts it", () => {
    const colour = Buffer.alloc(6);
    colour.writeUInt16LE(40000, 0);
    colour.writeUInt16LE(10000, 2);
    const grey = Buffer.alloc(6);
    for (const c of [0, 2, 4]) grey.writeUInt16LE(30000, c);
    const alpha = new Uint16Array(1);
    expect(greyToAlphaPlane(grey, alpha, colour)).toBe(1);
    expect(alpha[0]).toBe(30000);
    expect(colour.readUInt16LE(0)).toBe(30000);
    expect(colour.readUInt16LE(2)).toBe(10000);
  });

  it("turns the glitch's brightness flicker into see-through by the same amount (today's value)", () => {
    const full = new Uint8Array(W * H * 4).fill(255);
    const a = scene(full);
    const greyOut = Buffer.alloc(W * H * 6);
    const greyA = Buffer.alloc(W * H * 6);
    alphaPlaneToGrey(a.alpha, greyA);
    TRANSITIONS.glitch!(greyA, greyA, greyOut, W, H, 8 / 26);
    const alpha = new Uint16Array(W * H);
    greyToAlphaPlane(greyOut, alpha, Buffer.alloc(W * H * 6));
    const mean = alpha.reduce((sum, v) => sum + v, 0) / alpha.length / 65535;
    expect(mean).toBeCloseTo(PINNED_GLITCH_MID_ALPHA, 3);
  });
});

const PINNED_GLITCH_MID_ALPHA = 0.9247;
