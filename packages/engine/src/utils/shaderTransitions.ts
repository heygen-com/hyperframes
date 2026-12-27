/**
 * Shader Transition Math Utilities
 *
 * Sampling helpers and math primitives for rgb48le shader transitions.
 * Functions are ported from GLSL to operate on 16-bit little-endian pixel
 * buffers (6 bytes per pixel: R, G, B each stored as UInt16LE).
 */

// ── PQ linearization ─────────────────────────────────────────────────────────
// Shader transitions were ported from sRGB GLSL where pixel values distribute
// linearly across the visible range. In PQ space, dark content clusters near
// zero, causing UV-warping shaders to produce black artifacts. Converting to
// linear light before the shader and back to PQ after gives correct results.

const PQ_M1 = 0.1593017578125;
const PQ_M2 = 78.84375;
const PQ_C1 = 0.8359375;
const PQ_C2 = 18.8515625;
const PQ_C3 = 18.6875;

/** PQ EOTF: decode PQ signal (0-1) → linear light (0-1, normalized to 10000 nits). */
export function pqEotf(signal: number): number {
  const sp = Math.pow(Math.max(0, signal), 1 / PQ_M2);
  const num = Math.max(sp - PQ_C1, 0);
  const den = PQ_C2 - PQ_C3 * sp;
  return den > 0 ? Math.pow(num / den, 1 / PQ_M1) : 0;
}

/** PQ OETF: encode linear light (0-1) → PQ signal (0-1). */
export function pqOetf(linear: number): number {
  const lp = Math.pow(Math.max(0, linear), PQ_M1);
  return Math.pow((PQ_C1 + PQ_C2 * lp) / (1 + PQ_C3 * lp), PQ_M2);
}

/** HLG OETF inverse: decode HLG signal (0-1) → linear scene light (0-1). */
export function hlgEotf(signal: number): number {
  const a = 0.17883277;
  const b = 1 - 4 * a;
  const c = 0.5 - a * Math.log(4 * a);
  if (signal <= 0.5) {
    return (signal * signal) / 3;
  }
  return (Math.exp((signal - c) / a) + b) / 12;
}

/** HLG OETF: encode linear scene light (0-1) → HLG signal (0-1). */
export function hlgOetf(linear: number): number {
  const a = 0.17883277;
  const b = 1 - 4 * a;
  const c = 0.5 - a * Math.log(4 * a);
  if (linear <= 1 / 12) {
    return Math.sqrt(3 * linear);
  }
  return a * Math.log(12 * linear - b) + c;
}

// ── Precomputed LUTs for fast HDR↔linear conversion ─────────────────────────
// 65536-entry lookup tables eliminate per-pixel Math.pow calls. Built once on
// first use, then reused for all subsequent conversions. At 4K (8.3M pixels ×
// 3 channels × 3 buffers), this turns ~75M Math.pow calls per transition frame
// into 75M array lookups — ~100× faster.

function buildLut(fn: (v: number) => number): Uint16Array {
  const lut = new Uint16Array(65536);
  for (let i = 0; i < 65536; i++) {
    lut[i] = Math.round(fn(i / 65535) * 65535);
  }
  return lut;
}

let pqToLinearLut: Uint16Array | null = null;
let linearToPqLut: Uint16Array | null = null;
let hlgToLinearLut: Uint16Array | null = null;
let linearToHlgLut: Uint16Array | null = null;

function getPqToLinearLut(): Uint16Array {
  if (!pqToLinearLut) pqToLinearLut = buildLut(pqEotf);
  return pqToLinearLut;
}
function getLinearToPqLut(): Uint16Array {
  if (!linearToPqLut) linearToPqLut = buildLut(pqOetf);
  return linearToPqLut;
}
function getHlgToLinearLut(): Uint16Array {
  if (!hlgToLinearLut) hlgToLinearLut = buildLut(hlgEotf);
  return hlgToLinearLut;
}
function getLinearToHlgLut(): Uint16Array {
  if (!linearToHlgLut) linearToHlgLut = buildLut(hlgOetf);
  return linearToHlgLut;
}

function applyRgb48Lut(buf: Buffer, lut: Uint16Array): void {
  const len = buf.byteLength >>> 1;
  if (HOST_IS_LE && (buf.byteOffset & 1) === 0 && (buf.byteLength & 1) === 0) {
    const u16 = new Uint16Array(buf.buffer, buf.byteOffset, len);
    for (let i = 0; i < len; i++) {
      u16[i] = lut[u16[i]!]!;
    }
    return;
  }
  for (let i = 0; i < len; i++) {
    const off = i * 2;
    buf.writeUInt16LE(lut[buf.readUInt16LE(off)] ?? 0, off);
  }
}

/**
 * Convert an rgb48le buffer from HDR signal space to linear light, in-place.
 * Uses precomputed 65536-entry LUT for O(1) per-sample conversion.
 * @param transfer "pq" or "hlg"
 */
export function hdrToLinear(buf: Buffer, transfer: "pq" | "hlg"): void {
  applyRgb48Lut(buf, transfer === "pq" ? getPqToLinearLut() : getHlgToLinearLut());
}

/**
 * Convert an rgb48le buffer from linear light back to HDR signal space, in-place.
 * Uses precomputed 65536-entry LUT for O(1) per-sample conversion.
 * @param transfer "pq" or "hlg"
 */
export function linearToHdr(buf: Buffer, transfer: "pq" | "hlg"): void {
  applyRgb48Lut(buf, transfer === "pq" ? getLinearToPqLut() : getLinearToHlgLut());
}

// ── Cross-transfer conversion (HLG↔PQ) ──────────────────────────────────────
// HLG is scene-referred, PQ is display-referred. Converting between them
// requires the OOTF (Optical-Optical Transfer Function) which maps scene
// light to display light. Per BT.2100, the HLG OOTF for a reference
// display at Lw nits is: Y_display = Lw * Y_scene^gamma, where
// gamma = 1.2 * 1.111^(log2(Lw/1000)). At 1000 nits: gamma = 1.2.
//
// The per-channel approximation (applying gamma per-channel rather than
// on luminance Y) introduces slight color shifts but avoids a full
// colorimetric conversion with BT.2020 luma coefficients.

const HLG_OOTF_LW = 1000; // reference display peak luminance (nits)
const HLG_OOTF_GAMMA = 1.2 * Math.pow(1.111, Math.log2(HLG_OOTF_LW / 1000));

/** HLG scene light → PQ display light (per-channel, normalized to 10000 nits) */
function hlgSceneToPqDisplay(sceneLinear: number): number {
  const displayNits = HLG_OOTF_LW * Math.pow(Math.max(0, sceneLinear), HLG_OOTF_GAMMA);
  return displayNits / 10000; // PQ is normalized to 10000 nits
}

/** PQ display light → HLG scene light (inverse OOTF) */
function pqDisplayToHlgScene(displayNormalized: number): number {
  const displayNits = displayNormalized * 10000;
  return Math.pow(Math.max(0, displayNits / HLG_OOTF_LW), 1 / HLG_OOTF_GAMMA);
}

let hlgToPqLut: Uint16Array | null = null;
let pqToHlgLut: Uint16Array | null = null;

