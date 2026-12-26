/**
 * Measurements of decoded audio over time: an energy envelope, onsets, the moments a sound lands, loudness and silence.
 * Pure functions of PCM samples, so they run the same in Node, Bun and the browser. Times are seconds into the signal.
 */

import type { AudioAnalysisProvider, AudioCapability } from "./audioAnalysisLadder";
import { finish, type Steps } from "./audioSteps";
import { fft } from "./fft";
import { voicedShare } from "./audioPitch";
import { rhythm } from "./audioRhythm";
import { sections, type SectionOptions } from "./audioSections";

/** Decoded audio: one Float32Array per channel, all the same length. */
export interface AudioSignal {
  sampleRate: number;
  channels: Float32Array[];
}

export type EnvelopeScale = "db" | "linear";

export interface EnvelopeOptions {
  hopMs?: number;
  /** RMS window; twice the hop when left out. */
  windowMs?: number;
  scale?: EnvelopeScale;
  /** Measure only this frequency band, in Hz. */
  band?: [number, number];
}

export interface Envelope {
  hopMs: number;
  scale: EnvelopeScale;
  /** One value per hop, the first centred on time 0. */
  values: number[];
}

export type OnsetMethod = "spectral-flux" | "energy";

export interface OnsetOptions {
  method?: OnsetMethod;
  band?: [number, number];
  /** Smallest normalized strength, 0–1, that counts as an onset. */
  threshold?: number;
  /** Onsets closer than this keep only the stronger. */
  minGapMs?: number;
  hopMs?: number;
}

export interface Onset {
  t: number;
  /** Relative to the strongest onset in the signal, 0–1. */
  strength: number;
}

export interface Onsets {
  method: OnsetMethod;
  events: Onset[];
}

export interface MomentOptions {
  /** The onset is where RMS first reaches this fraction of its peak. */
  onsetRatio?: number;
  /** The tail ends where RMS last stays above the peak plus this many dB. */
  tailDb?: number;
  hopMs?: number;
}

/** Where a sound lands. Null for a silent signal. */
export interface Moments {
  /** RMS first reaches `onsetRatio` of its peak. */
  onset: number;
  /** The largest rise in RMS between neighbouring hops. */
  steepest: number;
  /** The loudest hop. */
  peak: number;
  /** The last hop within `tailDb` of the peak. */
  tailEnd: number;
}

export interface Loudness {
  /** ITU-R BS.1770 gated integrated loudness; null when every block is below the absolute gate. */
  lufsIntegrated: number | null;
  /** The loudest 3 s window. */
  lufsShortTermMax: number | null;
  samplePeakDb: number;
  /** A 4× oversampled estimate of the true peak, in dBTP. */
  truePeakDb: number;
  clipping: { count: number; firstAt: number | null };
}

export interface SilenceOptions {
  thresholdDb?: number;
  minMs?: number;
  hopMs?: number;
}

export interface Span {
  start: number;
  end: number;
}

export type AudioKind = "sfx" | "music" | "voice" | "mixed";

export interface KindGuess {
  value: AudioKind;
  /** 0–1. Signal heuristics only: treat below 0.6 as a guess. */
  confidence: number;
  /** What the guess was made from. */
  features: KindFeatures;
}

export interface KindFeatures {
  duration: number;
  /** Strongest autocorrelation of the onset curve at beat-like lags (0.3–1.5 s), 0–1. */
  regularity: number;
  /** Share of envelope modulation at syllable rate (3–8 Hz), 0–1. */
  syllables: number;
  /** Share of 50 ms frames within 20 dB of the loud end (95th percentile), 0–1: high for beds and speech, low for hits. */
  sustain: number;
  voiced?: number;
}

const DB_FLOOR = -120;

export const signalDuration = (signal: AudioSignal): number =>
  (signal.channels[0]?.length ?? 0) / signal.sampleRate;

/** Per-sample energy. Channels are squared first, so a reversed channel stays audible. */
export function energyMix(signal: AudioSignal): Float32Array {
  return finish(energyMixSteps(signal));
}

const MIX_SAMPLES_PER_STEP = 65536;

