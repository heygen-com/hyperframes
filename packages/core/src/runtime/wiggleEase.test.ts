import { describe, expect, it } from "vitest";
import { evaluateWiggleEase, parseWiggleEase, resolveWiggleEase } from "./wiggleEase";

function countExtrema(samples: number[]): number {
  let previousDirection = 0;
  let extrema = 0;
  for (let index = 1; index < samples.length; index += 1) {
    const delta = samples[index]! - samples[index - 1]!;
    const direction = Math.sign(delta);
    if (direction !== 0 && previousDirection !== 0 && direction !== previousDirection) extrema += 1;
    if (direction !== 0) previousDirection = direction;
  }
  return extrema;
}

function maximumDeviation(
  type: "easeOut" | "easeInOut" | "uniform",
  from: number,
  to: number,
  amplitude?: number,
) {
  return Math.max(
    ...Array.from({ length: 101 }, (_, index) => {
      const progress = from + ((to - from) * index) / 100;
      return Math.abs(evaluateWiggleEase(progress, 6, type, amplitude) - progress);
    }),
  );
}

describe("wiggle ease", () => {
  it("parses positive integer wiggle counts and supported types", () => {
    expect(parseWiggleEase(" wiggle(6, easeInOut) ")).toEqual({
      wiggles: 6,
      type: "easeInOut",
    });
    expect(parseWiggleEase("wiggle(3,easeInOut,0.12)")).toEqual({
      wiggles: 3,
      type: "easeInOut",
      amplitude: 0.12,
    });
    expect(parseWiggleEase("wiggle(3,easeInOut,0)")?.amplitude).toBe(0);
    expect(parseWiggleEase("wiggle(3,easeInOut,1)")?.amplitude).toBe(1);
    expect(parseWiggleEase("wiggle(0,easeOut)")).toBeNull();
    expect(parseWiggleEase("wiggle(2.5,uniform)")).toBeNull();
    expect(parseWiggleEase("wiggle(3,unknown)")).toBeNull();
    expect(parseWiggleEase("wiggle(3,easeInOut,-0.1)")).toBeNull();
    expect(parseWiggleEase("wiggle(3,easeInOut,1.1)")).toBeNull();
  });

  it("is deterministic, endpoint-normalized, and oscillatory", () => {
    const progress = Array.from({ length: 401 }, (_, index) => index / 400);
    const first = progress.map((value) => evaluateWiggleEase(value, 6, "easeInOut"));
    const second = progress.map((value) => evaluateWiggleEase(value, 6, "easeInOut"));

    expect(first).toEqual(second);
    expect(first[0]).toBe(0);
    expect(first.at(-1)).toBe(1);
    expect(countExtrema(first)).toBeGreaterThanOrEqual(8);

    const explicitFirst = progress.map((value) => evaluateWiggleEase(value, 6, "easeInOut", 0.2));
    const explicitSecond = progress.map((value) => evaluateWiggleEase(value, 6, "easeInOut", 0.2));
    expect(explicitFirst).toEqual(explicitSecond);
    expect(explicitFirst[0]).toBe(0);
    expect(explicitFirst.at(-1)).toBe(1);
    expect(Number.isNaN(evaluateWiggleEase(Number.NaN, 6, "easeInOut"))).toBe(true);
  });

  it("uses an explicit amplitude as the peak envelope amplitude", () => {
    expect(maximumDeviation("easeInOut", 0, 1, 0.2)).toBeGreaterThan(
      maximumDeviation("easeInOut", 0, 1, 0.1),
    );
  });

  it("preserves the per-type defaults when amplitude is omitted", () => {
    const progress = [0.125, 0.25, 0.5, 0.75, 0.875];
    for (const [type, expectedDefault] of [
      ["easeInOut", 0.08],
      ["easeOut", 0.16],
      ["uniform", 0.14],
    ] as const) {
      const omitted = progress.map((value) => evaluateWiggleEase(value, 6, type));
      const explicit = progress.map((value) => evaluateWiggleEase(value, 6, type, expectedDefault));
      const larger = progress.map((value) => evaluateWiggleEase(value, 6, type, 0.25));
      expect(omitted.every((v) => typeof v === "number" && Number.isFinite(v))).toBe(true);
      expect(omitted).toEqual(explicit);
      expect(omitted).not.toEqual(progress);
      expect(omitted).not.toEqual(larger);
    }
  });

  it("applies the CustomWiggle-style amplitude envelopes", () => {
    expect(maximumDeviation("easeOut", 0, 0.25)).toBeGreaterThan(
      maximumDeviation("easeOut", 0.75, 1),
    );
    expect(maximumDeviation("easeInOut", 0.375, 0.625)).toBeGreaterThan(
      maximumDeviation("easeInOut", 0, 0.125),
    );
    expect(maximumDeviation("uniform", 0, 0.25)).toBeCloseTo(
      maximumDeviation("uniform", 0.75, 1),
      6,
    );
    expect(evaluateWiggleEase(0.025, 5, "anticipate")).toBeLessThan(0);
  });

  it("caches resolved functions by normalized parameters", () => {
    const cache = new Map();
    const first = resolveWiggleEase("wiggle(6,easeInOut,0.2)", cache);
    const second = resolveWiggleEase(" wiggle(6, easeInOut, 0.20) ", cache);
    const differentAmplitude = resolveWiggleEase("wiggle(6,easeInOut,0.1)", cache);
    const legacyFirst = resolveWiggleEase("wiggle(6,easeInOut)", cache);
    const legacySecond = resolveWiggleEase(" wiggle(6, easeInOut) ", cache);

    expect(first).not.toBeNull();
    expect(first).toBe(second);
    expect(first).not.toBe(differentAmplitude);
    expect(legacyFirst).toBe(legacySecond);
    expect(resolveWiggleEase("wiggle(6,easeInOut,0.2)", new Map())).not.toBe(first);
  });
});
