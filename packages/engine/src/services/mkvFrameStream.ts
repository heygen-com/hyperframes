import type { Fps } from "@hyperframes/core";
import type { GpuEncoder } from "../utils/gpuEncoder.js";

const MKV_TIMESTAMP_SCALE_NS = 1_000;
const EBML_UNKNOWN_SIZE = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const MKV_SEGMENT_ID = Buffer.from([0x18, 0x53, 0x80, 0x67]);
const SIMPLE_BLOCK_HEADER = Buffer.from([0x81, 0x00, 0x00, 0x80]);

export interface MkvFrameDedupConfig {
  imageFormat: "jpeg" | "png";
  fps: Fps;
  width?: number;
  height?: number;
}

export function canUseMkvFrameDedup(
  options: {
    codec?: "h264" | "h265" | "vp9" | "prores";
    rawInputFormat?: string;
    videoLayer?: unknown;
    dedupFrames?: boolean;
  },
  gpuEncoder: GpuEncoder,
): boolean {
  if (options.dedupFrames === false) return false;
  if (options.rawInputFormat || options.videoLayer) return false;
  if (options.codec === "prores" || gpuEncoder === "vaapi") return false;
  return true;
}

export function frameTimestampMicros(frameIndex: number, fps: Fps): number {
  return Math.round((frameIndex * 1_000_000 * fps.den) / fps.num);
}

function ebmlSize(length: number): Buffer {
  if (length < 0x7f) return Buffer.from([0x80 | length]);
  if (length < 0x3fff) return Buffer.from([0x40 | (length >> 8), length & 0xff]);
  if (length < 0x1fffff) {
    return Buffer.from([0x20 | (length >> 16), (length >> 8) & 0xff, length & 0xff]);
  }
  if (length < 0x0fffffff) {
    return Buffer.from([
      0x10 | (length >>> 24),
      (length >>> 16) & 0xff,
      (length >>> 8) & 0xff,
      length & 0xff,
    ]);
  }
  const hi = Math.floor(length / 0x100000000);
  const lo = length >>> 0;
  return Buffer.from([
    0x08 | (hi & 0x07),
    (lo >>> 24) & 0xff,
    (lo >>> 16) & 0xff,
    (lo >>> 8) & 0xff,
    lo & 0xff,
  ]);
}

function ebmlElement(id: readonly number[], payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(id), ebmlSize(payload.length), payload]);
}

function ebmlUint(value: number): Buffer {
  if (value <= 0) return Buffer.from([0]);
  const bytes: number[] = [];
  let remaining = BigInt(value);
  while (remaining > 0n) {
    bytes.unshift(Number(remaining & 0xffn));
    remaining >>= 8n;
  }
  return Buffer.from(bytes);
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function parsePngDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

const JPEG_STANDALONE_MARKERS = new Set([0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7]);

function skipMarkerPadding(buffer: Buffer, offset: number): number {
  let pos = offset;
  while (pos < buffer.length && buffer[pos] === 0xff) pos++;
  return pos;
}

function readSofDimensions(
  buffer: Buffer,
  offset: number,
  segmentLength: number,
): { width: number; height: number } | null {
  if (segmentLength < 7) return null;
  const height = buffer.readUInt16BE(offset + 3);
  const width = buffer.readUInt16BE(offset + 5);
  return width > 0 && height > 0 ? { width, height } : null;
}

type JpegStep =
  | { kind: "done" }
  | { kind: "sof"; dims: { width: number; height: number } | null }
  | { kind: "next"; offset: number };

function stepJpegSegment(buffer: Buffer, offset: number): JpegStep {
  const pos = skipMarkerPadding(buffer, offset);
  if (pos >= buffer.length) return { kind: "done" };
  const marker = buffer[pos]!;
  if (marker === 0xd9 || marker === 0xda) return { kind: "done" };
  if (JPEG_STANDALONE_MARKERS.has(marker)) return { kind: "next", offset: pos + 1 };
  const lenOffset = pos + 1;
  const segmentLength = lenOffset + 2 <= buffer.length ? buffer.readUInt16BE(lenOffset) : 0;
  if (segmentLength < 2 || lenOffset + segmentLength > buffer.length) return { kind: "done" };
  if (JPEG_SOF_MARKERS.has(marker)) {
    return { kind: "sof", dims: readSofDimensions(buffer, lenOffset, segmentLength) };
  }
  return { kind: "next", offset: lenOffset + segmentLength };
}

function parseJpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < buffer.length && buffer[offset] === 0xff) {
    const step = stepJpegSegment(buffer, offset);
    if (step.kind === "done") return null;
    if (step.kind === "sof") return step.dims;
    offset = step.offset;
  }
  return null;
}

