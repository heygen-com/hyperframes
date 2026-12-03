import type { TimelineElement } from "../store/playerStore";
import { sameTimelineText } from "../lib/timelineText";

const sameValue = (a: unknown, b: unknown): boolean =>
  Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((item, index) => item === b[index])
    : a === b;

function sameInEveryField(a: TimelineElement, b: TimelineElement): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof TimelineElement)[]);
  return [...keys].every((key) =>
    key === "text" ? sameTimelineText(a.text, b.text) : sameValue(a[key], b[key]),
  );
}

export function timelineElementsChanged(
  previous: TimelineElement[],
  next: TimelineElement[],
): boolean {
  if (next.length !== previous.length) return true;
  return next.some((element, index) => {
    const prior = previous[index];
    return !prior || !sameInEveryField(prior, element);
  });
}

/** `next` with each element that reads the same as before kept as its prior object, matched by key, so memoized
 * clips skip a render when only another clip changed. */
export function keepUnchangedElements(
  previous: TimelineElement[],
  next: TimelineElement[],
): TimelineElement[] {
  const prior = new Map(previous.map((el) => [el.key ?? el.id, el]));
  return next.map((el) => {
    const before = prior.get(el.key ?? el.id);
    return before && sameInEveryField(before, el) ? before : el;
  });
}