function getHlgToPqLut(): Uint16Array {
  // HLG signal → scene linear (EOTF) → display linear (OOTF) → PQ signal (OETF)
  if (!hlgToPqLut) hlgToPqLut = buildLut((v) => pqOetf(hlgSceneToPqDisplay(hlgEotf(v))));
  return hlgToPqLut;
}
function getPqToHlgLut(): Uint16Array {
  // PQ signal → display linear (EOTF) → scene linear (inverse OOTF) → HLG signal (OETF)
  if (!pqToHlgLut) pqToHlgLut = buildLut((v) => hlgOetf(pqDisplayToHlgScene(pqEotf(v))));
  return pqToHlgLut;
}

/**
 * Convert an rgb48le buffer between HDR transfer functions, in-place.
 * Uses a composite 65536-entry LUT (source EOTF → linear → target OETF)
 * for O(1) per-sample conversion. No-op if from === to.
 */
export function convertTransfer(buf: Buffer, from: "pq" | "hlg", to: "pq" | "hlg"): void {
  if (from === to) return;
  applyRgb48Lut(buf, from === "hlg" ? getHlgToPqLut() : getPqToHlgLut());
}

// ── Buffer sampling ───────────────────────────────────────────────────────────

const HOST_IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

interface RowSampleCtx {
  r0: number;
  r1: number;
  fy: number;
  ify: number;
}

function toRgb48U16(buf: Buffer, count: number): Uint16Array {
  if (HOST_IS_LE && (buf.byteOffset & 1) === 0 && buf.byteLength >= count * 2) {
    return new Uint16Array(buf.buffer, buf.byteOffset, count);
  }
  const copy = new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    copy[i] = buf.readUInt16LE(i * 2);
  }
  return copy;
}

function runRgb48Transition(
  from: Buffer,
  to: Buffer,
  out: Buffer,
  w: number,
  h: number,
  fn: (fromU16: Uint16Array, toU16: Uint16Array, outU16: Uint16Array) => void,
): void {
  const count = w * h * 3;
  const fromU16 = toRgb48U16(from, count);
  const toU16 = toRgb48U16(to, count);
  const directOut = HOST_IS_LE && (out.byteOffset & 1) === 0 && out.byteLength >= count * 2;
  const outU16 = directOut
    ? new Uint16Array(out.buffer, out.byteOffset, count)
    : new Uint16Array(count);
  fn(fromU16, toU16, outU16);
  if (!directOut) {
    for (let i = 0; i < count; i++) {
      out.writeUInt16LE(outU16[i]!, i * 2);
    }
  }
}

function setRowSampleCtx(ctx: RowSampleCtx, uy: number, w: number, h: number): void {
  const sy = Math.max(0, Math.min(1, uy)) * (h - 1);
  const y0 = sy | 0;
  const y1 = Math.min(y0 + 1, h - 1);
  const fy = sy - y0;
  ctx.r0 = y0 * w;
  ctx.r1 = y1 * w;
  ctx.fy = fy;
  ctx.ify = 1 - fy;
}

function sampleU16Rgb(
  src: Uint16Array,
  u: number,
  v: number,
  w: number,
  h: number,
  dst: Int32Array,
): void {
  const sx = Math.max(0, Math.min(1, u)) * (w - 1);
  const sy = Math.max(0, Math.min(1, v)) * (h - 1);
  const x0 = sx | 0;
  const y0 = sy | 0;
  const x1 = Math.min(x0 + 1, w - 1);
  const y1 = Math.min(y0 + 1, h - 1);
  const fx = sx - x0;
  const fy = sy - y0;
  const ifx = 1 - fx;
  const ify = 1 - fy;
  const w00 = ifx * ify;
  const w10 = fx * ify;
  const w01 = ifx * fy;
  const w11 = fx * fy;
  const r0 = y0 * w;
  const r1 = y1 * w;
  const off00 = (r0 + x0) * 3;
  const off10 = (r0 + x1) * 3;
  const off01 = (r1 + x0) * 3;
  const off11 = (r1 + x1) * 3;
  dst[0] = Math.round(
    src[off00]! * w00 + src[off10]! * w10 + src[off01]! * w01 + src[off11]! * w11,
  );
  dst[1] = Math.round(
    src[off00 + 1]! * w00 + src[off10 + 1]! * w10 + src[off01 + 1]! * w01 + src[off11 + 1]! * w11,
  );
  dst[2] = Math.round(
    src[off00 + 2]! * w00 + src[off10 + 2]! * w10 + src[off01 + 2]! * w01 + src[off11 + 2]! * w11,
  );
}

function sampleU16Channel(
  src: Uint16Array,
  u: number,
  v: number,
  w: number,
  h: number,
  ch: number,
): number {
  const sx = Math.max(0, Math.min(1, u)) * (w - 1);
  const sy = Math.max(0, Math.min(1, v)) * (h - 1);
  const x0 = sx | 0;
  const y0 = sy | 0;
  const x1 = Math.min(x0 + 1, w - 1);
  const y1 = Math.min(y0 + 1, h - 1);
  const fx = sx - x0;
  const fy = sy - y0;
  const ifx = 1 - fx;
  const ify = 1 - fy;
  const r0 = y0 * w;
  const r1 = y1 * w;
  return Math.round(
    src[(r0 + x0) * 3 + ch]! * (ifx * ify) +
      src[(r0 + x1) * 3 + ch]! * (fx * ify) +
      src[(r1 + x0) * 3 + ch]! * (ifx * fy) +
      src[(r1 + x1) * 3 + ch]! * (fx * fy),
  );
}

function sampleU16RgbRow(
  src: Uint16Array,
  u: number,
  w: number,
  row: RowSampleCtx,
  dst: Int32Array,
): void {
  const sx = Math.max(0, Math.min(1, u)) * (w - 1);
  const x0 = sx | 0;
  const x1 = Math.min(x0 + 1, w - 1);
  const fx = sx - x0;
  const ifx = 1 - fx;
  const w00 = ifx * row.ify;
  const w10 = fx * row.ify;
  const w01 = ifx * row.fy;
  const w11 = fx * row.fy;
  const off00 = (row.r0 + x0) * 3;
  const off10 = (row.r0 + x1) * 3;
  const off01 = (row.r1 + x0) * 3;
  const off11 = (row.r1 + x1) * 3;
  dst[0] = Math.round(
    src[off00]! * w00 + src[off10]! * w10 + src[off01]! * w01 + src[off11]! * w11,
  );
  dst[1] = Math.round(
    src[off00 + 1]! * w00 + src[off10 + 1]! * w10 + src[off01 + 1]! * w01 + src[off11 + 1]! * w11,
  );
  dst[2] = Math.round(
    src[off00 + 2]! * w00 + src[off10 + 2]! * w10 + src[off01 + 2]! * w01 + src[off11 + 2]! * w11,
  );
}

function sampleU16ChRow(
  src: Uint16Array,
  u: number,
  w: number,
  row: RowSampleCtx,
  ch: number,
): number {
  const sx = Math.max(0, Math.min(1, u)) * (w - 1);
  const x0 = sx | 0;
  const x1 = Math.min(x0 + 1, w - 1);
  const fx = sx - x0;
  const ifx = 1 - fx;
  return Math.round(
    src[(row.r0 + x0) * 3 + ch]! * (ifx * row.ify) +
      src[(row.r0 + x1) * 3 + ch]! * (fx * row.ify) +
      src[(row.r1 + x0) * 3 + ch]! * (ifx * row.fy) +
      src[(row.r1 + x1) * 3 + ch]! * (fx * row.fy),
  );
}

