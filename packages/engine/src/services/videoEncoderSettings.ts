/** What a video encode was told, read from the ffmpeg arguments it ran with. */
export interface VideoEncoderSettings {
  /** The ffmpeg encoder: libx264, libx265, libvpx-vp9, prores_ks, gif, or a GPU one such as h264_nvenc. */
  codec: string;
  /** `-preset`, or VP9's `-deadline`, or ProRes's `-profile:v`; null when the encoder was given none. */
  preset: string | null;
  /** `-crf`; null when the encoder was given none (a bitrate encode, ProRes, GPU encoders, GIF). */
  crf: number | null;
  /** `-b:v`; null when none was given, or VP9's `0`, which means constant quality. */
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
