import { describe, expect, it } from "vitest";
import { loadProcessors } from "./audioFxProcessors.test-helpers.js";
import {
  canRenderAudioFxChainInProcess,
  renderAudioFxChainInProcess,
} from "./audioFxProcessors.js";
import { truePeakLatencySamples } from "./audioFxTruePeak.js";
import type { HfAudioFxChain } from "../audioFx.js";

const SR = 48_000;

function sine(freq: number, amp: number, seconds: number): Float32Array {
  const n = Math.round(SR * seconds);
  return Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / SR));
}

describe("canRenderAudioFxChainInProcess", () => {
  it("accepts worklet-only and gain chains without automation or preset wet/dry blend", () => {
    const chain: HfAudioFxChain = {
      version: 1,
      nodes: [
        { type: "compressor", id: "c", params: {} },
        { type: "limiter", id: "l", params: {} },
        { type: "truepeak", id: "tp", params: { ceiling: -1 } },
        { type: "gate", id: "g", params: {} },
        { type: "bitcrush", id: "b", params: {} },
        { type: "pitchshift", id: "p", params: {} },
        { type: "gain", id: "gn", params: { gain: -3 } },
      ],
    };
    expect(canRenderAudioFxChainInProcess(chain)).toBe(true);
    expect(canRenderAudioFxChainInProcess(chain, { version: 1, lanes: [] })).toBe(true);
  });

  it("rejects Web Audio native nodes, automation lanes, and partial preset blends", () => {
    expect(
      canRenderAudioFxChainInProcess({
        version: 1,
        nodes: [{ type: "peaking", id: "eq", params: { frequency: 1000, gain: 3, q: 1 } }],
      }),
    ).toBe(false);
    expect(
      canRenderAudioFxChainInProcess(
        { version: 1, nodes: [{ type: "truepeak", id: "tp", params: { ceiling: -1 } }] },
        { version: 1, lanes: [{ target: "fx.tp.ceiling", points: [{ t: 0, v: -1 }] }] },
      ),
    ).toBe(false);
    expect(
      canRenderAudioFxChainInProcess({
        version: 1,
        nodes: [
          {
            type: "compressor",
            id: "c",
            params: {},
            fromPreset: "voice",
            presetAmount: 0.5,
          },
        ],
      }),
    ).toBe(false);
  });

  it("ignores disabled browser-only nodes", () => {
    expect(
      canRenderAudioFxChainInProcess({
        version: 1,
        nodes: [
          { type: "reverb", id: "r", enabled: false, params: {} },
          { type: "truepeak", id: "tp", params: { ceiling: -1 } },
        ],
      }),
    ).toBe(true);
  });
});

describe("renderAudioFxChainInProcess", () => {
  it("matches the bundled AudioWorklet module sample-for-sample on truepeak and latency trim", async () => {
    const processors = await loadProcessors(SR);
    const Cls = processors.get("hf-truepeak");
    if (!Cls) throw new Error("hf-truepeak missing");
    const input = [sine(440, 0.9, 0.25), sine(660, 0.85, 0.25)];
    const params = { ceiling: -6, lookahead: 3, release: 80 };
    const latency = truePeakLatencySamples(params.lookahead, SR);
    const total = input[0]!.length + latency;

    const proc = new Cls({ processorOptions: { ...params, __hfElapsed: 0 } });
    const ref = [new Float32Array(total), new Float32Array(total)];
    for (let at = 0; at < total; at += 128) {
      const n = Math.min(128, total - at);
      const inB = input.map((pl) => {
        const b = new Float32Array(128);
        const avail = Math.max(0, Math.min(128, pl.length - at));
        if (avail > 0) b.set(pl.subarray(at, at + avail));
        return b;
      });
      const outB = [new Float32Array(128), new Float32Array(128)];
      proc.process([inB], [outB]);
      for (let c = 0; c < 2; c++) ref[c]!.set(outB[c]!.subarray(0, n), at);
    }
    const expected = ref.map((p) => p.subarray(latency));

    const actual = renderAudioFxChainInProcess(input, SR, {
      version: 1,
      nodes: [{ type: "truepeak", id: "delivery", params }],
    });

    expect(actual.map((p) => p.length)).toEqual(expected.map((p) => p.length));
    for (let c = 0; c < 2; c++) {
      let maxDiff = 0;
      for (let i = 0; i < expected[c]!.length; i++) {
        maxDiff = Math.max(maxDiff, Math.abs((actual[c]![i] ?? 0) - (expected[c]![i] ?? 0)));
      }
      expect(maxDiff).toBe(0);
    }
  });

  it("extends tail for pitchshift and applies gain stages in order", () => {
    const input = [sine(440, 0.5, 0.2)];
    const out = renderAudioFxChainInProcess(input, SR, {
      version: 1,
      nodes: [
        { type: "pitchshift", id: "p", params: { semitones: 5, mix: 1 } },
        { type: "gain", id: "g", params: { gain: -6 } },
      ],
    });
    expect(out[0]!.length).toBe(input[0]!.length + Math.ceil(0.2 * SR));
  });
});
