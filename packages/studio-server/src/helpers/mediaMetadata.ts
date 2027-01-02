import { execFile, type ExecFileException } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import {
  firstFrameColourArgs,
  keyframeTransferArgs,
  parseFirstFrameColour,
  readsKeyframeTransfers,
  parseKeyframeTransfers,
  parseSampleAspectRatio,
  streamRotation,
  type PreviewSourceFacts,
  type ToneMapFrameColour,
} from "@hyperframes/core";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { mediaInputArgs, NOT_MEDIA, startsAsMediaPlaylist } from "./mediaExtensions.js";
import { endOnAbort } from "./servedFiles.js";
import {
  DECODED_PIX_FMT_ARGS,
  decodedFrameHasAlpha,
  decodeFirstFrameArgs,
  videoStreamHasAlpha,
} from "@hyperframes/parsers/media-alpha";
import { decodableAudioStream, type FfprobeStreamCodec } from "@hyperframes/parsers/media-streams";

export interface FfprobeRunResult {
  status: number | null;
  stdout: string | Buffer;
  stderr: string | Buffer;
  /** Spawn-level failure (covers both `NodeJS.ErrnoException` and
   * `ExecFileException`); only `code === "ENOENT"` is ever inspected. */
  error?: { code?: string | number | null | undefined };
}

/** Injectable ffprobe runner. May be synchronous (tests) or async (the
 * default `execFile`-based runner below), so cold scans can run many probes
 * concurrently off the event loop. */
export type FfprobeRunner = (
  command: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number; signal?: AbortSignal },
) => FfprobeRunResult | Promise<FfprobeRunResult>;

function ffprobeExitStatus(error: ExecFileException | null): number | null {
  if (!error) return 0;
  // A timeout can also carry an exit code. Retrying it doubles the wait for preview.
  if (error.killed || error.signal) return null;
  return typeof error.code === "number" ? error.code : 1;
}

/** Default runner: genuinely async (`execFile`), unlike the previous
 * `spawnSync`-based one — a pool of concurrent probes actually parallelizes
 * (mirrors `execFileAsync` in packages/lint/src/hevcPreviewLint.ts). */
const execFileRunner: FfprobeRunner = (command, args, options) =>
  new Promise<FfprobeRunResult>((resolvePromise) => {
    const probe = execFile(
      command,
      args,
      {
        timeout: options?.timeout,
        maxBuffer: options?.maxBuffer,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error && error.code === "ENOENT") {
          resolvePromise({ status: null, stdout: "", stderr: "", error });
          return;
        }
        resolvePromise({
          status: ffprobeExitStatus(error),
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      },
    );
    endOnAbort(probe, options?.signal);
  });

export type MediaDynamicRange = "hdr" | "sdr" | "unknown";
export type MediaHdrTransfer = "pq" | "hlg" | "unknown";

export interface MediaColorMetadata {
  dynamicRange: MediaDynamicRange;
  hdrTransfer: MediaHdrTransfer | null;
  label: string;
  isHdr: boolean;
  codecName?: string;
  profile?: string;
  pixelFormat?: string;
  colorSpace?: string;
  colorTransfer?: string;
  colorPrimaries?: string;
  bitsPerRawSample?: string;
}

export interface MediaMetadata {
  kind: "video" | "image" | "audio" | "unknown";
  color: MediaColorMetadata;
  /** Video audio stream ffmpeg can decode, when probed. Absent means the drop path stays muted. */
  hasAudio?: boolean;
  audioStream?: number;
  /** Video stream carries alpha (pix_fmt or the VP8/VP9 alpha_mode tag). */
  hasAlpha?: boolean;
  durationSeconds?: number;
  source?: PreviewSourceFacts;
  /** Every stream as `type:codec[flags]`, for a failure report. */
  streams?: string[];
  probeError?: string;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  pix_fmt?: string;
  color_space?: string;
  color_transfer?: string;
  color_primaries?: string;
  bits_per_raw_sample?: string;
  width?: number;
  height?: number;
  bit_rate?: string;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  sample_aspect_ratio?: string;
  disposition?: Record<string, number | undefined>;
  tags?: Record<string, string | undefined>;
  side_data_list?: { rotation?: number | string }[];
}

const VIDEO_EXT = new Set([
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".avi",
  ".m4v",
  ".mxf",
  ".mts",
  ".m2ts",
  ".ts",
]);
const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".avif"]);
const AUDIO_EXT = new Set([".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac"]);

