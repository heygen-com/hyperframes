import { seenTimeout } from "../lib/seenTimeout";
import type { OffScreenCopies } from "../lib/playbackTypes";

const MORE_THAN_ONE_FRAME_SECONDS = 0.05;
const LOOK_AHEAD_SECONDS = 2;
const TIME_LEFT_FOR_THE_NEXT_CLIP_SECONDS = 1;
const ALL_WAITS_MS = 5000;
const MIN_PICTURE_WAIT_MS = 1000;

export function lookAheadLimitMs(wait: CopyWait): number | undefined {
  if (wait.copies !== "due") return undefined;
  return Math.max(MIN_PICTURE_WAIT_MS, ALL_WAITS_MS - wait.waitedMs);
}

export type CopyWait = {
  gen: number;
  settled: boolean;
  stop?: () => void;
  lookAheadExpired?: boolean;
  copies: OffScreenCopies;
  playing: boolean;
  time: number;
  startedAt: number;
  /** How long this wait took, and the reload's waits before it. */
  tookMs: number;
  waitedMs: number;
  /** Where the film was when those due soon were last waited for. */
  dueFrom: number | null;
  videoStarts: readonly number[];
};

export type CopyWaitNow = { playing: boolean; moved: boolean; time: number };

export function copyWaitNow(playing: boolean, time: number, shadowTime: number): CopyWaitNow {
  return { playing, moved: Math.abs(time - shadowTime) > MORE_THAN_ONE_FRAME_SECONDS, time };
}

function nextWhilePaused(last: CopyWait | null, time: number): OffScreenCopies | null {
  if (last?.copies !== false) return false;
  if (Math.abs(time - last.time) <= MORE_THAN_ONE_FRAME_SECONDS) return null;
  return !last.playing;
}

/** Out of time: the picture on screen once more, then it is shown. */
const lastPicture = (last: CopyWait) =>
  last.waitedMs >= ALL_WAITS_MS && last.copies === false ? null : false;

/** How far past `time` the videos due soon were waited for; none once the film went back. */
function secondsAhead({ time: from, dueFrom }: CopyWait, time: number): number {
  const wentBack = time - from <= -MORE_THAN_ONE_FRAME_SECONDS;
  return dueFrom === null || wentBack ? 0 : dueFrom + LOOK_AHEAD_SECONDS - time;
}

const pictureStands = ({ copies, videoStarts, time: from }: CopyWait, time: number) =>
  copies === false && !videoStarts.some((start) => start > from && start <= time);

/** Those due soon, then the picture where the film has got to, until no video began while it was waited for. */
function nextWhilePlaying(last: CopyWait | null, time: number): OffScreenCopies | null {
  if (!last?.playing) return "due";
  if (last.waitedMs + last.tookMs >= ALL_WAITS_MS) return lastPicture(last);
  const ahead = secondsAhead(last, time);
  if (ahead > 0 && pictureStands(last, time)) return null;
  return ahead > TIME_LEFT_FOR_THE_NEXT_CLIP_SECONDS ? false : "due";
}

/** Which copies a reloaded preview still waits for before it is shown at `now.time`; null when it can be shown. */
export function nextCopyWait(last: CopyWait | null, now: CopyWaitNow): OffScreenCopies | null {
  // Playback may have paused behind a loader since the lookahead expired.
  if (last?.lookAheadExpired) return false;
  if (last?.copies === true || !(now.playing || now.moved)) return null;
  return now.playing ? nextWhilePlaying(last, now.time) : nextWhilePaused(last, now.time);
}

/** The wait for `copies` that starts now. */
export function startCopyWait(
  gen: number,
  last: CopyWait | null,
  copies: OffScreenCopies,
  { playing, time }: CopyWaitNow,
): CopyWait {
  return {
    gen,
    settled: false,
    copies,
    playing,
    time,
    startedAt: performance.now(),
    tookMs: 0,
    waitedMs: last ? last.waitedMs + last.tookMs : 0,
    dueFrom: copies === "due" ? time : (last?.dueFrom ?? null),
    videoStarts: last?.videoStarts ?? [],
  };
}

/** A late paint from a previous seek must never advance the next one. */
export function waitForCopyPaint(
  wait: CopyWait,
  painted: Promise<void>,
  starts: Promise<readonly number[]>,
  playingNow: () => boolean,
  ready: () => void,
): void {
  let stopped = false;
  const stop = () => {
    stopped = true;
    cancelTimer?.();
  };
  const finish = (videoStarts: readonly number[]) => {
    if (stopped) return;
    stop();
    wait.videoStarts = videoStarts;
    wait.tookMs = performance.now() - wait.startedAt;
    wait.settled = true;
    ready();
  };
  const limit = lookAheadLimitMs(wait);
  const cancelTimer =
    limit !== undefined
      ? seenTimeout(limit, () => {
          if (!playingNow()) return;
          wait.lookAheadExpired = true;
          finish(wait.videoStarts);
        })
      : undefined;
  void Promise.all([starts, painted]).then(([videos]) => finish(videos));
  wait.stop = stop;
}
