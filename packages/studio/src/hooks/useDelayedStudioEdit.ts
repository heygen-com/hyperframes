import { useRef } from "react";
import {
  addStudioPendingEditFlushListener,
  holdStudioPendingEdit,
  inStudioEdit,
} from "../utils/studioPendingEdits";
import { useMountEffect } from "./useMountEffect";

interface DelayedCommit {
  edit: ReturnType<typeof holdStudioPendingEdit>;
  run: () => unknown;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface DelayedStudioEdit {
  open: (run: () => unknown) => void;
  schedule: (run: () => unknown, delayMs: number) => void;
  commit: <T>(run: () => T) => T;
  commitHeld: () => unknown;
  drop: () => void;
}

// A save held back by a timer is a pending edit from its first change, and a flush commits it at once.
export function useDelayedStudioEdit(onUnmount: "commit" | "drop"): DelayedStudioEdit {
  const delayedRef = useRef<DelayedCommit | null>(null);
  const mountedRef = useRef(false);
  const take = () => {
    const delayed = delayedRef.current;
    delayedRef.current = null;
    if (delayed?.timer) clearTimeout(delayed.timer);
    return delayed;
  };
  const hold = (run: () => unknown, delayMs: number | null) => {
    if (!mountedRef.current) return void (onUnmount === "commit" && run());
    const edit = take()?.edit ?? holdStudioPendingEdit();
    const timer = delayMs === null ? null : setTimeout(() => delayedEdit.commitHeld(), delayMs);
    delayedRef.current = { edit, run, timer };
  };
  const finish = <T>(delayed: DelayedCommit, run: () => T): T => {
    let saved: T | undefined;
    try {
      saved = inStudioEdit(delayed.edit.editIds, run);
      return saved;
    } finally {
      delayed.edit.settle(saved instanceof Promise ? saved : undefined);
    }
  };
  const delayedEdit = useRef<DelayedStudioEdit>({
    open: (run) => hold(run, null),
    schedule: hold,
    commit(run) {
      const delayed = take();
      return delayed ? finish(delayed, run) : run();
    },
    commitHeld() {
      const delayed = take();
      return delayed ? finish(delayed, delayed.run) : undefined;
    },
    drop: () => take()?.edit.settle(),
  }).current;
  useMountEffect(() => {
    mountedRef.current = true;
    const stopCommitOnFlush = addStudioPendingEditFlushListener(() => delayedEdit.commitHeld());
    return () => {
      mountedRef.current = false;
      stopCommitOnFlush();
      if (onUnmount === "commit") delayedEdit.commitHeld();
      else delayedEdit.drop();
    };
  });
  return delayedEdit;
}
