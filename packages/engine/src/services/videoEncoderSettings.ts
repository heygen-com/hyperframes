/** From the ffmpeg args: -c:v; -preset, VP9 -deadline or ProRes -profile:v; -crf; -b:v (VP9's "0" is none). */
export interface VideoEncoderSettings {
  codec: string;
  preset: string | null;
  crf: number | null;
  bitrate: string | null;
}

function lastValue(args: readonly string[], flag: string): string | null {
  const at = args.lastIndexOf(flag);
  return at >= 0 && at + 1 < args.length ? (args[at + 1] ?? null) : null;
}

export function describeVideoEncoderArgs(args: readonly string[]): VideoEncoderSettings {
  const crf = lastValue(args, "-crf");
  const bitrate = lastValue(args, "-b:v");
  return {
    codec: lastValue(args, "-c:v") ?? "unknown",
    preset:
      lastValue(args, "-preset") ?? lastValue(args, "-deadline") ?? lastValue(args, "-profile:v"),
    crf: crf === null ? null : Number(crf),
    bitrate: bitrate === null || bitrate === "0" ? null : bitrate,
  };
}
