import { offerUndoOfHeldKeys, withdrawUndoOfHeldKeys } from "./studioPendingEdits";
import type { StudioProjectFileWriter } from "./studioFileMutationCoordinator";

// Undo releases the file before it removes a vanished clip from the selection.
const pending = new WeakMap<StudioProjectFileWriter, Set<Promise<void>>>();

export function trackHistoryStep(writer: StudioProjectFileWriter, step: Promise<void>) {
  const steps = pending.get(writer) ?? new Set<Promise<void>>();
  pending.set(writer, steps);
  steps.add(step);
  const done = () => steps.delete(step);
  void step.then(done, done);
  return step;
}

export function waitToDuplicate(writer: StudioProjectFileWriter, signal: AbortSignal) {
  const steps = pending.get(writer);
  if (!steps?.size) return null;
  return new Promise<boolean>((resolve) => {
    const finish = (proceed: boolean) => {
      withdrawUndoOfHeldKeys(cancel);
      signal.removeEventListener("abort", cancel);
      resolve(proceed);
    };
    const cancel = () => finish(false);
    offerUndoOfHeldKeys(cancel);
    signal.addEventListener("abort", cancel);
    void Promise.allSettled(steps).then(() => finish(true));
  });
}
