import { spawnStreamingEncoder } from "@hyperframes/engine";

/** Starts an encoder that runs while frames are still being captured, one step below the capture's priority. */
export function spawnCaptureEncoder(
  ...[outputPath, options, signal, config]: Parameters<typeof spawnStreamingEncoder>
): ReturnType<typeof spawnStreamingEncoder> {
  return spawnStreamingEncoder(
    outputPath,
    { ...options, belowNormalPriority: true },
    signal,
    config,
  );
}
