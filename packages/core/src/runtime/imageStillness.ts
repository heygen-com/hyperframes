import { parseAnimatedGifMetadata } from "../media/gif";

export type ImageStillness = "still" | "animated" | "pending" | "unknown";

export interface StillImageTracker {
  check(src: string): ImageStillness;
  dispose(): void;
}

interface ImageDecoderInstance {
  tracks: {
    ready: Promise<void>;
    selectedTrack: { frameCount?: number } | null;
  };
  close(): void;
}

interface ImageDecoderCtor {
  new (init: { data: Uint8Array; type: string }): ImageDecoderInstance;
  isTypeSupported(type: string): Promise<boolean>;
}

const MAX_CACHE_ENTRIES = 256;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  if (start + length > bytes.length) return "";
  let out = "";
  for (let i = start; i < start + length; i++) {
    out += String.fromCharCode(bytes[i] ?? 0);
  }
  return out;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function matchesBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function isAvifHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 12 || readAscii(bytes, 4, 4) !== "ftyp") return false;
  const boxEnd = Math.min(bytes.length, readU32BE(bytes, 0) || bytes.length);
  for (let offset = 8; offset + 4 <= boxEnd; offset += 4) {
    if (offset === 12) continue;
    const brand = readAscii(bytes, offset, 4);
    if (brand === "avif" || brand === "avis") return true;
  }
  return false;
}

export function sniffImageMimeType(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (matchesBytes(bytes, PNG_SIGNATURE)) return "image/png";
  const gifSig = readAscii(bytes, 0, 6);
  if (gifSig === "GIF87a" || gifSig === "GIF89a") return "image/gif";
  if (readAscii(bytes, 0, 4) === "RIFF" && readAscii(bytes, 8, 4) === "WEBP") {
    return "image/webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (isAvifHeader(bytes)) return "image/avif";
  return null;
}

function countPngFrames(bytes: Uint8Array): number | null {
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = readU32BE(bytes, offset);
    const type = readAscii(bytes, offset + 4, 4);
    const next = offset + 12 + length;
    if (next > bytes.length || next <= offset) return null;
    if (type === "acTL") {
      if (length < 8) return null;
      const numFrames = readU32BE(bytes, offset + 8);
      return numFrames > 0 ? numFrames : null;
    }
    if (type === "IDAT") return 1;
    offset = next;
  }
  return null;
}

interface WebpScanState {
  hasAnimFlag: boolean;
  anmfCount: number;
  seenSimpleStill: boolean;
}

function stepWebpChunk(
  bytes: Uint8Array,
  offset: number,
  fourCC: string,
  size: number,
  state: WebpScanState,
): boolean {
  if (fourCC === "VP8 " || fourCC === "VP8L") {
    state.seenSimpleStill = true;
    return true;
  }
  if (fourCC === "VP8X") {
    if (size < 10) return false;
    if (((bytes[offset + 8] ?? 0) & 0x02) !== 0) state.hasAnimFlag = true;
    return true;
  }
  if (fourCC === "ANIM") state.hasAnimFlag = true;
  if (fourCC === "ANMF") state.anmfCount += 1;
  return true;
}

function finishWebpScan(state: WebpScanState): number | null {
  if (state.hasAnimFlag) return state.anmfCount === 1 ? 1 : 2;
  return state.seenSimpleStill || state.anmfCount === 1 ? 1 : null;
}

function countWebpFrames(bytes: Uint8Array): number | null {
  const state: WebpScanState = { hasAnimFlag: false, anmfCount: 0, seenSimpleStill: false };
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const fourCC = readAscii(bytes, offset, 4);
    const size = readU32LE(bytes, offset + 4);
    if (offset + 8 + size > bytes.length) return state.hasAnimFlag ? 2 : null;
    if (!stepWebpChunk(bytes, offset, fourCC, size, state)) return null;
    if (state.anmfCount > 1) return state.anmfCount;
    offset += 8 + size + (size & 1);
  }
  return finishWebpScan(state);
}

export function decodedFrameCountFromBytes(bytes: Uint8Array): number | null {
  const mime = sniffImageMimeType(bytes);
  if (mime === "image/jpeg" || mime === "image/bmp") return 1;
  if (mime === "image/gif") return parseAnimatedGifMetadata(bytes)?.frameCount ?? null;
  if (mime === "image/png") return countPngFrames(bytes);
  if (mime === "image/webp") return countWebpFrames(bytes);
  return null;
}

function classifyFrameCount(count: number | null): "still" | "animated" | "unknown" {
  if (count === 1) return "still";
  if (count !== null && count > 1) return "animated";
  return "unknown";
}

