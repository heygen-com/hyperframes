/**
 * Alpha Blit — in-memory PNG decode + alpha compositing over rgb48le HDR frames.
 *
 * Replaces per-frame FFmpeg spawns for the two-pass HDR compositing path.
 * Uses only Node.js built-ins (zlib) — no additional dependencies.
 */

import { deflateSync, inflateSync } from "zlib";
import { chunkCrc32 } from "./crc32.js";

// ── PNG decoder ───────────────────────────────────────────────────────────────

/** Ceiling for user-supplied rgb48le images and their resampled layout buffers. */
export const MAX_RGB48LE_PIXELS = 8192 * 8192;
/** Chrome caps screenshots at 16384 px per side, so `decodePng` never needs more. */
const MAX_SCREENSHOT_PIXELS = 16384 * 16384;

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Checks the IHDR size before any allocation and inflates exactly the bytes it declares. */
function inflateScanlines(
  idatChunks: Buffer[],
  header: { width: number; height: number; bitDepth: number; colorType: number },
  caller: string,
  maxPixels: number,
): { decompressed: Buffer; bpp: number; stride: number } {
  const { width, height, bitDepth, colorType } = header;
  if (bitDepth !== 8 && bitDepth !== 16) {
    throw new Error(`${caller}: unsupported bit depth ${bitDepth} (expected 8 or 16)`);
  }
  if (width === 0 || height === 0 || width * height > maxPixels) {
    throw new Error(
      `${caller}: ${width}x${height} PNG is outside the supported size (max ${maxPixels} pixels)`,
    );
  }

  // Bytes per pixel: channels x bytes-per-channel
  const channels = colorType === 6 ? 4 : 3;
  const bpp = channels * (bitDepth / 8);
  const stride = width * bpp;
  const expectedLength = height * (stride + 1);

  let decompressed: Buffer;
  try {
    decompressed = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedLength });
  } catch (err) {
    throw new Error(
      `${caller}: image data does not inflate to ${expectedLength} bytes for ${width}x${height}`,
      { cause: err },
    );
  }
  if (decompressed.length !== expectedLength) {
    throw new Error(
      `${caller}: image data inflates to ${decompressed.length} bytes, expected ${expectedLength}`,
    );
  }
  return { decompressed, bpp, stride };
}

/**
 * Shared PNG chunk parsing + filter reconstruction.
 *
 * Verifies the PNG signature, iterates chunks to collect IHDR metadata and IDAT
 * payloads, decompresses with zlib, and reconstructs all 5 PNG filter types.
 *
 * Returns the defiltered pixel bytes (no filter-type prefix bytes) along with
 * IHDR fields so callers can convert to their target pixel format.
 */
function decodePngRaw(
  buf: Buffer,
  caller: string,
  maxPixels: number,
): { width: number; height: number; bitDepth: number; colorType: number; rawPixels: Buffer } {
  // Verify PNG signature
  if (
    buf[0] !== 137 ||
    buf[1] !== 80 ||
    buf[2] !== 78 ||
    buf[3] !== 71 ||
    buf[4] !== 13 ||
    buf[5] !== 10 ||
    buf[6] !== 26 ||
    buf[7] !== 10
  ) {
    throw new Error(`${caller}: not a PNG file`);
  }

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  const idatChunks: Buffer[] = [];

  while (pos + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(pos);
    const chunkType = buf.toString("ascii", pos + 4, pos + 8);
    const chunkData = buf.subarray(pos + 8, pos + 8 + chunkLen);

    if (chunkType === "IHDR") {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8] ?? 0;
      colorType = chunkData[9] ?? 0;
      interlace = chunkData[12] ?? 0;
      sawIhdr = true;
    } else if (chunkType === "IDAT") {
      idatChunks.push(Buffer.from(chunkData));
    } else if (chunkType === "IEND") {
      break;
    }

    pos += 12 + chunkLen; // length(4) + type(4) + data(chunkLen) + crc(4)
  }

  if (!sawIhdr) {
    throw new Error(`${caller}: PNG missing IHDR chunk`);
  }
  if (colorType !== 2 && colorType !== 6) {
    throw new Error(`${caller}: unsupported color type ${colorType} (expected 2=RGB or 6=RGBA)`);
  }
  if (interlace !== 0) {
    throw new Error(
      `${caller}: Adam7-interlaced PNGs are not supported (interlace method ${interlace})`,
    );
  }

  const { decompressed, bpp, stride } = inflateScanlines(
    idatChunks,
    { width, height, bitDepth, colorType },
    caller,
    maxPixels,
  );

  // Reconstruct filtered rows into a flat pixel buffer (no filter bytes)
  const rawPixels = Buffer.allocUnsafe(height * stride);
  const prevRow = new Uint8Array(stride);
  const currRow = new Uint8Array(stride);

  let srcPos = 0;

  for (let y = 0; y < height; y++) {
    const filterType = decompressed[srcPos++] ?? 0;
    const rawRow = decompressed.subarray(srcPos, srcPos + stride);
    srcPos += stride;

    switch (filterType) {
      case 0: // None
        currRow.set(rawRow);
        break;
      case 1: // Sub
        for (let x = 0; x < stride; x++) {
          currRow[x] = ((rawRow[x] ?? 0) + (x >= bpp ? (currRow[x - bpp] ?? 0) : 0)) & 0xff;
        }
        break;
      case 2: // Up
        for (let x = 0; x < stride; x++) {
          currRow[x] = ((rawRow[x] ?? 0) + (prevRow[x] ?? 0)) & 0xff;
        }
        break;
      case 3: // Average
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? (currRow[x - bpp] ?? 0) : 0;
          const up = prevRow[x] ?? 0;
          currRow[x] = ((rawRow[x] ?? 0) + Math.floor((left + up) / 2)) & 0xff;
        }
        break;
      case 4: // Paeth
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? (currRow[x - bpp] ?? 0) : 0;
          const up = prevRow[x] ?? 0;
          const upLeft = x >= bpp ? (prevRow[x - bpp] ?? 0) : 0;
          currRow[x] = ((rawRow[x] ?? 0) + paeth(left, up, upLeft)) & 0xff;
        }
        break;
      default:
        throw new Error(`${caller}: unknown filter type ${filterType} at row ${y}`);
    }

    rawPixels.set(currRow, y * stride);
    prevRow.set(currRow);
  }

  return { width, height, bitDepth, colorType, rawPixels };
}

/**
 * Decode a PNG buffer to raw RGBA pixel data (8-bit per channel).
 *
 * Supports color type 6 (RGBA) and color type 2 (RGB) at 8-bit depth,
 * non-interlaced. Chrome's Page.captureScreenshot always emits this format.
 *
 * Returns a Uint8Array of width*height*4 bytes in RGBA order.
 */
