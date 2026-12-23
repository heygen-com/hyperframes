import type { GsapAnimation } from "./gsapSerialize.js";

type TweenTarget = Pick<GsapAnimation, "targetSelector" | "hasPartialSelector"> &
  Partial<Pick<GsapAnimation, "method" | "duration" | "position" | "resolvedStart" | "properties">>;
type TweenTime = Pick<GsapAnimation, "position" | "implicitPosition">;

// Tweens a timeline move or retime of a clip carries: an own selector, plus (given a DOM) a fully known target set
// that is the clip, sits inside it with no nearer `data-start` clip, or wraps only it. One also aiming outside stays.
export function clipTweenMatcher(
  clipSelectors: string | readonly string[],
  root?: ParentNode,
  queries: Map<string, Element[]> = new Map(),
  aims: "every" | "some" = "every",
): (tween: TweenTarget) => boolean {
  const own = typeof clipSelectors === "string" ? [clipSelectors] : clipSelectors;
  if (!root)
    return ({ targetSelector, hasPartialSelector }) =>
      !hasPartialSelector && own.includes(targetSelector);
  const queryAll = (selector: string): Element[] => {
    if (ID_SELECTOR.test(selector)) {
      if (!queries.has(ALL_IDS)) indexIds(root, queries);
      return queries.get(selector) ?? [];
    }
    let found = queries.get(selector);
    if (!found) queries.set(selector, (found = queryRoot(root, selector)));
    return found;
  };
  const clips = own.flatMap((selector) => {
    const isCopyable = selector.startsWith("[data-hf-id=");
    return isCopyable ? queryAll(selector).slice(0, 1) : queryAll(selector);
  });
  return (tween) => {
    const { targetSelector, hasPartialSelector } = tween;
    if (hasPartialSelector) return false;
    if (own.includes(targetSelector)) return true;
    if (clips.length === 0) return false;
    const targets = queryAll(targetSelector);
    return (
      targets.length > 0 &&
      targets[aims]((target) => {
        const owner = target.closest("[data-start]");
        if (clips.includes(target) || (owner !== null && clips.includes(owner))) return true;
        if (owner !== null && !isCompositionRoot(owner)) return false;
        return !isOpeningState(tween) && clips.some((clip) => wrapsOnly(target, clip));
      })
    );
  };
}

const isCompositionRoot = (el: Element) =>
  el.matches("[data-composition-id]") && !el.parentElement?.closest("[data-start]");

// The player hides a clip outside its time, not its wrapper: what hides or places the wrapper from 0 has to stay.
const isOpeningState = ({ method, duration, position, resolvedStart, properties }: TweenTarget) =>
  (method === "set" || duration === 0) && (resolvedStart ?? position) === 0 && !shows(properties);

const hides = (value: number | string) =>
  Number.parseFloat(String(value)) <= 0 || /^(hidden|none|__raw:|[+-]=)/.test(String(value));

const shows = (properties: GsapAnimation["properties"] = {}) => {
  const { opacity, alpha, autoAlpha, visibility, display } = properties;
  const states = [opacity, alpha, autoAlpha, visibility, display].filter((v) => v !== undefined);
  return states.length > 0 && !states.some(hides);
};

const sceneOf = (el: Element) => el.parentElement?.closest("[data-start], [data-composition-id]");

const wrapsOnly = (el: Element, clip: Element) =>
  el.contains(clip) &&
  sceneOf(el) === sceneOf(clip) &&
  el.textContent?.trim() === clip.textContent?.trim() &&
  Array.from(el.querySelectorAll("*")).every(
    (inner) => clip.contains(inner) || inner.contains(clip),
  );

/** Where a GSAP script's clips live: linkedom keeps a `<template>`'s children under it, out of document queries. */
export function clipQueryRoot(script: Element): ParentNode {
  return script.closest("template") ?? script.ownerDocument;
}

/** A written position; an implicit one follows the tween before it and must stay unwritten. */
export function hasExplicitTime<T extends TweenTime>(
  animation: T,
): animation is T & { position: number } {
  return typeof animation.position === "number" && !animation.implicitPosition;
}

const ID_SELECTOR = /^#-?[A-Za-z_][\w-]*$/;
const ALL_IDS = "[id]";

// One DOM walk answers every `#id` lookup; a query per clip cost ~3 ms each on a 100-clip file.
function indexIds(root: ParentNode, queries: Map<string, Element[]>): void {
  const all = queryRoot(root, ALL_IDS);
  queries.set(ALL_IDS, all);
  for (const el of all) {
    const key = `#${el.id}`;
    if (!ID_SELECTOR.test(key)) continue;
    const list = queries.get(key);
    if (list) list.push(el);
    else queries.set(key, [el]);
  }
}

function queryRoot(root: ParentNode, selector: string): Element[] {
  try {
    return Array.from(root.querySelectorAll(selector));
  } catch {
    // Pseudo-selectors such as a proxy or dwell label never match the DOM.
    return [];
  }
}
