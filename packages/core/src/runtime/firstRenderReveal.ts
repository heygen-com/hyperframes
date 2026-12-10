import type { GsapStructureKey } from "./adapters/gsap";
import { isElementNode } from "./domRealm";
import { CLIP_HIDDEN_ATTR } from "./timedClipHide";
import type { RuntimeTimelineChildLike } from "./types";

type Child = RuntimeTimelineChildLike & {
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

type IndexedTween = { start: number; tween: Child };
const indexedTweensCache = new WeakMap<
  object,
  { version: string; tweens: IndexedTween[] | null }
>();

const plain = (child: Child) => (child.timeScale?.() ?? 1) === 1 && (child.repeat?.() ?? 0) === 0;
const startOf = (child: Child, offset: number) => offset + (child.startTime?.() ?? 0);
const endOf = (child: Child, start: number) => start + (child.totalDuration?.() ?? Infinity);
const targetsOf = (child: Child) => child.targets?.() ?? [];

function addHiddenClipsHolding(target: unknown, clips: Set<Element>): void {
  for (let el = isElementNode(target) ? target : null; el; el = el.parentElement)
    if (el.hasAttribute(CLIP_HIDDEN_ATTR)) clips.add(el);
}

function indexPlainTweens(timeline: Child): IndexedTween[] | null {
  const entries: IndexedTween[] = [];
  const visit = (parent: Child, offset: number): boolean => {
    const nestedTimelines = parent.getChildren?.(false, false, true) ?? [];
    for (let i = 0; i < nestedTimelines.length; i++) {
      const nested = nestedTimelines[i]!;
      if (!plain(nested) || !visit(nested, startOf(nested, offset))) return false;
    }
    const tweens = parent.getChildren?.(false, true, false) ?? [];
    for (let i = 0; i < tweens.length; i++) {
      const tween = tweens[i]!;
      entries.push({ start: startOf(tween, offset), tween });
    }
    return true;
  };
  if (!visit(timeline, 0)) return null;
  entries.sort((a, b) => a.start - b.start);
  return entries;
}

function indexedTweensOf(timeline: Child, structure: GsapStructureKey): IndexedTween[] | null {
  let cached = indexedTweensCache.get(structure.owner);
  if (cached?.version !== structure.version) {
    cached = { version: structure.version, tweens: indexPlainTweens(timeline) };
    indexedTweensCache.set(structure.owner, cached);
  }
  return cached.tweens;
}

function firstStartAfter(entries: IndexedTween[], from: number): number {
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (entries[mid]!.start <= from) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The hidden clips holding a target of a tween that starts in (from, to], so renders for the first time on a seek
 * there. Null when a nested timeline is scaled or repeats, as its children's times are then not plain offsets.
 */
export function clipsFirstRenderedIn(
  timeline: RuntimeTimelineChildLike,
  from: number,
  to: number,
  structure?: GsapStructureKey,
): Set<Element> | null {
  if (structure?.version) {
    const entries = indexedTweensOf(timeline as Child, structure);
    if (!entries) return null;
    const clips = new Set<Element>();
    for (let i = firstStartAfter(entries, from); i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.start > to) break;
      for (const target of targetsOf(entry.tween)) addHiddenClipsHolding(target, clips);
    }
    return clips;
  }
  const clips = new Set<Element>();
  const overlaps = (start: number, end: number) => end > from && start <= to;
  const timelinesIn = (parent: Child) => parent.getChildren?.(false, false, true) ?? [];
  // ignoreBeforeTime leaves out tweens that started before the span, which were drawn already.
  const tweensIn = (parent: Child, offset: number) =>
    parent.getChildren?.(false, true, false, from - offset) ?? [];
  const addTargets = (tween: Child, offset: number) => {
    const start = startOf(tween, offset);
    if (start > from && start <= to)
      for (const target of targetsOf(tween)) addHiddenClipsHolding(target, clips);
  };
  // Timelines wholly before the span were drawn already and ones after it are not reached, so neither is opened.
  const visit = (parent: Child, offset: number): boolean => {
    const nestedPlain = timelinesIn(parent).every((nested) => {
      const start = startOf(nested, offset);
      return plain(nested) && (!overlaps(start, endOf(nested, start)) || visit(nested, start));
    });
    if (nestedPlain) for (const tween of tweensIn(parent, offset)) addTargets(tween, offset);
    return nestedPlain;
  };
  return visit(timeline as Child, 0) ? clips : null;
}