export function decodePng(buf: Buffer): { width: number; height: number; data: Uint8Array } {
  const { width, height, bitDepth, colorType, rawPixels } = decodePngRaw(
    buf,
    "decodePng",
    MAX_SCREENSHOT_PIXELS,
  );

  if (bitDepth !== 8) {
    throw new Error(`decodePng: unsupported bit depth ${bitDepth} (expected 8)`);
  }

  const output = new Uint8Array(width * height * 4);

  if (colorType === 6) {
    // RGBA — copy directly
    output.set(rawPixels);
  } else {
    // RGB → RGBA: set alpha to 255
    for (let i = 0; i < width * height; i++) {
      output[i * 4 + 0] = rawPixels[i * 3 + 0] ?? 0;
      output[i * 4 + 1] = rawPixels[i * 3 + 1] ?? 0;
      output[i * 4 + 2] = rawPixels[i * 3 + 2] ?? 0;
      output[i * 4 + 3] = 255;
    }
  }

  return { width, height, data: output };
}

// ── PNG encoder ──────────────────────────────────────────────────

/**
 * Intermediate frames are read once by the encoder and deleted, so encode speed matters
 * and compression ratio does not. Measured on a 1920x1080 frame: level 1 takes 214 ms for
 * 4.14 MiB against level 6's 293 ms for 3.98 MiB.
 */
const PNG_DEFLATE_LEVEL = 1;

function pngChunk(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length, 0);
  header.write(type, 4, "ascii");
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(chunkCrc32(type, body), 0);
  return Buffer.concat([header, body, trailer]);
}

/**
 * Encode 8-bit RGBA pixels as a PNG, the inverse of `decodePng`.
 *
 * Byte-identical for identical pixels: every scanline takes filter 0 and zlib runs at a
 * fixed level, so a render that samples the same instant twice produces the same file.
 */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const expected = width * height * 4;
  if (rgba.length !== expected) {
    throw new Error(
      `encodePng: expected ${expected} bytes for ${width}x${height}, got ${rgba.length}`,
    );
  }
  const stride = width * 4;
  const filtered = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    filtered[y * (stride + 1)] = 0;
    filtered.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(filtered, { level: PNG_DEFLATE_LEVEL })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ── 16-bit PNG decoder ────────────────────────────────────────────────────────

/**
 * Decode a 16-bit RGB PNG (from FFmpeg) to an rgb48le Buffer.
 *
 * FFmpeg's `-pix_fmt rgb48le -c:v png` produces 16-bit RGB PNGs.
 * PNG stores 16-bit values in big-endian; this function swaps to little-endian
 * for the streaming encoder's rgb48le input format.
 *
 * Supports colorType 2 (RGB) and 6 (RGBA) at 16-bit depth, non-interlaced.
 */
export function decodePngToRgb48le(buf: Buffer): { width: number; height: number; data: Buffer } {
  const { width, height, bitDepth, colorType, rawPixels } = decodePngRaw(
    buf,
    "decodePngToRgb48le",
    MAX_RGB48LE_PIXELS,
  );

  if (bitDepth !== 16) {
    throw new Error(`decodePngToRgb48le: unsupported bit depth ${bitDepth} (expected 16)`);
  }

  // 16-bit: 2 bytes per channel. RGB=6 bytes/pixel, RGBA=8 bytes/pixel
  const bpp = colorType === 6 ? 8 : 6;

  // Output: rgb48le = 3 channels x 2 bytes (LE) = 6 bytes/pixel
  const output = Buffer.allocUnsafe(width * height * 6);

  for (let y = 0; y < height; y++) {
    const dstBase = y * width * 6;
    const srcRowBase = y * width * bpp;
    for (let x = 0; x < width; x++) {
      const srcBase = srcRowBase + x * bpp;
      // PNG stores 16-bit as big-endian: [high, low]. Swap to little-endian: [low, high].
      output[dstBase + x * 6 + 0] = rawPixels[srcBase + 1] ?? 0; // R low
      output[dstBase + x * 6 + 1] = rawPixels[srcBase + 0] ?? 0; // R high
      output[dstBase + x * 6 + 2] = rawPixels[srcBase + 3] ?? 0; // G low
      output[dstBase + x * 6 + 3] = rawPixels[srcBase + 2] ?? 0; // G high
      output[dstBase + x * 6 + 4] = rawPixels[srcBase + 5] ?? 0; // B low
      output[dstBase + x * 6 + 5] = rawPixels[srcBase + 4] ?? 0; // B high
    }
  }

  return { width, height, data: output };
}

// ── sRGB → HDR color conversion ───────────────────────────────────────────────

/**
 * Build a 256-entry LUT: sRGB 8-bit value → HDR 16-bit signal value.
 *
 * Pipeline per channel: sRGB EOTF (decode gamma) → linear → HDR OETF → 16-bit.
 *
 * ## Convention
 *
 * "Linear" here means **scene light in [0, 1] relative to SDR reference white**
 * (not absolute nits). Both branches put SDR white at BT.2408 reference white,
 * below peak: HLG at 75% signal (the OETF takes peak-relative light, so it is
 * scaled first; no OOTF), PQ at 203 nits of the 10,000-nit peak.
 *
 * Note: converts the transfer function but not the color primaries (bt709 →
 * bt2020). For neutral/near-neutral content (text, UI) the gamut difference
 * is negligible.
 */
/** sRGB EOTF: an 8-bit signal value to linear light, 0 to 1 relative to SDR white. */
export function srgbByteToLinear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function buildSrgbToSignalLut(transfer: "hlg" | "pq" | "srgb"): Uint16Array {
  const lut = new Uint16Array(256);

  // HLG OETF constants (Rec. 2100)
  const hlgA = 0.17883277;
  const hlgB = 1 - 4 * hlgA;
  const hlgC = 0.5 - hlgA * Math.log(4 * hlgA);
  const hlgSdrWhite = (Math.exp((0.75 - hlgC) / hlgA) + hlgB) / 12;

  // PQ (SMPTE 2084) OETF constants
  const pqM1 = 0.1593017578125;
  const pqM2 = 78.84375;
  const pqC1 = 0.8359375;
  const pqC2 = 18.8515625;
  const pqC3 = 18.6875;
  const pqMaxNits = 10000.0;
  const sdrNits = 203.0;

  for (let i = 0; i < 256; i++) {
    if (transfer === "srgb") {
      lut[i] = i * 257;
      continue;
    }

    const linear = srgbByteToLinear(i);

    let signal: number;
    if (transfer === "hlg") {
      const scene = linear * hlgSdrWhite;
      signal = scene <= 1 / 12 ? Math.sqrt(3 * scene) : hlgA * Math.log(12 * scene - hlgB) + hlgC;
    } else {
      // PQ OETF: linear light (in SDR nits) → PQ signal
      const Lp = Math.max(0, (linear * sdrNits) / pqMaxNits);
      const Lm1 = Math.pow(Lp, pqM1);
      signal = Math.pow((pqC1 + pqC2 * Lm1) / (1.0 + pqC3 * Lm1), pqM2);
    }

    lut[i] = Math.min(65535, Math.round(signal * 65535));
  }

  return lut;
}

const SRGB_TO_SRGB_16 = buildSrgbToSignalLut("srgb");
const SRGB_TO_HLG = buildSrgbToSignalLut("hlg");
const SRGB_TO_PQ = buildSrgbToSignalLut("pq");

