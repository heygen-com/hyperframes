/** Shared RIFF chunk traversal and WAV format-tag resolution. */

import { createReadStream, createWriteStream, statSync, unlinkSync } from "node:fs";
import type { Writable } from "node:stream";

export interface RiffChunk {
  /** Four ASCII characters: `fmt `, `data`, `LIST`, `fact`, … */
  id: string;
  /** Byte offset of the chunk's body, past the 8-byte header. */
  body: number;
  /** The size the chunk declares. May run past the end of a truncated file. */
  size: number;
}

export type PcmWavCodec =
  | "pcm_u8"
  | "pcm_s16le"
  | "pcm_s24le"
  | "pcm_s32le"
  | "pcm_f32le"
  | "pcm_f64le";

export interface PcmWavInfo {
  formatTag: 1 | 3;
  audioCodec: PcmWavCodec;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  byteRate: number;
  dataOffset: number;
  dataSize: number;
  fileSize: number;
  totalFrames: number;
  durationSeconds: number;
  bitrate: number;
}

const MAX_RIFF_SIZE = 0xffffffff;
const MAX_RIFF_CHUNKS = 64;
const MAX_FMT_BYTES = 1024;
const HEADER_PREFETCH_BYTES = 4096;
const STEREO_48K_RATE = 48_000;
const STEREO_48K_BLOCK_ALIGN = 4;
const SLICE_BUFFER_BYTES = 256 * 1024;

const PCM_CODECS = new Map<string, PcmWavCodec>([
  ["1:8", "pcm_u8"],
  ["1:16", "pcm_s16le"],
  ["1:24", "pcm_s24le"],
  ["1:32", "pcm_s32le"],
  ["3:32", "pcm_f32le"],
  ["3:64", "pcm_f64le"],
]);

/**
 * Every chunk after the 12-byte RIFF header, in the order they sit.
 *
 * Advances by each chunk's declared size, so ordering is not assumed — `data`
 * may precede `fmt `, and trailing LIST/fact chunks are walked past rather than
 * tripped over. Chunks are word-aligned, so an odd size carries a pad byte.
 */
export function* riffChunks(buffer: Buffer): Generator<RiffChunk> {
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    yield { id, body: offset + 8, size };
    offset += 8 + size + (size % 2);
  }
}

const EXTENSIBLE_FORMATS = new Map([
  ["0100000000001000800000aa00389b71", 1],
  ["0300000000001000800000aa00389b71", 3],
]);

/** Resolve WAVE_FORMAT_EXTENSIBLE only for the full PCM and IEEE-float GUIDs. */
function extensibleFormatTag(fmt: Buffer): number | null {
  const extraSize = fmt.readUInt16LE(16);
  if (extraSize < 22 || 18 + extraSize > fmt.length) return null;
  return EXTENSIBLE_FORMATS.get(fmt.toString("hex", 24, 40)) ?? null;
}

/** Canonical codec tag, or null for a truncated or unsupported extensible header. */
export function wavFormatTag(buffer: Buffer, body: number, size: number): number | null {
  const fmt = buffer.subarray(body, body + size);
  if (fmt.length < 16) return null;
  const tag = fmt.readUInt16LE(0);
  if (tag !== 0xfffe) return tag;
  return fmt.length < 40 ? null : extensibleFormatTag(fmt);
}

interface ParsedWavFmt {
  formatTag: 1 | 3;
  audioCodec: PcmWavCodec;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  byteRate: number;
}

function isValidPcmGeometry(
  channels: number,
  sampleRate: number,
  blockAlign: number,
  byteRate: number,
  bitsPerSample: number,
): boolean {
  const validRange = channels >= 1 && channels <= 8 && sampleRate >= 1 && sampleRate <= 384_000;
  const expectedBlockAlign = channels * (bitsPerSample / 8);
  return validRange && blockAlign === expectedBlockAlign && byteRate === sampleRate * blockAlign;
}

function parsePcmWavFmt(fmt: Buffer): ParsedWavFmt | null {
  const formatTag = wavFormatTag(fmt, 0, fmt.length);
  if (formatTag !== 1 && formatTag !== 3) return null;
  const channels = fmt.readUInt16LE(2);
  const sampleRate = fmt.readUInt32LE(4);
  const byteRate = fmt.readUInt32LE(8);
  const blockAlign = fmt.readUInt16LE(12);
  const bitsPerSample = fmt.readUInt16LE(14);
  const audioCodec = PCM_CODECS.get(`${formatTag}:${bitsPerSample}`);
  if (
    !audioCodec ||
    !isValidPcmGeometry(channels, sampleRate, blockAlign, byteRate, bitsPerSample)
  ) {
    return null;
  }
  return { formatTag, audioCodec, channels, sampleRate, bitsPerSample, blockAlign, byteRate };
}

