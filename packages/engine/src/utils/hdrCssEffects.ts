import type { AlphaPlane } from "./alphaBlit.js";
import { hlgEotf, hlgOetf, pqEotf, pqOetf } from "./shaderTransitions.js";

/** What a layered canvas's 16-bit values encode: HLG or PQ, or sRGB for an SDR canvas. */
export type CanvasTransfer = "hlg" | "pq" | "srgb";

/** A computed `filter` on an HDR element or one of its ancestors, and the canvas pixels one of its CSS pixels spans. */
export interface CssFilterSource {
  value: string;
  scale: number;
}

/** One filter function; a colour one is a 3x4 row-major affine matrix on encoded RGB. */
export type CssFilterOp =
  | { kind: "colour"; matrix: number[] }
  | { kind: "opacity"; amount: number }
  | { kind: "blur"; sigma: number };

export const SUPPORTED_FILTER_FUNCTIONS = [
  "blur",
  "brightness",
  "contrast",
  "grayscale",
  "hue-rotate",
  "invert",
  "opacity",
  "saturate",
  "sepia",
] as const;

export const SUPPORTED_BLEND_MODES = [
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "color-burn",
  "hard-light",
  "soft-light",
  "difference",
  "exclusion",
] as const;
export type SupportedBlendMode = (typeof SUPPORTED_BLEND_MODES)[number];

export function isSupportedBlendMode(mode: string): mode is SupportedBlendMode {
  return (SUPPORTED_BLEND_MODES as readonly string[]).includes(mode);
}

// Effects run on sRGB-encoded values with SDR white at 1, the white `blitRgba8OverRgb48le` gives DOM pixels, and HDR
// highlights above 1: a pixel in SDR range gets what Chrome gives it in an SDR render. Primaries stay as for DOM pixels.
const HLG_SDR_WHITE = hlgEotf(0.75);
const PQ_SDR_WHITE = 203 / 10000;
const REVERSE_STEPS = 65536;

function srgbEncode(linear: number): number {
  return linear <= 0.0031308 ? 12.92 * linear : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
}

function srgbDecode(encoded: number): number {
  return encoded <= 0.04045 ? encoded / 12.92 : Math.pow((encoded + 0.055) / 1.055, 2.4);
}

function signalToEncoded(signal: number, transfer: CanvasTransfer): number {
  if (transfer === "srgb") return signal;
  const white = transfer === "hlg" ? HLG_SDR_WHITE : PQ_SDR_WHITE;
  return srgbEncode((transfer === "hlg" ? hlgEotf(signal) : pqEotf(signal)) / white);
}

function encodedToSignal(encoded: number, transfer: CanvasTransfer): number {
  if (transfer === "srgb") return Math.min(1, encoded);
  const linear = srgbDecode(encoded);
  return transfer === "hlg"
    ? hlgOetf(Math.min(1, linear * HLG_SDR_WHITE))
    : pqOetf(Math.min(1, linear * PQ_SDR_WHITE));
}

interface EncodedScale {
  toEncoded: Float32Array;
  toSignal: Uint16Array;
  max: number;
}

const scales = new Map<CanvasTransfer, EncodedScale>();

// The reverse table is spaced on the square root of the encoded value: HLG's signal rises as a square root near black.
function encodedScale(transfer: CanvasTransfer): EncodedScale {
  const cached = scales.get(transfer);
  if (cached) return cached;
  const toEncoded = new Float32Array(65536);
  for (let i = 0; i < 65536; i++) toEncoded[i] = signalToEncoded(i / 65535, transfer);
  const max = toEncoded[65535]!;
  const toSignal = new Uint16Array(REVERSE_STEPS);
  for (let j = 0; j < REVERSE_STEPS; j++) {
    const root = j / (REVERSE_STEPS - 1);
    toSignal[j] = Math.round(encodedToSignal(max * root * root, transfer) * 65535);
  }
  const scale = { toEncoded, toSignal, max };
  scales.set(transfer, scale);
  return scale;
}

function signalOf(scale: EncodedScale, encoded: number): number {
  if (!(encoded > 0)) return 0;
  const root = Math.sqrt(Math.min(1, encoded / scale.max));
  return scale.toSignal[Math.round(root * (REVERSE_STEPS - 1))]!;
}

