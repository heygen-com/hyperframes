/** Pure-JS DSP factories shared by the browser AudioWorklet module and Node renderer. */

import {
  createTruePeakDsp,
  type AudioFxDspFactory,
  type AudioFxDspProcessor,
} from "./audioFxTruePeak.js";

const dbToLin = (db: number): number => Math.pow(10, db / 20);
const LN10_OVER_20 = Math.LN10 / 20;
const dbToLinFast = (db: number): number => Math.exp(db * LN10_OVER_20);

function numOpt(opts: Record<string, unknown>, key: string, fallback: number): number {
  const v = opts[key];
  return typeof v === "number" ? v : fallback;
}

function mapSamples(
  inputs: readonly Float32Array[],
  outputs: readonly Float32Array[],
  fn: (ch: number, x: number) => number,
): void {
  for (let ch = 0; ch < inputs.length; ch++) {
    const inp = inputs[ch];
    const out = outputs[ch];
    if (!inp || !out) continue;
    for (let n = 0; n < inp.length; n++) out[n] = fn(ch, inp[n]!);
  }
}

class EnvBank {
  a = 0;
  r = 0;
  private values: number[] = [];
  private readonly sampleRate: number;

  constructor(sampleRate: number, attackMs: number, releaseMs: number) {
    this.sampleRate = sampleRate;
    this.set(attackMs, releaseMs);
  }

  set(attackMs: number, releaseMs: number): void {
    this.a = Math.exp(-1 / (this.sampleRate * Math.max(1e-5, attackMs / 1000)));
    this.r = Math.exp(-1 / (this.sampleRate * Math.max(1e-5, releaseMs / 1000)));
  }

  push(ch: number, x: number): number {
    const prev = this.values[ch] ?? 0;
    const m = Math.abs(x);
    const c = m > prev ? this.a : this.r;
    const next = m + c * (prev - m);
    this.values[ch] = next;
    return next;
  }
}

function kneeGain(envDb: number, thresholdDb: number, ratio: number, kneeDb: number): number {
  const over = envDb - thresholdDb;
  if (kneeDb > 0 && over > -kneeDb && over < kneeDb) {
    const t = (over + kneeDb) / (2 * kneeDb);
    return -((1 - 1 / ratio) * kneeDb * t * t);
  }
  return over > 0 ? -(over * (1 - 1 / ratio)) : 0;
}

function createCompressorDsp(
  sampleRate: number,
  options: Record<string, unknown>,
): AudioFxDspProcessor {
  let params: Record<string, unknown> = { ...options };
  const env = new EnvBank(sampleRate, numOpt(params, "attack", 20), numOpt(params, "release", 250));
  return {
    update(next) {
      params = { ...params, ...next };
      env.set(numOpt(params, "attack", 20), numOpt(params, "release", 250));
    },
    process(inputs, outputs) {
      const makeup = dbToLin(numOpt(params, "makeup", 0));
      const mix = numOpt(params, "mix", 1);
      const kneeDb = 20 * Math.log10(Math.max(1.0001, numOpt(params, "knee", 2.83)));
      const thresholdDb = numOpt(params, "threshold", -24);
      const ratio = numOpt(params, "ratio", 4);
      const kneeStartLin = dbToLin(thresholdDb - kneeDb);
      const dry = 1 - mix;
      mapSamples(inputs, outputs, (ch, x) => {
        const level = env.push(ch, x);
        if (level <= kneeStartLin) return x * makeup * mix + x * dry;
        const g = dbToLinFast(kneeGain(20 * Math.log10(level), thresholdDb, ratio, kneeDb));
        return x * g * makeup * mix + x * dry;
      });
    },
  };
}

function createLimiterDsp(
  sampleRate: number,
  options: Record<string, unknown>,
): AudioFxDspProcessor {
  let params: Record<string, unknown> = { ...options };
  const env = new EnvBank(sampleRate, numOpt(params, "attack", 5), numOpt(params, "release", 50));
  return {
    update(next) {
      params = { ...params, ...next };
      env.set(numOpt(params, "attack", 5), numOpt(params, "release", 50));
    },
    process(inputs, outputs) {
      const ceiling = dbToLin(numOpt(params, "limit", -1));
      const outGain = dbToLin(numOpt(params, "level_out", 0));
      mapSamples(inputs, outputs, (ch, x) => {
        const level = env.push(ch, x);
        const g = level > ceiling ? ceiling / level : 1;
        return x * g * outGain;
      });
    },
  };
}