export function* energyMixSteps(signal: AudioSignal): Steps<Float32Array> {
  const [first, ...rest] = signal.channels;
  if (!first) return new Float32Array(0);
  if (!rest.length) return first;
  const mixed = new Float32Array(first.length);
  for (let start = 0; start < mixed.length; start += MIX_SAMPLES_PER_STEP) {
    const end = Math.min(mixed.length, start + MIX_SAMPLES_PER_STEP);
    energyMixInto(signal.channels, start, end, mixed.subarray(start, end));
    yield;
  }
  return mixed;
}

function energyMixInto(
  channels: Float32Array[],
  from: number,
  to: number,
  into: Float32Array,
): void {
  const scale = 1 / channels.length;
  into.fill(0, 0, to - from);
  for (const channel of channels)
    for (let i = from; i < to; i++) into[i - from]! += channel[i]! * channel[i]!;
  for (let i = 0; i < to - from; i++) into[i] = Math.sqrt(into[i]! * scale);
}

const toDb = (amplitude: number) =>
  amplitude > 0 ? Math.max(DB_FLOOR, 20 * Math.log10(amplitude)) : DB_FLOOR;
const hopSamples = (sampleRate: number, hopMs: number) =>
  Math.max(1, Math.round((sampleRate * hopMs) / 1000));
const round = (t: number) => Math.round(t * 1e4) / 1e4;

function rmsFrames(signal: AudioSignal, hopMs: number, windowMs: number): number[] {
  const [first, ...rest] = signal.channels;
  if (!first) return [];
  const hop = hopSamples(signal.sampleRate, hopMs);
  const half = Math.max(1, Math.round((signal.sampleRate * windowMs) / 2000));
  const block = rest.length
    ? new Float32Array(Math.min(first.length, MIX_SAMPLES_PER_STEP + 2 * half))
    : first;
  let blockStart = 0;
  let blockEnd = rest.length ? 0 : first.length;
  const frames: number[] = [];
  for (let center = 0; center < first.length; center += hop) {
    const from = Math.max(0, center - half);
    const to = Math.min(first.length, center + half);
    if (to > blockEnd) {
      const kept = Math.max(0, blockEnd - from);
      block.copyWithin(0, from - blockStart, blockEnd - blockStart);
      blockStart = from;
      const end = Math.min(first.length, from + block.length);
      energyMixInto(signal.channels, from + kept, end, block.subarray(kept));
      blockEnd = end;
    }
    let sum = 0;
    for (let i = from - blockStart; i < to - blockStart; i++) sum += block[i]! * block[i]!;
    frames.push(to > from ? Math.sqrt(sum / (to - from)) : 0);
  }
  return frames;
}

export const windowSizeFor = (sampleRate: number, seconds: number): number =>
  2 ** Math.round(Math.log2(sampleRate * seconds));

/** Level in dB of one window, or -Infinity for silence. */
export function windowDb(samples: Float32Array, from: number, count: number): number {
  let sum = 0;
  let n = 0;
  for (let i = from; i < from + count; i++) {
    const s = samples[i];
    if (s === undefined) break;
    sum += s * s;
    n += 1;
  }
  if (n === 0) return Number.NEGATIVE_INFINITY;
  const rms = Math.sqrt(sum / n);
  return rms > 0 ? 20 * Math.log10(rms) : Number.NEGATIVE_INFINITY;
}

const fftSizeFor = (sampleRate: number) => windowSizeFor(sampleRate, 0.023);

/** The FFT bins inside `band`, as [first, end). */
function bandBins(sampleRate: number, size: number, band?: [number, number]): [number, number] {
  const binHz = sampleRate / size;
  const low = Math.max(1, Math.floor((band?.[0] ?? 0) / binHz));
  return [low, Math.max(low, Math.min(size / 2, Math.ceil((band?.[1] ?? sampleRate / 2) / binHz)))];
}

/** Load the Hann-windowed frame centred on `center` into `re`, zero outside the signal. */
function loadFrame(
  samples: Float32Array,
  center: number,
  window: Float64Array,
  re: Float64Array,
  im: Float64Array,
): void {
  const first = center - window.length / 2;
  for (let i = 0; i < window.length; i++) {
    const at = first + i;
    re[i] = at >= 0 && at < samples.length ? samples[at]! * window[i]! : 0;
    im[i] = 0;
  }
}