export function parseImageDimensions(
  buffer: Buffer,
  imageFormat: "jpeg" | "png",
): { width: number; height: number } | null {
  return imageFormat === "png" ? parsePngDimensions(buffer) : parseJpegDimensions(buffer);
}

function pngCodecPrivate(width: number, height: number): Buffer {
  const bih = Buffer.alloc(40);
  bih.writeUInt32LE(40, 0);
  bih.writeInt32LE(width, 4);
  bih.writeInt32LE(height, 8);
  bih.writeUInt16LE(1, 12);
  bih.writeUInt16LE(32, 14);
  bih.write("MPNG", 16, "ascii");
  return bih;
}

/** Streaming Matroska header with unknown segment size for stdin pipe input. */
export function buildMkvStreamHeader(config: MkvFrameDedupConfig, firstFrame?: Buffer): Buffer {
  const detected = firstFrame ? parseImageDimensions(firstFrame, config.imageFormat) : null;
  const width = detected?.width ?? config.width ?? 1920;
  const height = detected?.height ?? config.height ?? 1080;
  const defaultDurationNs = Math.round((1_000_000_000 * config.fps.den) / config.fps.num);

  const ebml = ebmlElement(
    [0x1a, 0x45, 0xdf, 0xa3],
    Buffer.concat([
      ebmlElement([0x42, 0x86], ebmlUint(1)),
      ebmlElement([0x42, 0xf7], ebmlUint(1)),
      ebmlElement([0x42, 0xf2], ebmlUint(4)),
      ebmlElement([0x42, 0xf3], ebmlUint(8)),
      ebmlElement([0x42, 0x82], Buffer.from("matroska")),
      ebmlElement([0x42, 0x87], ebmlUint(4)),
      ebmlElement([0x42, 0x85], ebmlUint(2)),
    ]),
  );
  const info = ebmlElement(
    [0x15, 0x49, 0xa9, 0x66],
    ebmlElement([0x2a, 0xd7, 0xb1], ebmlUint(MKV_TIMESTAMP_SCALE_NS)),
  );
  const video = ebmlElement(
    [0xe0],
    Buffer.concat([ebmlElement([0xb0], ebmlUint(width)), ebmlElement([0xba], ebmlUint(height))]),
  );
  const codecId = config.imageFormat === "png" ? "V_MS/VFW/FOURCC" : "V_MJPEG";
  const trackParts = [
    ebmlElement([0xd7], ebmlUint(1)),
    ebmlElement([0x73, 0xc5], ebmlUint(1)),
    ebmlElement([0x83], ebmlUint(1)),
    ebmlElement([0x23, 0xe3, 0x83], ebmlUint(defaultDurationNs)),
    // Override Matroska's implicit "eng" default so muxed containers match image2/image2pipe byte-for-byte.
    ebmlElement([0x22, 0xb5, 0x9c], Buffer.from("und")),
    ebmlElement([0x86], Buffer.from(codecId)),
  ];
  if (config.imageFormat === "png") {
    trackParts.push(ebmlElement([0x63, 0xa2], pngCodecPrivate(width, height)));
  }
  trackParts.push(video);
  const tracks = ebmlElement(
    [0x16, 0x54, 0xae, 0x6b],
    ebmlElement([0xae], Buffer.concat(trackParts)),
  );
  return Buffer.concat([ebml, MKV_SEGMENT_ID, EBML_UNKNOWN_SIZE, info, tracks]);
}

export function buildMkvFrameCluster(ptsMicros: number, frame: Buffer): Buffer {
  const simpleBlock = ebmlElement([0xa3], Buffer.concat([SIMPLE_BLOCK_HEADER, frame]));
  return ebmlElement(
    [0x1f, 0x43, 0xb6, 0x75],
    Buffer.concat([ebmlElement([0xe7], ebmlUint(ptsMicros)), simpleBlock]),
  );
}
