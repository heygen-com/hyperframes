import type { OffScreenCopies } from "../lib/playbackTypes";

export const MORE_THAN_ONE_FRAME_SECONDS = 0.05;
const LOOK_AHEAD_SECONDS = 2;
const TIME_LEFT_FOR_THE_NEXT_CLIP_SECONDS = 1;
const ALL_WAITS_MS = 5000;

export type CopyWait = {
  gen: number;
  settled: boolean;
  copies: OffScreenCopies;
  playing: boolean;
  time: number;
  /** When this wait and the reload's first one began, on the wall clock. */
  at: number;
  firstAt: number;
  /** Where the film was when those due soon were last waited for. */
  dueFrom: number | null;
  /** Where the reloaded film's clips begin; empty when it does not say. */
  starts: readonly number[];
};

export type CopyWaitNow = { playing: boolean; moved: boolean; time: number; at: number };

function nextWhilePaused(last: CopyWait | null, time: number): OffScreenCopies | null {
  if (last?.copies !== false) return false;
  if (Math.abs(time - last.time) <= MORE_THAN_ONE_FRAME_SECONDS) return null;
  return !last.playing;
}

/** Those due soon, then the picture where the film has got to, until no clip began while it was waited for. */
function nextWhilePlaying(last: CopyWait | null, time: number): OffScreenCopies | null {
  if (!last || last.dueFrom === null || !last.playing) return "due";
  const sinceDue = time - last.dueFrom;
  if (time - last.time <= -MORE_THAN_ONE_FRAME_SECONDS || sinceDue >= LOOK_AHEAD_SECONDS)
    return "due";
  const began = last.starts.some((start) => start > last.time && start <= time);
  if (last.copies === false && !began) return null;
  return sinceDue >= LOOK_AHEAD_SECONDS - TIME_LEFT_FOR_THE_NEXT_CLIP_SECONDS ? "due" : false;
}

/** Which copies a reloaded preview still waits for before it is shown at `now.time`; null when it can be shown. */
export function nextCopyWait(last: CopyWait | null, now: CopyWaitNow): OffScreenCopies | null {
  if (last?.copies === true || !(now.playing || now.moved)) return null;
  const next = now.playing ? nextWhilePlaying(last, now.time) : nextWhilePaused(last, now.time);
  if (next === null || !last || now.at - last.firstAt < ALL_WAITS_MS) return next;
  // Out of time: the picture on screen once more, then it is shown.
  return last.copies === false && last.at - last.firstAt >= ALL_WAITS_MS ? null : false;
}

/** The wait for `copies` that starts now. */
export function startCopyWait(
  gen: number,
  last: CopyWait | null,
  copies: OffScreenCopies,
  { playing, time, at }: CopyWaitNow,
): CopyWait {
  return {
    gen,
    settled: false,
    copies,
    playing,
    time,
    at,
    firstAt: last?.firstAt ?? at,
    dueFrom: copies === "due" ? time : (last?.dueFrom ?? null),
    starts: last?.starts ?? [],
  };
}
