import type { OffScreenCopies } from "../lib/playbackTypes";

export const MORE_THAN_ONE_FRAME_SECONDS = 0.05;
const LOOK_AHEAD_SECONDS = 2;
const TIME_LEFT_FOR_THE_NEXT_CLIP_SECONDS = 1;
const WAITS_BEFORE_EVERY_COPY = 5;

export type CopyWait = {
  gen: number;
  settled: boolean;
  copies: OffScreenCopies;
  playing: boolean;
  time: number;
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
  // A slow computer's first wait can take longer; its second one may use up the whole look-ahead.
  const spare = last.count > 1 && last.copies ? 0 : TIME_LEFT_FOR_THE_NEXT_CLIP_SECONDS;
  if (since <= -MORE_THAN_ONE_FRAME_SECONDS || since >= LOOK_AHEAD_SECONDS - spare) return "due";
  return last.copies === false ? null : false;
}

/** Which copies a reloaded preview still waits for before it is shown at `time`; null when it can be shown. */
export function nextCopyWait(
  last: CopyWait | null,
  now: { playing: boolean; moved: boolean; time: number },
): OffScreenCopies | null {
  if (last?.copies === true || !(now.playing || now.moved)) return null;
  const next = now.playing ? nextWhilePlaying(last, now.time) : nextWhilePaused(last, now.time);
  return next !== null && last && last.count >= WAITS_BEFORE_EVERY_COPY ? true : next;
}