/** Select the correct sRGB→HDR LUT for the given transfer function. */
function getSrgbToSignalLut(transfer: "hlg" | "pq" | "srgb"): Uint16Array {
  if (transfer === "pq") return SRGB_TO_PQ;
  if (transfer === "hlg") return SRGB_TO_HLG;
  return SRGB_TO_SRGB_16;
}

// ── Alpha compositing ─────────────────────────────────────────────────────────

/**
 * Alpha-composite a DOM RGBA overlay (8-bit sRGB) onto an HDR canvas
 * (rgb48le) in-place.
 *
 * DOM pixels are converted from sRGB to the target HDR signal space (HLG or PQ)
 * before blending so the composited output is uniformly encoded. Without this
 * conversion, sRGB content appears orange/washed in HDR playback.
 *
 * @param domRgba   Raw RGBA pixel data from decodePng() — width*height*4 bytes
 * @param canvas    HDR canvas in rgb48le format — width*height*6 bytes, mutated in-place
 * @param width     Canvas width in pixels
 * @param height    Canvas height in pixels
 * @param transfer  HDR transfer function — selects the correct sRGB→HDR LUT
 */
/** A layered canvas's coverage, 0-65535 per pixel, beside its premultiplied rgb48le colour. */
export type AlphaPlane = Uint16Array;

/** "Over" for coverage: a layer covering `coverage` (0-1) of a pixel adds that much of what is left. */
function coverPixel(alpha: AlphaPlane | undefined, pixel: number, coverage: number): void {
  if (!alpha) return;
  alpha[pixel] = Math.round(coverage * 65535 + (alpha[pixel] ?? 0) * (1 - coverage));
}

function coverFromRgba(alpha: AlphaPlane | undefined, rgba: Uint8Array): void {
  if (!alpha) return;
  for (let i = 0; i < alpha.length; i++) {
    const a = rgba[i * 4 + 3] ?? 0;
    if (a > 0) coverPixel(alpha, i, a / 255);
  }
}

