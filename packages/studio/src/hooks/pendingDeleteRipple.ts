import type { TimelineElement } from "../player";
import type { TimelineEditQueue } from "./timelineEditQueue";

type Timing = { element: TimelineElement; start: number };
type Ripple = { offsets: Map<string, number>; cancelled: boolean };
const pending = new WeakMap<TimelineEditQueue, Set<Ripple>>();
const key = (element: TimelineElement) => element.key ?? element.id;

// The gesture holds the very same clip snapshot as the queued move. Its
// success and rollback must use the same start as the write.
const restoredStarts = new WeakMap<TimelineElement, number>();
export function dragStart(element: TimelineElement, target = element.start): number {
  return target === element.start ? (restoredStarts.get(element) ?? target) : target;
}

export function pendingDeleteRipple(queue: TimelineEditQueue, changes: Timing[]) {
  const active = pending.get(queue) ?? new Set<Ripple>();
  pending.set(queue, active);
  const ripple = {
    offsets: new Map(changes.map(({ element, start }) => [key(element), element.start - start])),
    cancelled: false,
  };
  active.add(ripple);
  return (changed: boolean) => {
    ripple.cancelled = !changed;
    active.delete(ripple);
    return changes.filter(({ element }) => ripple.offsets.has(key(element)));
  };
}

export function followsDeleteRipple(queue: TimelineEditQueue, changes: Timing[]) {
  return [...(pending.get(queue) ?? [])].some(({ offsets }) =>
    changes.some(({ element }) => offsets.has(key(element))),
  );
}

/** A trim or ripple starts where the clip was shown. Undo only the shifts it saw
 * that the server later reported left no gap, keeping the gesture's own delta. */
export function queuedTiming<T extends Timing>(
  queue: TimelineEditQueue,
  changes: T[],
  gesture: "move" | "relative" = "relative",
) {
  const earlier = [...(pending.get(queue) ?? [])].map((ripple) => {
    const { offsets } = ripple;
    // A horizontal drop gives later edits an absolute start. Earlier edits
    // still need the offsets they saw when they were queued.
    if (gesture === "move") {
      const remaining = new Map(offsets);
      for (const { element, start } of changes) {
        if (start !== element.start) remaining.delete(key(element));
      }
      ripple.offsets = remaining;
    }
    return { ripple, offsets };
  });
  return () => {
    if (!earlier.some(({ ripple }) => ripple.cancelled)) return changes;
    return changes.map((change) => {
      const { element, start } = change;
      let offset = 0;
      for (const { ripple, offsets } of earlier) {
        if (ripple.cancelled) offset += offsets.get(key(element)) ?? 0;
      }
      if (!offset) return change;
      if (gesture === "move") restoredStarts.set(element, element.start + offset);
      return {
        ...change,
        start: gesture === "move" ? dragStart(element, start) : start + offset,
        element: { ...element, start: element.start + offset },
      };
    });
  };
}