async function readFileSlice(
  filePath: string,
  start: number,
  length: number,
): Promise<Buffer | null> {
  if (length <= 0) return Buffer.alloc(0);
  const stream = createReadStream(filePath, {
    start,
    end: start + length - 1,
    highWaterMark: length,
  });
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const raw of stream) {
      const piece = typeof raw === "string" ? Buffer.from(raw) : raw;
      chunks.push(piece);
      total += piece.length;
    }
  } catch {
    return null;
  }
  if (total !== length) return null;
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

async function readWindow(
  filePath: string,
  head: Buffer,
  offset: number,
  length: number,
): Promise<Buffer | null> {
  if (offset + length <= head.length) return head.subarray(offset, offset + length);
  return readFileSlice(filePath, offset, length);
}

function hasValidRiffWaveHeader(head: Buffer, fileSize: number): boolean {
  if (head.length < 12) return false;
  const magicOk =
    head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WAVE";
  const riffSize = head.readUInt32LE(4);
  return magicOk && riffSize !== MAX_RIFF_SIZE && 8 + riffSize === fileSize;
}

interface WalkChunk {
  id: string;
  body: number;
  size: number;
  next: number;
}

async function readWalkChunk(
  filePath: string,
  head: Buffer,
  offset: number,
  fileSize: number,
): Promise<WalkChunk | null> {
  if (offset + 8 > fileSize) return null;
  const hdr = await readWindow(filePath, head, offset, 8);
  if (!hdr) return null;
  const size = hdr.readUInt32LE(4);
  const body = offset + 8;
  const next = body + size + (size % 2);
  if (size === MAX_RIFF_SIZE || body + size > fileSize || next > fileSize) return null;
  return { id: hdr.toString("ascii", 0, 4), body, size, next };
}

async function readFmtChunk(
  filePath: string,
  head: Buffer,
  body: number,
  size: number,
): Promise<ParsedWavFmt | null> {
  if (size < 16 || size > MAX_FMT_BYTES) return null;
  const fmtBuf = await readWindow(filePath, head, body, size);
  return fmtBuf ? parsePcmWavFmt(fmtBuf) : null;
}

function buildPcmWavInfo(
  fmt: ParsedWavFmt | null,
  dataOffset: number,
  dataSize: number,
  fileSize: number,
): PcmWavInfo | null {
  if (!fmt || dataOffset === -1 || dataSize <= 0 || dataSize % fmt.blockAlign !== 0) return null;
  const totalFrames = dataSize / fmt.blockAlign;
  const durationSeconds = totalFrames / fmt.sampleRate;
  return {
    ...fmt,
    dataOffset,
    dataSize,
    fileSize,
    totalFrames,
    durationSeconds,
    bitrate: Math.trunc((fileSize * 8) / durationSeconds),
  };
}

interface WalkState {
  fmt: ParsedWavFmt | null;
  dataOffset: number;
  dataSize: number;
}

async function applyWalkChunk(
  filePath: string,
  head: Buffer,
  chunk: WalkChunk,
  state: WalkState,
): Promise<boolean> {
  if (chunk.id === "fmt ") {
    if (state.fmt !== null) return false;
    state.fmt = await readFmtChunk(filePath, head, chunk.body, chunk.size);
    return state.fmt !== null;
  }
  if (chunk.id === "data") {
    if (state.dataOffset !== -1) return false;
    state.dataOffset = chunk.body;
    state.dataSize = chunk.size;
  }
  return true;
}

async function walkPcmWavFile(filePath: string, fileSize: number): Promise<PcmWavInfo | null> {
  const head = await readFileSlice(filePath, 0, Math.min(fileSize, HEADER_PREFETCH_BYTES));
  if (!head || !hasValidRiffWaveHeader(head, fileSize)) return null;
  const state: WalkState = { fmt: null, dataOffset: -1, dataSize: -1 };
  let offset = 12;

  for (let count = 0; offset < fileSize; count += 1) {
    const chunk =
      count < MAX_RIFF_CHUNKS ? await readWalkChunk(filePath, head, offset, fileSize) : null;
    if (!chunk || !(await applyWalkChunk(filePath, head, chunk, state))) return null;
    offset = chunk.next;
  }

  return buildPcmWavInfo(state.fmt, state.dataOffset, state.dataSize, fileSize);
}

/**
 * Inspect an intact local uncompressed wav file by header walk only.
 * Returns null for malformed, streaming, or unsupported files so callers fall back to ffprobe.
 */
export async function inspectPcmWavFile(filePath: string): Promise<PcmWavInfo | null> {
  if (!filePath || filePath === "-") return null;
  let fileSize: number;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size < 44 || stat.size > MAX_RIFF_SIZE) return null;
    fileSize = stat.size;
  } catch {
    return null;
  }
  return walkPcmWavFile(filePath, fileSize);
}