function coverRow(alpha: AlphaPlane | undefined, start: number, end: number): void {
  alpha?.fill(65535, start, end);
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function asAlignedU16(buf: Buffer, minElements: number): Uint16Array | null {
  if (!IS_LITTLE_ENDIAN || (buf.byteOffset & 1) !== 0 || (buf.byteLength & 1) !== 0) return null;
  const count = buf.byteLength >>> 1;
  if (count < minElements) return null;
  return new Uint16Array(buf.buffer, buf.byteOffset, count);
}

function blitRgba8OverRgb48leFast(
  domRgba: Uint8Array,
  c16: Uint16Array,
  pixelCount: number,
  lut: Uint16Array,
  alpha: AlphaPlane | undefined,
): void {
  const inlineAlpha = alpha !== undefined && alpha.length === pixelCount;
  if (alpha && !inlineAlpha) coverFromRgba(alpha, domRgba);
  for (let i = 0, s = 0, d = 0; i < pixelCount; i++, s += 4, d += 3) {
    const da = domRgba[s + 3]!;
    if (da === 0) continue;
    if (da === 255) {
      c16[d] = lut[domRgba[s]!]!;
      c16[d + 1] = lut[domRgba[s + 1]!]!;
      c16[d + 2] = lut[domRgba[s + 2]!]!;
      if (inlineAlpha) alpha[i] = 65535;
      continue;
    }
    const a = da / 255;
    const inv = 1 - a;
    if (inlineAlpha) alpha[i] = Math.round(a * 65535 + alpha[i]! * inv);
    c16[d] = Math.round(lut[domRgba[s]!]! * a + c16[d]! * inv);
    c16[d + 1] = Math.round(lut[domRgba[s + 1]!]! * a + c16[d + 1]! * inv);
    c16[d + 2] = Math.round(lut[domRgba[s + 2]!]! * a + c16[d + 2]! * inv);
  }
}

function readRgb16Le(buf: Buffer, offset: number): number {
  return (buf[offset] ?? 0) | ((buf[offset + 1] ?? 0) << 8);
}

function lutAt(lut: Uint16Array, domRgba: Uint8Array, offset: number): number {
  return lut[domRgba[offset] ?? 0] ?? 0;
}

function blitRgba8OverRgb48leFallback(
  domRgba: Uint8Array,
  canvas: Buffer,
  pixelCount: number,
  lut: Uint16Array,
  alpha: AlphaPlane | undefined,
): void {
  coverFromRgba(alpha, domRgba);
  for (let i = 0; i < pixelCount; i++) {
    const da = domRgba[i * 4 + 3] ?? 0;
    if (da === 0) continue;
    const domR = lutAt(lut, domRgba, i * 4);
    const domG = lutAt(lut, domRgba, i * 4 + 1);
    const domB = lutAt(lut, domRgba, i * 4 + 2);
    if (da === 255) {
      canvas.writeUInt16LE(domR, i * 6);
      canvas.writeUInt16LE(domG, i * 6 + 2);
      canvas.writeUInt16LE(domB, i * 6 + 4);
      continue;
    }
    const a = da / 255;
    const inv = 1 - a;
    canvas.writeUInt16LE(Math.round(domR * a + readRgb16Le(canvas, i * 6) * inv), i * 6);
    canvas.writeUInt16LE(Math.round(domG * a + readRgb16Le(canvas, i * 6 + 2) * inv), i * 6 + 2);
    canvas.writeUInt16LE(Math.round(domB * a + readRgb16Le(canvas, i * 6 + 4) * inv), i * 6 + 4);
  }
}

export function blitRgba8OverRgb48le(
  domRgba: Uint8Array,
  canvas: Buffer,
  width: number,
  height: number,
  transfer: "hlg" | "pq" | "srgb" = "hlg",
  alpha?: AlphaPlane,
): void {
  const pixelCount = width * height;
  const lut = getSrgbToSignalLut(transfer);
  const c16 = domRgba.length >= pixelCount * 4 ? asAlignedU16(canvas, pixelCount * 3) : null;
  if (c16) {
    blitRgba8OverRgb48leFast(domRgba, c16, pixelCount, lut, alpha);
    return;
  }
  blitRgba8OverRgb48leFallback(domRgba, canvas, pixelCount, lut, alpha);
}

// ── Rounded-rectangle mask ───────────────────────────────────────────────────

/** Anti-aliased alpha for a point at distance `dist` from a corner circle of radius `r`. */
function cornerAlpha(px: number, py: number, cx: number, cy: number, r: number): number {
  const dx = px - cx;
  const dy = py - cy;
  const dist = Math.sqrt(dx * dx + dy * dy);
  if (dist > r + 0.5) return 0;
  if (dist > r - 0.5) return r + 0.5 - dist;
  return 1;
}

/**
 * Compute the alpha (0.0–1.0) for a point inside a rounded rectangle.
 * Returns 1.0 for interior pixels, 0.0 for exterior, and a smooth
 * transition at the corner edges (1px anti-aliasing).
 *
 * @param px     X coordinate (continuous, e.g. pixel center or subpixel)
 * @param py     Y coordinate
 * @param w      Rectangle width
 * @param h      Rectangle height
 * @param radii  Corner radii [topLeft, topRight, bottomRight, bottomLeft]
 */
export function roundedRectAlpha(
  px: number,
  py: number,
  w: number,
  h: number,
  radii: [number, number, number, number],
): number {
  const [tl, tr, br, bl] = radii;
  if (px < tl && py < tl) return cornerAlpha(px, py, tl, tl, tl);
  if (px >= w - tr && py < tr) return cornerAlpha(px, py, w - tr, tr, tr);
  if (px >= w - br && py >= h - br) return cornerAlpha(px, py, w - br, h - br, br);
  if (px < bl && py >= h - bl) return cornerAlpha(px, py, bl, h - bl, bl);
  return 1;
}

// ── Positioned HDR region copy ────────────────────────────────────────────────

/**
 * Copy a rectangular region of an rgb48le source onto an rgb48le canvas
 * at position (dx, dy). Clips to canvas bounds. Optional opacity blending
 * (0.0–1.0) over existing canvas content.
 *
 * @param canvas       Destination rgb48le buffer (canvasWidth * canvasHeight * 6 bytes)
 * @param source       Source rgb48le buffer (sw * sh * 6 bytes)
 * @param dx           Destination X offset on canvas
 * @param dy           Destination Y offset on canvas
 * @param sw           Source width in pixels
 * @param sh           Source height in pixels
 * @param canvasWidth  Canvas width in pixels (needed for stride calculation)
 * @param canvasHeight Canvas height in pixels (used to clip the destination region)
 * @param opacity      Optional opacity 0.0–1.0 (default 1.0 = fully opaque copy)
 */
/** The share of a source pixel that lands: opacity, its rounded-corner mask and its own alpha; 0 skips it. */
function sourceCoverage(
  op: number,
  x: number,
  y: number,
  w: number,
  h: number,
  borderRadius: [number, number, number, number] | undefined,
  sourceAlpha: AlphaPlane | undefined,
): number {
  const mask = borderRadius ? roundedRectAlpha(x, y, w, h, borderRadius) : 1;
  const own = sourceAlpha ? (sourceAlpha[y * w + x] ?? 0) / 65535 : 1;
  return mask <= 0 ? 0 : op * mask * own;
}

/** The share of a canvas pixel a mask in canvas space lets through; 1 with no mask. */
function canvasShare(canvasMask: AlphaPlane | undefined, index: number): number {
  return canvasMask ? (canvasMask[index] ?? 0) / 65535 : 1;
}

/** Weighs four bilinear taps by their alpha so a transparent neighbour's colour never fringes an edge; returns the
 * covered share (1 with no alpha) and leaves the taps summing to 1. */
function weighByAlpha(
  taps: Float64Array,
  sourceAlpha: AlphaPlane | undefined,
  i00: number,
  i10: number,
  i01: number,
  i11: number,
): number {
  if (!sourceAlpha) return 1;
  taps[0] = taps[0]! * ((sourceAlpha[i00] ?? 0) / 65535);
  taps[1] = taps[1]! * ((sourceAlpha[i10] ?? 0) / 65535);
  taps[2] = taps[2]! * ((sourceAlpha[i01] ?? 0) / 65535);
  taps[3] = taps[3]! * ((sourceAlpha[i11] ?? 0) / 65535);
  const coverage = taps[0]! + taps[1]! + taps[2]! + taps[3]!;
  if (coverage > 0) for (let i = 0; i < 4; i++) taps[i] = taps[i]! / coverage;
  return coverage;
}

/** One rgb48le channel (byte offset `channel` in the pixel) sampled from four pixels by their weights. */
function bilinear(
  source: Buffer,
  off00: number,
  off10: number,
  off01: number,
  off11: number,
  w00: number,
  w10: number,
  w01: number,
  w11: number,
  channel: number,
): number {
  return (
    source.readUInt16LE(off00 + channel) * w00 +
    source.readUInt16LE(off10 + channel) * w10 +
    source.readUInt16LE(off01 + channel) * w01 +
    source.readUInt16LE(off11 + channel) * w11
  );
}

/** Writes `op` of an rgb48le colour over the canvas pixel at `dstOff`. */
function blendRgb48Pixel(
  canvas: Buffer,
  dstOff: number,
  r: number,
  g: number,
  b: number,
  op: number,
) {
  const keep = op >= 0.999 ? 0 : 1 - op;
  const mix = 1 - keep;
  canvas.writeUInt16LE(Math.round(r * mix + canvas.readUInt16LE(dstOff) * keep), dstOff);
  canvas.writeUInt16LE(Math.round(g * mix + canvas.readUInt16LE(dstOff + 2) * keep), dstOff + 2);
  canvas.writeUInt16LE(Math.round(b * mix + canvas.readUInt16LE(dstOff + 4) * keep), dstOff + 4);
}

export function blitRgb48leRegion(
  canvas: Buffer,
  source: Buffer,
  dx: number,
  dy: number,
  sw: number,
  sh: number,
  canvasWidth: number,
  canvasHeight: number,
  opacity?: number,
  borderRadius?: [number, number, number, number],
  alpha?: AlphaPlane,
  sourceAlpha?: AlphaPlane,
  canvasMask?: AlphaPlane,
): void {
  if (sw <= 0 || sh <= 0) return;

  const op = opacity ?? 1.0;
  if (op <= 0) return;

  const x0 = Math.max(0, dx);
  const y0 = Math.max(0, dy);
  const x1 = Math.min(canvasWidth, dx + sw);
  const y1 = Math.min(canvasHeight, dy + sh);
  if (x0 >= x1 || y0 >= y1) return;

  const clippedW = x1 - x0;
  const srcOffsetX = x0 - dx;
  const srcOffsetY = y0 - dy;

  const hasMask = borderRadius !== undefined;
  const perPixel = hasMask || sourceAlpha !== undefined || canvasMask !== undefined;

  if (op >= 0.999 && !perPixel) {
    for (let y = 0; y < y1 - y0; y++) {
      const srcRowOff = ((srcOffsetY + y) * sw + srcOffsetX) * 6;
      const dstRowOff = ((y0 + y) * canvasWidth + x0) * 6;
      source.copy(canvas, dstRowOff, srcRowOff, srcRowOff + clippedW * 6);
      const rowStart = (y0 + y) * canvasWidth + x0;
      coverRow(alpha, rowStart, rowStart + clippedW);
    }
  } else if (!perPixel) {
    const invOp = 1 - op;
    for (let y = 0; y < y1 - y0; y++) {
      let srcOff = ((srcOffsetY + y) * sw + srcOffsetX) * 6;
      let dstOff = ((y0 + y) * canvasWidth + x0) * 6;
      for (let x = 0; x < clippedW; x++) {
        const sr = source[srcOff]! | (source[srcOff + 1]! << 8);
        const sg = source[srcOff + 2]! | (source[srcOff + 3]! << 8);
        const sb = source[srcOff + 4]! | (source[srcOff + 5]! << 8);
        const dr = canvas[dstOff]! | (canvas[dstOff + 1]! << 8);
        const dg = canvas[dstOff + 2]! | (canvas[dstOff + 3]! << 8);
        const db = canvas[dstOff + 4]! | (canvas[dstOff + 5]! << 8);

        const r = (sr * op + dr * invOp + 0.5) | 0;
        const g = (sg * op + dg * invOp + 0.5) | 0;
        const b = (sb * op + db * invOp + 0.5) | 0;
        canvas[dstOff] = r & 0xff;
        canvas[dstOff + 1] = r >>> 8;
        canvas[dstOff + 2] = g & 0xff;
        canvas[dstOff + 3] = g >>> 8;
        canvas[dstOff + 4] = b & 0xff;
        canvas[dstOff + 5] = b >>> 8;
        coverPixel(alpha, dstOff / 6, op);

        srcOff += 6;
        dstOff += 6;
      }
    }
  } else {
    for (let y = 0; y < y1 - y0; y++) {
      for (let x = 0; x < clippedW; x++) {
        const effectiveOp = sourceCoverage(
          op,
          srcOffsetX + x,
          srcOffsetY + y,
          sw,
          sh,
          borderRadius,
          sourceAlpha,
        );
        const dstIndex = (y0 + y) * canvasWidth + x0 + x;
        const shown = effectiveOp * canvasShare(canvasMask, dstIndex);
        if (shown <= 0) continue;

        const srcOff = ((srcOffsetY + y) * sw + srcOffsetX + x) * 6;
        const dstOff = dstIndex * 6;
        coverPixel(alpha, dstIndex, Math.min(1, shown));

        blendRgb48Pixel(
          canvas,
          dstOff,
          source.readUInt16LE(srcOff),
          source.readUInt16LE(srcOff + 2),
          source.readUInt16LE(srcOff + 4),
          shown,
        );
      }
    }
  }
}

/**
 * Apply a 2D affine transform to an rgb48le source and composite onto a canvas.
 *
 * For each destination pixel, the inverse transform maps back to source coordinates.
 * Bilinear interpolation samples the 4 nearest source pixels for smooth scaling/rotation.
 *
 * @param canvas     Destination rgb48le buffer, mutated in-place
 * @param source     Source rgb48le buffer (srcW * srcH * 6 bytes)
 * @param matrix     CSS transform matrix [a, b, c, d, tx, ty]
 * @param srcW       Source width in pixels
 * @param srcH       Source height in pixels
 * @param canvasW    Canvas width in pixels
 * @param canvasH    Canvas height in pixels
 * @param opacity    Optional opacity 0.0–1.0 (default 1.0)
 */
export function blitRgb48leAffine(
  canvas: Buffer,
  source: Buffer,
  matrix: number[],
  srcW: number,
  srcH: number,
  canvasW: number,
  canvasH: number,
  opacity?: number,
  borderRadius?: [number, number, number, number],
  alpha?: AlphaPlane,
  sourceAlpha?: AlphaPlane,
  canvasMask?: AlphaPlane,
): void {
  const a = matrix[0];
  const b = matrix[1];
  const c = matrix[2];
  const d = matrix[3];
  const tx = matrix[4];
  const ty = matrix[5];
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    tx === undefined ||
    ty === undefined
  )
    return;

  // Invert the 2x2 part of the affine matrix
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-10) return; // degenerate matrix

  const invA = d / det;
  const invB = -b / det;
  const invC = -c / det;
  const invD = a / det;
  const invTx = -(invA * tx + invC * ty);
  const invTy = -(invB * tx + invD * ty);

  const op = opacity ?? 1.0;
  if (op <= 0) return;

  const hasMask = borderRadius !== undefined;
  const taps = new Float64Array(4);

  // Compute bounding box of transformed source on canvas
  const corners = [
    [tx, ty],
    [a * srcW + tx, b * srcW + ty],
    [c * srcH + tx, d * srcH + ty],
    [a * srcW + c * srcH + tx, b * srcW + d * srcH + ty],
  ];
  let minX = canvasW,
    maxX = 0,
    minY = canvasH,
    maxY = 0;
  for (const corner of corners) {
    const cx = corner[0] ?? 0;
    const cy = corner[1] ?? 0;
    if (cx < minX) minX = cx;
    if (cx > maxX) maxX = cx;
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;
  }
  const startX = Math.max(0, Math.floor(minX));
  const endX = Math.min(canvasW, Math.ceil(maxX));
  const startY = Math.max(0, Math.floor(minY));
  const endY = Math.min(canvasH, Math.ceil(maxY));

  for (let dy = startY; dy < endY; dy++) {
    for (let dx = startX; dx < endX; dx++) {
      const sx = invA * dx + invC * dy + invTx;
      const sy = invB * dx + invD * dy + invTy;

      if (sx < 0 || sy < 0 || sx >= srcW || sy >= srcH) continue;

      // Apply rounded-rect mask in source coordinates
      let effectiveOp = op;
      if (hasMask) {
        const ma = roundedRectAlpha(sx, sy, srcW, srcH, borderRadius);
        if (ma <= 0) continue;
        effectiveOp *= ma;
      }

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const x1 = Math.min(x0 + 1, srcW - 1);
      const y1 = Math.min(y0 + 1, srcH - 1);

      const off00 = (y0 * srcW + x0) * 6;
      const off10 = (y0 * srcW + x1) * 6;
      const off01 = (y1 * srcW + x0) * 6;
      const off11 = (y1 * srcW + x1) * 6;

      taps[0] = (1 - fx) * (1 - fy);
      taps[1] = fx * (1 - fy);
      taps[2] = (1 - fx) * fy;
      taps[3] = fx * fy;
      const coverage = weighByAlpha(
        taps,
        sourceAlpha,
        y0 * srcW + x0,
        y0 * srcW + x1,
        y1 * srcW + x0,
        y1 * srcW + x1,
      );
      if (coverage <= 0) continue;
      effectiveOp *= coverage * canvasShare(canvasMask, dy * canvasW + dx);
      const w00 = taps[0]!;
      const w10 = taps[1]!;
      const w01 = taps[2]!;
      const w11 = taps[3]!;

      const sr = bilinear(source, off00, off10, off01, off11, w00, w10, w01, w11, 0);
      const sg = bilinear(source, off00, off10, off01, off11, w00, w10, w01, w11, 2);
      const sb = bilinear(source, off00, off10, off01, off11, w00, w10, w01, w11, 4);

      const dstOff = (dy * canvasW + dx) * 6;
      coverPixel(alpha, dy * canvasW + dx, Math.min(1, effectiveOp));

      blendRgb48Pixel(canvas, dstOff, sr, sg, sb, effectiveOp);
    }
  }
}

