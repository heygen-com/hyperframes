import { isElementNode } from "./domRealm";
import { CLIP_HIDDEN_ATTR } from "./timedClipHide";
import type { RuntimeTimelineChildLike } from "./types";

type Child = RuntimeTimelineChildLike & {
  timeline?: Child;
  timeScale?: () => number;
  repeat?: () => number;
  totalDuration?: () => number;
  getChildren?: (
    nested?: boolean,
    tweens?: boolean,
    timelines?: boolean,
    ignoreBeforeTime?: number,
  ) => Child[];
};

const plain = (child: Child) => (child.timeScale?.() ?? 1) === 1 && (child.repeat?.() ?? 0) === 0;
export const roundGsapTime = (time: number) => Math.round(time * 1e7) / 1e7;
const startOf = (child: Child, offset: number) =>
  roundGsapTime(offset + (child.startTime?.() ?? 0));
const endOf = (child: Child, start: number) =>
  roundGsapTime(start + (child.totalDuration?.() ?? Infinity));
const targetsOf = (child: Child) => child.targets?.() ?? [];

function addHiddenClipsHolding(target: unknown, clips: Set<Element>): void {
  for (let el = isElementNode(target) ? target : null; el; el = el.parentElement)
    if (el.hasAttribute(CLIP_HIDDEN_ATTR)) clips.add(el);
}

/**
 * The hidden clips around targets that can draw for the first time during this seek.
 * Null when a nested timeline is scaled or repeats, as its children's times are then not plain offsets.
 */
export function clipsFirstRenderedIn(
  timeline: RuntimeTimelineChildLike,
  from: number,
  to: number,
  hasOwnClock: (nested: object) => boolean = () => false,
  targets?: Set<Element>,
): Set<Element> | null {
  const clips = new Set<Element>();
  const overlaps = (start: number, end: number) => end > from && start <= to;
  const timelinesIn = (parent: Child) =>
    (parent.getChildren?.(false, false, true) ?? []).filter((nested) => !hasOwnClock(nested));
  const addTargets = (tween: Child) => {
    for (const target of targetsOf(tween)) {
      if (isElementNode(target)) targets?.add(target);
      addHiddenClipsHolding(target, clips);
    }
  };
  // GSAP staggers draw through a private timeline, sometimes just after the exact start frame.
  const visitTween = (tween: Child, offset: number, insideTween: boolean): boolean => {
    const start = startOf(tween, offset);
    if (start > to) return true;
    if (start > from || (insideTween && start === from)) addTargets(tween);
    if (!tween.timeline) return true;
    return plain(tween) && (endOf(tween, start) <= from || visit(tween.timeline, start, true));
  };
  // Timelines wholly before the span were drawn already and ones after it are not reached, so neither is opened.
  const visit = (parent: Child, offset: number, insideTween = false): boolean => {
    const nestedPlain = timelinesIn(parent).every((nested) => {
      const start = startOf(nested, offset);
      return plain(nested) && (!overlaps(start, endOf(nested, start)) || visit(nested, start));
    });
    if (!nestedPlain) return false;
    const tweens = (parent.getChildren?.(false, true, false) ?? []) as Child[];
    return tweens.every((tween) => visitTween(tween, offset, insideTween));
  };
  return visit(timeline as Child, 0) ? clips : null;
}