function lower(value: string | undefined): string {
  return value?.toLowerCase() ?? "";
}

function inferKindFromPath(path: string): MediaMetadata["kind"] {
  const ext = extname(path).toLowerCase();
  if (VIDEO_EXT.has(ext)) return "video";
  if (IMAGE_EXT.has(ext)) return "image";
  if (AUDIO_EXT.has(ext)) return "audio";
  return "unknown";
}

function colorLabel(input: {
  isHdr: boolean;
  hdrTransfer: MediaHdrTransfer | null;
  colorPrimaries: string;
  colorSpace: string;
  colorTransfer: string;
}): string {
  if (input.isHdr) {
    if (input.hdrTransfer === "pq") return "HDR PQ";
    if (input.hdrTransfer === "hlg") return "HDR HLG";
    return "HDR";
  }
  if (
    input.colorPrimaries.includes("bt709") ||
    input.colorSpace.includes("bt709") ||
    input.colorTransfer.includes("bt709")
  ) {
    return "SDR Rec.709";
  }
  return "SDR/unknown";
}

export function classifyMediaColor(stream: FfprobeStream | null | undefined): MediaColorMetadata {
  const colorPrimaries = lower(stream?.color_primaries);
  const colorSpace = lower(stream?.color_space);
  const colorTransfer = lower(stream?.color_transfer);
  const isHdr =
    colorPrimaries.includes("bt2020") ||
    colorSpace.includes("bt2020") ||
    colorTransfer === "smpte2084" ||
    colorTransfer === "arib-std-b67";
  const hdrTransfer: MediaHdrTransfer | null = isHdr
    ? colorTransfer === "smpte2084"
      ? "pq"
      : colorTransfer === "arib-std-b67"
        ? "hlg"
        : "unknown"
    : null;

  return {
    dynamicRange: stream ? (isHdr ? "hdr" : "sdr") : "unknown",
    hdrTransfer,
    label: stream
      ? colorLabel({ isHdr, hdrTransfer, colorPrimaries, colorSpace, colorTransfer })
      : "Unknown",
    isHdr,
    codecName: stream?.codec_name,
    profile: stream?.profile,
    pixelFormat: stream?.pix_fmt,
    colorSpace: stream?.color_space,
    colorTransfer: stream?.color_transfer,
    colorPrimaries: stream?.color_primaries,
    bitsPerRawSample: stream?.bits_per_raw_sample,
  };
}

/** The first shown frame's colour tags, which zscale reads per frame. Empty when unread. */
export async function probeFirstFrameColour(
  filePath: string,
  codec?: string,
  runner: FfprobeRunner = execFileRunner,
  signal?: AbortSignal,
): Promise<ToneMapFrameColour> {
  const ffmpegPath =
    findFfBinary("ffmpeg", { configuredMustExist: true }) ??
    (runner === execFileRunner ? undefined : "ffmpeg");
  if (!ffmpegPath) return {};
  const result = await runner(
    ffmpegPath,
    [...mediaInputArgs(filePath), ...firstFrameColourArgs(filePath)],
    {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      signal,
    },
  );
  const first = result.status === 0 ? parseFirstFrameColour(String(result.stderr)) : {};
  if (result.status !== 0 || !readsKeyframeTransfers(first) || signal?.aborted) return first;
  const keyframes = await runner(
    ffmpegPath,
    [...mediaInputArgs(filePath), ...keyframeTransferArgs(filePath, codec)],
    {
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      signal,
    },
  );
  const keyframeTransfers =
    keyframes.status === 0 ? parseKeyframeTransfers(String(keyframes.stderr)) : [];
  return { ...first, keyframeTransfers };
}

function bitDepthOf(stream: FfprobeStream): number {
  const raw = Number(stream.bits_per_raw_sample);
  if (Number.isFinite(raw) && raw > 0) return raw;
  const suffixed = /(\d{1,3})(?:le|be)$/.exec(stream.pix_fmt ?? "");
  return suffixed ? Number(suffixed[1]) : 8;
}

