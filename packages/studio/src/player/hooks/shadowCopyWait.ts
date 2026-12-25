import type { OffScreenCopies } from "../lib/playbackTypes";

export const MORE_THAN_ONE_FRAME_SECONDS = 0.05;
// A wait for the copies due soon reaches 2 s past its time: this far on, the next clip still has time to load.
const DUE_WAIT_HOLDS_SECONDS = 1;

export type CopyWait = {
  gen: number;
  settled: boolean;
  copies: OffScreenCopies;
  again: boolean;
  playing: boolean;
  time: number;
};

function nextWhilePaused(last: CopyWait | null, time: number): OffScreenCopies | null {
  if (last?.copies !== false) return false;
  if (Math.abs(time - last.time) <= MORE_THAN_ONE_FRAME_SECONDS) return null;
  return !last.playing;
}

/** Those due soon, then the picture on screen where the film has got to since. */
function nextWhilePlaying(last: CopyWait | null, time: number): OffScreenCopies | null {
  if (!last || (last.copies === false && !last.again)) return "due";
  const since = time - last.time;
  const playedOn = since > -MORE_THAN_ONE_FRAME_SECONDS && since < DUE_WAIT_HOLDS_SECONDS;
  if (last.copies === "due") return last.again || playedOn ? false : "due";
  return playedOn ? null : true;
}

/** Which copies a reloaded preview still waits for before it is shown at `time`; null when it can be shown. */
export function nextCopyWait(
  last: CopyWait | null,
  now: { playing: boolean; moved: boolean; time: number },
): OffScreenCopies | null {
  if (last?.copies === true || !(now.playing || now.moved)) return null;
  return now.playing ? nextWhilePlaying(last, now.time) : nextWhilePaused(last, now.time);
}
