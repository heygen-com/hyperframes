const ALPHA_PIX_FMT_RE = /^(?:yuva|rgba|argb|bgra|abgr|gbrap|ya|ayuv)/i;

export function pixelFormatHasAlpha(pixFmt: string | undefined): boolean {
  return pixFmt !== undefined && ALPHA_PIX_FMT_RE.test(pixFmt);
}

export interface FfprobeAlphaFields {
  pix_fmt?: string;
  tags?: Record<string, string | undefined>;
}

/** True when an ffprobe video stream carries alpha. VP8/VP9 alpha rides in a side channel:
 * ffprobe reports `yuv420p` plus an `alpha_mode=1` tag, whose casing differs across builds. */
export function videoStreamHasAlpha(stream: FfprobeAlphaFields): boolean {
  if (pixelFormatHasAlpha(stream.pix_fmt)) return true;
  return Object.entries(stream.tags ?? {}).some(
    ([key, value]) => key.toLowerCase() === "alpha_mode" && value === "1",
  );
}

/** The decoder that reads a VP8/VP9 alpha side channel; ffmpeg's native ones drop it. */
export function alphaDecoderFor(codecName: string | undefined): "libvpx-vp9" | "libvpx" | null {
  const codec = codecName?.toLowerCase();
  if (codec === "vp9") return "libvpx-vp9";
  if (codec === "vp8") return "libvpx";
  return null;
}

/**
 * ffmpeg arguments that decode the first frame with the alpha-aware `decoder` into a NUT file at `framePath`,
 * which keeps the frame's pix_fmt: ffprobe cannot pick a decoder. `inputArgs` are the caller's input options.
 */
export function decodeFirstFrameArgs(
  filePath: string,
  decoder: string,
  framePath: string,
  inputArgs: readonly string[] = [],
): string[] {
  return [
    ...["-v", "error", ...inputArgs, "-c:v", decoder, "-i", filePath],
    ...["-frames:v", "1", "-vf", "scale=8:8", "-c:v", "rawvideo", "-f", "nut", framePath],
  ];
}

/** ffprobe arguments, the frame's path to follow, that print a decoded frame's pix_fmt. */
export const DECODED_PIX_FMT_ARGS: readonly string[] = [
  ...["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=pix_fmt", "-of", "json"],
];

/** Whether that frame has an alpha plane, from the ffprobe JSON; undefined when it names no pix_fmt. */
export function decodedFrameHasAlpha(probeJson: string): boolean | undefined {
  try {
    const pixFmt = (JSON.parse(probeJson) as { streams?: FfprobeAlphaFields[] }).streams?.[0]
      ?.pix_fmt;
    return pixFmt ? pixelFormatHasAlpha(pixFmt) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a video has alpha. For VP8/VP9 the decoded first frame decides, not the tag: Chrome tags every recording
 * alpha_mode=1, and a remux can drop the tag but keep the plane. A frame that could not be read counts as alpha.
 */
export function videoHasAlpha(
  codecName: string | undefined,
  declaresAlpha: boolean,
  decodedPlane: boolean | undefined,
): boolean {
  return alphaDecoderFor(codecName) ? decodedPlane !== false : declaresAlpha;
}