function shownAs(
  stream: FfprobeStream,
): Pick<PreviewSourceFacts, "sampleAspectRatio" | "rotation"> {
  const sampleAspectRatio = parseSampleAspectRatio(stream.sample_aspect_ratio);
  const rotation = streamRotation(stream);
  return {
    ...(sampleAspectRatio === undefined ? {} : { sampleAspectRatio }),
    ...(rotation === undefined ? {} : { rotation }),
  };
}

function sourceFactsOf(
  stream: FfprobeStream | undefined,
  formatBitrate: string | undefined,
): PreviewSourceFacts | undefined {
  if (!stream?.width || !stream.height) return undefined;
  const bitrate = Number(stream.bit_rate ?? formatBitrate);
  const rate = (raw: string | undefined) => {
    const [numerator, denominator = "1"] = (raw ?? "0").split("/");
    const value = Number(numerator) / Number(denominator);
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  const nominal = rate(stream.r_frame_rate);
  const average = rate(stream.avg_frame_rate);
  return {
    width: stream.width,
    height: stream.height,
    ...shownAs(stream),
    bitDepth: bitDepthOf(stream),
    bitrate: Number.isFinite(bitrate) ? bitrate : 0,
    ...(nominal > 0
      ? {
          frameRate: nominal,
          variableFrameRate:
            average > 0 && Math.abs(nominal - average) / Math.max(nominal, average) > 0.1,
        }
      : {}),
  };
}

const STREAM_SUMMARY_MAX = 12;

function summarizeStream(stream: FfprobeStream): string {
  const flags = Object.entries(stream.disposition ?? {})
    .filter(([, on]) => on === 1)
    .map(([name]) => name);
  return `${stream.codec_type ?? "?"}:${stream.codec_name ?? "?"}[${flags.join(",")}]`;
}

type ProbeOutput = {
  streams?: FfprobeStream[];
  format?: { duration?: string; bit_rate?: string };
};

function audioOf(streams: FfprobeStream[]): Pick<MediaMetadata, "hasAudio" | "audioStream"> {
  const audioStream = decodableAudioStream(streams);
  return audioStream === null ? { hasAudio: false } : { hasAudio: true, audioStream };
}

function metadataFromProbe(kind: MediaMetadata["kind"], parsed: ProbeOutput): MediaMetadata {
  const stream = parsed.streams?.find((item) => {
    if (kind === "image") return item.codec_type === "video";
    return item.codec_type === kind && item.disposition?.attached_pic !== 1;
  });
  const metadata: MediaMetadata = {
    kind,
    color: classifyMediaColor(stream),
    streams: (parsed.streams ?? []).slice(0, STREAM_SUMMARY_MAX).map(summarizeStream),
  };
  if (kind === "video") {
    Object.assign(metadata, audioOf(parsed.streams ?? []));
    metadata.hasAlpha = stream !== undefined && videoStreamHasAlpha(stream);
    const duration = Number(parsed.format?.duration);
    if (Number.isFinite(duration) && duration > 0) metadata.durationSeconds = duration;
    metadata.source = sourceFactsOf(stream, parsed.format?.bit_rate);
  }
  return metadata;
}

async function readsAsMediaPlaylist(filePath: string): Promise<boolean> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of createReadStream(filePath, { start: 0, end: 63 })) {
      chunks.push(chunk as Buffer);
    }
    return startsAsMediaPlaylist(Buffer.concat(chunks));
  } catch {
    return false;
  }
}