/**
 * CSS `object-fit` values supported by the HDR image/video resampler.
 *
 * Matches the CSS spec subset that browsers actually render for replaced
 * elements (`<img>`, `<video>`). `scale-down` is normalized to whichever of
 * `none` or `contain` produces the smaller rendered size, mirroring the spec.
 */
export type ObjectFit = "fill" | "cover" | "contain" | "none" | "scale-down";

/**
 * Parse a single axis of a CSS `object-position` string into a fraction of
 * the slack space along that axis. Percentages may lie outside `[0, 1]`.
 *
 * Defaults to 0.5 (centered) for unrecognized inputs to match CSS, which
 * resolves invalid `object-position` values to the initial value (`50% 50%`).
 */
/** A single axis of `object-position`: a fraction of the slack space, or an absolute length. */
type ObjectPositionAxis = { kind: "fraction"; value: number } | { kind: "px"; value: number };

function parseObjectPositionAxis(value: string, _axis: "x" | "y"): ObjectPositionAxis {
  const lower = value.trim().toLowerCase();
  if (lower === "left" || lower === "top") return { kind: "fraction", value: 0 };
  if (lower === "right" || lower === "bottom") return { kind: "fraction", value: 1 };
  if (lower === "center" || lower === "") return { kind: "fraction", value: 0.5 };
  if (lower.endsWith("%")) {
    const pct = parseFloat(lower) / 100;
    return { kind: "fraction", value: Number.isFinite(pct) ? pct : 0.5 };
  }
  // A length is an offset from the box's leading edge, not a fraction of the
  // slack space: `object-position: 300px 50%` puts the content's left edge at
  // x=300, which is what the browser paints.
  if (lower.endsWith("px")) {
    const px = parseFloat(lower);
    return Number.isFinite(px) ? { kind: "px", value: px } : { kind: "fraction", value: 0.5 };
  }
  return { kind: "fraction", value: 0.5 };
}