/** Mean magnitude spectrum per hop across channels (opposite polarity cannot cancel); buffer is reused. */
function forEachMeanSpectrum(
  signal: AudioSignal,
  hopMs: number,
  band: [number, number] | undefined,
  visit: (magnitudes: Float64Array, frameIndex: number) => void,
): void {
  const sampleCount = signal.channels[0]?.length ?? 0;
  if (sampleCount === 0) return;
  const size = fftSizeFor(signal.sampleRate);
  const hop = hopSamples(signal.sampleRate, hopMs);
  const window = Float64Array.from(
    { length: size },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size),
  );
  const [low, high] = bandBins(signal.sampleRate, size, band);
  const bins = high - low;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const mixed = new Float64Array(bins);
  const scale = signal.channels.length || 1;
  let frameIndex = 0;
  for (let center = 0; center < sampleCount; center += hop) {
    mixed.fill(0);
    for (const channel of signal.channels) {
      loadFrame(channel, center, window, re, im);
      fft(re, im);
      for (let k = low; k < high; k++) mixed[k - low]! += Math.hypot(re[k]!, im[k]!);
    }
    for (let b = 0; b < bins; b++) mixed[b]! /= scale;
    visit(mixed, frameIndex);
    frameIndex += 1;
  }
}

export function envelope(signal: AudioSignal, options: EnvelopeOptions = {}): Envelope {
  const { hopMs = 5, scale = "db", band } = options;
  const windowMs = options.windowMs ?? hopMs * 2;
  const size = fftSizeFor(signal.sampleRate);
  // Parseval over the band's bins; a Hann window keeps 0.375 of a frame's power.
  let amplitudes: number[];
  if (band) {
    amplitudes = [];
    forEachMeanSpectrum(signal, hopMs, band, (frame) => {
      let sum = 0;
      for (let k = 0; k < frame.length; k++) {
        const magnitude = frame[k]!;
        sum += magnitude * magnitude;
      }
      amplitudes.push(Math.sqrt((2 * sum) / (size * size * 0.375)));
    });
  } else {
    amplitudes = rmsFrames(signal, hopMs, windowMs);
  }
  return { hopMs, scale, values: amplitudes.map((a) => (scale === "db" ? toDb(a) : a)) };
}

/** Positive change between neighbouring frames: spectral flux of log magnitudes, or the rise in RMS. */
function noveltyCurve(
  signal: AudioSignal,
  method: OnsetMethod,
  hopMs: number,
  band?: [number, number],
): number[] {
  if (method === "energy") {
    const rms = rmsFrames(signal, hopMs, hopMs * 2);
    return rms.map((value, i) => Math.max(0, value - (rms[i - 1] ?? 0)));
  }
  const sampleCount = signal.channels[0]?.length ?? 0;
  // A frame cut off by the end of the signal splatters across the spectrum; that is the edge, not a hit.
  const lastWhole = Math.floor(
    (sampleCount - fftSizeFor(signal.sampleRate) / 2) / hopSamples(signal.sampleRate, hopMs),
  );
  const curve: number[] = [];
  let previous: Float64Array | null = null;
  forEachMeanSpectrum(signal, hopMs, band, (frame, i) => {
    if (!previous) {
      previous = new Float64Array(frame.length);
      for (let k = 0; k < frame.length; k++) previous[k] = Math.log1p(100 * frame[k]!);
      curve.push(0);
      return;
    }
    if (i > lastWhole) {
      curve.push(0);
      return;
    }
    let flux = 0;
    for (let k = 0; k < frame.length; k++) {
      const current = Math.log1p(100 * frame[k]!);
      flux += Math.max(0, current - previous[k]!);
      previous[k] = current;
    }
    curve.push(flux);
  });
  return curve;
}

