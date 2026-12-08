import { decodePng, encodePng } from "@hyperframes/engine/alpha-blit";
import type { Rgba } from "../commands/contrast-bg.js";

// Screenshots are measured here, in Node: nothing read from one goes back into the composition's page.

export interface FramePixels {
  width: number;
  height: number;
  data: Uint8Array;
}

export function framePixels(pngBase64: string): FramePixels {
  return decodePng(Buffer.from(pngBase64, "base64"));
}

/** `box` of the frame as a PNG, each pixel drawn `scale` times as wide and tall. */
export function cropFrame(
  { width, height, data }: FramePixels,
  box: { x: number; y: number; width: number; height: number },
  scale: number,
): Buffer {
  const left = Math.min(width - 1, Math.max(0, Math.floor(box.x)));
  const top = Math.min(height - 1, Math.max(0, Math.floor(box.y)));
  const cropWidth =
    (Math.max(left + 1, Math.min(width, Math.ceil(box.x + box.width))) - left) * scale;
  const cropHeight =
    (Math.max(top + 1, Math.min(height, Math.ceil(box.y + box.height))) - top) * scale;
  const pixels = new Uint8Array(cropWidth * cropHeight * 4);
  for (let y = 0; y < cropHeight; y++) {
    const from = ((top + Math.floor(y / scale)) * width + left) * 4;
    const row = y * cropWidth * 4;
    for (let x = 0; x < cropWidth; x++) {
      const at = from + Math.floor(x / scale) * 4;
      for (let c = 0; c < 4; c++) pixels[row + x * 4 + c] = data[at + c] ?? 0;
    }
  }
  return encodePng(cropWidth, cropHeight, pixels);
}

// A frame moved when enough pixels changed by more than render noise (antialiasing, dither) on some channel.
// ponytail: fewer than FRAME_MIN_CHANGED_PIXELS changed pixels reads as still; lower it for tinier motion.
const FRAME_CHANNEL_NOISE = 24;
const FRAME_MIN_CHANGED_PIXELS = 16;

/** Base64 PNG screenshots in, "did anything visible change" out. */
export function createFrameComparer(): (first: string, second: string) => boolean {
  // The first frame is usually a run's reference compared against many, so its decode is kept.
  let reference: { png: string; pixels: FramePixels } | undefined;
  return (first, second) => {
    if (first === second) return false;
    if (!first || !second) return true;
    if (reference?.png !== first) reference = { png: first, pixels: framePixels(first) };
    return pixelsDiffer(reference.pixels, framePixels(second));
  };
}

function pixelsDiffer(first: FramePixels, second: FramePixels): boolean {
  if (first.width !== second.width || first.height !== second.height) return true;
  return differsFrom(first, (offset) => second.data[offset] ?? 0);
}

export function isOneColor(frame: FramePixels, color: Rgba): boolean {
  return !differsFrom(frame, (offset) => color[offset % 4] ?? 0);
}

function differsFrom(frame: FramePixels, expected: (offset: number) => number): boolean {
  const { data } = frame;
  let changed = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (pixelChanged(data, expected, i) && ++changed >= FRAME_MIN_CHANGED_PIXELS) return true;
  }
  return false;
}

function pixelChanged(
  data: Uint8Array,
  expected: (offset: number) => number,
  start: number,
): boolean {
  for (let i = start; i < start + 4; i++) {
    if (Math.abs((data[i] ?? 0) - expected(i)) > FRAME_CHANNEL_NOISE) return true;
  }
  return false;
}

const BRIGHTNESS_NOISE = 12;

export function brightness({ data }: FramePixels): Uint8Array {
  const grey = new Uint8Array(data.length / 4);
  for (let at = 0; at < grey.length; at += 1) {
    grey[at] = ((data[at * 4] ?? 0) + (data[at * 4 + 1] ?? 0) + (data[at * 4 + 2] ?? 0)) / 3;
  }
  return grey;
}

/** The share of pixels whose brightness differs by more than render noise; 1 when the sizes differ. */
export function changedShare(first: Uint8Array, second: Uint8Array): number {
  if (first.length !== second.length) return 1;
  let changed = 0;
  for (let at = 0; at < first.length; at += 1) {
    if (Math.abs((first[at] ?? 0) - (second[at] ?? 0)) > BRIGHTNESS_NOISE) changed += 1;
  }
  return changed / first.length;
}