/**
 * Parse a CSS `object-position` string like `"50% 50%"`, `"center top"`, or
 * `"25% 75%"` into fractions for X and Y, preserving percentages outside `[0, 1]`.
 *
 * The fractions express how the slack space (the portion of the layout box
 * not covered by the rendered content) should be distributed between the
 * leading and trailing edges. `0` aligns to the left/top, `1` to the
 * right/bottom, `0.5` (the default) centers the content.
 */
function parseObjectPosition(css: string | undefined): {
  x: ObjectPositionAxis;
  y: ObjectPositionAxis;
} {
  if (!css || !css.trim())
    return { x: { kind: "fraction", value: 0.5 }, y: { kind: "fraction", value: 0.5 } };
  const tokens = css.trim().split(/\s+/);
  if (tokens.length === 1) {
    const single = tokens[0] ?? "";
    const lower = single.trim().toLowerCase();
    // A lone vertical keyword means 50% on x, not a left-edge x position.
    if (lower === "top" || lower === "bottom") {
      return { x: { kind: "fraction", value: 0.5 }, y: parseObjectPositionAxis(single, "y") };
    }
    const v = parseObjectPositionAxis(single, "x");
    return { x: v, y: { kind: "fraction", value: 0.5 } };
  }
  return {
    x: parseObjectPositionAxis(tokens[0] ?? "", "x"),
    y: parseObjectPositionAxis(tokens[1] ?? "", "y"),
  };
}

/**
 * Compute the rendered rectangle for an `object-fit` value.
 *
 * Returns the destination box (`dx`, `dy`, `dw`, `dh`) where the source image
 * lands inside the layout box. For `cover` the rectangle extends past the
 * layout box on the crop axis; the resampler clamps that overflow to the
 * destination buffer bounds.
 */
function computeObjectFitRect(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  fit: ObjectFit,
  pos: { x: ObjectPositionAxis; y: ObjectPositionAxis },
): { dx: number; dy: number; dw: number; dh: number } {
  let renderedW = dstW;
  let renderedH = dstH;
  if (fit === "fill") {
    return { dx: 0, dy: 0, dw: dstW, dh: dstH };
  }
  if (fit === "none") {
    renderedW = srcW;
    renderedH = srcH;
  } else if (fit === "scale-down") {
    // Pick the smaller of `none` and `contain` rendered sizes.
    const scale = Math.min(dstW / srcW, dstH / srcH, 1);
    renderedW = srcW * scale;
    renderedH = srcH * scale;
  } else if (fit === "cover") {
    const scale = Math.max(dstW / srcW, dstH / srcH);
    renderedW = srcW * scale;
    renderedH = srcH * scale;
  } else {
    // contain
    const scale = Math.min(dstW / srcW, dstH / srcH);
    renderedW = srcW * scale;
    renderedH = srcH * scale;
  }
  const dx = pos.x.kind === "px" ? pos.x.value : (dstW - renderedW) * pos.x.value;
  const dy = pos.y.kind === "px" ? pos.y.value : (dstH - renderedH) * pos.y.value;
  return { dx, dy, dw: renderedW, dh: renderedH };
}

/**
 * Resample an `rgb48le` image buffer into a destination box of `dstW × dstH`,
 * honoring CSS `object-fit` and `object-position` semantics.
 *
 * Used at HDR-image setup so the per-frame blit can treat the buffer as if it
 * were sized to the element's layout box, mirroring how browsers render
 * `<img object-fit:…>` for SDR content. Pixels that fall outside the rendered
 * rectangle (the letterboxed/pillarboxed area for `contain` and `none`) are
 * filled with opaque black, matching the default background for replaced
 * elements without a transparent canvas.
 *
 * Sampling is bilinear, which is what `blitRgb48leAffine` already uses for
 * its on-canvas affine scale, so a one-time resample here matches the visual
 * quality the rest of the pipeline produces.
 *
 * Returns the source buffer unchanged when `dstW === srcW && dstH === srcH`
 * and `fit === "fill"`, so callers can call this unconditionally without
 * paying for an unnecessary copy.
 */
