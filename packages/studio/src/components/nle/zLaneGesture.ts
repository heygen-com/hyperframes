import type { DomEditPatchBatchesResult } from "../../hooks/domEditCommitTypes";
import { inStudioEdit, startStudioPendingEdit } from "../../utils/studioPendingEdits";
import type { StudioEditIds } from "../../utils/studioPendingEdits";

/**
 * Run one COMPLETE z→lane gesture — the z-index persist followed by its
 * timeline lane mirror — as a single serialized transaction.
 *
 * Why a queue: the two phases persist through DIFFERENT pipelines (the z patch
 * rides the DOM-edit save queue, the lane move rides the timeline/SDK move
 * path). Each gesture orders its own phases by awaiting the z persist, but
 * without cross-gesture serialization a second rapid gesture can land between
 * the first gesture's phases and the interleaved file writes can clobber each
 * other. Canvas z→lane and timeline lane→z gestures both chain through this
 * single module-level tail, so gesture B cannot start until gesture A settled.
 *
 * Why the durability gate: a resolved z commit is not necessarily durable —
 * when the server cannot match a patch target, commitDomEditPatchBatches
 * resolves with `durable: false` (after scheduling a reload to
 * reconverge). Mirroring a lane move onto a z state that disk never held
 * would desync track order from what actually paints, so the mirror phase is
 * skipped and the gesture resolves `false`.
 *
 * Failures never wedge the queue: a rejected gesture propagates to ITS caller
 * while the tail continues for the next gesture.
 */
let gestureTail: Promise<void> | null = null;

/** The single ordering owner for every gesture that crosses z/lane persistence. */
type InEdit = <T>(phase: () => T) => T;

function serializeZLaneGesture<Result>(run: (inEdit: InEdit) => Promise<Result>): Promise<Result> {
  const previous = gestureTail;
  let release!: () => void;
  let editIds!: StudioEditIds;
  startStudioPendingEdit((ids) => {
    editIds = ids;
    return new Promise<void>((resolve) => (release = resolve));
  });
  const inEdit: InEdit = (phase) => inStudioEdit(editIds, phase);
  const runInEdit = () => run(inEdit);
  // Preserve synchronous optimistic updates for the first gesture. A queued
  // gesture starts only after the preceding gesture fully settled.
  let gesture: Promise<Result>;
  if (previous) {
    gesture = previous.then(runInEdit, runInEdit);
  } else {
    try {
      gesture = Promise.resolve(runInEdit());
    } catch (error) {
      gesture = Promise.reject(error);
    }
  }
  void gesture.then(release, release);
  const tail = gesture.then(
    () => undefined,
    () => undefined,
  );
  gestureTail = tail;
  void tail.then(() => {
    if (gestureTail === tail) gestureTail = null;
  });
  return gesture;
}

export function runZLaneGesture(input: {
  /** Phase 1: persist the z patch (handleDomZIndexReorderCommit). */
  commitZ: () => Promise<DomEditPatchBatchesResult | undefined | void>;
  /** Phase 2: mirror into a timeline lane move; only runs on a durable phase 1. */
  mirror: () => Promise<boolean>;
}): Promise<boolean> {
  const run = async (inEdit: InEdit): Promise<boolean> => {
    const result = await inEdit(input.commitZ);
    if (result && !result.durable) return false;
    return inEdit(input.mirror);
  };
  return serializeZLaneGesture(run);
}

/** Run one lane→z gesture under the same owner as canvas z→lane gestures. */
export function runLaneZGesture(input: {
  commitLane: () => Promise<boolean>;
  commitZ: () => Promise<void>;
}): Promise<boolean> {
  return serializeZLaneGesture(async (inEdit) => {
    if (!(await inEdit(input.commitLane))) return false;
    await inEdit(input.commitZ);
    return true;
  });
}
