import { loadLimitMs } from "@hyperframes/core/load-limit";

export interface ThumbnailOutputDimensions {
  width: number;
  height: number;
  outputWidth: number;
  outputHeight: number;
}

/** Sole adapter rule for capturing authored layout at bounded physical dimensions. */
export function thumbnailDeviceScaleFactor({
  width,
  height,
  outputWidth,
  outputHeight,
}: ThumbnailOutputDimensions): number {
  const dimensions = [width, height, outputWidth, outputHeight];
  if (dimensions.some((value) => !Number.isFinite(value) || value <= 0)) {
    throw new RangeError("Thumbnail dimensions must be positive finite numbers");
  }
  return Math.min(1, outputWidth / width, outputHeight / height);
}

export function thumbnailFailureWithoutValues(error: unknown, previewUrl: string): string {
  const text = error instanceof Error ? error.message : String(error);
  const shown = previewUrl.split("?")[0]!;
  return text.replaceAll(previewUrl, shown).replaceAll(new URL(previewUrl).href, shown);
}

const PLATFORM_NAMES: Record<string, string> = {
  win32: "Windows",
  linux: "Linux",
  darwin: "Macintosh",
};

export function thumbnailLoadLimitMs(platform: string = process.platform): number {
  return loadLimitMs({ userAgent: PLATFORM_NAMES[platform] ?? platform });
}
