import { runFfprobe } from "@hyperframes/engine";

/**
 * How a video lost its one frame. `short_timeline`: it ends one frame early, so either any frame was lost before
 * it got a time, or the final one after. `timestamp_gap`: an earlier frame was lost after it got its time.
 */
export type MissingFrame = "short_timeline" | "timestamp_gap" | "unknown";

const TAIL_CHARS = 4096;

/** Told by where the final packet sits: at its planned place, or one place before it. */
export async function findMissingFrame(
  videoPath: string,
  plannedFrames: number,
  fps: number,
  signal?: AbortSignal,
): Promise<MissingFrame> {
  try {
    const stdout = await runFfprobe(
      videoPath,
      [
        ...["-select_streams", "v:0", "-of", "csv=p=0"],
        ...["-show_entries", "packet=pts_time:stream=start_time"],
      ],
      signal,
      { retainTail: true, maxChars: TAIL_CHARS },
    );
    const lines = stdout.trim().split("\n");
    // A full tail may start partway through a number: 15.133333 would read as 133333.
    if (stdout.length >= TAIL_CHARS) lines.shift();
    // The stream's start follows the packets. B-frames put the latest time a few lines up.
    const times = lines.map(parseFloat);
    const start = times.pop() || 0;
    const finalIndex = Math.round((Math.max(...times.filter(Number.isFinite)) - start) * fps);
    if (finalIndex === plannedFrames - 1) return "timestamp_gap";
    return finalIndex === plannedFrames - 2 ? "short_timeline" : "unknown";
  } catch {
    // The video already passed its checks; a failed look at it must not fail the render.
    return "unknown";
  }
}