// ── Parsing ──────────────────────────────────────────────────────────────────

const FILTER_FUNCTION = /(?<![a-z-])([a-z-]+)\(([^()]*)\)/g;
const ANGLE_UNITS: Record<string, number> = {
  deg: Math.PI / 180,
  rad: 1,
  grad: Math.PI / 200,
  turn: 2 * Math.PI,
};

function numberAndUnit(arg: string): [number, string] | null {
  const match = /^([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?)([a-z%]*)$/i.exec(arg.trim());
  return match ? [Number(match[1]), match[2]!.toLowerCase()] : null;
}

function amountOf(arg: string): number | null {
  if (arg.trim() === "") return 1;
  const parsed = numberAndUnit(arg);
  if (!parsed || (parsed[1] !== "" && parsed[1] !== "%") || parsed[0] < 0) return null;
  return parsed[1] === "%" ? parsed[0] / 100 : parsed[0];
}

function angleOf(arg: string): number | null {
  if (arg.trim() === "") return 0;
  const parsed = numberAndUnit(arg);
  if (!parsed) return null;
  const [value, unit] = parsed;
  if (unit === "" && value === 0) return 0;
  return Object.hasOwn(ANGLE_UNITS, unit) ? value * ANGLE_UNITS[unit]! : null;
}

function pixelsOf(arg: string): number | null {
  if (arg.trim() === "") return 0;
  const parsed = numberAndUnit(arg);
  if (!parsed || parsed[0] < 0 || (parsed[1] !== "px" && !(parsed[1] === "" && parsed[0] === 0)))
    return null;
  return parsed[0];
}

const diagonal = (k: number, offset: number) => [k, 0, 0, offset, 0, k, 0, offset, 0, 0, k, offset];

// Matrices from https://www.w3.org/TR/filter-effects-1/#ShorthandEquivalents
function colourMatrix(fn: string, a: number): number[] | null {
  const g = 1 - Math.min(1, a);
  switch (fn) {
    case "brightness":
      return diagonal(a, 0);
    case "contrast":
      return diagonal(a, 0.5 - 0.5 * a);
    case "invert":
      return diagonal(1 - 2 * Math.min(1, a), Math.min(1, a));
    case "grayscale":
      return [
        ...[0.2126 + 0.7874 * g, 0.7152 - 0.7152 * g, 0.0722 - 0.0722 * g, 0],
        ...[0.2126 - 0.2126 * g, 0.7152 + 0.2848 * g, 0.0722 - 0.0722 * g, 0],
        ...[0.2126 - 0.2126 * g, 0.7152 - 0.7152 * g, 0.0722 + 0.9278 * g, 0],
      ];
    case "sepia":
      return [
        ...[0.393 + 0.607 * g, 0.769 - 0.769 * g, 0.189 - 0.189 * g, 0],
        ...[0.349 - 0.349 * g, 0.686 + 0.314 * g, 0.168 - 0.168 * g, 0],
        ...[0.272 - 0.272 * g, 0.534 - 0.534 * g, 0.131 + 0.869 * g, 0],
      ];
    case "saturate":
      return [
        ...[0.213 + 0.787 * a, 0.715 - 0.715 * a, 0.072 - 0.072 * a, 0],
        ...[0.213 - 0.213 * a, 0.715 + 0.285 * a, 0.072 - 0.072 * a, 0],
        ...[0.213 - 0.213 * a, 0.715 - 0.715 * a, 0.072 + 0.928 * a, 0],
      ];
    default:
      return null;
  }
}

function hueRotateMatrix(angle: number): number[] {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [
    ...[
      0.213 + c * 0.787 - s * 0.213,
      0.715 - c * 0.715 - s * 0.715,
      0.072 - c * 0.072 + s * 0.928,
      0,
    ],
    ...[
      0.213 - c * 0.213 + s * 0.143,
      0.715 + c * 0.285 + s * 0.14,
      0.072 - c * 0.072 - s * 0.283,
      0,
    ],
    ...[
      0.213 - c * 0.213 - s * 0.787,
      0.715 - c * 0.715 + s * 0.715,
      0.072 + c * 0.928 + s * 0.072,
      0,
    ],
  ];
}

function filterOp(fn: string, arg: string, scale: number): CssFilterOp | null {
  if (fn === "blur") {
    const px = pixelsOf(arg);
    return px === null ? null : { kind: "blur", sigma: px * scale };
  }
  if (fn === "hue-rotate") {
    const angle = angleOf(arg);
    return angle === null ? null : { kind: "colour", matrix: hueRotateMatrix(angle) };
  }
  const a = amountOf(arg);
  if (a === null) return null;
  if (fn === "opacity") return { kind: "opacity", amount: Math.min(1, a) };
  const matrix = colourMatrix(fn, a);
  return matrix && { kind: "colour", matrix };
}

/** The filter functions of `sources` in the order they apply, or null when one of them is not supported. */
export function parseCssFilters(sources: readonly CssFilterSource[]): CssFilterOp[] | null {
  const ops: CssFilterOp[] = [];
  for (const { value, scale } of sources) {
    if (value.trim() === "none") continue;
    let rest = value;
    for (const [whole, fn, arg] of value.matchAll(FILTER_FUNCTION)) {
      const op = filterOp(fn!, arg!, scale);
      if (!op) return null;
      ops.push(op);
      rest = rest.replace(whole, "");
    }
    if (rest.trim() !== "") return null;
  }
  return ops;
}

export function cssFilterOpacity(ops: readonly CssFilterOp[]): number {
  return ops.reduce((product, op) => (op.kind === "opacity" ? product * op.amount : product), 1);
}

export function hasCssBlur(ops: readonly CssFilterOp[]): boolean {
  return ops.some((op) => op.kind === "blur" && op.sigma > 0);
}

// ── Pixels ───────────────────────────────────────────────────────────────────

function applyMatrix(m: number[], rgb: Float64Array, max: number): void {
  const r = rgb[0]!;
  const g = rgb[1]!;
  const b = rgb[2]!;
  for (let c = 0; c < 3; c++) {
    const v = m[c * 4]! * r + m[c * 4 + 1]! * g + m[c * 4 + 2]! * b + m[c * 4 + 3]!;
    rgb[c] = v < 0 ? 0 : v > max ? max : v;
  }
}

function withU16(buf: Buffer, fn: (u16: Uint16Array) => void): void {
  const count = buf.byteLength >>> 1;
  if ((buf.byteOffset & 1) === 0) {
    fn(new Uint16Array(buf.buffer, buf.byteOffset, count));
    return;
  }
  const copy = new Uint16Array(count);
  for (let i = 0; i < count; i++) copy[i] = buf.readUInt16LE(i * 2);
  fn(copy);
  for (let i = 0; i < count; i++) buf.writeUInt16LE(copy[i]!, i * 2);
}

/** Applies the colour functions of `ops` to a straight-alpha rgb48le frame in place; opacity and blur are the caller's. */
export function filterRgb48leColours(
  frame: Buffer,
  ops: readonly CssFilterOp[],
  transfer: CanvasTransfer,
): void {
  const matrices = ops.flatMap((op) => (op.kind === "colour" ? [op.matrix] : []));
  if (matrices.length === 0) return;
  const scale = encodedScale(transfer);
  const rgb = new Float64Array(3);
  withU16(frame, (u16) => {
    for (let i = 0; i + 2 < u16.length; i += 3) {
      for (let c = 0; c < 3; c++) rgb[c] = scale.toEncoded[u16[i + c]!]!;
      for (const m of matrices) applyMatrix(m, rgb, scale.max);
      for (let c = 0; c < 3; c++) u16[i + c] = signalOf(scale, rgb[c]!);
    }
  });
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Premultiplied encoded colour and alpha over a box of the canvas. */
interface Planes extends Box {
  rgba: [Float32Array, Float32Array, Float32Array, Float32Array];
}

function coveredBox(alpha: AlphaPlane, width: number, height: number): Box | null {
  let [x0, y0, x1, y1] = [width, height, -1, -1];
  for (let i = 0; i < width * height; i++) {
    if (alpha[i] === 0) continue;
    const x = i % width;
    [x0, x1] = [Math.min(x0, x), Math.max(x1, x)];
    [y0, y1] = [Math.min(y0, (i - x) / width), (i - x) / width];
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

function blurMargin(ops: readonly CssFilterOp[]): number {
  return ops.reduce((sum, op) => (op.kind === "blur" ? sum + Math.ceil(3 * op.sigma) + 2 : sum), 0);
}

function grow(box: Box, margin: number): Box {
  return { x: box.x - margin, y: box.y - margin, w: box.w + 2 * margin, h: box.h + 2 * margin };
}

function clampBox(box: Box, width: number, height: number): Box {
  const x = Math.max(0, box.x);
  const y = Math.max(0, box.y);
  return {
    x,
    y,
    w: Math.min(width, box.x + box.w) - x,
    h: Math.min(height, box.y + box.h) - y,
  };
}

/** Reads the canvas into planes over `box`; `source` maps a box pixel to the canvas pixel it shows. */
function loadPlanes(
  colour: Uint16Array,
  alpha: AlphaPlane | undefined,
  box: Box,
  scale: EncodedScale,
  source: (x: number, y: number) => number,
): Planes {
  const n = box.w * box.h;
  const rgba: Planes["rgba"] = [
    new Float32Array(n),
    new Float32Array(n),
    new Float32Array(n),
    new Float32Array(n),
  ];
  for (let y = 0; y < box.h; y++) {
    for (let x = 0; x < box.w; x++) {
      const at = source(box.x + x, box.y + y);
      const a = alpha ? alpha[at]! / 65535 : 1;
      if (a <= 0) continue;
      const i = y * box.w + x;
      rgba[3][i] = a;
      for (let c = 0; c < 3; c++) {
        const straight = Math.min(65535, Math.round(colour[at * 3 + c]! / a));
        rgba[c]![i] = scale.toEncoded[straight]! * a;
      }
    }
  }
  return { ...box, rgba };
}

// Three box blurs approximate the Gaussian, as https://www.w3.org/TR/filter-effects-1/#feGaussianBlurElement specifies.
function boxWindows(sigma: number): Array<[number, number]> {
  const d = Math.floor((sigma * 3 * Math.sqrt(2 * Math.PI)) / 4 + 0.5);
  if (d <= 1) return [];
  if (d % 2 === 1) {
    const r = (d - 1) / 2;
    return [
      [r, r],
      [r, r],
      [r, r],
    ];
  }
  const h = d / 2;
  return [
    [h, h - 1],
    [h - 1, h],
    [h, h],
  ];
}

function boxBlurLines(
  plane: Float32Array,
  planes: Box,
  horizontal: boolean,
  lo: number,
  hi: number,
) {
  const n = horizontal ? planes.w : planes.h;
  const lines = horizontal ? planes.h : planes.w;
  const step = horizontal ? 1 : planes.w;
  const lineStep = horizontal ? planes.w : 1;
  const sums = new Float64Array(n + 1);
  const size = lo + hi + 1;
  for (let line = 0; line < lines; line++) {
    const start = line * lineStep;
    for (let i = 0; i < n; i++) sums[i + 1] = sums[i]! + plane[start + i * step]!;
    for (let i = 0; i < n; i++) {
      plane[start + i * step] =
        (sums[Math.min(n, i + hi + 1)]! - sums[Math.max(0, i - lo)]!) / size;
    }
  }
}

function runOp(op: CssFilterOp, planes: Planes, max: number): void {
  const [r, g, b, a] = planes.rgba;
  if (op.kind === "blur") {
    for (const [lo, hi] of boxWindows(op.sigma)) {
      for (const plane of planes.rgba) {
        boxBlurLines(plane, planes, true, lo, hi);
        boxBlurLines(plane, planes, false, lo, hi);
      }
    }
    return;
  }
  if (op.kind === "opacity") {
    for (const plane of planes.rgba) for (let i = 0; i < plane.length; i++) plane[i]! *= op.amount;
    return;
  }
  const rgb = new Float64Array(3);
  for (let i = 0; i < a.length; i++) {
    const alpha = a[i]!;
    if (alpha <= 0) continue;
    rgb[0] = r[i]! / alpha;
    rgb[1] = g[i]! / alpha;
    rgb[2] = b[i]! / alpha;
    applyMatrix(op.matrix, rgb, max);
    r[i] = rgb[0] * alpha;
    g[i] = rgb[1] * alpha;
    b[i] = rgb[2] * alpha;
  }
}

/** Writes a planes pixel to `out` as premultiplied rgb48le signal, then its coverage (0-1). */
function planesPixel(planes: Planes, i: number, scale: EncodedScale, out: Float64Array): void {
  const a = Math.min(1, planes.rgba[3][i]!);
  out[3] = Math.max(0, a);
  for (let c = 0; c < 3; c++) out[c] = a > 0 ? signalOf(scale, planes.rgba[c]![i]! / a) * a : 0;
}

/**
 * Applies `ops` to a layer drawn alone on a transparent canvas: premultiplied rgb48le colour and its coverage, both in
 * place. A blur spreads the layer past its edges, as Chrome's does.
 */
export function filterRgb48leLayer(
  layer: Buffer,
  layerAlpha: AlphaPlane,
  width: number,
  height: number,
  ops: readonly CssFilterOp[],
  transfer: CanvasTransfer,
): void {
  const covered = coveredBox(layerAlpha, width, height);
  if (!covered || ops.length === 0) return;
  const box = clampBox(grow(covered, blurMargin(ops)), width, height);
  const scale = encodedScale(transfer);
  withU16(layer, (colour) => {
    const planes = loadPlanes(colour, layerAlpha, box, scale, (x, y) => y * width + x);
    for (const op of ops) runOp(op, planes, scale.max);
    const pixel = new Float64Array(4);
    for (let y = 0; y < box.h; y++) {
      for (let x = 0; x < box.w; x++) {
        const at = (box.y + y) * width + box.x + x;
        planesPixel(planes, y * box.w + x, scale, pixel);
        layerAlpha[at] = Math.round(pixel[3]! * 65535);
        for (let c = 0; c < 3; c++) colour[at * 3 + c] = Math.round(pixel[c]!);
      }
    }
  });
}

/**
 * Lays a filtered layer over the canvas through `coverage`, Chrome's own alpha for it, which already holds the filter's
 * spread, the element's clip, mask and opacity. Without one the layer's own coverage times `opacity` is used.
 */
export function blitFilteredLayer(
  canvas: Buffer,
  layer: Buffer,
  layerAlpha: AlphaPlane,
  coverage: AlphaPlane | undefined,
  opacity: number,
  alpha?: AlphaPlane,
): void {
  withU16(canvas, (dst) =>
    withU16(layer, (src) => {
      for (let i = 0; i < layerAlpha.length; i++) {
        const own = layerAlpha[i]! / 65535;
        if (own <= 0) continue;
        const shown = coverage ? coverage[i]! / 65535 : own * opacity;
        if (shown <= 0) continue;
        for (let c = 0; c < 3; c++) {
          const straight = Math.min(65535, src[i * 3 + c]! / own);
          dst[i * 3 + c] = Math.round(straight * shown + dst[i * 3 + c]! * (1 - shown));
        }
        if (alpha) alpha[i] = Math.round(shown * 65535 + alpha[i]! * (1 - shown));
      }
    }),
  );
}

// Past SDR white a backdrop keeps its value where the spec caps a result at 1, so a highlight under an identity
// source (black for dodge, white for burn) stays as it is.
const BLEND: Record<SupportedBlendMode, (b: number, s: number) => number> = {
  multiply: (b, s) => b * s,
  screen: (b, s) => b + s - b * s,
  overlay: (b, s) => hardLight(s, b),
  darken: Math.min,
  lighten: Math.max,
  "color-dodge": (b, s) =>
    b <= 0 ? 0 : s >= 1 ? Math.max(1, b) : Math.min(Math.max(1, b), b / (1 - s)),
  "color-burn": (b, s) => (b >= 1 ? b : s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / s)),
  "hard-light": hardLight,
  "soft-light": (b, s) =>
    s <= 0.5
      ? b - (1 - 2 * s) * b * (1 - b)
      : b + (2 * s - 1) * ((b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b)) - b),
  difference: (b, s) => Math.abs(b - s),
  exclusion: (b, s) => b + s - 2 * b * s,
};

function hardLight(b: number, s: number): number {
  return s <= 0.5 ? b * 2 * s : b + (2 * s - 1) - b * (2 * s - 1);
}

/**
 * Blends a DOM layer (8-bit sRGB RGBA) into the canvas with a `mix-blend-mode`, per
 * https://www.w3.org/TR/compositing-1/#blending: where the canvas is clear the layer is drawn as it is.
 */
export function blendRgba8OverRgb48le(
  dom: Uint8Array,
  canvas: Buffer,
  transfer: CanvasTransfer,
  mode: SupportedBlendMode,
  alpha?: AlphaPlane,
): void {
  const scale = encodedScale(transfer);
  const blend = BLEND[mode];
  withU16(canvas, (dst) => {
    for (let i = 0; i * 4 < dom.length && i * 3 < dst.length; i++) {
      const sourceAlpha = dom[i * 4 + 3]! / 255;
      if (sourceAlpha <= 0) continue;
      const backdropAlpha = alpha ? alpha[i]! / 65535 : 1;
      for (let c = 0; c < 3; c++) {
        const s = dom[i * 4 + c]! / 255;
        const straight =
          backdropAlpha > 0 ? Math.min(65535, Math.round(dst[i * 3 + c]! / backdropAlpha)) : 0;
        const b = scale.toEncoded[straight]!;
        const mixed = (1 - backdropAlpha) * s + backdropAlpha * blend(b, s);
        const signal = signalOf(scale, Math.min(scale.max, mixed));
        dst[i * 3 + c] = Math.round(signal * sourceAlpha + dst[i * 3 + c]! * (1 - sourceAlpha));
      }
      if (alpha) alpha[i] = Math.round(sourceAlpha * 65535 + alpha[i]! * (1 - sourceAlpha));
    }
  });
}

function reflect(v: number, start: number, length: number): number {
  const period = 2 * length;
  const m = (((v - start) % period) + period) % period;
  return start + (m < length ? m : period - 1 - m);
}

/**
 * Draws an element's `backdrop-filter` into the canvas under it, before its own pixels go over: the canvas filtered,
 * mirrored at the edges of `shape` (Chrome's alpha for the element's border box) and laid over it where the element
 * shows it. `content` is the element's own capture; what it covers is left for it, so laying it over afterwards gives
 * content over filtered backdrop, both at the element's opacity.
 */
export function filterBackdropUnder(
  canvas: Buffer,
  width: number,
  height: number,
  transfer: CanvasTransfer,
  ops: readonly CssFilterOp[],
  shape: AlphaPlane,
  content: Uint8Array,
  alpha?: AlphaPlane,
): void {
  const box = coveredBox(shape, width, height);
  if (!box) return;
  const scale = encodedScale(transfer);
  withU16(canvas, (dst) => {
    const planes = loadPlanes(dst, alpha, grow(box, blurMargin(ops)), scale, (x, y) => {
      return reflect(y, box.y, box.h) * width + reflect(x, box.x, box.w);
    });
    for (const op of ops) runOp(op, planes, scale.max);
    const margin = box.x - planes.x;
    const pixel = new Float64Array(4);
    for (let i = 0; i < box.w * box.h; i++) {
      const [x, y] = [i % box.w, Math.floor(i / box.w)];
      const at = (box.y + y) * width + box.x + x;
      const weight = backdropShare(shape[at]! / 65535, content[at * 4 + 3]! / 255);
      if (weight <= 0) continue;
      planesPixel(planes, (y + margin) * planes.w + x + margin, scale, pixel);
      layOver(dst, alpha, at, pixel, weight);
    }
  });
}

/** How much filtered backdrop a pixel shows: its share of the border box that the element's own pixels leave. */
function backdropShare(shown: number, covered: number): number {
  return covered >= 1 ? 0 : Math.min(1, Math.max(0, (shown - covered) / (1 - covered)));
}

function layOver(
  dst: Uint16Array,
  alpha: AlphaPlane | undefined,
  at: number,
  pixel: Float64Array,
  weight: number,
): void {
  const keep = 1 - weight * pixel[3]!;
  for (let c = 0; c < 3; c++) {
    dst[at * 3 + c] = Math.round(weight * pixel[c]! + keep * dst[at * 3 + c]!);
  }
  if (alpha) alpha[at] = Math.round(weight * pixel[3]! * 65535 + keep * alpha[at]!);
}
