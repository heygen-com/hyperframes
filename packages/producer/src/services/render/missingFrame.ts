import { runFfprobe } from "@hyperframes/engine";

/** Which frame a video one short of the plan lacks. */
export type MissingFrame = "last" | "earlier" | "unknown";

/** Told by where the final packet sits: at its planned place, an earlier one is gone; one place before it, the last. */
export async function findMissingFrame(
  videoPath: string,
  plannedFrames: number,
  fps: number,
  signal?: AbortSignal,
): Promise<MissingFrame> {
  try {
    const stdout = await runFfprobe(
      videoPath,
      ["-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0"],
      signal,
      { retainTail: true, maxChars: 4096 },
    );
    // The first line may be cut partway, so it is left out. B-frames put the latest time a few lines up.
    const times = stdout.trim().split("\n").slice(1).map(parseFloat).filter(Number.isFinite);
    const finalIndex = Math.round(Math.max(...times) * fps);
    if (finalIndex === plannedFrames - 1) return "earlier";
    return finalIndex === plannedFrames - 2 ? "last" : "unknown";
  } catch {
    // The video already passed its checks; a failed look at it must not fail the render.
    return "unknown";
  }
}