/**
 * Sample an rgb48le buffer at floating-point UV coordinates (0–1 range, clamped).
 * Uses bilinear interpolation between the 4 nearest pixels, equivalent to
 * GLSL `texture2D` with clamp-to-edge wrapping.
 *
 * @param buf  rgb48le buffer — w * h * 6 bytes
 * @param u    Horizontal coordinate in [0, 1]
 * @param v    Vertical coordinate in [0, 1]
 * @param w    Image width in pixels
 * @param h    Image height in pixels
 * @returns    [r, g, b] as 16-bit values (0–65535)
 */
export function sampleRgb48le(
  buf: Buffer,
  u: number,
  v: number,
  w: number,
  h: number,
): [number, number, number] {
  const uc = Math.max(0, Math.min(1, u));
  const vc = Math.max(0, Math.min(1, v));

  const sx = uc * (w - 1);
  const sy = vc * (h - 1);

  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const x1 = Math.min(x0 + 1, w - 1);
  const y1 = Math.min(y0 + 1, h - 1);

  const fx = sx - x0;
  const fy = sy - y0;

  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;

  const off00 = (y0 * w + x0) * 6;
  const off10 = (y0 * w + x1) * 6;
  const off01 = (y1 * w + x0) * 6;
  const off11 = (y1 * w + x1) * 6;

  const r = Math.round(
    buf.readUInt16LE(off00) * w00 +
      buf.readUInt16LE(off10) * w10 +
      buf.readUInt16LE(off01) * w01 +
      buf.readUInt16LE(off11) * w11,
  );
  const g = Math.round(
    buf.readUInt16LE(off00 + 2) * w00 +
      buf.readUInt16LE(off10 + 2) * w10 +
      buf.readUInt16LE(off01 + 2) * w01 +
      buf.readUInt16LE(off11 + 2) * w11,
  );
  const b = Math.round(
    buf.readUInt16LE(off00 + 4) * w00 +
      buf.readUInt16LE(off10 + 4) * w10 +
      buf.readUInt16LE(off01 + 4) * w01 +
      buf.readUInt16LE(off11 + 4) * w11,
  );

  return [r, g, b];
}

// ── 16-bit math primitives ────────────────────────────────────────────────────

/**
 * Linear interpolate two 16-bit values. Equivalent to GLSL `mix(a, b, t)`.
 */
export function mix16(a: number, b: number, t: number): number {
  return Math.round(a * (1 - t) + b * t);
}

/**
 * Clamp a value to the 16-bit unsigned range [0, 65535].
 */
export function clamp16(v: number): number {
  return Math.max(0, Math.min(65535, v));
}

// ── GLSL math ports ───────────────────────────────────────────────────────────

/**
 * Hermite interpolation from GLSL `smoothstep(edge0, edge1, x)`.
 * Returns 0 for x ≤ edge0, 1 for x ≥ edge1, and a smooth S-curve between.
 */
export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Deterministic pseudo-random value in [0, 1).
 * Port of the GLSL idiom: `fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453)`.
 */
export function hash(x: number, y: number): number {
  return (((Math.sin(x * 127.1 + y * 311.7) * 43758.5453) % 1) + 1) % 1;
}

// Direct-mapped 128x128 tile cache for integer grid corners of vnoise.
// Keys pack (ix + 32768, iy + 32768) into a non-zero int32 so zero-init is empty.
const HASH_TILE_BITS = 7;
const HASH_TILE_MASK = (1 << HASH_TILE_BITS) - 1;
const hashCacheKeys = new Int32Array(1 << (HASH_TILE_BITS * 2));
const hashCacheVals = new Float64Array(1 << (HASH_TILE_BITS * 2));

function hashInt(ix: number, iy: number): number {
  if (ix >= -32767 && ix <= 32767 && iy >= -32767 && iy <= 32767) {
    const slot = ((iy & HASH_TILE_MASK) << HASH_TILE_BITS) | (ix & HASH_TILE_MASK);
    const key = ((ix + 32768) << 16) | (iy + 32768);
    if (hashCacheKeys[slot] === key) {
      return hashCacheVals[slot]!;
    }
    const v = hash(ix, iy);
    hashCacheKeys[slot] = key;
    hashCacheVals[slot] = v;
    return v;
  }
  return hash(ix, iy);
}

/**
 * Value noise with C2-continuous quintic interpolation.
 * Samples `hash()` at the 4 surrounding integer grid corners and blends
 * using the quintic fade f = f³(f(6f − 15) + 10).
 *
 * Returns a value in [0, 1].
 */
export function vnoise(px: number, py: number): number {
  const ix = Math.floor(px);
  const iy = Math.floor(py);

  let fx = px - ix;
  let fy = py - iy;

  fx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  fy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);

  const h00 = hashInt(ix, iy);
  const h10 = hashInt(ix + 1, iy);
  const h01 = hashInt(ix, iy + 1);
  const h11 = hashInt(ix + 1, iy + 1);
  const ifx = 1 - fx;
  const ify = 1 - fy;

  return h00 * ifx * ify + h10 * fx * ify + h01 * ifx * fy + h11 * fx * fy;
}

const ROT_A = 0.8;
const ROT_B = 0.6;

/**
 * Fractal Brownian motion — 5-octave accumulation of value noise.
 */
export function fbm(px: number, py: number): number {
  let value = 0;
  let amplitude = 0.5;
  let x = px;
  let y = py;

  for (let i = 0; i < 5; i++) {
    value += amplitude * vnoise(x, y);

    const nx = ROT_A * x - ROT_B * y;
    const ny = ROT_B * x + ROT_A * y;
    x = nx * 2.02;
    y = ny * 2.02;

    amplitude *= 0.5;
  }

  return value;
}

// ── Transition types and registry ─────────────────────────────────────────────

/** A transition function that blends two rgb48le buffers into an output buffer. */
export type TransitionFn = (
  from: Buffer,
  to: Buffer,
  output: Buffer,
  width: number,
  height: number,
  progress: number,
) => void;

/** Registry of all available transitions by name; prototype-free, so `constructor` finds nothing. */
export const TRANSITIONS: Record<string, TransitionFn> = Object.create(null);

// ── crossfade ─────────────────────────────────────────────────────────────────

/**
 * Simple linear blend between two frames. Equivalent to GLSL `mix(from, to, progress)`.
 */
export const crossfade: TransitionFn = (from, to, out, w, h, p) => {
  const inv = 1 - p;
  const count = w * h * 3;
  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let i = 0; i < count; i++) {
      outU16[i] = Math.round(fromU16[i]! * inv + toU16[i]! * p);
    }
  });
};
TRANSITIONS["crossfade"] = crossfade;

// ── flashThroughWhite ─────────────────────────────────────────────────────────

/**
 * Flash-through-white transition: the outgoing scene brightens to white while
 * the incoming scene emerges from white, creating a bright flash at the midpoint.
 */