/** Peaks of the novelty curve that stand out from their neighbourhood. */
/** A local maximum within `gap` frames that clears the mean of its ±`context` neighbourhood by 5% of the top. */
function isOnsetPeak(
  curve: number[],
  i: number,
  gap: number,
  context: number,
  top: number,
): boolean {
  const value = curve[i]!;
  let sum = 0;
  let count = 0;
  for (let j = Math.max(0, i - context); j <= Math.min(curve.length - 1, i + context); j++) {
    if (Math.abs(j - i) <= gap && curve[j]! > value) return false;
    sum += curve[j]!;
    count++;
  }
  return value >= sum / count + 0.05 * top;
}

function maxInArray(values: readonly number[], initial: number): number {
  let max = initial;
  for (let i = 0; i < values.length; i++) {
    max = Math.max(max, values[i]!);
  }
  return max;
}

export function onsets(signal: AudioSignal, options: OnsetOptions = {}): Onsets {
  const { method = "spectral-flux", band, threshold = 0.1, minGapMs = 30, hopMs = 5 } = options;
  const curve = noveltyCurve(signal, method, hopMs, band);
  const top = maxInArray(curve, 0);
  if (top <= 0) return { method, events: [] };
  const gap = Math.max(1, Math.round(minGapMs / hopMs));
  const context = Math.max(gap, Math.round(100 / hopMs));
  const hopSeconds = hopSamples(signal.sampleRate, hopMs) / signal.sampleRate;
  const events: Onset[] = [];
  for (let i = 0; i < curve.length; i++) {
    const strength = curve[i]! / top;
    if (strength < threshold || !isOnsetPeak(curve, i, gap, context, top)) continue;
    const onset = { t: round(i * hopSeconds), strength: round(strength) };
    const last = events[events.length - 1];
    if (!last || onset.t - last.t >= minGapMs / 1000) events.push(onset);
    else if (onset.strength > last.strength) events[events.length - 1] = onset;
  }
  return { method, events };
}

export function moments(signal: AudioSignal, options: MomentOptions = {}): Moments | null {
  const { onsetRatio = 0.2, tailDb = -40, hopMs = 1 } = options;
  const rms = rmsFrames(signal, hopMs, Math.max(4, hopMs * 4));
  const hopSeconds = hopSamples(signal.sampleRate, hopMs) / signal.sampleRate;
  let peakIndex = 0;
  for (let i = 1; i < rms.length; i++) if (rms[i]! > rms[peakIndex]!) peakIndex = i;
  const peak = rms[peakIndex] ?? 0;
  if (peak <= 0) return null;
  let onsetIndex = rms.findIndex((value) => value >= peak * onsetRatio);
  if (onsetIndex < 0) onsetIndex = peakIndex;
  let steepestIndex = onsetIndex;
  let steepestRise = -Infinity;
  for (let i = 1; i <= peakIndex; i++) {
    const rise = rms[i]! - rms[i - 1]!;
    if (rise > steepestRise) [steepestRise, steepestIndex] = [rise, i];
  }
  const floor = peak * 10 ** (tailDb / 20);
  let tailIndex = peakIndex;
  for (let i = rms.length - 1; i > peakIndex; i--)
    if (rms[i]! >= floor) {
      tailIndex = i;
      break;
    }
  return {
    onset: round(onsetIndex * hopSeconds),
    steepest: round(steepestIndex * hopSeconds),
    peak: round(peakIndex * hopSeconds),
    tailEnd: round(tailIndex * hopSeconds),
  };
}

type Biquad = [number, number, number, number, number];

/** BS.1770 K-weighting at any sample rate: a high-shelf pre-filter, then the RLB high-pass. */
function kWeighting(sampleRate: number): [Biquad, Biquad] {
  let k = Math.tan((Math.PI * 1681.974450955533) / sampleRate);
  const q = 0.7071752369554196;
  const vh = 10 ** (3.999843853973347 / 20);
  const vb = vh ** 0.4996667741545416;
  let a0 = 1 + k / q + k * k;
  const shelf: Biquad = [
    (vh + (vb * k) / q + k * k) / a0,
    (2 * (k * k - vh)) / a0,
    (vh - (vb * k) / q + k * k) / a0,
    (2 * (k * k - 1)) / a0,
    (1 - k / q + k * k) / a0,
  ];
  k = Math.tan((Math.PI * 38.13547087602444) / sampleRate);
  const q2 = 0.5003270373238773;
  a0 = 1 + k / q2 + k * k;
  const highPass: Biquad = [1, -2, 1, (2 * (k * k - 1)) / a0, (1 - k / q2 + k * k) / a0];
  return [shelf, highPass];
}