/** The audio track ffmpeg can decode in a file, with its channel count; null when it has none. */
export async function probeAudioTrack(
  filePath: string,
  runner: FfprobeRunner = execFileRunner,
  signal?: AbortSignal,
): Promise<{ stream: number; channels: number } | null> {
  if (await readsAsMediaPlaylist(filePath)) return null;
  const ffprobePath =
    findFfBinary("ffprobe", { configuredMustExist: true }) ??
    (runner === execFileRunner ? undefined : "ffprobe");
  if (!ffprobePath) return null;
  const result = await runner(
    ffprobePath,
    [
      "-v",
      "error",
      "-select_streams",
      "a",
      "-show_entries",
      "stream=codec_type,codec_name,channels",
      "-of",
      "json",
      ...mediaInputArgs(filePath),
      "--",
      filePath,
    ],
    { timeout: 30_000, signal },
  );
  signal?.throwIfAborted();
  if (result.status !== 0) return null;
  type Probed = { streams?: (FfprobeStreamCodec & { channels?: number })[] };
  const streams = (JSON.parse(String(result.stdout || "{}")) as Probed).streams ?? [];
  const stream = decodableAudioStream(streams);
  return stream === null ? null : { stream, channels: streams[stream]?.channels ?? 0 };
}

/** Whether the first frame decoded with `decoder` (alpha-aware) has an alpha plane; undefined on any failure. */
export async function probeDecodedAlphaPlane(
  filePath: string,
  decoder: string,
  runner: FfprobeRunner = execFileRunner,
): Promise<boolean | undefined> {
  const injected = runner !== execFileRunner;
  const ffmpegPath =
    findFfBinary("ffmpeg", { configuredMustExist: true }) ?? (injected ? "ffmpeg" : undefined);
  const ffprobePath =
    findFfBinary("ffprobe", { configuredMustExist: true }) ?? (injected ? "ffprobe" : undefined);
  if (!ffmpegPath || !ffprobePath) return undefined;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "hf-decoded-alpha-"));
    const framePath = join(dir, "frame.nut");
    const args = decodeFirstFrameArgs(filePath, decoder, framePath, mediaInputArgs(filePath));
    if ((await runner(ffmpegPath, args, { timeout: 30_000 })).status !== 0) return undefined;
    const probed = await runner(ffprobePath, [...DECODED_PIX_FMT_ARGS, framePath], {
      timeout: 15_000,
    });
    return probed.status === 0 ? decodedFrameHasAlpha(String(probed.stdout)) : undefined;
  } catch {
    return undefined;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

export async function probeMediaMetadata(
  filePath: string,
  runner: FfprobeRunner = execFileRunner,
  signal?: AbortSignal,
  head?: Buffer,
): Promise<MediaMetadata> {
  const kind = inferKindFromPath(filePath);
  if (kind === "audio" || kind === "unknown") {
    return { kind, color: classifyMediaColor(null) };
  }
  if (head !== undefined ? startsAsMediaPlaylist(head) : await readsAsMediaPlaylist(filePath)) {
    return { kind, color: classifyMediaColor(null), probeError: NOT_MEDIA };
  }

  // The default runner degrades a missing ffprobe to "unavailable" without
  // spawning; injected runners own execution and receive the normal command.
  const ffprobePath =
    findFfBinary("ffprobe", { configuredMustExist: true }) ??
    (runner === execFileRunner ? undefined : "ffprobe");
  if (!ffprobePath) {
    return { kind, color: classifyMediaColor(null), probeError: "ffprobe unavailable" };
  }

  const result = await runner(
    ffprobePath,
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name,profile,pix_fmt,color_space,color_transfer,color_primaries,bits_per_raw_sample,width,height,sample_aspect_ratio,bit_rate,r_frame_rate,avg_frame_rate:stream_disposition:stream_tags=alpha_mode,rotate:stream_side_data_list:format=duration,bit_rate",
      "-of",
      "json",
      ...mediaInputArgs(filePath),
      "--",
      filePath,
    ],
    { timeout: 15_000, maxBuffer: 1024 * 1024, signal },
  );

  if (result.error?.code === "ENOENT") {
    return { kind, color: classifyMediaColor(null), probeError: "ffprobe unavailable" };
  }
  if (result.status !== 0) {
    const probeError =
      result.status === null && !signal?.aborted ? "ffprobe stopped" : "ffprobe failed";
    return { kind, color: classifyMediaColor(null), probeError };
  }

  try {
    return metadataFromProbe(kind, JSON.parse(String(result.stdout || "{}")) as ProbeOutput);
  } catch {
    return { kind, color: classifyMediaColor(null), probeError: "ffprobe returned invalid json" };
  }
}