export const flashThroughWhite: TransitionFn = (from, to, out, w, h, p) => {
  const toWhite = smoothstep(0, 0.45, p);
  const fromWhite = 1 - smoothstep(0.5, 1, p);
  const blend = smoothstep(0.35, 0.65, p);
  const invToWhite = 1 - toWhite;
  const whiteTo = 65535 * toWhite;
  const invFromWhite = 1 - fromWhite;
  const whiteFrom = 65535 * fromWhite;
  const invBlend = 1 - blend;
  const count = w * h * 3;

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let i = 0; i < count; i++) {
      const fromV = Math.round(fromU16[i]! * invToWhite + whiteTo);
      const toV = Math.round(toU16[i]! * invFromWhite + whiteFrom);
      outU16[i] = Math.round(fromV * invBlend + toV * blend);
    }
  });
};
TRANSITIONS["flash-through-white"] = flashThroughWhite;

// ── chromatic-split ───────────────────────────────────────────────────────────

/**
 * RGB channel offset transition. Each channel is sampled at a different UV
 * offset, spreading apart as progress increases and converging as it nears 1.
 */
export const chromaticSplit: TransitionFn = (from, to, out, w, h, p) => {
  const fromShift = p * 0.06;
  const toShift = (1 - p) * 0.06;
  const row: RowSampleCtx = { r0: 0, r1: 0, fy: 0, ify: 0 };

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const cy = uy - 0.5;
      const cyFromPos = uy + cy * fromShift;
      const cyFromNeg = uy - cy * fromShift;
      const cyToNeg = uy - cy * toShift;
      const cyToPos = uy + cy * toShift;
      setRowSampleCtx(row, uy, w, h);

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const cx = ux - 0.5;
        const o = (y * w + x) * 3;

        const fr = sampleU16Channel(fromU16, ux + cx * fromShift, cyFromPos, w, h, 0);
        const fg = sampleU16ChRow(fromU16, ux, w, row, 1);
        const fb = sampleU16Channel(fromU16, ux - cx * fromShift, cyFromNeg, w, h, 2);

        const tr = sampleU16Channel(toU16, ux - cx * toShift, cyToNeg, w, h, 0);
        const tg = sampleU16ChRow(toU16, ux, w, row, 1);
        const tb = sampleU16Channel(toU16, ux + cx * toShift, cyToPos, w, h, 2);

        outU16[o] = clamp16(mix16(fr, tr, p));
        outU16[o + 1] = clamp16(mix16(fg, tg, p));
        outU16[o + 2] = clamp16(mix16(fb, tb, p));
      }
    }
  });
};
TRANSITIONS["chromatic-split"] = chromaticSplit;

// ── sdf-iris ──────────────────────────────────────────────────────────────────

/**
 * Circular iris reveal. A sharp edge expands from the center while golden
 * glow rings ripple outward at the boundary.
 */
export const sdfIris: TransitionFn = (from, to, out, w, h, p) => {
  const aspect = w / h;
  const radius = p * 1.2;
  const rPlus = radius + 0.003;
  const rMinus = radius - 0.003;
  const glowScale = p * (1 - p) * 4;
  const row: RowSampleCtx = { r0: 0, r1: 0, fy: 0, ify: 0 };
  const sFrom = new Int32Array(3);
  const sTo = new Int32Array(3);

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const ay = uy - 0.5;
      const ay2 = ay * ay;
      setRowSampleCtx(row, uy, w, h);

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const ax = (ux - 0.5) * aspect;
        const d = Math.sqrt(ax * ax + ay2);
        const edge = smoothstep(rPlus, rMinus, d);
        const ring1 = Math.exp(-Math.abs(d - radius) * 25);
        const ring2 = Math.exp(-Math.abs(d - radius + 0.04) * 20) * 0.5;
        const ring3 = Math.exp(-Math.abs(d - radius + 0.08) * 15) * 0.25;
        const glow = (ring1 + ring2 + ring3) * glowScale;
        const o = (y * w + x) * 3;

        let mr: number;
        let mg: number;
        let mb: number;
        if (edge === 0) {
          sampleU16RgbRow(fromU16, ux, w, row, sFrom);
          mr = sFrom[0]!;
          mg = sFrom[1]!;
          mb = sFrom[2]!;
        } else if (edge === 1) {
          sampleU16RgbRow(toU16, ux, w, row, sTo);
          mr = sTo[0]!;
          mg = sTo[1]!;
          mb = sTo[2]!;
        } else {
          sampleU16RgbRow(fromU16, ux, w, row, sFrom);
          sampleU16RgbRow(toU16, ux, w, row, sTo);
          mr = mix16(sFrom[0]!, sTo[0]!, edge);
          mg = mix16(sFrom[1]!, sTo[1]!, edge);
          mb = mix16(sFrom[2]!, sTo[2]!, edge);
        }

        outU16[o] = clamp16(mr + 65535 * glow * 0.6);
        outU16[o + 1] = clamp16(mg + 55000 * glow * 0.6);
        outU16[o + 2] = clamp16(mb + 35000 * glow * 0.6);
      }
    }
  });
};
TRANSITIONS["sdf-iris"] = sdfIris;

// ── glitch ────────────────────────────────────────────────────────────────────

function glitchRand(x: number, y: number): number {
  return (((Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1) + 1) % 1;
}

function fillGlitchBlockRow(
  blockY: number,
  progressStep: number,
  intensity: number,
  bdxRow: Float64Array,
  bdyRow: Float64Array,
): void {
  for (let bx = 0; bx < 12; bx++) {
    const br = glitchRand(bx + progressStep, blockY + progressStep);
    const ba = (br >= 0.83 ? 1 : 0) * intensity;
    bdxRow[bx] = (glitchRand(bx * 2.1, blockY * 2.1) - 0.5) * 0.35 * ba;
    bdyRow[bx] = (glitchRand(bx * 3.7, blockY * 3.7) - 0.5) * 0.35 * ba;
  }
}

/**
 * Block displacement + scanlines + RGB channel split. Intensity peaks at the
 * midpoint (p=0.5) and decays at both ends.
 */
export const glitch: TransitionFn = (from, to, out, w, h, p) => {
  const intensity = p * (1 - p) * 4;
  const p17 = Math.floor(p * 17);
  const progressStep = Math.floor(p * 11);
  const shift = intensity * 0.035;
  const flicker = 1 + (glitchRand(Math.floor(p * 23), 0) - 0.5) * 0.3 * intensity;
  const levels = 256 - (256 - 8) * (intensity * 0.5);
  const bdxRow = new Float64Array(12);
  const bdyRow = new Float64Array(12);
  const row: RowSampleCtx = { r0: 0, r1: 0, fy: 0, ify: 0 };
  const sTo = new Int32Array(3);
  let prevBlockY = -1;

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const lineY = Math.floor(uy * 60) / 60;
      const lineDisp = (glitchRand(lineY, p17) - 0.5) * 0.18 * intensity;
      const scanline = (((uy * h * 0.5) % 1) + 1) % 1 >= 0.5 ? 0.05 * intensity : 0;
      const blockY = Math.floor(uy * 8);
      if (blockY !== prevBlockY) {
        fillGlitchBlockRow(blockY, progressStep, intensity, bdxRow, bdyRow);
        prevBlockY = blockY;
      }
      setRowSampleCtx(row, uy, w, h);

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const bx = Math.floor(ux * 12);
        const uvx = Math.max(0, Math.min(1, ux + lineDisp + bdxRow[bx]!));
        const uvy = Math.max(0, Math.min(1, uy + bdyRow[bx]!));

        let cr =
          (sampleU16Channel(fromU16, uvx + shift, uvy, w, h, 0) / 65535 - scanline) * flicker;
        let cg = (sampleU16Channel(fromU16, uvx, uvy, w, h, 1) / 65535 - scanline) * flicker;
        let cb =
          (sampleU16Channel(fromU16, uvx - shift, uvy, w, h, 2) / 65535 - scanline) * flicker;

        cr = Math.floor(cr * levels) / levels;
        cg = Math.floor(cg * levels) / levels;
        cb = Math.floor(cb * levels) / levels;

        sampleU16RgbRow(toU16, ux, w, row, sTo);
        const o = (y * w + x) * 3;
        outU16[o] = clamp16(mix16(Math.round(cr * 65535), sTo[0]!, p));
        outU16[o + 1] = clamp16(mix16(Math.round(cg * 65535), sTo[1]!, p));
        outU16[o + 2] = clamp16(mix16(Math.round(cb * 65535), sTo[2]!, p));
      }
    }
  });
};
TRANSITIONS["glitch"] = glitch;