const blockLoudness = (meanSquare: number) =>
  meanSquare > 0 ? -0.691 + 10 * Math.log10(meanSquare) : -Infinity;

/** The running sum of squares of K-weighted `samples` at each of the ascending `positions`, in one pass. */
function kWeightedSumsAt(
  samples: Float32Array,
  [[b0, b1, b2, a1, a2], [d0, d1, d2, c1, c2]]: [Biquad, Biquad],
  positions: number[],
): Map<number, number> {
  const sums = new Map<number, number>();
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  let z1 = 0;
  let z2 = 0;
  let sum = 0;
  let i = 0;
  for (const position of positions) {
    for (; i < position; i++) {
      const x = samples[i]!;
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      const z = d0 * y + d1 * y1 + d2 * y2 - c1 * z1 - c2 * z2;
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
      z2 = z1;
      z1 = z;
      sum += z * z;
    }
    sums.set(position, sum);
  }
  return sums;
}

/** Summed K-weighted channel power of each 400 ms momentary and 3 s short-term block, stepped by 100 ms. */
function blockPowers(signal: AudioSignal): { momentary: number[]; shortTerm: number[] } {
  const length = signal.channels[0]?.length ?? 0;
  if (!length) return { momentary: [], shortTerm: [] };
  const momentary = Math.min(length, Math.round(0.4 * signal.sampleRate));
  const shortTerm = Math.min(length, Math.round(3 * signal.sampleRate));
  const step = Math.round(0.1 * signal.sampleRate);
  const startsOf = (block: number) =>
    Array.from({ length: Math.floor((length - block) / step) + 1 }, (_, k) => k * step);
  const positions = [momentary, shortTerm]
    .flatMap((block) => startsOf(block).flatMap((start) => [start, start + block]))
    .sort((a, b) => a - b);
  const filters = kWeighting(signal.sampleRate);
  const sums = signal.channels.map((channel) => kWeightedSumsAt(channel, filters, positions));
  const played = sums.length === 1 ? [sums[0]!, sums[0]!] : sums;
  const powers = (block: number) =>
    startsOf(block).map((start) =>
      played.reduce((power, sum) => power + (sum.get(start + block)! - sum.get(start)!) / block, 0),
    );
  return { momentary: powers(momentary), shortTerm: powers(shortTerm) };
}

const TRUE_PEAK_OVERSAMPLE = 4;
const TRUE_PEAK_TAPS = 12;

const TRUE_PEAK_KERNELS = Array.from({ length: TRUE_PEAK_OVERSAMPLE - 1 }, (_, phase) => {
  const offset = (phase + 1) / TRUE_PEAK_OVERSAMPLE;
  return Float64Array.from({ length: 2 * TRUE_PEAK_TAPS }, (_, tap) => {
    const x = tap - TRUE_PEAK_TAPS + 1 - offset;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    return sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / TRUE_PEAK_TAPS));
  });
});

/**
 * The 4× oversampled peak, interpolated only between samples at least half the sample peak: overshooting both
 * neighbours by 6 dB takes energy near Nyquist that real program material does not carry.
 */
function truePeak(channel: Float32Array, samplePeak: number): number {
  const floor = samplePeak / 2;
  const taps = 2 * TRUE_PEAK_TAPS;
  let peak = samplePeak;
  for (let n = 0; n + taps <= channel.length; n++) {
    if (
      Math.abs(channel[n + TRUE_PEAK_TAPS - 1]!) < floor &&
      Math.abs(channel[n + TRUE_PEAK_TAPS]!) < floor
    )
      continue;
    for (const kernel of TRUE_PEAK_KERNELS) {
      let y = 0;
      for (let tap = 0; tap < taps; tap++) y += channel[n + tap]! * kernel[tap]!;
      if (y > peak) peak = y;
      else if (-y > peak) peak = -y;
    }
  }
  return peak;
}

