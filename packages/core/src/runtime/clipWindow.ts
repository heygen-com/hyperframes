import { sameInstant } from "../clipFacts";
import { durationToFrameCount } from "../fps";
import {
  exportClipWindow,
  FRAME_BOUNDARY_EPSILON,
  safeFps,
  snapTimeToFrameBoundary,
} from "../inline-scripts/parityContract";

export const hasClipStarted = (time: number, start: number) =>
  time >= start || sameInstant(time, start);

/** Half-open: two back-to-back clips never both hold the shared boundary instant, float sums included. */
export const isInClipWindow = (time: number, start: number, end: number): boolean =>
  hasClipStarted(time, start) && time < end && !sameInstant(time, end);

const TERMINAL_EPSILON_SECONDS = 1e-6;

/**
 * Visibility window: half-open, except a clip that runs to the composition's end also owns
 * the terminal instant, so a finished film rests on its last frame instead of going blank.
 */
export const isClipVisibleAt = (
  time: number,
  start: number,
  end: number,
  compositionDuration: number,
): boolean =>
  isInClipWindow(time, start, end) ||
  (hasClipStarted(time, start) &&
    compositionDuration > 0 &&
    end >= compositionDuration - TERMINAL_EPSILON_SECONDS);

/** The one on-screen rule render, snapshot and preview share: edges a hair off a frame count as on it. */
export const isClipOnScreenAt = (
  time: number,
  start: number,
  end: number,
  fps: number,
  compositionDuration: number,
): boolean => {
  const snapped = exportClipWindow(start, end, fps);
  const rate = safeFps(fps);
  const farthestSnapMovesBothEnds = (2 * FRAME_BOUNDARY_EPSILON) / rate;
  const endsWithFilm =
    compositionDuration > 0 && end >= compositionDuration - farthestSnapMovesBothEnds;
  const lastExportedFrame = (durationToFrameCount(compositionDuration, rate) - 1) / rate;
  const isFilmOver =
    time >= Math.min(compositionDuration, snapTimeToFrameBoundary(compositionDuration, rate));
  const restsOnLastExportedFrame =
    isFilmOver && isInClipWindow(lastExportedFrame, snapped.start, snapped.end);
  const filmEnd = endsWithFilm || restsOnLastExportedFrame ? snapped.end : compositionDuration;
  return isClipVisibleAt(time, snapped.start, snapped.end, filmEnd);
};
