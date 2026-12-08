import type { FramePixels } from "../utils/framePixels.js";
import { contrastRatio, requiredContrastRatio, type Rgb, type Rgba } from "./contrast-bg.js";
import {
  computeSampleRect,
  sampleGridPoints,
  type PixelRect,
  type Rect,
} from "./contrast-sample.js";

/** One text __contrastAuditPrepare hid: what the page knows about it before any pixel is read. */
export interface ContrastCandidate {
  selector: string;
  text: string;
  /** The fill, or each stop of a gradient fill: the weakest sets the ratio. */
  fills: Rgba[];
  stroke: Rgba | null;
  /** The backdrop where styles alone prove it, so no pixel is read. */
  knownBackdrop: Rgb | null;
  large: boolean;
  bbox: Rect;
}

/** Where a clipped shot sits in the frame. */
export interface TextRegion {
  clip: { x: number; y: number; width: number; height: number };
  frameWidth: number;
  frameHeight: number;
}

export interface ContrastMeasurement {
  ratio: number;
  wcagAA: boolean;
  large: boolean;
  fg: string;
  bg: string;
}

export function parseContrastCandidate(value: unknown): ContrastCandidate | null {
  if (typeof value !== "object" || value === null) return null;
  const { selector, text, fg, fgStops, stroke, ownBg, solidBg, large, bbox } = value as Record<
    string,
    unknown
  >;
  const fills = (Array.isArray(fgStops) ? fgStops : [fg]).map(rgba);
  const box = rect(bbox);
  if (typeof selector !== "string" || !selector || typeof text !== "string") return null;
  if (typeof large !== "boolean" || !box || !fills.every((fill) => fill !== null)) return null;
  return {
    selector,
    text,
    fills,
    stroke: rgba(stroke),
    knownBackdrop: opaque(rgba(ownBg)) ?? rgb(solidBg),
    large,
    bbox: box,
  };
}

/** The contrast of one text against what is behind its glyphs; null where that cannot be known. */
export function measureContrast(
  candidate: ContrastCandidate,
  pixels: FramePixels | null,
  region?: TextRegion,
): ContrastMeasurement | null {
  const bg = backdrop(candidate, pixels, region);
  if (!bg) return null;
  const { stroke, large } = candidate;
  const paints = candidate.fills.map((fill) => over(fill, bg));
  const [weakest] = paints.sort((a, b) => a.ratio - b.ratio);
  if (!weakest) return null;
  // A solid text stroke is visible glyph paint too: the stronger of fill and stroke decides.
  const outline = stroke && over(stroke, bg);
  const { color, ratio } = outline && outline.ratio > weakest.ratio ? outline : weakest;
  if (!Number.isFinite(ratio)) return null;
  return {
    ratio,
    wcagAA: ratio >= requiredContrastRatio(large),
    large,
    fg: `rgb(${color.join(",")})`,
    bg: `rgb(${bg.join(",")})`,
  };
}

function backdrop(
  { bbox, knownBackdrop }: ContrastCandidate,
  pixels: FramePixels | null,
  region: TextRegion | undefined,
): Rgb | null {
  const { clip, frameWidth, frameHeight } = region ?? wholeFrame(pixels);
  const box = computeSampleRect(bbox, frameWidth, frameHeight);
  if (!box || knownBackdrop) return box && knownBackdrop;
  return pixels && sampledColor(pixels, box, clip);
}

function wholeFrame(pixels: FramePixels | null): TextRegion {
  const { width, height } = pixels ?? { width: 0, height: 0 };
  return { clip: { x: 0, y: 0, width, height }, frameWidth: width, frameHeight: height };
}

function sampledColor(
  { data, width }: FramePixels,
  box: PixelRect,
  clip: TextRegion["clip"],
): Rgb | null {
  const offsets = sampleGridPoints(box).map(([x, y]) => ((y - clip.y) * width + (x - clip.x)) * 4);
  const channel = (index: number) => median(offsets.map((at) => data[at + index] ?? 0));
  // The editor supplies what a transparent backdrop shows, so its contrast cannot be known here.
  return channel(3) < 255 ? null : [channel(0), channel(1), channel(2)];
}

function over([r, g, b, alpha]: Rgba, bg: Rgb): { color: Rgb; ratio: number } {
  const mix = (paint: number, under: number) => Math.round(paint * alpha + under * (1 - alpha));
  const color: Rgb = [mix(r, bg[0]), mix(g, bg[1]), mix(b, bg[2])];
  return { color, ratio: +contrastRatio(color, bg).toFixed(2) };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function numbers(value: unknown, count: number): number[] | null {
  if (!Array.isArray(value) || value.length < count) return null;
  const read: unknown[] = value.slice(0, count);
  return read.every((entry) => typeof entry === "number" && Number.isFinite(entry))
    ? (read as number[])
    : null;
}

const rgba = (value: unknown) => numbers(value, 4) as Rgba | null;
const rgb = (value: unknown) => numbers(value, 3) as Rgb | null;
const opaque = (color: Rgba | null): Rgb | null =>
  color && color[3] >= 0.99 ? [color[0], color[1], color[2]] : null;

function rect(value: unknown): Rect | null {
  if (typeof value !== "object" || value === null) return null;
  const { x, y, w, h } = value as Record<string, unknown>;
  const read = numbers([x, y, w, h], 4);
  return read ? { x: read[0]!, y: read[1]!, w: read[2]!, h: read[3]! } : null;
}
