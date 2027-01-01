import { describe, expect, it } from "vitest";
import { resampledLength, resampleInto } from "./audioResample";

const tone = (hz: number, rate: number, seconds: number) =>
  Float32Array.from({ length: seconds * rate }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate));

const rms = (x: Float32Array) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);

/** Upward zero crossings per second, over the middle of the signal. */
function frequency(x: Float32Array, rate: number): number {
  const from = Math.floor(x.length / 4);
  const to = Math.floor((3 * x.length) / 4);
  let crossings = 0;
  for (let i = from + 1; i < to; i++) if (x[i - 1]! < 0 && x[i]! >= 0) crossings++;
  return (crossings * rate) / (to - from);
}

function resample(samples: Float32Array, from: number, to: number): Float32Array {
  const out = new Float32Array(resampledLength(samples.length, from, to));
  resampleInto(out, 0, samples, from, to);
  return out;
}

describe("resampleInto", () => {
  it("keeps a tone's pitch and level from 48 kHz to 22.05 kHz", () => {
    const out = resample(tone(1000, 48_000, 2), 48_000, 22_050);
    expect(out.length).toBe(44_100);
    expect(frequency(out, 22_050)).toBeCloseTo(1000, -1);
    expect(rms(out.subarray(1000, -1000))).toBeCloseTo(Math.SQRT1_2, 2);
  });

  it("removes what the lower rate cannot hold instead of folding it down", () => {
    const out = resample(tone(15_000, 48_000, 1), 48_000, 22_050);
    expect(rms(out.subarray(1000, -1000))).toBeLessThan(0.01);
  });

  it("copies the samples at the same rate", () => {
    const x = tone(440, 22_050, 1);
    expect(resample(x, 22_050, 22_050)).toEqual(x);
  });

  it("reads any stretch as the whole signal has it, with silence outside", () => {
    for (const from of [22_050, 48_000]) {
      const samples = tone(440, from, 0.1);
      const whole = resample(samples, from, 22_050);
      const part = new Float32Array(whole.length + 20);
      resampleInto(part.subarray(0, 700), -10, samples, from, 22_050);
      resampleInto(part.subarray(700), 690, samples, from, 22_050);
      expect(part.subarray(10, -10)).toEqual(whole);
      expect([...part.subarray(0, 10), ...part.subarray(-10)]).toEqual(new Array(20).fill(0));
    }
  });
});