export function loudness(signal: AudioSignal): Loudness {
  const { momentary, shortTerm: shortTermPowers } = blockPowers(signal);
  const audible = momentary.filter((power) => blockLoudness(power) > -70);
  let lufsIntegrated: number | null = null;
  if (audible.length) {
    const relative = blockLoudness(audible.reduce((a, b) => a + b, 0) / audible.length) - 10;
    const gated = audible.filter((power) => blockLoudness(power) > relative);
    if (gated.length)
      lufsIntegrated =
        Math.round(blockLoudness(gated.reduce((a, b) => a + b, 0) / gated.length) * 10) / 10;
  }
  const shortTerm = shortTermPowers.map(blockLoudness).filter(Number.isFinite);
  let samplePeak = 0;
  let maxTruePeak = 0;
  let count = 0;
  let firstAt: number | null = null;
  for (const channel of signal.channels) {
    let channelPeak = 0;
    for (let i = 0; i < channel.length; i++) {
      const magnitude = Math.abs(channel[i]!);
      channelPeak = Math.max(channelPeak, magnitude);
      if (magnitude >= 0.999) {
        count++;
        const t = i / signal.sampleRate;
        if (firstAt === null || t < firstAt) firstAt = round(t);
      }
    }
    samplePeak = Math.max(samplePeak, channelPeak);
    maxTruePeak = Math.max(maxTruePeak, truePeak(channel, channelPeak));
  }
  return {
    lufsIntegrated,
    lufsShortTermMax: shortTerm.length
      ? Math.round(maxInArray(shortTerm, Number.NEGATIVE_INFINITY) * 10) / 10
      : null,
    samplePeakDb: Math.round(toDb(samplePeak) * 10) / 10,
    truePeakDb: Math.round(toDb(maxTruePeak) * 10) / 10,
    clipping: { count, firstAt },
  };
}

export function silence(signal: AudioSignal, options: SilenceOptions = {}): Span[] {
  const { thresholdDb = -50, minMs = 200, hopMs = 5 } = options;
  const db = rmsFrames(signal, hopMs, hopMs * 2).map(toDb);
  const hopSeconds = hopSamples(signal.sampleRate, hopMs) / signal.sampleRate;
  const spans: Span[] = [];
  let from: number | null = null;
  for (let i = 0; i <= db.length; i++) {
    const quiet = i < db.length && db[i]! < thresholdDb;
    if (quiet && from === null) from = i;
    if (!quiet && from !== null) {
      if ((i - from) * hopSeconds * 1000 >= minMs)
        spans.push({
          start: round(from * hopSeconds),
          end: round(Math.min(i * hopSeconds, signalDuration(signal))),
        });
      from = null;
    }
  }
  return spans;
}

/** How regular the onsets are: the strongest normalized autocorrelation of the novelty curve at beat-like lags. */
function periodicity(curve: number[], hopMs: number): number {
  const mean = curve.reduce((a, b) => a + b, 0) / (curve.length || 1);
  const centred = curve.map((v) => v - mean);
  const energy = centred.reduce((a, v) => a + v * v, 0);
  if (!energy) return 0;
  let best = 0;
  for (
    let lag = Math.round(300 / hopMs);
    lag <= Math.round(1500 / hopMs) && lag < centred.length;
    lag++
  ) {
    let sum = 0;
    for (let i = lag; i < centred.length; i++) sum += centred[i]! * centred[i - lag]!;
    best = Math.max(best, sum / energy);
  }
  return best;
}

const HELD_ENVELOPE_MAX_SPREAD_TO_MEAN = 0.1;

/** How much of the envelope's modulation sits at syllable rate (3–8 Hz); 0 for an envelope that barely moves, like a held tone. */
function syllableModulation(signal: AudioSignal): number {
  const hopMs = 10;
  const rms = rmsFrames(signal, hopMs, 25);
  const size = 2 ** Math.floor(Math.log2(Math.min(rms.length, 1024)));
  if (size < 64) return 0;
  const re = Float64Array.from(rms.slice(0, size));
  const mean = re.reduce((a, b) => a + b, 0) / size;
  for (let i = 0; i < size; i++) re[i] = re[i]! - mean;
  const spread = Math.sqrt(re.reduce((a, v) => a + v * v, 0) / size);
  if (!(mean > 0) || spread / mean < HELD_ENVELOPE_MAX_SPREAD_TO_MEAN) return 0;
  const im = new Float64Array(size);
  fft(re, im);
  const rate = 1000 / hopMs;
  let inBand = 0;
  let total = 0;
  for (let k = 1; k < size / 2; k++) {
    const power = re[k]! * re[k]! + im[k]! * im[k]!;
    const hz = (k * rate) / size;
    total += power;
    if (hz >= 3 && hz <= 8) inBand += power;
  }
  return total ? inBand / total : 0;
}

