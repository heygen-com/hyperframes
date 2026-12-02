import type { Page } from "puppeteer-core";

/**
 * GSAP records a tween's start value from the computed style, and `visibility` is inherited. When an element with no
 * visibility of its own gets its first visibility tween at or after a tween on an element around it, it records the
 * value it inherited then. Scrubbing back restores it to that value inline, so it shows inside its hidden parent (or
 * stays hidden inside a shown one). Renders only move forward and a fresh seek never ran the tweens, so only a
 * scrubbed preview shows it.
 */

/** Seconds: two tweens closer than this run in the same frame. */
const SAME_TIME = 0.001;

export interface VisibilityTween {
  timeline: string;
  /** Render order within the timeline at the same time. */
  order: number;
  target: number;
  label: string;
  start: number;
  /** Targets of other visibility tweens that contain this one. */
  inside: number[];
  /** The target had a visibility of its own at load, so no tween of its records an inherited one. */
  own: boolean;
}

export interface NestedVisibility {
  timeline: string;
  outer: string;
  /** The elements inside `outer` that read their visibility from it, first one first. */
  inners: string[];
  /** When the first of them changes. */
  time: number;
}

/** Whether `a` runs before `b` when the timeline plays forward. */
const runsBefore = (a: VisibilityTween, b: VisibilityTween) =>
  a.start < b.start - SAME_TIME || (Math.abs(a.start - b.start) < SAME_TIME && a.order < b.order);

/** One finding per element whose visibility tween the elements inside it inherit, each under its nearest one. */
export function findNestedVisibility(tweens: VisibilityTween[]): NestedVisibility[] {
  // Only an element's first visibility tween reads an inherited value; the later ones read its own.
  const firsts = tweens.filter(
    (t) =>
      !t.own &&
      !tweens.some((o) => o.target === t.target && o.timeline === t.timeline && runsBefore(o, t)),
  );
  const groups = new Map<string, NestedVisibility>();
  for (const inner of [...firsts].sort((a, b) => a.start - b.start || a.order - b.order)) {
    const outers = tweens.filter(
      (o) =>
        o.timeline === inner.timeline && inner.inside.includes(o.target) && runsBefore(o, inner),
    );
    // The nearest: an outer that no other outer sits inside.
    const outer = outers.find((o) => !outers.some((other) => other.inside.includes(o.target)));
    if (!outer) continue;
    const key = `${inner.timeline}|${outer.target}`;
    const group = groups.get(key);
    if (!group)
      groups.set(key, {
        timeline: inner.timeline,
        outer: outer.label,
        inners: [inner.label],
        time: inner.start,
      });
    else if (!group.inners.includes(inner.label)) group.inners.push(inner.label);
  }
  return [...groups.values()];
}

export function nestedVisibilityMessage(found: NestedVisibility): string {
  const at = `${found.time.toFixed(3)} s`;
  const [first, ...rest] = found.inners;
  const more = rest.length > 0 ? ` (and ${rest.length} more inside it)` : "";
  return (
    `Scrubbing the preview back past ${at} can show ${first}${more} while ${found.outer} around it is hidden; ` +
    `the exported video is not affected. In timeline "${found.timeline}", ${first} first changes visibility after ` +
    `${found.outer} has, so it keeps the value it inherited there. Show and hide ${first} with autoAlpha, or give ` +
    `it a visibility of its own before ${found.outer} changes.`
  );
}

/**
 * Runs in the page (serialized by puppeteer, so it is self-contained): every tween that writes visibility on a
 * registered timeline, timed on that timeline, with which of their targets contain which.
 */
export function collectVisibilityTweens(): VisibilityTween[] {
  type Tween = {
    vars: Record<string, unknown>;
    parent: Tween | null;
    targets: () => unknown[];
    globalTime: (localTime: number) => number;
    getChildren?: (nested: boolean, tweens: boolean, timelines: boolean) => Tween[];
  };
  const registered =
    (window as unknown as { __timelines?: Record<string, Tween> }).__timelines ?? {};
  const names = new Map<Tween, string>();
  for (const [name, timeline] of Object.entries(registered)) {
    if (typeof timeline?.getChildren === "function") names.set(timeline, name);
  }
  const nestedInAnother = (timeline: Tween) => {
    for (let parent = timeline.parent; parent; parent = parent.parent)
      if (names.has(parent)) return true;
    return false;
  };
  const labelOf = (el: Element) =>
    el.id ? `#${el.id}` : [el.tagName.toLowerCase(), ...el.classList].join(".");

  type Found = { timeline: string; order: number; el: Element; start: number };
  const found: Found[] = [];
  for (const [timeline, name] of names) {
    if (nestedInAnother(timeline)) continue;
    const origin = timeline.globalTime(0);
    (timeline.getChildren?.(true, true, false) ?? []).forEach((tween, order) => {
      if (typeof tween.vars?.visibility !== "string") return;
      const start = tween.globalTime(0) - origin;
      for (const el of tween.targets())
        if (el instanceof Element) found.push({ timeline: name, order, el, start });
    });
  }
  const ids = new Map<Element, number>();
  for (const { el } of found) if (!ids.has(el)) ids.set(el, ids.size);
  return found.map(({ timeline, order, el, start }) => ({
    timeline,
    order,
    target: ids.get(el) ?? -1,
    label: labelOf(el),
    start,
    inside: [...ids].flatMap(([other, id]) => (other !== el && other.contains(el) ? [id] : [])),
    own: Boolean((el as HTMLElement).style?.visibility),
  }));
}

/** The check's findings for every layer the page's timelines leave to inherit its visibility. */
export async function collectNestedVisibilityDrafts(page: Page) {
  return findNestedVisibility(await page.evaluate(collectVisibilityTweens)).map((nested) => ({
    code: "gsap_nested_visibility",
    severity: "warning" as const,
    message: nestedVisibilityMessage(nested),
    time: nested.time,
  }));
}