// ── light-leak ────────────────────────────────────────────────────────────────

function aces(x: number): number {
  return Math.max(0, Math.min(1, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)));
}

/**
 * Warm lens-flare from the upper-right corner. The incoming scene burns through
 * an overexposed flash, tonemapped with ACES and crossfaded with the outgoing
 * scene.
 */
export const lightLeak: TransitionFn = (from, to, out, w, h, p) => {
  const accent0 = 50000 / 65535;
  const accent1 = 25000 / 65535;
  const accent2 = 5000 / 65535;
  const bright0 = 65535 / 65535;
  const bright1 = 55000 / 65535;
  const bright2 = 35000 / 65535;
  const dA0 = bright0 - accent0;
  const dA1 = bright1 - accent1;
  const dA2 = bright2 - accent2;
  const blend = smoothstep(0.15, 0.85, p);
  const row: RowSampleCtx = { r0: 0, r1: 0, fy: 0, ify: 0 };
  const sFrom = new Int32Array(3);
  const sTo = new Int32Array(3);

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const dy = uy - -0.2;
      const dy2 = dy * dy;
      setRowSampleCtx(row, uy, w, h);

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const dx = ux - 1.3;
        const dist = Math.sqrt(dx * dx + dy2);
        const leak = Math.max(0, Math.min(1, Math.exp(-dist * 1.8) * p * 4));
        const warmR = accent0 + dA0 * dist * 0.7;
        const warmG = accent1 + dA1 * dist * 0.7;
        const warmB = accent2 + dA2 * dist * 0.7;
        const flare = Math.exp(-Math.abs(uy - (-0.2 + ux * 0.3)) * 15) * leak * 0.3;

        sampleU16RgbRow(fromU16, ux, w, row, sFrom);
        const overR = aces(sFrom[0]! / 65535 + warmR * leak * 3 + bright0 * flare);
        const overG = aces(sFrom[1]! / 65535 + warmG * leak * 3 + bright1 * flare);
        const overB = aces(sFrom[2]! / 65535 + warmB * leak * 3 + bright2 * flare);

        sampleU16RgbRow(toU16, ux, w, row, sTo);
        const o = (y * w + x) * 3;
        outU16[o] = clamp16(mix16(Math.round(overR * 65535), sTo[0]!, blend));
        outU16[o + 1] = clamp16(mix16(Math.round(overG * 65535), sTo[1]!, blend));
        outU16[o + 2] = clamp16(mix16(Math.round(overB * 65535), sTo[2]!, blend));
      }
    }
  });
};
TRANSITIONS["light-leak"] = lightLeak;

// ── cross-warp-morph ──────────────────────────────────────────────────────────

/**
 * FBM displacement warp. Both frames are warped in opposite directions by a
 * fractal noise field, then blended by a noise-threshold mask.
 */
export const crossWarpMorph: TransitionFn = (from, to, out, w, h, p) => {
  const pShift = p * 1.2 - 0.6;
  const invP = 1 - p;
  const sFrom = new Int32Array(3);
  const sTo = new Int32Array(3);

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const uy3 = uy * 3;
      const uy3b = uy3 + 3.7;
      const uy4 = uy * 4 + 1.7;

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const n = fbm(ux * 4 + 3.1, uy4);
        const blend = smoothstep(0.4, 0.6, n + pShift);
        const o = (y * w + x) * 3;

        const ux3 = ux * 3;
        const dispX = fbm(ux3, uy3) - 0.5;
        const dispY = fbm(ux3 + 7.3, uy3b) - 0.5;

        if (blend === 0) {
          const fromUx = Math.max(0, Math.min(1, ux + dispX * p * 0.5));
          const fromUy = Math.max(0, Math.min(1, uy + dispY * p * 0.5));
          sampleU16Rgb(fromU16, fromUx, fromUy, w, h, sFrom);
          outU16[o] = clamp16(sFrom[0]!);
          outU16[o + 1] = clamp16(sFrom[1]!);
          outU16[o + 2] = clamp16(sFrom[2]!);
        } else if (blend === 1) {
          const toUx = Math.max(0, Math.min(1, ux - dispX * invP * 0.5));
          const toUy = Math.max(0, Math.min(1, uy - dispY * invP * 0.5));
          sampleU16Rgb(toU16, toUx, toUy, w, h, sTo);
          outU16[o] = clamp16(sTo[0]!);
          outU16[o + 1] = clamp16(sTo[1]!);
          outU16[o + 2] = clamp16(sTo[2]!);
        } else {
          const fromUx = Math.max(0, Math.min(1, ux + dispX * p * 0.5));
          const fromUy = Math.max(0, Math.min(1, uy + dispY * p * 0.5));
          const toUx = Math.max(0, Math.min(1, ux - dispX * invP * 0.5));
          const toUy = Math.max(0, Math.min(1, uy - dispY * invP * 0.5));
          sampleU16Rgb(fromU16, fromUx, fromUy, w, h, sFrom);
          sampleU16Rgb(toU16, toUx, toUy, w, h, sTo);
          outU16[o] = clamp16(mix16(sFrom[0]!, sTo[0]!, blend));
          outU16[o + 1] = clamp16(mix16(sFrom[1]!, sTo[1]!, blend));
          outU16[o + 2] = clamp16(mix16(sFrom[2]!, sTo[2]!, blend));
        }
      }
    }
  });
};
TRANSITIONS["cross-warp-morph"] = crossWarpMorph;

// ── whip-pan ──────────────────────────────────────────────────────────────────

const WHIP_F = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9] as const;

function sampleWhipSide(
  src: Uint16Array,
  baseU: number,
  step: number,
  w: number,
  row: RowSampleCtx,
  dst: Int32Array,
): void {
  let accR = 0;
  let accG = 0;
  let accB = 0;
  for (let s = 0; s < 10; s++) {
    const uv = Math.max(0, Math.min(1, baseU + step * WHIP_F[s]!));
    sampleU16RgbRow(src, uv, w, row, dst);
    accR += dst[0]!;
    accG += dst[1]!;
    accB += dst[2]!;
  }
  dst[0] = Math.round(accR / 10);
  dst[1] = Math.round(accG / 10);
  dst[2] = Math.round(accB / 10);
}