function sustainShare(signal: AudioSignal): number {
  const levels = rmsFrames(signal, 50, 100).map(toDb);
  if (!levels.length) return 0;
  const loud = [...levels].sort((a, b) => a - b)[Math.floor((levels.length - 1) * 0.95)]!;
  return levels.filter((level) => level > loud - 20).length / levels.length;
}

export function kindFeatures(signal: AudioSignal): KindFeatures {
  return {
    duration: round(signalDuration(signal)),
    regularity: round(periodicity(noveltyCurve(signal, "spectral-flux", 10), 10)),
    syllables: round(syllableModulation(signal)),
    sustain: round(sustainShare(signal)),
  };
}

const VOICED_SPEECH = 0.15;
const VOICED_STEADY_SPEECH = 0.25;

/**
 * A first guess at what the audio is. Length decides most of it: beds run long, effects short. Long audio is voice
 * when its envelope moves at syllable rate without a beat; short audio also holds its level. Both need a voice pitch.
 */
export function classify(signal: AudioSignal): KindGuess {
  const features = kindFeatures(signal);
  const { duration, regularity, syllables, sustain } = features;
  const speechLike = syllables >= 0.35 && regularity < 0.35;
  const voiced = () => (features.voiced ??= round(voicedShare(signal.channels, signal.sampleRate)));
  const pitched = () => voiced() >= VOICED_SPEECH;
  if (duration >= 8) {
    if (sustain < 0.4) return { value: "sfx", confidence: 0.6, features };
    if (speechLike && pitched())
      return { value: "voice", confidence: round(Math.min(0.9, 0.4 + syllables)), features };
    if (regularity < 0.2 && syllables >= 0.17 && voiced() >= VOICED_STEADY_SPEECH)
      return { value: "voice", confidence: 0.6, features };
    return { value: "music", confidence: round(Math.min(0.9, 0.5 + regularity)), features };
  }
  if (duration >= 1.5 && syllables >= 0.17 && regularity < 0.3 && sustain >= 0.7 && pitched())
    return { value: "voice", confidence: speechLike ? 0.8 : 0.6, features };
  return { value: "sfx", confidence: duration <= 2 ? 0.85 : 0.65, features };
}

export * from "./audioAnalysisLadder";
export * from "./audioPitch";
export * from "./audioRhythm";
export * from "./audioSections";
export * from "./audioSnap";

const SIGNAL_MEASURES: Partial<
  Record<AudioCapability, (input: AudioSignal, options: Record<string, unknown>) => unknown>
> = {
  beats: (input) => rhythm(input).beats,
  downbeats: (input) => rhythm(input).downbeats,
  sections: (input, options) => sections(input, options as SectionOptions),
  envelope: (input, options) => envelope(input, options as EnvelopeOptions),
  onsets: (input, options) => onsets(input, options as OnsetOptions),
  moments: (input, options) => moments(input, options as MomentOptions),
  loudness: (input) => loudness(input),
  silence: (input, options) => silence(input, options as SilenceOptions),
  kind: (input) => classify(input),
};

/** Signal processing as a ladder provider: always available, the measured ground every other provider snaps to. */
export const signalProvider: AudioAnalysisProvider<AudioSignal> = {
  id: "signal",
  local: true,
  signal: true,
  capabilities: [
    "envelope",
    "onsets",
    "moments",
    "loudness",
    "silence",
    "kind",
    "beats",
    "downbeats",
    "sections",
  ],
  async analyze(capability, input, options) {
    const measure = SIGNAL_MEASURES[capability];
    if (!measure) throw new Error(`signal processing does not measure ${capability}`);
    return measure(input, options);
  },
};