function getImageDecoderCtor(): ImageDecoderCtor | null {
  const ctor = (globalThis as { ImageDecoder?: unknown }).ImageDecoder;
  return typeof ctor === "function" ? (ctor as ImageDecoderCtor) : null;
}

function normalizeMime(contentType: string | null): string | null {
  if (!contentType) return null;
  const base = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return base || null;
}

async function decodeFrameCountWithBrowser(
  bytes: Uint8Array,
  mime: string | null,
): Promise<number | null> {
  const ImageDecoderCtor = getImageDecoderCtor();
  if (!ImageDecoderCtor || !mime) return null;
  try {
    if (!(await ImageDecoderCtor.isTypeSupported(mime))) return null;
    const decoder = new ImageDecoderCtor({ data: bytes, type: mime });
    try {
      await decoder.tracks.ready;
      const count = decoder.tracks.selectedTrack?.frameCount;
      return typeof count === "number" && count > 0 ? count : null;
    } finally {
      decoder.close();
    }
  } catch {
    return null;
  }
}

export async function probeImageBytesStillness(
  bytes: Uint8Array,
  headerContentType: string | null = null,
): Promise<"still" | "animated" | "unknown"> {
  const mime = sniffImageMimeType(bytes) ?? normalizeMime(headerContentType);
  const browserCount = await decodeFrameCountWithBrowser(bytes, mime);
  if (browserCount !== null) return classifyFrameCount(browserCount);
  return classifyFrameCount(decodedFrameCountFromBytes(bytes));
}

function decodeBase64(b64: string): Uint8Array | null {
  if (typeof atob !== "function") return null;
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function decodeDataUri(src: string): {
  bytes: Uint8Array;
  headerMime: string | null;
  isPrefixOnly: boolean;
} | null {
  const comma = src.indexOf(",");
  if (comma === -1) return null;
  const meta = src.slice(5, comma);
  const payload = src.slice(comma + 1);
  const headerMime = normalizeMime(meta.replace(/;base64$/i, ""));
  if (/;base64$/i.test(meta)) {
    const clean = payload.replace(/\s+/g, "");
    const prefix = decodeBase64(clean.slice(0, 24));
    if (prefix) {
      const prefixMime = sniffImageMimeType(prefix);
      if (prefixMime === "image/jpeg" || prefixMime === "image/bmp") {
        return { bytes: prefix, headerMime, isPrefixOnly: true };
      }
    }
    const bytes = decodeBase64(clean);
    return bytes ? { bytes, headerMime, isPrefixOnly: false } : null;
  }
  try {
    const decoded = decodeURIComponent(payload);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i) & 0xff;
    return { bytes, headerMime, isPrefixOnly: false };
  } catch {
    return null;
  }
}

export function createStillImageTracker(): StillImageTracker {
  const cache = new Map<string, ImageStillness>();
  let disposed = false;

  const remember = (src: string, state: ImageStillness): ImageStillness => {
    if (cache.has(src)) cache.delete(src);
    else if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(src, state);
    return state;
  };

  const probeAsync = (
    src: string,
    load: () => Promise<{ bytes: Uint8Array; contentType: string | null } | null>,
  ): ImageStillness => {
    remember(src, "pending");
    void load()
      .then((loaded) =>
        loaded ? probeImageBytesStillness(loaded.bytes, loaded.contentType) : "unknown",
      )
      .catch(() => "unknown" as const)
      .then((result) => {
        if (!disposed) remember(src, result);
      });
    return "pending";
  };

  const checkDataUri = (src: string): ImageStillness => {
    const decoded = decodeDataUri(src);
    if (!decoded) return remember(src, "unknown");
    const syncCount = decodedFrameCountFromBytes(decoded.bytes);
    if (syncCount !== null) return remember(src, classifyFrameCount(syncCount));
    if (!decoded.isPrefixOnly && getImageDecoderCtor()) {
      return probeAsync(src, async () => ({
        bytes: decoded.bytes,
        contentType: decoded.headerMime,
      }));
    }
    return remember(src, "unknown");
  };

  const check = (src: string): ImageStillness => {
    if (!src || disposed) return "unknown";
    const cached = cache.get(src);
    if (cached !== undefined) return cached;
    if (src.startsWith("data:")) return checkDataUri(src);
    if (typeof fetch !== "function") return remember(src, "unknown");
    return probeAsync(src, async () => {
      const response = await fetch(src);
      if (!response.ok) return null;
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { bytes, contentType: response.headers?.get?.("content-type") ?? null };
    });
  };

  return {
    check,
    dispose: () => {
      disposed = true;
      cache.clear();
    },
  };
}
