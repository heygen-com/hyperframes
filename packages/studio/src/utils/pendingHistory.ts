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

export function pendingHistorySteps(writer: StudioProjectFileWriter) {
  const steps = pending.get(writer);
  return steps?.size ? Promise.allSettled(steps) : null;
}