/**
 * Horizontal motion blur. Each direction averages 10 shifted samples.
 */
export const whipPan: TransitionFn = (from, to, out, w, h, p) => {
  const fromOff = p * 1.5;
  const toOff = (1 - p) * 1.5;
  const fromStep = p * 0.08;
  const toStep = -(1 - p) * 0.08;
  const row: RowSampleCtx = { r0: 0, r1: 0, fy: 0, ify: 0 };
  const edgeFrom = new Int32Array(3);
  const edgeTo = new Int32Array(3);
  const sFrom = new Int32Array(3);
  const sTo = new Int32Array(3);

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      setRowSampleCtx(row, y / h, w, h);
      sampleU16RgbRow(fromU16, 1, w, row, edgeFrom);
      sampleU16RgbRow(toU16, 0, w, row, edgeTo);

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        let fromR: number;
        let fromG: number;
        let fromB: number;
        if (p >= 0 && ux + fromOff >= 1) {
          fromR = edgeFrom[0]!;
          fromG = edgeFrom[1]!;
          fromB = edgeFrom[2]!;
        } else {
          sampleWhipSide(fromU16, ux + fromOff, fromStep, w, row, sFrom);
          fromR = sFrom[0]!;
          fromG = sFrom[1]!;
          fromB = sFrom[2]!;
        }

        let toR: number;
        let toG: number;
        let toB: number;
        if (p <= 1 && ux - toOff <= 0) {
          toR = edgeTo[0]!;
          toG = edgeTo[1]!;
          toB = edgeTo[2]!;
        } else {
          sampleWhipSide(toU16, ux - toOff, toStep, w, row, sTo);
          toR = sTo[0]!;
          toG = sTo[1]!;
          toB = sTo[2]!;
        }

        const o = (y * w + x) * 3;
        outU16[o] = clamp16(mix16(fromR, toR, p));
        outU16[o + 1] = clamp16(mix16(fromG, toG, p));
        outU16[o + 2] = clamp16(mix16(fromB, toB, p));
      }
    }
  });
};
TRANSITIONS["whip-pan"] = whipPan;

// ── cinematic-zoom ────────────────────────────────────────────────────────────

const ZOOM_F = Array.from({ length: 12 }, (_, s) => s / 12);

interface ZoomFrameCtx {
  w: number;
  h: number;
  ux: number;
  uy: number;
  row: RowSampleCtx;
}

function sampleZoomBlur(
  src: Uint16Array,
  ctx: ZoomFrameCtx,
  dxs: number,
  dys: number,
  dst: Int32Array,
): void {
  sampleU16RgbRow(src, ctx.ux, ctx.w, ctx.row, dst);
  if (dxs === 0 && dys === 0) return;

  let r = dst[0]!;
  let g = dst[1]!;
  let b = dst[2]!;
  const dxsR = dxs * 1.06;
  const dysR = dys * 1.06;
  const dxsB = dxs * 0.94;
  const dysB = dys * 0.94;
  const { w, h, ux, uy } = ctx;

  for (let s = 1; s < 12; s++) {
    const f = ZOOM_F[s]!;
    r += sampleU16Channel(src, ux + dxsR * f, uy + dysR * f, w, h, 0);
    g += sampleU16Channel(src, ux + dxs * f, uy + dys * f, w, h, 1);
    b += sampleU16Channel(src, ux + dxsB * f, uy + dysB * f, w, h, 2);
  }
  dst[0] = Math.round(r / 12);
  dst[1] = Math.round(g / 12);
  dst[2] = Math.round(b / 12);
}

/**
 * Radial zoom blur with chromatic aberration (12 radial samples per frame).
 */
export const cinematicZoom: TransitionFn = (from, to, out, w, h, p) => {
  const fromS = p * 0.08;
  const toS = (1 - p) * 0.06;
  const row: RowSampleCtx = { r0: 0, r1: 0, fy: 0, ify: 0 };
  const ctx: ZoomFrameCtx = { w, h, ux: 0, uy: 0, row };
  const sFrom = new Int32Array(3);
  const sTo = new Int32Array(3);

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const dy = uy - 0.5;
      const dyFrom = -dy * fromS;
      const dyTo = dy * toS;
      ctx.uy = uy;
      setRowSampleCtx(row, uy, w, h);

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const dx = ux - 0.5;
        ctx.ux = ux;

        sampleZoomBlur(fromU16, ctx, -dx * fromS, dyFrom, sFrom);
        sampleZoomBlur(toU16, ctx, dx * toS, dyTo, sTo);

        const o = (y * w + x) * 3;
        outU16[o] = clamp16(mix16(sFrom[0]!, sTo[0]!, p));
        outU16[o + 1] = clamp16(mix16(sFrom[1]!, sTo[1]!, p));
        outU16[o + 2] = clamp16(mix16(sFrom[2]!, sTo[2]!, p));
      }
    }
  });
};
TRANSITIONS["cinematic-zoom"] = cinematicZoom;

// ── gravitational-lens ────────────────────────────────────────────────────────

/**
 * Radial warp toward center simulating a gravitational lens effect with
 * chromatic separation and a horizon mask.
 */
export const gravitationalLens: TransitionFn = (from, to, out, w, h, p) => {
  const pull = p * 2;
  const pull03 = pull * 0.3;
  const pull002 = pull * 0.02;
  const horizonDenom = 1 - p * 0.85 + 0.001;
  const horizonStrength = smoothstep(0, 0.3, p);
  const blend = smoothstep(0.3, 0.9, p);
  const row: RowSampleCtx = { r0: 0, r1: 0, fy: 0, ify: 0 };
  const sTo = new Int32Array(3);

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const uvy = uy - 0.5;
      const uvy2 = uvy * uvy;
      setRowSampleCtx(row, uy, w, h);

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const uvx = ux - 0.5;
        const dist = Math.sqrt(uvx * uvx + uvy2);
        const warpStr = pull03 / (dist + 0.1);
        const shift = pull002 / (dist + 0.2);

        const ag = sampleU16Channel(
          fromU16,
          Math.max(0, Math.min(1, ux - uvx * warpStr)),
          Math.max(0, Math.min(1, uy - uvy * warpStr)),
          w,
          h,
          1,
        );
        const ar = sampleU16Channel(
          fromU16,
          Math.max(0, Math.min(1, ux - uvx * (warpStr + shift))),
          Math.max(0, Math.min(1, uy - uvy * (warpStr + shift))),
          w,
          h,
          0,
        );
        const ab = sampleU16Channel(
          fromU16,
          Math.max(0, Math.min(1, ux - uvx * (warpStr - shift))),
          Math.max(0, Math.min(1, uy - uvy * (warpStr - shift))),
          w,
          h,
          2,
        );

        const horizon =
          1 - horizonStrength + smoothstep(0, 0.3, dist / horizonDenom) * horizonStrength;
        sampleU16RgbRow(toU16, ux, w, row, sTo);

        const o = (y * w + x) * 3;
        outU16[o] = clamp16(mix16(Math.round(ar * horizon), sTo[0]!, blend));
        outU16[o + 1] = clamp16(mix16(Math.round(ag * horizon), sTo[1]!, blend));
        outU16[o + 2] = clamp16(mix16(Math.round(ab * horizon), sTo[2]!, blend));
      }
    }
  });
};
TRANSITIONS["gravitational-lens"] = gravitationalLens;

