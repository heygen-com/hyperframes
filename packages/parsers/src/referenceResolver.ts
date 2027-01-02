// Static resolver for relative `data-start` references (`data-start="intro"`), mirroring the runtime's
// startResolver so lint, render and `timeline` agree on when a referenced clip starts.

import {
  parseNumeric,
  parseStartExpression,
  readClipTiming,
  writeClipTiming,
} from "./compositionContract.js";

/** Minimal structural DOM shape the reference resolver needs. */
export interface RefResolverEl {
  getAttribute(name: string): string | null;
  readonly parentElement?: RefResolverEl | null;
  closest?(selector: string): RefResolverEl | null;
  querySelectorAll?(selector: string): Iterable<RefResolverEl>;
}
export interface RefResolverDoc {
  getElementById(id: string): RefResolverEl | null;
  querySelector(selector: string): RefResolverEl | null;
}

function compositionScopeOf(el: RefResolverEl): RefResolverEl | null {
  return (
    (el.getAttribute("data-composition-id") !== null ? el.parentElement : el)?.closest?.(
      "[data-composition-id]",
    ) ?? null
  );
}

// By `id` in the clip's own composition, then document-wide by `id`, then `data-composition-id`.
// The reference grammar allows only `[A-Za-z0-9_.:-]`, so no CSS.escape.
function findReferenceTargetEl(
  doc: RefResolverDoc,
  refId: string,
  from: RefResolverEl,
): RefResolverEl | null {
  const scope = compositionScopeOf(from);
  if (scope) {
    for (const candidate of scope.querySelectorAll?.(`[id="${refId}"]`) ?? []) {
      if (compositionScopeOf(candidate) === scope) return candidate;
    }
  }
  return doc.getElementById(refId) ?? doc.querySelector(`[data-composition-id="${refId}"]`);
}

type ReferenceLookup = (doc: Document, clip: Element, id: string) => RefResolverEl | null;

function clipsByAnchor(doc: Document, clips: Iterable<Element>, lookup: ReferenceLookup) {
  const references = new Map<RefResolverEl, Element[]>();
  for (const clip of clips) {
    const start = parseStartExpression(clip.getAttribute("data-start"));
    if (start?.kind !== "reference") continue;
    const anchor = lookup(doc, clip, start.refId);
    if (!anchor) continue;
    const children = references.get(anchor) ?? [];
    children.push(clip);
    references.set(anchor, children);
  }
  return references;
}

/** A reference follows its anchor across edits. An end without a duration still supplies the length. */
export function dependentClipEnds(
  doc: Document,
  anchors: readonly Element[],
  clips: Iterable<Element> = doc.querySelectorAll("[data-start]"),
  lookup: ReferenceLookup = (doc, clip, id) => findReferenceTargetEl(doc, id, clip),
): Element[] {
  const references = clipsByAnchor(doc, clips, lookup);
  const pending = new Set(anchors);
  const affected: Element[] = [];
  for (const parent of pending) {
    for (const child of references.get(parent) ?? []) {
      if (pending.has(child)) continue;
      pending.add(child);
      if (child.hasAttribute("data-end") && readClipTiming(child).durationSource === "duration") {
        affected.push(child);
      }
    }
  }
  return affected;
}

export function updateAnchoredClips(doc: Document, anchors: readonly Element[]): void {
  if (!doc.querySelector("[data-end][data-duration]")) return;
  for (const clip of dependentClipEnds(doc, anchors)) writeClipTiming(clip, {});
}

// Natural media length is unknown here, so as in the runtime an unknown-length target
// resolves to its start and an unknown target to 0, never NaN.
export function resolveReferencedStart(
  doc: RefResolverDoc,
  el: RefResolverEl,
  startCache: Map<RefResolverEl, number>,
  visiting: Set<RefResolverEl>,
): number {
  const cached = startCache.get(el);
  if (cached !== undefined) return cached;
  if (visiting.has(el)) return 0; // cycle guard (A -> B -> A)
  visiting.add(el);
  try {
    const expression = parseStartExpression(el.getAttribute("data-start"));
    if (!expression) {
      startCache.set(el, 0);
      return 0;
    }
    if (expression.kind === "absolute") {
      const value = Math.max(0, expression.value);
      startCache.set(el, value);
      return value;
    }
    const target = findReferenceTargetEl(doc, expression.refId, el);
    if (!target) {
      startCache.set(el, 0);
      return 0;
    }
    const targetStart = resolveReferencedStart(doc, target, startCache, visiting);
    const targetDuration = resolveReferencedDuration(doc, target, startCache, visiting);
    const resolved =
      targetDuration != null && targetDuration > 0
        ? Math.max(0, targetStart + targetDuration + expression.offset)
        : Math.max(0, targetStart + expression.offset);
    startCache.set(el, resolved);
    return resolved;
  } finally {
    visiting.delete(el);
  }
}

/** From `data-duration` or `data-end - start`; null when only the media's own length would settle it. */
export function resolveReferencedDuration(
  doc: RefResolverDoc,
  el: RefResolverEl,
  startCache: Map<RefResolverEl, number>,
  visiting: Set<RefResolverEl>,
): number | null {
  const durationAttr = parseNumeric(el.getAttribute("data-duration"));
  if (durationAttr != null && durationAttr > 0) return durationAttr;
  const endAttr = parseNumeric(el.getAttribute("data-end"));
  if (endAttr != null) {
    const start = resolveReferencedStart(doc, el, startCache, visiting);
    const delta = endAttr - start;
    if (Number.isFinite(delta) && delta > 0) return delta;
  }
  return null;
}
