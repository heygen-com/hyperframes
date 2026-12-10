/**
 * `hf-truepeak` lookahead limiter DSP: holds a 4x polyphase estimate of the
 * true peak at a ceiling in dBTP. Shared by the AudioWorklet and Node render.
 */

export interface AudioFxDspProcessor {
  update(params: Record<string, unknown>): void;
  reset?(): void;
  process(inputs: readonly Float32Array[], outputs: readonly Float32Array[]): void;
}

export type AudioFxDspFactory = (
  sampleRate: number,
  options: Record<string, unknown>,
) => AudioFxDspProcessor;

const TRUE_PEAK_OVERSAMPLE = 4;
const TRUE_PEAK_DETECTOR_DELAY = 16;
const KERNEL_HALF = TRUE_PEAK_OVERSAMPLE * TRUE_PEAK_DETECTOR_DELAY;
const BRANCH_TAPS = 2 * TRUE_PEAK_DETECTOR_DELAY + 1;

function truePeakLookaheadSamples(lookaheadMs: number, sampleRate: number): number {
  return Math.max(1, Math.round((lookaheadMs * sampleRate) / 1000));
}

/** Samples between a sample entering the limiter and leaving it. */
export function truePeakLatencySamples(lookaheadMs: number, sampleRate: number): number {
  return truePeakLookaheadSamples(lookaheadMs, sampleRate) + TRUE_PEAK_DETECTOR_DELAY;
}

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 40; k++) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
  }
  return sum;
}

interface TruePeakPolyphase {
  branches: Float64Array[];
  maxBranchL1: number;
}

let cachedPolyphase: TruePeakPolyphase | undefined;

function buildPolyphaseBranch(p: number, beta: number, norm: number): Float64Array {
  const taps = new Float64Array(BRANCH_TAPS);
  if (p === 0) {
    taps[TRUE_PEAK_DETECTOR_DELAY] = 1;
    return taps;
  }
  let sum = 0;
  for (let j = 0; j < BRANCH_TAPS; j++) {
    const k = p + TRUE_PEAK_OVERSAMPLE * j;
    if (k > 2 * KERNEL_HALF) continue;
    const t = (k - KERNEL_HALF) / TRUE_PEAK_OVERSAMPLE;
    const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
    const r = (k - KERNEL_HALF) / KERNEL_HALF;
    const tap = sinc * (besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / norm);
    taps[j] = tap;
    sum += tap;
  }
  for (let j = 0; j < BRANCH_TAPS; j++) taps[j] = taps[j]! / sum;
  return taps;
}

function tpBranches(): TruePeakPolyphase {
  if (cachedPolyphase) return cachedPolyphase;
  const beta = 6;
  const norm = besselI0(beta);
  const branches = Array.from({ length: TRUE_PEAK_OVERSAMPLE }, (_, p) =>
    buildPolyphaseBranch(p, beta, norm),
  );
  let maxBranchL1 = 1;
  for (const taps of branches) {
    let l1 = 0;
    for (let j = 0; j < taps.length; j++) l1 += Math.abs(taps[j]!);
    if (l1 > maxBranchL1) maxBranchL1 = l1;
  }
  cachedPolyphase = { branches, maxBranchL1 };
  return cachedPolyphase;
}

interface TruePeakChannelState {
  delay: Float32Array;
  w: number;
  hist: Float32Array;
  pos: number;
  quietCount: number;
}

function numOpt(opts: Record<string, unknown>, key: string, fallback: number): number {
  const v = opts[key];
  return typeof v === "number" ? v : fallback;
}

function channelBranchPeak(s: TruePeakChannelState, branches: Float64Array[]): number {
  const hist = s.hist;
  const base = s.pos + BRANCH_TAPS;
  const b1 = branches[1]!;
  const b2 = branches[2]!;
  const b3 = branches[3]!;
  let acc1 = 0;
  let acc2 = 0;
  let acc3 = 0;
  for (let j = 0; j < BRANCH_TAPS - 1; j++) {
    const h = hist[base - j]!;
    acc1 += b1[j]! * h;
    acc2 += b2[j]! * h;
    acc3 += b3[j]! * h;
  }
  let peak = hist[base - TRUE_PEAK_DETECTOR_DELAY]!;
  if (peak < 0) peak = -peak;
  const a1 = acc1 < 0 ? -acc1 : acc1;
  const a2 = acc2 < 0 ? -acc2 : acc2;
  const a3 = acc3 < 0 ? -acc3 : acc3;
  if (a1 > peak) peak = a1;
  if (a2 > peak) peak = a2;
  if (a3 > peak) peak = a3;
  return peak;
}

class TruePeakDsp implements AudioFxDspProcessor {
  private readonly sampleRate: number;
  private readonly look: number;
  private readonly delayLen: number;
  private readonly branches: Float64Array[];
  private readonly maxBranchL1: number;
  private params: Record<string, unknown>;
  private ceiling = 1;
  private quietLimit = 0;
  private relCoef = 0;
  private channels: TruePeakChannelState[] = [];
  private rel = 1;
  private dqIdx!: Int32Array;
  private dqVal!: Float64Array;
  private dqHead = 0;
  private dqTail = 0;
  private t = 0;
  private avgRing!: Float64Array;
  private avgPos = 0;
  private avgSum = 0;