function buildStereo48kWavHeader(dataBytes: number): Buffer {
  const hdr = Buffer.alloc(44);
  hdr.write("RIFF", 0, "ascii");
  hdr.writeUInt32LE(36 + dataBytes, 4);
  hdr.write("WAVE", 8, "ascii");
  hdr.write("fmt ", 12, "ascii");
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(2, 22);
  hdr.writeUInt32LE(STEREO_48K_RATE, 24);
  hdr.writeUInt32LE(STEREO_48K_RATE * STEREO_48K_BLOCK_ALIGN, 28);
  hdr.writeUInt16LE(STEREO_48K_BLOCK_ALIGN, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write("data", 36, "ascii");
  hdr.writeUInt32LE(dataBytes, 40);
  return hdr;
}

function expandMono16ToStereo(src: Buffer): Buffer {
  const dst = Buffer.allocUnsafe(src.length * 2);
  let out = 0;
  for (let i = 0; i < src.length; i += 2) {
    const lo = src[i]!;
    const hi = src[i + 1]!;
    dst[out] = lo;
    dst[out + 1] = hi;
    dst[out + 2] = lo;
    dst[out + 3] = hi;
    out += 4;
  }
  return dst;
}

interface StereoSlicePlan {
  srcOffset: number;
  srcBytes: number;
  outDataBytes: number;
  expandMono: boolean;
  blockAlign: number;
}

function isSliceablePcm48k(wav: PcmWavInfo): boolean {
  const validFormat =
    wav.formatTag === 1 && wav.bitsPerSample === 16 && wav.sampleRate === STEREO_48K_RATE;
  return validFormat && (wav.channels === 1 || wav.channels === 2);
}

function planStereoSlice(
  wav: PcmWavInfo,
  mediaStart: number,
  duration: number,
): StereoSlicePlan | null {
  if (!isSliceablePcm48k(wav)) return null;
  if (
    !Number.isFinite(mediaStart) ||
    !Number.isFinite(duration) ||
    mediaStart < 0 ||
    duration <= 0
  ) {
    return null;
  }
  const startFrame = Math.round(mediaStart * STEREO_48K_RATE);
  const requestedFrames = Math.round(duration * STEREO_48K_RATE);
  if (startFrame >= wav.totalFrames || requestedFrames <= 0) return null;
  const frameCount = Math.min(requestedFrames, wav.totalFrames - startFrame);
  const outDataBytes = frameCount * STEREO_48K_BLOCK_ALIGN;
  if (outDataBytes > MAX_RIFF_SIZE - 44) return null;
  return {
    srcOffset: wav.dataOffset + startFrame * wav.blockAlign,
    srcBytes: frameCount * wav.blockAlign,
    outDataBytes,
    expandMono: wav.channels === 1,
    blockAlign: wav.blockAlign,
  };
}

function writeChunk(stream: Writable, buf: Buffer): Promise<void> {
  if (stream.write(buf)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      stream.off("error", onError);
      resolve();
    };
    const onError = (err: Error) => {
      stream.off("drain", onDrain);
      reject(err);
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
  });
}

function finishStream(stream: Writable): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.once("finish", resolve);
    stream.once("error", reject);
    stream.end();
  });
}

async function pipeStereoSlice(
  srcPath: string,
  dst: Writable,
  plan: StereoSlicePlan,
): Promise<boolean> {
  await writeChunk(dst, buildStereo48kWavHeader(plan.outDataBytes));
  const src = createReadStream(srcPath, {
    start: plan.srcOffset,
    end: plan.srcOffset + plan.srcBytes - 1,
    highWaterMark: SLICE_BUFFER_BYTES,
  });
  let totalRead = 0;
  let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  for await (const raw of src) {
    const piece = typeof raw === "string" ? Buffer.from(raw) : raw;
    totalRead += piece.length;
    const merged = carry.length > 0 ? Buffer.concat([carry, piece]) : piece;
    const aligned = merged.length - (merged.length % plan.blockAlign);
    carry = aligned < merged.length ? merged.subarray(aligned) : Buffer.alloc(0);
    if (aligned === 0) continue;
    const ready = merged.subarray(0, aligned);
    await writeChunk(dst, plan.expandMono ? expandMono16ToStereo(ready) : ready);
  }
  return carry.length === 0 && totalRead === plan.srcBytes;
}

function unlinkBestEffort(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Best-effort cleanup before FFmpeg fallback overwrites outputPath.
  }
}

/**
 * Slice a 48 kHz mono or stereo 16-bit PCM WAV directly into a stereo 48 kHz WAV.
 * Matches FFmpeg's `pan=stereo|FL=FL+FC|FR=FR+FC` bit-for-bit; returns false to fall back to FFmpeg.
 */
export async function slicePcmS16Le48kToStereoWav(
  wav: PcmWavInfo,
  srcPath: string,
  outputPath: string,
  mediaStart: number,
  duration: number,
): Promise<boolean> {
  const plan = planStereoSlice(wav, mediaStart, duration);
  if (!plan) return false;
  const dst = createWriteStream(outputPath, { flags: "w", mode: 0o600 });
  let ok = false;
  try {
    const complete = await pipeStereoSlice(srcPath, dst, plan);
    if (!complete) {
      dst.destroy();
      return false;
    }
    await finishStream(dst);
    ok = true;
    return true;
  } catch {
    dst.destroy();
    return false;
  } finally {
    if (!ok) unlinkBestEffort(outputPath);
  }
}
