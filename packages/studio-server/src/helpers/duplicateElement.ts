import { sameInstant } from "@hyperframes/core/clip-facts";
import { readClipTiming, type ClipTiming } from "@hyperframes/parsers/composition-contract";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import {
  findTargetElement,
  dedupeClonedCompositionId,
  isHTMLElementOrSvgClip,
  nextUniqueId,
  parseSourceDocument,
  type SourceMutationTarget,
} from "./sourceMutation.js";

export interface DuplicateElementResult {
  html: string;
  matched: boolean;
  newId: string | null;
}

export function duplicateElementInHtml(
  source: string,
  target: SourceMutationTarget,
  newId: string,
  at: number,
  fallbackDuration = 0,
): DuplicateElementResult {
  const { document, wrappedFragment } = parseSourceDocument(source);
  const element = findTargetElement(document, target);
  if (!element?.parentElement || !isHTMLElementOrSvgClip(element))
    return { html: source, matched: false, newId: null };
  const duration = element.hasAttribute("data-duration")
    ? numericAttribute(element, "data-duration")
    : fallbackDuration;
  const scoped = scopedTimedElements(document, element);
  const scope = createScopeTimingResolver(scoped, element, duration ?? 0);
  const { resolve } = scope;
  const elementTiming = resolve(element);
  const start = elementTiming.start;
  const track = elementTiming.trackIndex;
  if (duration === null || start === null) {
    return { html: source, matched: false, newId: null };
  }
  const uniqueId = nextUniqueId(document, newId);
  rippleElements(scoped, element, at, duration, track, scope);
  const clone = element.cloneNode(true) as Element;
  clone.setAttribute("id", uniqueId);
  dedupeClonedCompositionId(document, clone);
  stripStableIds(clone);
  moveElementStart(clone, start, at);
  element.parentElement.insertBefore(clone, element.nextSibling);
  const html = wrappedFragment ? document.body.innerHTML || "" : document.toString();
  return { html: ensureHfIds(html), matched: true, newId: uniqueId };
}

function compositionScope(element: Element): Element | null {
  return element.parentElement?.closest("[data-composition-id]") ?? null;
}

function scopedTimedElements(document: Document, element: Element): Element[] {
  const scope = compositionScope(element);
  const container = scope ?? element.parentElement?.closest("template") ?? document;
  return Array.from(container.querySelectorAll("[data-start], [data-duration], [data-end]")).filter(
    (el) => el.localName !== "template" && compositionScope(el) === scope,
  );
}

interface ScopeTiming {
  resolve: (el: Element) => ClipTiming;
  referenceEnd: (refId: string) => number | null;
  byId: ReadonlyMap<string, Element>;
}

function createScopeTimingResolver(
  elements: readonly Element[],
  duplicated: Element,
  playedDuration: number,
): ScopeTiming {
  const byId = new Map<string, Element>();
  for (const attr of ["id", "data-hf-id", "data-composition-id"]) {
    for (const el of elements) {
      const value = el.getAttribute(attr);
      if (value && !byId.has(value)) byId.set(value, el);
    }
  }
  const cache = new Map<Element, ClipTiming>();
  const visiting = new Set<Element>();
  const referenceEnd = (refId: string): number | null => {
    const target = byId.get(refId);
    if (!target) return null;
    const targetTiming = resolve(target);
    if (targetTiming.end !== null || targetTiming.start === null) return targetTiming.end;
    return targetTiming.start + (target === duplicated ? playedDuration : 0);
  };
  const resolve = (el: Element): ClipTiming => {
    const cached = cache.get(el);
    if (cached) return cached;
    if (visiting.has(el)) return readClipTiming(el);
    visiting.add(el);
    try {
      const timing = readClipTiming(el, { resolveReferenceEnd: referenceEnd });
      cache.set(el, timing);
      return timing;
    } finally {
      visiting.delete(el);
    }
  };
  return { resolve, referenceEnd, byId };
}

function isSameTrackSibling(candidate: Element, element: Element, track: number): boolean {
  if (candidate === element || candidate.contains(element) || element.contains(candidate)) {
    return false;
  }
  return readClipTiming(candidate).trackIndex === track;
}

