// A cut-out made remotely can take over a minute: past a fixed wait its effect is taken off, so it never holds the run.
import { CUTOUT_WAIT_MS, type Cutouts, OPENING_S } from "./cutouts.js";
import { filledGaps } from "./gapFill.js";
import { dropFromHere } from "./look.js";
import type { Motion } from "./motion.js";
import { faceIn } from "./said.js";
import { layersOf, layHere, type Layers } from "./steps.js";
import type { Work } from "./work.js";

export { CUTOUT_WAIT_MS };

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

export async function openingIfSeen(
  cutouts: Pick<Cutouts, "opening">,
  motion: Promise<Motion>,
  clip: { width: number; height: number; seconds: number },
): Promise<void> {
  if (faceIn(await motion, clip, 0, Math.min(OPENING_S, clip.seconds))) await cutouts.opening();
}

export const byStart = <T extends { start: number }>(all: T[]): T[] =>
  [...all].sort((a, b) => a.start - b.start);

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