function gateTargetGain(level: number, threshold: number, floor: number, ratio: number): number {
  if (level >= threshold) return 1;
  const under = level > 1e-9 ? threshold / level : 1e9;
  const target = Math.max(floor, 1 / Math.pow(under, ratio - 1));
  return Number.isFinite(target) ? target : floor;
}

function createGateDsp(sampleRate: number, options: Record<string, unknown>): AudioFxDspProcessor {
  let params: Record<string, unknown> = { ...options };
  const env = new EnvBank(sampleRate, numOpt(params, "attack", 1), numOpt(params, "release", 100));
  const gains: number[] = [];
  return {
    update(next) {
      params = { ...params, ...next };
      env.set(numOpt(params, "attack", 1), numOpt(params, "release", 100));
    },
    process(inputs, outputs) {
      const threshold = dbToLin(numOpt(params, "threshold", -35));
      const floor = dbToLin(numOpt(params, "range", -24));
      const ratio = numOpt(params, "ratio", 10);
      mapSamples(inputs, outputs, (ch, x) => {
        const target = gateTargetGain(env.push(ch, x), threshold, floor, ratio);
        const held = gains[ch] ?? 1;
        const c = target < held ? env.r : env.a;
        const smoothed = target + c * (held - target);
        gains[ch] = smoothed;
        return x * smoothed;
      });
    },
  };
}

function bitcrushChannel(
  inp: Float32Array,
  out: Float32Array,
  ch: number,
  holds: number[],
  held: number[],
  start: number,
  levels: number,
  step: number,
  mix: number,
): void {
  if (held[ch] === undefined) held[ch] = Math.round(inp[0]! * levels) / levels;
  if (holds[ch] === undefined) holds[ch] = start % step;
  let hold = holds[ch]!;
  let sample = held[ch]!;
  for (let n = 0; n < inp.length; n++) {
    const x = inp[n]!;
    if (hold === 0) sample = Math.round(x * levels) / levels;
    out[n] = sample * mix + x * (1 - mix);
    hold = (hold + 1) % step;
  }
  holds[ch] = hold;
  held[ch] = sample;
}

function createBitcrushDsp(
  sampleRate: number,
  options: Record<string, unknown>,
): AudioFxDspProcessor {
  let params: Record<string, unknown> = { ...options };
  const holds: number[] = [];
  const held: number[] = [];
  const start = Math.round(numOpt(params, "__hfElapsed", 0) * sampleRate);
  return {
    update(next) {
      params = { ...params, ...next };
    },
    process(inputs, outputs) {
      const levels = Math.pow(2, numOpt(params, "bits", 8) - 1);
      const step = Math.max(1, Math.round(numOpt(params, "samples", 1)));
      const mix = numOpt(params, "mix", 1);
      for (let ch = 0; ch < inputs.length; ch++) {
        const inp = inputs[ch];
        const out = outputs[ch];
        if (!inp || !out) continue;
        bitcrushChannel(inp, out, ch, holds, held, start, levels, step, mix);
      }
    },
  };
}

function readTap(ring: Float32Array, write: number, delaySamples: number): number {
  const len = ring.length;
  const pos = (write - 1 - delaySamples + len) % len;
  const i0 = Math.floor(pos);
  const frac = pos - i0;
  const i1 = (i0 + 1) % len;
  return ring[i0]! * (1 - frac) + ring[i1]! * frac;
}

function xfade(phase: number): number {
  return Math.sin(Math.PI * phase);
}

class PitchshiftDsp implements AudioFxDspProcessor {
  private readonly grain: number;
  private readonly ringLen: number;
  private readonly buf: Float32Array[] = [];
  private readonly wetCoef: number;
  private params: Record<string, unknown>;
  private write = 0;
  private phase: number;
  private filled = 0;
  private wet = 0;

