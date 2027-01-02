/**
 * Pure encoder option definitions shared by config validation and the encoder
 * implementations. Kept separate from chunkEncoder.ts so client-side
 * validation can reuse them without loading the FFmpeg pipeline.
 */

import { fpsToNumber, type Fps } from "@hyperframes/core";

/** ProRes profile names in the order users are told about them. */
export const PRORES_PROFILE_NAMES = ["4444", "hq", "422", "lt", "proxy"] as const;
export type ProresProfile = (typeof PRORES_PROFILE_NAMES)[number];

/** The one table for `-profile:v` and pixel format; all but 4444 are 4:2:2 without alpha. */
export const PRORES_PROFILES: Record<
  ProresProfile,
  { profile: string; pixelFormat: string; alpha: boolean }
> = {
  "4444": { profile: "4444", pixelFormat: "yuva444p10le", alpha: true },
  hq: { profile: "3", pixelFormat: "yuv422p10le", alpha: false },
  "422": { profile: "2", pixelFormat: "yuv422p10le", alpha: false },
  lt: { profile: "1", pixelFormat: "yuv422p10le", alpha: false },
  proxy: { profile: "0", pixelFormat: "yuv422p10le", alpha: false },
};

export function isProresProfile(value: unknown): value is ProresProfile {
  return typeof value === "string" && (PRORES_PROFILE_NAMES as readonly string[]).includes(value);
}

/** Frames per keyframe interval: the nearest whole frame, never below one. */
export function keyframeIntervalToGopSize(fps: Fps, seconds: number): number {
  return Math.max(1, Math.round(fpsToNumber(fps) * seconds));
}

const BITRATE_PATTERN = /^(\d+(?:\.\d+)?)([kKmMgG]?)$/;

function bitrateToBitsPerSecond(value: string): number {
  const match = BITRATE_PATTERN.exec(value);
  if (!match) throw new Error(`[chunkEncoder] invalid bitrate ${JSON.stringify(value)}`);
  const unit = match[2]!.toLowerCase();
  const scale = { g: 1_000_000_000, m: 1_000_000, k: 1_000 }[unit] ?? 1;
  return Number(match[1]) * scale;
}

/** `-maxrate` / `-bufsize` for the VBV cap, written once for both arg builders. Buffer defaults to 2x. */
export function appendRateCapArgs(
  args: string[],
  options: { codec?: string; maxBitrate?: string; bufferSize?: string },
): void {
  const { maxBitrate, bufferSize } = options;
  if (maxBitrate === undefined) {
    if (bufferSize !== undefined) throw new Error("[chunkEncoder] bufferSize requires maxBitrate");
    return;
  }
  const codec = options.codec ?? "h264";
  if (codec !== "h264" && codec !== "h265") {
    throw new Error(`[chunkEncoder] maxBitrate is not supported for codec ${codec}`);
  }
  const cap = bitrateToBitsPerSecond(maxBitrate);
  const buffer = bufferSize !== undefined ? bitrateToBitsPerSecond(bufferSize) : cap * 2;
  if (cap <= 0 || buffer <= 0) {
    throw new Error("[chunkEncoder] maxBitrate and bufferSize must be positive");
  }
  args.push("-maxrate", String(Math.round(cap)), "-bufsize", String(Math.round(buffer)));
}