// ── ripple-waves ──────────────────────────────────────────────────────────────

/**
 * Concentric wave distortion with warm accent tint on wave peaks.
 */
export const rippleWaves: TransitionFn = (from, to, out, w, h, p) => {
  const fromAmp = p * 0.04;
  const toAmp = (1 - p) * 0.04;
  const p12 = p * 12;
  const p18 = p * 18;
  const sFrom = new Int32Array(3);
  const sTo = new Int32Array(3);

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const uvy = uy - 0.5;
      const uvy2 = uvy * uvy;
      const nuy = uvy + 0.001;
      const nuy2 = nuy * nuy;

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const uvx = ux - 0.5;
        const dist = Math.sqrt(uvx * uvx + uvy2);
        const nux = uvx + 0.001;
        const nlen = Math.sqrt(nux * nux + nuy2);
        const dirx = nux / nlen;
        const diry = nuy / nlen;

        const d25 = dist * 25;
        const d50 = dist * 50;
        const fw1 = Math.exp(Math.sin(d25 - p12) - 1);
        const fw2 = Math.exp(Math.sin(d50 - p18) - 1) * 0.5;
        const fromUx = Math.max(0, Math.min(1, ux + dirx * (fw1 + fw2) * fromAmp));
        const fromUy = Math.max(0, Math.min(1, uy + diry * (fw1 + fw2) * fromAmp));

        const tw1 = Math.exp(Math.sin(d25 + p12) - 1);
        const tw2 = Math.exp(Math.sin(d50 + p18) - 1) * 0.5;
        const toUx = Math.max(0, Math.min(1, ux - dirx * (tw1 + tw2) * toAmp));
        const toUy = Math.max(0, Math.min(1, uy - diry * (tw1 + tw2) * toAmp));

        sampleU16Rgb(fromU16, fromUx, fromUy, w, h, sFrom);
        sampleU16Rgb(toU16, toUx, toUy, w, h, sTo);

        const peak = fw1 * p;
        const o = (y * w + x) * 3;
        outU16[o] = clamp16(mix16(Math.round(sFrom[0]! + 65535 * peak * 0.1), sTo[0]!, p));
        outU16[o + 1] = clamp16(mix16(Math.round(sFrom[1]! + 55000 * peak * 0.1), sTo[1]!, p));
        outU16[o + 2] = clamp16(mix16(Math.round(sFrom[2]! + 35000 * peak * 0.1), sTo[2]!, p));
      }
    }
  });
};
TRANSITIONS["ripple-waves"] = rippleWaves;

// ── swirl-vortex ──────────────────────────────────────────────────────────────

/**
 * Rotational UV warp driven by distance from center and FBM warp noise.
 */
export const swirlVortex: TransitionFn = (from, to, out, w, h, p) => {
  const invP = 1 - p;
  const sFrom = new Int32Array(3);
  const sTo = new Int32Array(3);

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const uvy = uy - 0.5;
      const uvy2 = uvy * uvy;
      const uy4 = uy * 4;

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const uvx = ux - 0.5;
        const dist = Math.sqrt(uvx * uvx + uvy2);
        const warp = fbm(ux * 4, uy4) * 0.5;

        const fromAng = p * (1 - dist) * 10 + warp * p * 3;
        const fs = Math.sin(fromAng);
        const fc = Math.cos(fromAng);
        const fromUx = Math.max(0, Math.min(1, uvx * fc - uvy * fs + 0.5));
        const fromUy = Math.max(0, Math.min(1, uvx * fs + uvy * fc + 0.5));

        const toAng = -invP * (1 - dist) * 10 - warp * invP * 3;
        const ts = Math.sin(toAng);
        const tc = Math.cos(toAng);
        const toUx = Math.max(0, Math.min(1, uvx * tc - uvy * ts + 0.5));
        const toUy = Math.max(0, Math.min(1, uvx * ts + uvy * tc + 0.5));

        sampleU16Rgb(fromU16, fromUx, fromUy, w, h, sFrom);
        sampleU16Rgb(toU16, toUx, toUy, w, h, sTo);

        const o = (y * w + x) * 3;
        outU16[o] = clamp16(mix16(sFrom[0]!, sTo[0]!, p));
        outU16[o + 1] = clamp16(mix16(sFrom[1]!, sTo[1]!, p));
        outU16[o + 2] = clamp16(mix16(sFrom[2]!, sTo[2]!, p));
      }
    }
  });
};
TRANSITIONS["swirl-vortex"] = swirlVortex;

// ── thermal-distortion ────────────────────────────────────────────────────────

/**
 * Heat shimmer effect with horizontal FBM-modulated wave displacement and a
 * warm haze overlay.
 */
export const thermalDistortion: TransitionFn = (from, to, out, w, h, p) => {
  const heat = p * 1.5;
  const invP = 1 - p;
  const p2 = p * 2;
  const row: RowSampleCtx = { r0: 0, r1: 0, fy: 0, ify: 0 };
  const sFrom = new Int32Array(3);
  const sTo = new Int32Array(3);

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const yFade = smoothstep(1, 0, uy);
      const uy40 = uy * 40;
      const uy6 = uy * 6;
      const uy6p3 = uy6 + 3;
      const uy3p2 = uy * 3 + p2;
      const haze = heat * yFade * 0.15 * invP;
      const hazeR = Math.round(65535 * haze);
      const hazeG = Math.round(55000 * haze);
      const hazeB = Math.round(35000 * haze);
      setRowSampleCtx(row, uy, w, h);

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const ux6 = ux * 6;
        const ux3 = ux * 3;

        const shimmer = Math.sin(uy40 + fbm(ux6, uy6) * 8) * fbm(ux3, uy3p2);
        const fromUx = Math.max(0, Math.min(1, ux + shimmer * heat * 0.03 * yFade));
        sampleU16RgbRow(fromU16, fromUx, w, row, sFrom);

        const invShimmer = Math.sin(uy40 + fbm(ux6 + 3, uy6p3) * 8) * fbm(ux3 + 3, uy3p2);
        const toUx = Math.max(0, Math.min(1, ux + invShimmer * invP * 0.03 * yFade));
        sampleU16RgbRow(toU16, toUx, w, row, sTo);

        const o = (y * w + x) * 3;
        outU16[o] = clamp16(mix16(sFrom[0]!, sTo[0]!, p) + hazeR);
        outU16[o + 1] = clamp16(mix16(sFrom[1]!, sTo[1]!, p) + hazeG);
        outU16[o + 2] = clamp16(mix16(sFrom[2]!, sTo[2]!, p) + hazeB);
      }
    }
  });
};
TRANSITIONS["thermal-distortion"] = thermalDistortion;

// ── domain-warp ───────────────────────────────────────────────────────────────

/**
 * Two-layer domain-warped FBM displacement with an edge-detection glow.
 */