export function resampleRgb48leObjectFit(
  source: Buffer,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  fit: ObjectFit = "fill",
  objectPosition?: string,
): Buffer {
  if (srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) {
    return source;
  }
  if (fit === "fill" && srcW === dstW && srcH === dstH) {
    return source;
  }
  if (dstW * dstH > MAX_RGB48LE_PIXELS) {
    throw new Error(
      `resampleRgb48leObjectFit: ${dstW}x${dstH} target exceeds the ${MAX_RGB48LE_PIXELS}-pixel limit`,
    );
  }

  const pos = parseObjectPosition(objectPosition);
  const rect = computeObjectFitRect(srcW, srcH, dstW, dstH, fit, pos);
  const dst = Buffer.alloc(dstW * dstH * 6); // pre-zeroed → opaque black background

  const stride = dstW * 6;
  // For each destination pixel that lies inside the rendered rect, sample
  // the source bilinearly. Pixels outside the rect are left as the
  // pre-zeroed black background (letterbox/pillarbox area).
  const xMin = Math.max(0, Math.floor(rect.dx));
  const yMin = Math.max(0, Math.floor(rect.dy));
  const xMax = Math.min(dstW, Math.ceil(rect.dx + rect.dw));
  const yMax = Math.min(dstH, Math.ceil(rect.dy + rect.dh));

  if (rect.dw <= 0 || rect.dh <= 0) {
    return dst;
  }

  const invScaleX = srcW / rect.dw;
  const invScaleY = srcH / rect.dh;

  for (let dy = yMin; dy < yMax; dy++) {
    const rowOff = dy * stride;
    const sy = (dy + 0.5 - rect.dy) * invScaleY - 0.5;
    const syc = Math.max(0, Math.min(srcH - 1, sy));
    const y0 = Math.floor(syc);
    const y1 = Math.min(y0 + 1, srcH - 1);
    const fy = syc - y0;
    const ify = 1 - fy;

    for (let dx = xMin; dx < xMax; dx++) {
      const sx = (dx + 0.5 - rect.dx) * invScaleX - 0.5;
      const sxc = Math.max(0, Math.min(srcW - 1, sx));
      const x0 = Math.floor(sxc);
      const x1 = Math.min(x0 + 1, srcW - 1);
      const fx = sxc - x0;
      const ifx = 1 - fx;

      const off00 = (y0 * srcW + x0) * 6;
      const off10 = (y0 * srcW + x1) * 6;
      const off01 = (y1 * srcW + x0) * 6;
      const off11 = (y1 * srcW + x1) * 6;

      const w00 = ifx * ify;
      const w10 = fx * ify;
      const w01 = ifx * fy;
      const w11 = fx * fy;

      const r = bilinear(source, off00, off10, off01, off11, w00, w10, w01, w11, 0);
      const g = bilinear(source, off00, off10, off01, off11, w00, w10, w01, w11, 2);
      const b = bilinear(source, off00, off10, off01, off11, w00, w10, w01, w11, 4);

      const dstOff = rowOff + dx * 6;
      dst.writeUInt16LE(Math.round(r), dstOff);
      dst.writeUInt16LE(Math.round(g), dstOff + 2);
      dst.writeUInt16LE(Math.round(b), dstOff + 4);
    }
  }

  return dst;
}

/**
 * Coerce a CSS `object-fit` value to the supported subset. Anything else
 * (including `inherit`, `initial`, the empty string, or vendor-prefixed
 * values) collapses to `"fill"` — the CSS default for replaced elements.
 */
export function normalizeObjectFit(value: string | undefined): ObjectFit {
  switch ((value ?? "").trim().toLowerCase()) {
    case "cover":
      return "cover";
    case "contain":
      return "contain";
    case "none":
      return "none";
    case "scale-down":
      return "scale-down";
    default:
      return "fill";
  }
}

/**
 * Parse a CSS `matrix(a,b,c,d,e,f)` or `matrix3d(...)` string into a 6-element
 * 2D affine array.
 *
 * Returns null for `"none"`, empty input, or syntactically malformed values.
 *
 * The returned array maps to the CSS matrix: [a, b, c, d, tx, ty] where:
 *   | a  c  tx |     (a=scaleX, b=skewY, c=skewX, d=scaleY, tx/ty=translate)
 *   | b  d  ty |
 *   | 0  0  1  |
 *
 * `matrix3d` is the default output of `DOMMatrix.toString()` whenever any
 * ancestor in the chain has used a 3D transform — most importantly GSAP's
 * default `force3D: true`, which converts `translate(...)` into
 * `translate3d(..., 0)` and surfaces as `matrix3d(...)` even for purely 2D
 * animations. Without explicit handling we'd silently drop every transform
 * driven by GSAP. The 16 values are in column-major order:
 *
 *   matrix3d(m11, m12, m13, m14, m21, m22, m23, m24, m31, m32, m33, m34,
 *            m41, m42, m43, m44)
 *
 * The 2D affine corresponds to indices 0, 1, 4, 5, 12, 13 (m11, m12, m21,
 * m22, m41, m42). Z, perspective, and out-of-plane rotation components are
 * dropped — for true 3D transforms the resulting 2D projection is only
 * approximate, but for the GSAP `force3D: true` flat-matrix case it is exact.
 *
 * When a `matrix3d` arrives with Z-significant components (m13, m23, m31,
 * m32, m34, m43 != 0 or m33 != 1) we emit a one-time `console.warn` so
 * authors using real 3D transforms know the engine path is silently
 * flattening their scene rather than failing it.
 */
export function parseTransformMatrix(css: string): number[] | null {
  if (!css || css === "none") return null;

  // The captures already include whitespace; overlapping whitespace quantifiers
  // cause excessive backtracking on malformed input. Number handles the spaces.
  const match2d = css.match(/^matrix\(([^,]+),([^,]+),([^,]+),([^,]+),([^,]+),([^,)]+)\)$/);
  if (match2d) {
    const values = match2d.slice(1, 7).map(Number);
    if (!values.every(Number.isFinite)) return null;
    return values;
  }

  const match3d = css.match(/^matrix3d\(([^)]+)\)$/);
  if (match3d) {
    const raw = match3d[1];
    if (!raw) return null;
    const parts = raw.split(",").map((s) => Number(s.trim()));
    if (parts.length !== 16 || !parts.every(Number.isFinite)) return null;
    // 3D-significance check: a flat 2D transform expressed as matrix3d has
    // a3=b3=c1=c2=d1=d2=d3=0, c3=1, d4=1. Any deviation means the composition
    // is using real 3D (perspective, rotateX/Y) which the engine path can't
    // represent — we project to 2D and the visual will silently drop depth.
    // Warn once per process so authors don't get a misleading "looks fine in
    // studio, broken in render" experience without any signal. Z translation
    // (c4 = parts[14]) is intentionally dropped by the 2D projection below
    // and does NOT trigger this warning — that's the GSAP `force3D: true`
    // happy path.
    warnIfZSignificant(parts);
    // Extract column-major 2D affine: m11, m12, m21, m22, m41, m42.
    return [
      parts[0] as number,
      parts[1] as number,
      parts[4] as number,
      parts[5] as number,
      parts[12] as number,
      parts[13] as number,
    ];
  }

  return null;
}

let warnedZSignificant = false;
const Z_EPSILON = 1e-6;

