const ALPHA_PIX_FMT_RE = /^(?:yuva|rgba|argb|bgra|abgr|gbrap|ya|ayuv|pal8$|vuya$|uyva$)/i;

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

/** ffmpeg decodes the first frame with the alpha-aware decoder (ffprobe cannot pick one); NUT keeps its pix_fmt. */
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

export const DECODED_PIX_FMT_ARGS: readonly string[] = [
  ...["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=pix_fmt", "-of", "json"],
];

export function decodedFrameHasAlpha(probeJson: string): boolean | undefined {
  try {
    const pixFmt = (JSON.parse(probeJson) as { streams?: FfprobeAlphaFields[] }).streams?.[0]
      ?.pix_fmt;
    return pixFmt ? pixelFormatHasAlpha(pixFmt) : undefined;
  } catch {
    return undefined;
  }
}

/** VP8/VP9: the decoded first frame decides, not the tag (Chrome tags every recording); unreadable counts as alpha. */
export function videoHasAlpha(
  codecName: string | undefined,
  declaresAlpha: boolean,
  decodedPlane: boolean | undefined,
): boolean {
  return alphaDecoderFor(codecName) ? decodedPlane !== false : declaresAlpha;
}