export const domainWarp: TransitionFn = (from, to, out, w, h, p) => {
  const invP = 1 - p;
  const pStep = p >= 1 ? 1 : 0;
  const e0 = p - 0.08;
  const e1 = p + 0.08;
  const sA = new Int32Array(3);
  const sB = new Int32Array(3);

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const uy3 = uy * 3;

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const ux3 = ux * 3;

        const qx = fbm(ux3, uy3);
        const qy = fbm(ux3 + 5.2, uy3 + 1.3);
        const qx4 = qx * 4;
        const qy4 = qy * 4;
        const rx = fbm(ux3 + qx4 + 1.7, uy3 + qy4 + 9.2);
        const ry = fbm(ux3 + qx4 + 8.3, uy3 + qy4 + 2.8);
        const n = fbm(ux3 + rx * 2, uy3 + ry * 2);

        const warpDirX = (qx - 0.5) * 0.4;
        const warpDirY = (qy - 0.5) * 0.4;
        const e = smoothstep(e0, e1, n);

        let r: number;
        let g: number;
        let b: number;
        if (e === 0) {
          sampleU16Rgb(
            toU16,
            Math.max(0, Math.min(1, ux - warpDirX * invP)),
            Math.max(0, Math.min(1, uy - warpDirY * invP)),
            w,
            h,
            sB,
          );
          r = sB[0]!;
          g = sB[1]!;
          b = sB[2]!;
        } else if (e === 1) {
          sampleU16Rgb(
            fromU16,
            Math.max(0, Math.min(1, ux + warpDirX * p)),
            Math.max(0, Math.min(1, uy + warpDirY * p)),
            w,
            h,
            sA,
          );
          r = sA[0]!;
          g = sA[1]!;
          b = sA[2]!;
        } else {
          sampleU16Rgb(
            fromU16,
            Math.max(0, Math.min(1, ux + warpDirX * p)),
            Math.max(0, Math.min(1, uy + warpDirY * p)),
            w,
            h,
            sA,
          );
          sampleU16Rgb(
            toU16,
            Math.max(0, Math.min(1, ux - warpDirX * invP)),
            Math.max(0, Math.min(1, uy - warpDirY * invP)),
            w,
            h,
            sB,
          );
          r = mix16(sB[0]!, sA[0]!, e);
          g = mix16(sB[1]!, sA[1]!, e);
          b = mix16(sB[2]!, sA[2]!, e);
        }

        const ed = Math.abs(n - p);
        const em = smoothstep(0.1, 0, ed) * (1 - pStep);
        if (em > 0) {
          const ecBlend = smoothstep(0, 0.1, ed);
          const ecR = 25000 + (65535 - 25000) * (1 - ecBlend);
          const ecG = 8000 + (55000 - 8000) * (1 - ecBlend);
          const ecB = 2000 + (35000 - 2000) * (1 - ecBlend);
          r += Math.round(ecR * em * 2);
          g += Math.round(ecG * em * 2);
          b += Math.round(ecB * em * 2);
        }

        const o = (y * w + x) * 3;
        outU16[o] = clamp16(r);
        outU16[o + 1] = clamp16(g);
        outU16[o + 2] = clamp16(b);
      }
    }
  });
};
TRANSITIONS["domain-warp"] = domainWarp;

// ── ridged-burn ───────────────────────────────────────────────────────────────

function ridged(px: number, py: number): number {
  let value = 0;
  let amplitude = 0.5;
  let x = px;
  let y = py;

  for (let i = 0; i < 5; i++) {
    value += amplitude * Math.abs(vnoise(x, y) * 2 - 1);

    const nx = ROT_A * x - ROT_B * y;
    const ny = ROT_B * x + ROT_A * y;
    x = nx * 2.02;
    y = ny * 2.02;

    amplitude *= 0.5;
  }

  return value;
}

function addRidgedBurnGlow(heatMasked: number, ux80: number, uy80: number, dst: Int32Array): void {
  const b1 = smoothstep(0, 0.25, heatMasked);
  let burnR = 25000 + (50000 - 25000) * b1;
  let burnG = 8000 + (25000 - 8000) * b1;
  let burnB = 2000 + (5000 - 2000) * b1;
  const b2 = smoothstep(0.25, 0.5, heatMasked);
  burnR = burnR + (65535 - burnR) * b2;
  burnG = burnG + (55000 - burnG) * b2;
  burnB = burnB + (35000 - burnB) * b2;
  const b3 = smoothstep(0.5, 1, heatMasked);
  burnR = burnR + (65535 - burnR) * b3;
  burnG = burnG + (65535 - burnG) * b3;
  burnB = burnB + (65535 - burnB) * b3;

  const sparks = (vnoise(ux80, uy80) >= 0.92 ? 1 : 0) * heatMasked * 3;
  dst[0] = Math.round(burnR * heatMasked * 3.5) + Math.round(65535 * sparks);
  dst[1] = Math.round(burnG * heatMasked * 3.5) + Math.round(55000 * sparks);
  dst[2] = Math.round(burnB * heatMasked * 3.5) + Math.round(35000 * sparks);
}

/**
 * Ridged noise threshold transition with burning-paper heat glow and sparks.
 */
export const ridgedBurn: TransitionFn = (from, to, out, w, h, p) => {
  const pStep = p >= 1 ? 1 : 0;
  const e0 = p - 0.04;
  const e1 = p + 0.04;
  const row: RowSampleCtx = { r0: 0, r1: 0, fy: 0, ify: 0 };
  const sA = new Int32Array(3);
  const sB = new Int32Array(3);
  const glow = new Int32Array(3);

  runRgb48Transition(from, to, out, w, h, (fromU16, toU16, outU16) => {
    for (let y = 0; y < h; y++) {
      const uy = y / h;
      const uy4 = uy * 4;
      const uy80 = uy * 80;
      setRowSampleCtx(row, uy, w, h);

      for (let x = 0; x < w; x++) {
        const ux = x / w;
        const n = ridged(ux * 4, uy4);
        const e = smoothstep(e0, e1, n);

        let r: number;
        let g: number;
        let b: number;
        if (e === 0) {
          sampleU16RgbRow(toU16, ux, w, row, sB);
          r = sB[0]!;
          g = sB[1]!;
          b = sB[2]!;
        } else if (e === 1) {
          sampleU16RgbRow(fromU16, ux, w, row, sA);
          r = sA[0]!;
          g = sA[1]!;
          b = sA[2]!;
        } else {
          sampleU16RgbRow(fromU16, ux, w, row, sA);
          sampleU16RgbRow(toU16, ux, w, row, sB);
          r = mix16(sB[0]!, sA[0]!, e);
          g = mix16(sB[1]!, sA[1]!, e);
          b = mix16(sB[2]!, sA[2]!, e);
        }

        const heatMasked = smoothstep(0.12, 0, Math.abs(n - p)) * (1 - pStep);
        if (heatMasked > 0) {
          addRidgedBurnGlow(heatMasked, ux * 80, uy80, glow);
          r += glow[0]!;
          g += glow[1]!;
          b += glow[2]!;
        }

        const o = (y * w + x) * 3;
        outU16[o] = clamp16(r);
        outU16[o + 1] = clamp16(g);
        outU16[o + 2] = clamp16(b);
      }
    }
  });
};
TRANSITIONS["ridged-burn"] = ridgedBurn;
