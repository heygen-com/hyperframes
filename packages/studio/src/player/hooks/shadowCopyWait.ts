import type { OffScreenCopies } from "../lib/playbackTypes";

export const MORE_THAN_ONE_FRAME_SECONDS = 0.05;
// A wait for the copies due soon reaches 2 s past its time: this far on, the next clip still has time to load.
const DUE_WAIT_HOLDS_SECONDS = 1;

export type CopyWait = {
  gen: number;
  settled: boolean;
  copies: OffScreenCopies;
  again: boolean;
  time: number;
};

/** Which copies a reloaded preview still waits for before it is shown at `time`; null when it can be shown. While the
 * film plays: those due soon, then, where it has got to since, the picture on screen. */
export function nextCopyWait(
  last: CopyWait | null,
  now: { playing: boolean; moved: boolean; time: number },
): OffScreenCopies | null {
  if ((!now.playing && !now.moved) || last?.copies === true) return null;
  const since = now.time - (last?.time ?? 0);
  if (!now.playing) {
    if (last?.copies !== false) return false;
    return Math.abs(since) <= MORE_THAN_ONE_FRAME_SECONDS ? null : true;
  }
  if (last?.copies === "due")
    return last.again || (since >= 0 && since < DUE_WAIT_HOLDS_SECONDS) ? false : "due";
  return last?.again ? null : "due";
}
