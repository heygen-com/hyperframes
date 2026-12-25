import type { OffScreenCopies } from "../lib/playbackTypes";

export const MORE_THAN_ONE_FRAME_SECONDS = 0.05;
// A wait for the copies due soon reaches 2 s past its time: this far on, the next clip still has time to load.
const DUE_WAIT_HOLDS_SECONDS = 1;

const LOOK_AHEAD_SECONDS = 2;
// Then it asks for every copy, once: a film that is paused, played and moved must not hold an edit back for good.
const MAX_WAITS = 5;

export type CopyWait = {
  gen: number;
  settled: boolean;
  copies: OffScreenCopies;
  playing: boolean;
  time: number;
  /** Which wait of this reload it is, from 1. */
  count: number;
};

function nextWhilePaused(last: CopyWait | null, time: number): OffScreenCopies | null {
  if (last?.copies !== false) return false;
  if (Math.abs(time - last.time) <= MORE_THAN_ONE_FRAME_SECONDS) return null;
  return !last.playing;
}

/** Those due soon, then the picture on screen where the film has got to; again those due soon wherever it jumped. */
function nextWhilePlaying(last: CopyWait | null, time: number): OffScreenCopies | null {
  if (!last || (last.copies === false && !last.playing)) return "due";
  const since = time - last.time;
  // On a slow computer the first wait can take longer than that; the second one may use up the whole look-ahead.
  const holds = last.count > 1 && last.copies ? LOOK_AHEAD_SECONDS : DUE_WAIT_HOLDS_SECONDS;
  if (since <= -MORE_THAN_ONE_FRAME_SECONDS || since >= holds) return "due";
  return last.copies === false ? null : false;
}

/** Which copies a reloaded preview still waits for before it is shown at `time`; null when it can be shown. */
export function nextCopyWait(
  last: CopyWait | null,
  now: { playing: boolean; moved: boolean; time: number },
): OffScreenCopies | null {
  if (last?.copies === true || !(now.playing || now.moved)) return null;
  const next = now.playing ? nextWhilePlaying(last, now.time) : nextWhilePaused(last, now.time);
  return next !== null && last && last.count >= MAX_WAITS ? true : next;
}
