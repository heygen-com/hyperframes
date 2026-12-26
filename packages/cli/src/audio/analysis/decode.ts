import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { ffmpegCwd, findFfBinary, mediaInputArgs } from "@hyperframes/parsers/ff-binaries";
import { assertLiteralMediaInput } from "@hyperframes/parsers/literal-media-input";
import {
  decodableAudioStream,
  misstatesPcmByteRate,
  type FfprobePcmFields,
} from "@hyperframes/parsers/media-streams";
import type { AudioSignal } from "@hyperframes/core/audio-analysis";

const run = promisify(execFile);
const absoluteLocal = (file: string): string =>
  /^(?:[a-z][a-z0-9+.-]+:|subfile,)/i.test(file) ? file : resolve(file);

export interface AudioStreamInfo {
  audioStream: number;
  sampleRate: number;
  channels: number;
  duration: number;
  misstatedByteRate?: boolean;
}

function requiredBinary(name: "ffmpeg" | "ffprobe"): string {
  const path = findFfBinary(name, { configuredMustExist: true });
  if (!path) throw new Error(`${name} is required to analyze audio; run: npx hyperframes doctor`);
  return path;
}

function literalInputArgs(binary: string, file: string, inputArgs: readonly string[]) {
  if (inputArgs.length === 0) return mediaInputArgs(binary, file);
  assertLiteralMediaInput(file);
  return inputArgs;
}

/** The format of the audio track ffmpeg can decode, or `null` when the file has none. */
export async function probeAudio(
  file: string,
  inputArgs: readonly string[] = [],
): Promise<AudioStreamInfo | null> {
  file = absoluteLocal(file);
  const ffprobe = requiredBinary("ffprobe");
  const { stdout } = await run(
    ffprobe,
    [
      "-v",
      "error",
      "-select_streams",
      "a",
      "-show_streams",
      "-show_format",
      "-of",
      "json",
      ...literalInputArgs(ffprobe, file, inputArgs),
      "--",
      file,
    ],
    { maxBuffer: 8 * 1024 * 1024, windowsHide: true, cwd: ffmpegCwd() },
  );
  const parsed = JSON.parse(stdout) as {
    streams?: (FfprobePcmFields & { duration?: string })[];
    format?: { duration?: string };
  };
  const index = decodableAudioStream(parsed.streams ?? []);
  const stream = index === null ? undefined : parsed.streams?.[index];
  if (index === null || !stream) return null;
  return {
    audioStream: index,
    sampleRate: Number(stream.sample_rate),
    channels: stream.channels ?? 1,
    duration: Number(stream.duration ?? parsed.format?.duration ?? 0),
    misstatedByteRate: misstatesPcmByteRate(stream),
  };
}

export interface DecodeWindow {
  /** Seconds into the file. */
  from?: number;
  /** Seconds of file to read; the rest of the file when absent. */
  seconds?: number;
}

export interface DecodeFormat {
  sampleRate?: number;
  mono?: boolean;
  inputArgs?: readonly string[];
}

export interface Decoded {
  signal: AudioSignal;
  stream: AudioStreamInfo;
}

/** Decode the decodable audio track at its own sample rate, channels kept apart; `null` when the file has none. */
export async function decodeAudio(
  file: string,
  window: DecodeWindow = {},
  probed?: AudioStreamInfo,
  format: DecodeFormat = {},
): Promise<Decoded | null> {
  file = absoluteLocal(file);
  const inputArgs = format.inputArgs ?? [];
  const probedInfo = probed ?? (await probeAudio(file, inputArgs));
  if (!probedInfo) return null;
  const info = {
    ...probedInfo,
    sampleRate: format.sampleRate ?? probedInfo.sampleRate,
    channels: format.mono ? 1 : probedInfo.channels,
  };
  const seek = window.from ? ["-ss", String(window.from)] : [];
  const [inputSeek, decodedSeek] = probedInfo.misstatedByteRate ? [[], seek] : [seek, []];
  const length = window.seconds === undefined ? [] : ["-t", String(window.seconds)];
  const ffmpeg = requiredBinary("ffmpeg");
  const args = [
    ...["-v", "error", ...inputSeek, ...literalInputArgs(ffmpeg, file, inputArgs)],
    ...["-i", file, ...decodedSeek, ...length, "-map", `0:a:${probedInfo.audioStream}`],
    ...(format.mono ? ["-ac", "1"] : []),
    ...(format.sampleRate ? ["-ar", String(format.sampleRate)] : []),
    ...["-f", "f32le", "-acodec", "pcm_f32le", "-"],
  ];
  const child = spawn(ffmpeg, args, { windowsHide: true, cwd: ffmpegCwd() });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
  const seconds = Math.min(window.seconds ?? Infinity, probedInfo.duration - (window.from ?? 0));
  const expected = Math.ceil((seconds + 1) * info.sampleRate) || 0;
  const [channels, code] = await Promise.all([
    deinterleave(child.stdout, info.channels, expected, info.sampleRate).catch((error: unknown) => {
      child.kill();
      throw error;
    }),
    new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve)),
  ]);
  if (code !== 0) throw new Error(`Command failed: ${[ffmpeg, ...args].join(" ")}\n${stderr}`);
  return { signal: { sampleRate: info.sampleRate, channels }, stream: info };
}

const SECONDS_BEFORE_TRUSTING_PROBE = 10;

async function deinterleave(
  pcm: AsyncIterable<Buffer>,
  count: number,
  expected: number,
  rate: number,
) {
  const first = Math.max(0, Math.min(expected, SECONDS_BEFORE_TRUSTING_PROBE * rate));
  let planes = Array.from({ length: count }, () => new Float32Array(first));
  let frames = 0;
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of pcm) {
    const bytes = rest.length || chunk.byteOffset % 4 ? Buffer.concat([rest, chunk]) : chunk;
    const added = Math.floor(bytes.length / 4 / count);
    const samples = new Float32Array(bytes.buffer, bytes.byteOffset, added * count);
    if (frames + added > planes[0]!.length)
      planes = planes.map((plane) => {
        const grown = new Float32Array(Math.max(2 * (frames + added), expected));
        grown.set(plane.subarray(0, frames));
        return grown;
      });
    for (const [c, plane] of planes.entries())
      for (let i = 0; i < added; i++) plane[frames + i] = samples[i * count + c]!;
    frames += added;
    rest = bytes.subarray(added * 4 * count);
  }
  return planes.map((plane) =>
    plane.length - frames > frames / 8 ? plane.slice(0, frames) : plane.subarray(0, frames),
  );
}
