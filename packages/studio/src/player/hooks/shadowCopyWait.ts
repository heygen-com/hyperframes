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

/** Which copies a reloaded preview still waits for before it is shown at `time`; null when it can be shown. */
export function nextCopyWait(
  last: CopyWait | null,
  now: { playing: boolean; moved: boolean; time: number },
): OffScreenCopies | null {
  if (!now.playing && !now.moved) return null;
  const copies = now.playing ? "due" : false;
  if (!last) return copies;
  if (last.copies === true) return null;
  if (last.copies !== copies) return last.again || copies;
  const since = now.time - last.time;
  const holds = now.playing
    ? since >= 0 && since < DUE_WAIT_HOLDS_SECONDS
    : Math.abs(since) <= MORE_THAN_ONE_FRAME_SECONDS;
  return holds ? null : true;
}