  constructor(sampleRate: number, options: Record<string, unknown>) {
    this.sampleRate = sampleRate;
    this.params = { ...options };
    this.look = truePeakLookaheadSamples(numOpt(this.params, "lookahead", 3), sampleRate);
    this.delayLen = this.look + TRUE_PEAK_DETECTOR_DELAY;
    const polyphase = tpBranches();
    this.branches = polyphase.branches;
    this.maxBranchL1 = polyphase.maxBranchL1;
    this.setLevels();
    this.reset();
  }

  update(next: Record<string, unknown>): void {
    this.params = { ...this.params, ...next };
    this.setLevels();
  }

  reset(): void {
    this.channels = [];
    this.rel = 1;
    this.dqIdx = new Int32Array(this.look + 2);
    this.dqVal = new Float64Array(this.look + 2);
    this.dqHead = 0;
    this.dqTail = 0;
    this.t = 0;
    this.avgRing = new Float64Array(this.look + 1).fill(1);
    this.avgPos = 0;
    this.avgSum = this.look + 1;
  }

  private setLevels(): void {
    this.ceiling = Math.pow(10, numOpt(this.params, "ceiling", -1) / 20);
    this.quietLimit = this.ceiling / (this.maxBranchL1 * (1 + 1e-9));
    for (let c = 0; c < this.channels.length; c++) this.channels[c]!.quietCount = 0;
    const releaseSec = Math.max(1e-4, numOpt(this.params, "release", 80) / 1000);
    this.relCoef = 1 - Math.exp(-1 / (this.sampleRate * releaseSec));
  }

  private ensureChannels(count: number): void {
    for (let c = this.channels.length; c < count; c++) {
      this.channels[c] = {
        delay: new Float32Array(this.delayLen),
        w: 0,
        hist: new Float32Array(BRANCH_TAPS * 2),
        pos: 0,
        quietCount: BRANCH_TAPS,
      };
    }
  }

  private detectPeak(chans: number, inputs: readonly Float32Array[], n: number): number {
    let peak = 0;
    const quietLimit = this.quietLimit;
    for (let c = 0; c < chans; c++) {
      const s = this.channels[c]!;
      const x = inputs[c]![n]!;
      const pos = s.pos + 1 === BRANCH_TAPS ? 0 : s.pos + 1;
      s.pos = pos;
      s.hist[pos] = x;
      s.hist[pos + BRANCH_TAPS] = x;
      const ax = x < 0 ? -x : x;
      s.quietCount = ax <= quietLimit ? Math.min(BRANCH_TAPS, s.quietCount + 1) : 0;
      if (s.quietCount >= BRANCH_TAPS) continue;
      const chPeak = channelBranchPeak(s, this.branches);
      if (chPeak > peak) peak = chPeak;
    }
    return peak;
  }

  private windowMin(v: number): number {
    const cap = this.dqIdx.length;
    while (this.dqTail !== this.dqHead) {
      const prev = this.dqTail === 0 ? cap - 1 : this.dqTail - 1;
      if (this.dqVal[prev]! < v) break;
      this.dqTail = prev;
    }
    this.dqIdx[this.dqTail] = this.t;
    this.dqVal[this.dqTail] = v;
    this.dqTail = this.dqTail + 1 === cap ? 0 : this.dqTail + 1;
    const cutoff = this.t - (this.look + 1);
    while (this.dqIdx[this.dqHead]! <= cutoff) {
      this.dqHead = this.dqHead + 1 === cap ? 0 : this.dqHead + 1;
    }
    this.t++;
    return this.dqVal[this.dqHead]!;
  }

  private advanceGain(peak: number): number {
    const need = peak > this.ceiling ? this.ceiling / peak : 1;
    const m = this.windowMin(need);
    this.avgSum += m - this.avgRing[this.avgPos]!;
    this.avgRing[this.avgPos] = m;
    this.avgPos = this.avgPos + 1 === this.avgRing.length ? 0 : this.avgPos + 1;
    const target = Math.min(1, this.avgSum / this.avgRing.length);
    const released = this.rel + (1 - this.rel) * this.relCoef;
    this.rel = released < target ? released : target;
    if (target >= 1 && this.rel > 0.9999999) this.rel = 1;
    return this.rel;
  }

  process(inputs: readonly Float32Array[], outputs: readonly Float32Array[]): void {
    const chans = inputs.length;
    const frames = inputs[0]?.length ?? 0;
    this.ensureChannels(chans);
    for (let n = 0; n < frames; n++) {
      const gain = this.advanceGain(this.detectPeak(chans, inputs, n));
      for (let c = 0; c < chans; c++) {
        const s = this.channels[c]!;
        outputs[c]![n] = s.delay[s.w]! * gain;
        s.delay[s.w] = inputs[c]![n]!;
        s.w = s.w + 1 === this.delayLen ? 0 : s.w + 1;
      }
    }
  }
}

export function createTruePeakDsp(
  sampleRate: number,
  options: Record<string, unknown>,
): AudioFxDspProcessor {
  return new TruePeakDsp(sampleRate, options);
}