function anchoredOnShifted(
  el: Element,
  resolve: (node: Element) => ClipTiming,
  byId: ReadonlyMap<string, Element>,
  shifted: ReadonlySet<Element>,
): boolean {
  const seen = new Set<Element>([el]);
  let expr = resolve(el).startExpression;
  while (expr?.kind === "reference") {
    const target = byId.get(expr.refId);
    if (!target || seen.has(target)) return false;
    if (shifted.has(target)) return true;
    seen.add(target);
    expr = resolve(target).startExpression;
  }
  return false;
}

function formatReferenceStart(refId: string, offset: number): string {
  const size = Math.abs(offset)
    .toFixed(9)
    .replace(/\.?0+$/, "");
  if (size === "0") return refId;
  return `${refId} ${offset < 0 ? "-" : "+"} ${size}`;
}

function shiftSibling(
  candidate: Element,
  timing: ClipTiming,
  start: number,
  nextStart: number,
  referenceEnd: ScopeTiming["referenceEnd"],
): void {
  if (timing.startExpression?.kind === "reference") {
    const { refId } = timing.startExpression;
    const offset = nextStart - (referenceEnd(refId) ?? 0);
    candidate.setAttribute("data-start", formatReferenceStart(refId, offset));
    shiftDerivedEnd(candidate, nextStart - start);
    return;
  }
  moveElementStart(candidate, start, nextStart);
}

type RippleCandidate = { el: Element; timing: ClipTiming; start: number };

function collectRippleCandidates(
  scoped: readonly Element[],
  element: Element,
  at: number,
  track: number,
  resolve: (node: Element) => ClipTiming,
): RippleCandidate[] {
  const candidates: RippleCandidate[] = [];
  for (const candidate of scoped) {
    if (!isSameTrackSibling(candidate, element, track)) continue;
    const timing = resolve(candidate);
    if (timing.start === null) continue;
    if (timing.start < at && !sameInstant(timing.start, at)) continue;
    candidates.push({ el: candidate, timing, start: timing.start });
  }
  return candidates;
}

function shiftAnchoredCrossTrackEnds(
  scoped: readonly Element[],
  element: Element,
  duration: number,
  resolve: (node: Element) => ClipTiming,
  byId: ReadonlyMap<string, Element>,
  shifted: ReadonlySet<Element>,
): void {
  for (const other of scoped) {
    if (other === element || shifted.has(other) || !other.hasAttribute("data-end")) continue;
    if (anchoredOnShifted(other, resolve, byId, shifted)) shiftDerivedEnd(other, duration);
  }
}

function rippleElements(
  scoped: readonly Element[],
  element: Element,
  at: number,
  duration: number,
  track: number,
  { resolve, referenceEnd, byId }: ScopeTiming,
): void {
  const candidates = collectRippleCandidates(scoped, element, at, track, resolve);
  const shifted = new Set(candidates.map(({ el }) => el));
  for (const { el, timing, start } of candidates) {
    const nextStart = (sameInstant(start, at) ? at : start) + duration;
    if (anchoredOnShifted(el, resolve, byId, shifted)) shiftDerivedEnd(el, nextStart - start);
    else shiftSibling(el, timing, start, nextStart, referenceEnd);
  }
  shiftAnchoredCrossTrackEnds(scoped, element, duration, resolve, byId, shifted);
}

function shiftDerivedEnd(element: Element, delta: number): void {
  if (!element.hasAttribute("data-end")) return;
  const end = numericAttribute(element, "data-end");
  if (end !== null) element.setAttribute("data-end", String(end + delta));
}

function moveElementStart(element: Element, start: number, nextStart: number): void {
  element.setAttribute("data-start", String(nextStart));
  shiftDerivedEnd(element, nextStart - start);
}

function stripStableIds(element: Element): void {
  element.removeAttribute("data-hf-id");
  for (const child of Array.from(element.querySelectorAll("[data-hf-id]"))) {
    child.removeAttribute("data-hf-id");
  }
}

function numericAttribute(element: Element, name: string): number | null {
  const value = Number(element.getAttribute(name));
  return Number.isFinite(value) ? value : null;
}