  constructor(sampleRate: number, options: Record<string, unknown>) {
    this.params = { ...options };
    this.grain = Math.round(sampleRate * 0.1);
    this.ringLen = this.grain * 2;
    const ratio0 = Math.pow(
      2,
      Math.max(-12, Math.min(12, numOpt(this.params, "semitones", 0))) / 12,
    );
    const turns = numOpt(this.params, "__hfElapsed", 0) * sampleRate * ((1 - ratio0) / this.grain);
    this.phase = turns - Math.floor(turns);
    this.wetCoef = Math.exp(-1 / (sampleRate * 0.015));
  }

  update(next: Record<string, unknown>): void {
    this.params = { ...this.params, ...next };
  }

  private ensureBuffers(chans: number): void {
    for (let ch = this.buf.length; ch < chans; ch++) {
      this.buf[ch] = new Float32Array(this.ringLen);
    }
  }

  private runBypass(
    inputs: readonly Float32Array[],
    outputs: readonly Float32Array[],
    n: number,
  ): void {
    this.wet = 0;
    for (let s = 0; s < n; s++) {
      for (let ch = 0; ch < inputs.length; ch++) {
        const x = inputs[ch]![s]!;
        this.buf[ch]![this.write] = x;
        outputs[ch]![s] = x;
      }
      this.write = (this.write + 1) % this.ringLen;
    }
    this.filled = Math.min(this.grain, this.filled + n);
  }

  private stepShifted(
    inputs: readonly Float32Array[],
    outputs: readonly Float32Array[],
    s: number,
    inc: number,
    wetTarget: number,
  ): void {
    this.phase += inc;
    this.phase -= Math.floor(this.phase);
    const phaseB = (this.phase + 0.5) % 1;
    const gA = xfade(this.phase);
    const gB = xfade(phaseB);
    const warm = this.filled >= this.grain ? 1 : this.filled / this.grain;
    this.wet = wetTarget + this.wetCoef * (this.wet - wetTarget);
    const wetMix = this.wet * warm;
    for (let ch = 0; ch < inputs.length; ch++) {
      const ring = this.buf[ch]!;
      const x = inputs[ch]![s]!;
      ring[this.write] = x;
      const wetSample =
        readTap(ring, this.write, this.phase * this.grain) * gA +
        readTap(ring, this.write, phaseB * this.grain) * gB;
      outputs[ch]![s] = x * (1 - wetMix) + wetSample * wetMix;
    }
    this.write = (this.write + 1) % this.ringLen;
    if (this.filled < this.grain) this.filled++;
  }

  process(inputs: readonly Float32Array[], outputs: readonly Float32Array[]): void {
    const semitones = Math.max(-12, Math.min(12, numOpt(this.params, "semitones", 0)));
    const mix = Math.max(0, Math.min(1, numOpt(this.params, "mix", 1)));
    const n = inputs[0]?.length ?? 0;
    this.ensureBuffers(inputs.length);
    const wetTarget = semitones === 0 ? 0 : mix;
    if (wetTarget === 0 && this.wet < 1e-4) {
      this.runBypass(inputs, outputs, n);
      return;
    }
    const inc = (1 - Math.pow(2, semitones / 12)) / this.grain;
    for (let s = 0; s < n; s++) this.stepShifted(inputs, outputs, s, inc, wetTarget);
  }
}

function createPitchshiftDsp(
  sampleRate: number,
  options: Record<string, unknown>,
): AudioFxDspProcessor {
  return new PitchshiftDsp(sampleRate, options);
}

/** Ordered map of all AudioWorklet processor factories. */
export const WORKLET_PROCESSOR_FACTORIES: ReadonlyArray<readonly [string, AudioFxDspFactory]> = [
  ["hf-compressor", createCompressorDsp],
  ["hf-limiter", createLimiterDsp],
  ["hf-gate", createGateDsp],
  ["hf-bitcrush", createBitcrushDsp],
  ["hf-pitchshift", createPitchshiftDsp],
  ["hf-truepeak", createTruePeakDsp],
];
