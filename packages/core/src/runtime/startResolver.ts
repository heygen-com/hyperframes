import { sourceLengthOf } from "./sourceLength";
import type { RuntimeTimelineLike } from "./types";
import { readTimelineDurationSeconds } from "./timelineDuration";
import { resolveAuthoredTimingWindow } from "./authoredTiming";
// Straight from playbackRate, not through media.ts's re-export: media.ts
// imports mediaVolumeEnvelope, which needs this resolver, and the round trip
// would be an import cycle.
import {
  parseStrictFiniteTimingNumber,
  resolveNaturalMediaTimelineDuration,
  resolveTimedImageDurationSeconds,
} from "./playbackRate";
import { isAudioElement, isMediaElement, isStylableElement } from "./domRealm";
import { RUNTIME_STAMPED_ATTR } from "../studioPreviewMark";
import { parseStartExpression } from "./startExpression";
import {
  compositionOriginSeconds,
  hostInPointSeconds,
  type HostSlot,
  isRootGlobalMediaStart,
  MEDIA_START_BASIS_ATTR,
  readMediaStartBasis,
  resolveMediaStartSeconds,
  type MediaStartInput,
} from "../mediaTiming";

export function createRuntimeStartTimeResolver(params: {
  timelineRegistry?: Record<string, Pick<RuntimeTimelineLike, "duration"> | undefined>;
  includeAuthoredTimingAttrs?: boolean;
  /** While measuring this root, starts tied to its own end resolve to NaN, even through a chain. */
  durationRoot?: Element | null;
  /** Limit a relative start to targets present in the document being saved. */
  includeReferenceTarget?: (target: Element) => boolean;
  /** A detached document cannot measure a reference to media awaiting its source length. */
  onPendingMediaReference?: () => void;
  /** Pass the iframe's document so references like `intro + 2` resolve there instead of on the host page. */
  documentRef?: Document;
}): {
  resolveStartForElement: (element: Element, fallback?: number) => number;
  resolvePlaybackStartForElement: (element: Element) => number;
  resolveDurationForElement: (element: Element) => number | null;
  resolveAuthoredDuration: (element: Element) => number | null;
  resolveMediaStartForElement: (element: Element) => number;
  resolveHostStartForElement: (element: Element) => number;
  resolveHostSlotsForElement: (element: Element) => HostSlot[];
  isRootGlobalMediaStartForElement: (element: Element) => boolean;
} {
  const timelineRegistry = params.timelineRegistry ?? {};
  const includeAuthoredTimingAttrs = params.includeAuthoredTimingAttrs ?? false;
  const doc = params.documentRef ?? document;
  const startCache = new WeakMap<Element, number | null>();
  const durationCache = new WeakMap<Element, number | null>();
  const visiting = new Set<Element>();

  const compositionScopeOf = (element: Element): Element | null =>
    (element.hasAttribute("data-composition-id") ? element.parentElement : element)?.closest(
      "[data-composition-id]",
    ) ?? null;

  const includeTarget = params.includeReferenceTarget ?? (() => true);

  const findReferenceTarget = (refId: string, from: Element): Element | null => {
    const scope = compositionScopeOf(from);
    if (scope) {
      for (const candidate of scope.querySelectorAll(`[id="${refId}"]`)) {
        if (compositionScopeOf(candidate) === scope && includeTarget(candidate)) return candidate;
      }
    }
    const byId = doc.getElementById(refId);
    if (byId) {
      if (includeTarget(byId)) return byId;
      const local = Array.from(doc.querySelectorAll(`[id="${refId}"]`)).find(includeTarget);
      if (local) return local;
    }
    return (
      Array.from(doc.querySelectorAll("[data-composition-id]")).find(
        (element) =>
          element.getAttribute("data-composition-id") === refId && includeTarget(element),
      ) ?? null
    );
  };

  const authoredAttr = (element: Element, name: string) =>
    includeAuthoredTimingAttrs ? element.getAttribute(name) : null;

  const resolveInheritedHostStart = (element: Element): number => {
    const compositionRoot = compositionScopeOf(element);
    return compositionRoot ? Math.max(0, resolveStartForElementInternal(compositionRoot, 0)) : 0;
  };

  const resolveEffectiveTargetStart = (element: Element): number =>
    isMediaElement(element)
      ? resolveMediaStartForElement(element)
      : resolveStartForElementInternal(element, resolveInheritedHostStart(element));

  const resolveAuthoredDuration = (element: Element): number | null => {
    const explicit = resolveAuthoredTimingWindow({
      start: 0,
      duration: element.getAttribute("data-duration"),
      authoredDuration: authoredAttr(element, "data-hf-authored-duration"),
    })?.duration;
    if (explicit != null) return explicit;
    const end = element.getAttribute("data-end");
    const authoredEnd = authoredAttr(element, "data-hf-authored-end");
    if (end == null && authoredEnd == null) return null;
    // Local-basis media `data-end` is scene-local (matching renderMediaCollector);
    // global-basis media and non-media elements measure `data-end` in root time (matching timeline.ts).
    const isGlobalBasis =
      readMediaStartBasis(element.getAttribute(MEDIA_START_BASIS_ATTR)) === "global";
    const media = isMediaElement(element);
    const start = media
      ? isGlobalBasis
        ? resolveMediaStartForElement(element)
        : resolveMediaStartForElement(element) - resolveHostOffsetForElement(element)
      : resolveEffectiveTargetStart(element);
    return (
      resolveAuthoredTimingWindow({
        start,
        allowNegativeStart: media,
        end,
        authoredEnd,
      })?.duration ?? null
    );
  };

  const positive = (value: number | null | undefined): number | null =>
    value != null && Number.isFinite(value) && value > 0 ? value : null;

  const resolveRegisteredTimelineDuration = (element: Element): number | null => {
    const compositionId = element.getAttribute("data-composition-id");
    return compositionId
      ? positive(readTimelineDurationSeconds(timelineRegistry[compositionId]))
      : null;
  };

  const resolveDurationForElement = (element: Element): number | null => {
    const cached = durationCache.get(element);
    if (cached !== undefined) return cached;
    const resolved =
      resolveAuthoredDuration(element) ??
      positive(
        !params.durationRoot && isMediaElement(element)
          ? resolveNaturalMediaTimelineDuration(element, sourceLengthOf(element))
          : null,
      ) ??
      positive(resolveTimedImageDurationSeconds(element)) ??
      resolveRegisteredTimelineDuration(element);
    durationCache.set(element, resolved);
    return resolved;
  };

  const COMPOSITION_HOST_SELECTOR =
    "[data-composition-src], [data-composition-id], [data-composition-file]";
  const isCompositionHost = (element: Element): boolean =>
    element.matches(COMPOSITION_HOST_SELECTOR);

  // A mounted composition root without its own `data-start` takes its timing from the nearest host
  // or timed wrapper above it, the clip that shows it; the host may use another id than the file.
  const inheritedTimingHost = (element: Element): Element | null => {
    if (!element.hasAttribute("data-composition-id")) return null;
    if (parseStartExpression(element.getAttribute("data-start"))) return null;
    return element.parentElement?.closest(`[data-start], ${COMPOSITION_HOST_SELECTOR}`) ?? null;
  };

  const resolveCompositionOrigin = (compositionRoot: Element): number =>
    compositionOriginSeconds(
      resolveStartForElementInternal(compositionRoot, 0),
      inheritedTimingHost(compositionRoot) ?? compositionRoot,
    );

  const resolveHostOffsetForElement = (element: Element): number => {
    const compositionRoot = element.hasAttribute("data-composition-id")
      ? element.parentElement?.closest("[data-composition-id]")
      : element.closest("[data-composition-id]");
    return compositionRoot ? resolveCompositionOrigin(compositionRoot) : 0;
  };

  const referencedStart = (element: Element, target: Element, offset: number): number => {
    if (target === params.durationRoot) return Number.NaN;
    const targetStart = resolveEffectiveTargetStart(target);
    const targetDuration = resolveDurationForElement(target);
    if (params.durationRoot && targetDuration == null && isMediaElement(target)) {
      params.onPendingMediaReference?.();
      return Number.NaN;
    }
    // Clamped at local 0, as a numeric start is, once an in-point puts local 0 before 0.
    const floor = Math.min(0, resolveHostOffsetForElement(element));
    return Math.max(floor, targetStart + (targetDuration ?? 0) + offset);
  };

  const computeStart = (element: Element): number | null => {
    const expression = parseStartExpression(element.getAttribute("data-start"));
    if (!expression) {
      const host = inheritedTimingHost(element);
      return host ? resolveStartForElementRaw(host) : null;
    }
    if (expression.kind === "absolute") {
      // Negative when a host's in-point is past its start; the host's slot cuts that part.
      return resolveHostOffsetForElement(element) + Math.max(0, expression.value);
    }
    const target = findReferenceTarget(expression.refId, element);
    if (!target) return null;
    return referencedStart(element, target, expression.offset);
  };

  const resolveStartForElementRaw = (element: Element): number | null => {
    const cached = startCache.get(element);
    if (cached !== undefined) {
      return cached;
    }
    if (visiting.has(element)) {
      return null;
    }
    visiting.add(element);
    try {
      const resolved = computeStart(element);
      startCache.set(element, resolved);
      return resolved;
    } finally {
      visiting.delete(element);
    }
  };

  const resolveStartForElementInternal = (element: Element, fallback: number): number =>
    resolveStartForElementRaw(element) ?? fallback;

  /**
   * The ONE owner of "when does this media element start on the root timeline".
   *
   * A media element is not a plain timed clip: `data-hf-media-start-basis`
   * decides whether its `data-start` is composition-local (the default, so the
   * host offset is added) or a legacy root-global timestamp (already absolute,
   * so adding the host offset double-counts it). Anything that derives a media
   * start from attributes — the clip manifest, the visibility pass, the media
   * cache, WebAudio scheduling — must come through here, or the timeline the
   * editor draws stops matching the timeline that plays.
   */
  const mediaStartInput = (element: Element): MediaStartInput => ({
    authoredStart: parseStrictFiniteTimingNumber(element.getAttribute("data-start")),
    hostStart: resolveHostOffsetForElement(element),
    hasAutoStart: element.hasAttribute("data-hf-auto-start"),
    basis: element.getAttribute(MEDIA_START_BASIS_ATTR),
  });

  const resolveMediaStartForElement = (element: Element): number => {
    const input = mediaStartInput(element);
    return resolveMediaStartSeconds({
      ...input,
      ordinaryStart: () => resolveStartForElementInternal(element, input.hostStart),
    });
  };

  const isTimedParent = (node: Element, element: Element) =>
    params.durationRoot &&
    !isAudioElement(element) &&
    node.hasAttribute("data-start") &&
    !node.hasAttribute(RUNTIME_STAMPED_ATTR) &&
    isStylableElement(node);

  const boundsPlayback = (node: Element, element: Element): boolean => {
    if (isTimedParent(node, element)) return true;
    if (!isCompositionHost(node) || inheritedTimingHost(node)) return false;
    return !!params.durationRoot || hostInPointSeconds(node) > 0;
  };

  // Playback clips at in-points. When measuring the root, even untrimmed hosts bound their children.
  const resolveHostSlotsForElement = (element: Element): HostSlot[] => {
    const slots: HostSlot[] = [];
    for (let node = element.parentElement; node; node = node.parentElement) {
      if (node === params.durationRoot) break;
      if (!boundsPlayback(node, element)) continue;
      const start = params.durationRoot
        ? resolveEffectiveTargetStart(node)
        : resolveStartForElementInternal(node, 0);
      const duration = resolveAuthoredDuration(node);
      slots.push({ start, end: duration ? start + duration : Infinity });
    }
    return slots;
  };

  const isRootGlobalMediaStartForElement = (element: Element): boolean =>
    isMediaElement(element) && isRootGlobalMediaStart(mediaStartInput(element));

  return {
    resolveStartForElement: (element: Element, fallback = 0) =>
      resolveStartForElementInternal(element, Math.max(0, fallback)),
    resolvePlaybackStartForElement: resolveEffectiveTargetStart,
    resolveDurationForElement: (element: Element) => resolveDurationForElement(element),
    resolveAuthoredDuration,
    resolveMediaStartForElement,
    resolveHostStartForElement: (element: Element) => resolveHostOffsetForElement(element),
    resolveHostSlotsForElement,
    isRootGlobalMediaStartForElement,
  };
}

export type { RuntimeTimelineLike } from "./types";