function warnIfZSignificant(parts: number[]): void {
  if (warnedZSignificant) return;
  // CSS matrix3d() is column-major:
  //   matrix3d(a1, b1, c1, d1, a2, b2, c2, d2, a3, b3, c3, d3, a4, b4, c4, d4)
  // laid out as:
  //   | a1 a2 a3 a4 |   | parts[0]  parts[4]  parts[8]  parts[12] |
  //   | b1 b2 b3 b4 | = | parts[1]  parts[5]  parts[9]  parts[13] |
  //   | c1 c2 c3 c4 |   | parts[2]  parts[6]  parts[10] parts[14] |
  //   | d1 d2 d3 d4 |   | parts[3]  parts[7]  parts[11] parts[15] |
  //
  // For a flat 2D transform — the only thing this engine path can render
  // faithfully — we expect:
  //   a3 = b3 = c1 = c2 = 0   (no XZ/YZ rotation coupling)
  //   c3 = 1                  (no Z scaling)
  //   d1 = d2 = d3 = 0        (no perspective)
  //   d4 = 1                  (no homogeneous scaling)
  // Z translation (c4 = parts[14]) is explicitly dropped by the 2D affine
  // extraction below — that's the whole point of supporting GSAP's
  // `force3D: true` translate3d(x, y, 0) emission — so it is NOT flagged.
  const a3 = parts[8] ?? 0;
  const b3 = parts[9] ?? 0;
  const c1 = parts[2] ?? 0;
  const c2 = parts[6] ?? 0;
  const c3 = parts[10] ?? 1;
  const d1 = parts[3] ?? 0;
  const d2 = parts[7] ?? 0;
  const d3 = parts[11] ?? 0;
  const d4 = parts[15] ?? 1;
  if (
    Math.abs(a3) > Z_EPSILON ||
    Math.abs(b3) > Z_EPSILON ||
    Math.abs(c1) > Z_EPSILON ||
    Math.abs(c2) > Z_EPSILON ||
    Math.abs(c3 - 1) > Z_EPSILON ||
    Math.abs(d1) > Z_EPSILON ||
    Math.abs(d2) > Z_EPSILON ||
    Math.abs(d3) > Z_EPSILON ||
    Math.abs(d4 - 1) > Z_EPSILON
  ) {
    warnedZSignificant = true;
    console.warn(
      `[alphaBlit] parseTransformMatrix received a matrix3d with non-trivial 3D components ` +
        `(a3=${a3}, b3=${b3}, c1=${c1}, c2=${c2}, c3=${c3}, d1=${d1}, d2=${d2}, d3=${d3}, d4=${d4}). ` +
        `The engine projects 3D transforms to 2D (m11, m12, m21, m22, m41, m42) and silently ` +
        `discards perspective and out-of-plane rotation. If your composition uses real 3D ` +
        `(rotateX/Y, perspective), the rendered output will not match the studio preview. ` +
        `Z translation (translateZ) is dropped by design and does not trigger this warning. ` +
        `This warning is emitted once per process.`,
    );
  }
}

// ── Alpha plane through a transition and into the encoder ────────────────────

/** Write the plane as grey rgb48le so a transition can move it with the colour. */
export function alphaPlaneToGrey(alpha: AlphaPlane, grey: Buffer): void {
  for (let i = 0; i < alpha.length; i++) {
    const a = alpha[i] ?? 0;
    grey.writeUInt16LE(a, i * 6);
    grey.writeUInt16LE(a, i * 6 + 2);
    grey.writeUInt16LE(a, i * 6 + 4);
  }
}

function greyToAlphaPlaneFast(g16: Uint16Array, alpha: AlphaPlane, c16: Uint16Array): number {
  const count = alpha.length;
  let clamped = 0;
  for (let i = 0, p = 0; i < count; i++, p += 3) {
    const g0 = g16[p]!;
    const g1 = g16[p + 1]!;
    const g2 = g16[p + 2]!;
    const a = Math.max(g0, g1, g2);
    alpha[i] = a;
    for (let c = 0; c < 3; c++) {
      if (c16[p + c]! > a) {
        c16[p + c] = a;
        clamped++;
      }
    }
  }
  return clamped;
}

/**
 * Alpha is the max of the transitioned grey's channels: it covers each colour channel a channel
 * split moved the same way. Colour above it (a non-linear effect) is clamped; returns the count.
 */
export function greyToAlphaPlane(grey: Buffer, alpha: AlphaPlane, colour: Buffer): number {
  const count = alpha.length;
  const g16 = asAlignedU16(grey, count * 3);
  const c16 = asAlignedU16(colour, count * 3);
  if (g16 && c16) return greyToAlphaPlaneFast(g16, alpha, c16);
  let clamped = 0;
  for (let i = 0; i < count; i++) {
    const a = Math.max(
      grey.readUInt16LE(i * 6),
      grey.readUInt16LE(i * 6 + 2),
      grey.readUInt16LE(i * 6 + 4),
    );
    alpha[i] = a;
    for (let c = 0; c < 6; c += 2) {
      if (colour.readUInt16LE(i * 6 + c) > a) {
        colour.writeUInt16LE(a, i * 6 + c);
        clamped++;
      }
    }
  }
  return clamped;
}

/** Splits an rgba64le frame into rgb48le colour and its alpha plane. */
export function splitRgba64le(rgba: Buffer, colour: Buffer, alpha: AlphaPlane): void {
  const count = alpha.length;
  const r16 = asAlignedU16(rgba, count * 4);
  const c16 = asAlignedU16(colour, count * 3);
  if (r16 && c16) {
    for (let i = 0, s = 0, d = 0; i < count; i++, s += 4, d += 3) {
      c16[d] = r16[s]!;
      c16[d + 1] = r16[s + 1]!;
      c16[d + 2] = r16[s + 2]!;
      alpha[i] = r16[s + 3]!;
    }
    return;
  }
  for (let i = 0; i < count; i++) {
    rgba.copy(colour, i * 6, i * 8, i * 8 + 6);
    alpha[i] = rgba.readUInt16LE(i * 8 + 6);
  }
}

function unpremultiplyChannel(v: number, a: number): number {
  const scaled = Math.round((v * 65535) / a);
  return scaled > 65535 ? 65535 : scaled;
}

function premultipliedToRgba64leFast(c16: Uint16Array, alpha: AlphaPlane, o16: Uint16Array): void {
  const count = alpha.length;
  for (let i = 0, s = 0, d = 0; i < count; i++, s += 3, d += 4) {
    const a = alpha[i]!;
    if (a === 65535) {
      o16[d] = c16[s]!;
      o16[d + 1] = c16[s + 1]!;
      o16[d + 2] = c16[s + 2]!;
      o16[d + 3] = 65535;
    } else if (a === 0) {
      o16[d] = 0;
      o16[d + 1] = 0;
      o16[d + 2] = 0;
      o16[d + 3] = 0;
    } else {
      o16[d] = unpremultiplyChannel(c16[s]!, a);
      o16[d + 1] = unpremultiplyChannel(c16[s + 1]!, a);
      o16[d + 2] = unpremultiplyChannel(c16[s + 2]!, a);
      o16[d + 3] = a;
    }
  }
}

/** Straight-alpha rgba64le for the encoder (ProRes 4444 and VP9 alpha take straight alpha). */
export function premultipliedToRgba64le(colour: Buffer, alpha: AlphaPlane, out: Buffer): void {
  const count = alpha.length;
  const c16 = asAlignedU16(colour, count * 3);
  const o16 = asAlignedU16(out, count * 4);
  if (c16 && o16) {
    premultipliedToRgba64leFast(c16, alpha, o16);
    return;
  }
  for (let i = 0; i < count; i++) {
    const a = alpha[i] ?? 0;
    for (let c = 0; c < 3; c++) {
      const v =
        a === 0 ? 0 : Math.min(65535, Math.round((colour.readUInt16LE(i * 6 + c * 2) * 65535) / a));
      out.writeUInt16LE(v, i * 8 + c * 2);
    }
    out.writeUInt16LE(a, i * 8 + 6);
  }
}
