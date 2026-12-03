// A cut-out is made remotely and can take over a minute; the rest of the run is done long before. Past a fixed wait
// after the plan, the effect that needs it is taken off and its seconds filled, so one slow cut-out never holds the run.
import { filledGaps } from "./gapFill.js";
import { dropFromHere } from "./look.js";
import { layersOf, layHere, type Layers } from "./steps.js";
import type { Work } from "./work.js";

/** The pick, then `then` once it has answered or failed: the opening's cut-out goes before the plan is asked. */
export const afterPick =
  <A extends unknown[], R>(pick: (...args: A) => Promise<R>, then: () => void) =>
  async (...args: A): Promise<R> => {
    try {
      return await pick(...args);
    } finally {
      then();
    }
  };

/** The effects in the order they play, the opening's first. */
export const byStart = <T extends { start: number }>(all: T[]): T[] =>
  [...all].sort((a, b) => a.start - b.start);

/** The longest the run waits for a cut-out, counted from when the plan exists. */
export const CUTOUT_WAIT_MS = 40_000;

export const lateReason = `its cut-out did not come within ${CUTOUT_WAIT_MS / 1000} s of the plan`;

/** What made gives by the deadline, or null once the deadline passes; what it gives later is not used. */
export function inTime<T>(made: Promise<T>, deadline: number): Promise<T | null> {
  return new Promise((done, fail) => {
    const timer = setTimeout(() => done(null), Math.max(0, deadline - Date.now()));
    made.then(
      (value) => {
        clearTimeout(timer);
        done(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        fail(err);
      },
    );
  });
}

/** The effects whose cut-out never came taken off, and the seconds they leave filled as any taken-off effect's are. */
export async function withoutCutouts(
  work: Work,
  gone: { id: string; reason: string }[],
): Promise<Layers> {
  await dropFromHere(work, gone);
  await filledGaps(work).catch(() => []);
  return layersOf(await layHere(work));
}
