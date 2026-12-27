import { spawn } from "node:child_process";
import { requireFfBinary } from "@hyperframes/parsers/ff-binaries";
import { probeAudioTrack } from "./mediaMetadata.js";
import { mediaInputArgs } from "./mediaExtensions.js";
import { endOnAbort } from "./servedFiles.js";

export const PEAK_BIN_SECONDS = 0.05;
const PEAK_SAMPLE_RATE = 48_000;
const PEAK_MAP_CACHE_VERSION = "peaks-v2";

/**
 * Running max-abs per bin over interleaved f32le at the source's own channel
 * count. Native channels, not `-ac 2`: ffmpeg's mono upmix pans at -3 dB,
 * which would hide a clip that really does reach 0 dBFS.
 */
export interface PeakAccumulator {
  bins: number[];
  frame: number;
  carry: Buffer;
  framesPerBin: number;
  channels: number;
}

export function createPeakAccumulator(
  sampleRate = PEAK_SAMPLE_RATE,
  binSeconds = PEAK_BIN_SECONDS,
  channels = 2,
): PeakAccumulator {
  return {
    bins: [],
    frame: 0,
    carry: Buffer.alloc(0),
    framesPerBin: Math.max(1, Math.round(sampleRate * binSeconds)),
    channels: Math.max(1, channels),
  };
}

function framePeak(data: DataView, offset: number, channels: number): number {
  let peak = 0;
  for (let ch = 0; ch < channels; ch++) {
    peak = Math.max(peak, Math.abs(data.getFloat32(offset + ch * 4, true)));
  }
  return peak;
}

export function accumulatePeaks(acc: PeakAccumulator, chunk: Buffer): void {
  const data = acc.carry.length > 0 ? Buffer.concat([acc.carry, chunk]) : chunk;
  const frameBytes = 4 * acc.channels;
  const whole = data.length - (data.length % frameBytes);
  const view = new DataView(data.buffer, data.byteOffset, whole);
  let offset = 0;
  while (offset < whole) {
    const bin = Math.floor(acc.frame / acc.framesPerBin);
    const remaining = acc.framesPerBin - (acc.frame % acc.framesPerBin);
    const end = Math.min(whole, offset + remaining * frameBytes);
    let peak = acc.bins[bin] ?? 0;
    acc.frame += (end - offset) / frameBytes;
    for (; offset < end; offset += frameBytes) {
      const value = framePeak(view, offset, acc.channels);
      if (value > peak) peak = value;
    }
    acc.bins[bin] = peak;
  }
  acc.carry = Buffer.from(data.subarray(whole));
}

/** Linear sample peak per bin, NOT normalized — the level is the point. */
export function finishPeaks(acc: PeakAccumulator): number[] {
  return acc.bins.map((peak) => Number(peak.toFixed(4)));
}

export async function decodePeakMap(mediaPath: string, signal?: AbortSignal): Promise<number[]> {
  const track = await probeAudioTrack(mediaPath, undefined, signal);
  if (!track || track.channels < 1) throw new Error("no audio stream");
  const { stream, channels } = track;
  const ffmpeg = requireFfBinary("ffmpeg");
  return new Promise((resolvePromise, reject) => {
    const proc = spawn(
      ffmpeg,
      [
        "-v",
        "error",
        ...mediaInputArgs(mediaPath),
        "-i",
        mediaPath,
        "-map",
        `0:a:${stream}`,
        "-vn",
        "-ar",
        String(PEAK_SAMPLE_RATE),
        "-f",
        "f32le",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    endOnAbort(proc, signal);
    const acc = createPeakAccumulator(PEAK_SAMPLE_RATE, PEAK_BIN_SECONDS, channels);
    proc.stdout?.on("data", (chunk: Buffer) => accumulatePeaks(acc, chunk));
    proc.on("close", (code) => {
      if (signal?.aborted) return reject(signal.reason);
      if (code !== 0) {
        reject(new Error(`ffmpeg failed decoding audio (exit ${code})`));
        return;
      }
      if (acc.frame === 0) {
        reject(new Error("ffmpeg produced no audio samples"));
        return;
      }
      resolvePromise(finishPeaks(acc));
    });
    proc.on("error", reject);
  });
}

/** Keyed on content (size + mtime) like the waveform cache, under its own version prefix. */
export function buildPeakMapCacheKey(
  assetPath: string,
  fingerprint: { size: number; mtimeMs: number },
): string {
  const name = assetPath.replace(/[/\\]/g, "_");
  return `${PEAK_MAP_CACHE_VERSION}_${name}_${fingerprint.size}-${Math.round(fingerprint.mtimeMs)}.json`;
}
