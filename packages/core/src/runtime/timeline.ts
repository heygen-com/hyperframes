import { authoredTrack } from "@hyperframes/parsers/timeline-lanes";
import { sourceLengthOf } from "./sourceLength";
import type {
  RuntimeTimelineClip,
  RuntimeTimelineMessage,
  RuntimeTimelineScene,
  RuntimeTimelineLike,
} from "./types";
import { transitionLabelsForDocument } from "./transitionLabels";
import { unproxiedSrc } from "./proxySrc";
import { clipOwnIds, stableClipId } from "./clipTree";
import { CLIP_NODES } from "./clipNodes";
import { isMountedCompositionRoot } from "./flattenedRoot";
import { findRootCompositionElement, parseCompositionDimension } from "./compositionDimension";
import {
  AUTHORED_DURATION_ATTR,
  AUTHORED_END_ATTR,
  resolveAuthoredTimingWindow,
} from "./authoredTiming";
import { swallow } from "./diagnostics";
import { readTimelineDurationSeconds } from "./timelineDuration";
import { readElementPlaybackRate, readMediaStart } from "./playbackRate";
import {
  parseStrictFiniteTimingNumber,
  resolveMediaElementDurationSeconds,
  resolveNaturalMediaTimelineDuration,
  resolveTimedImageDurationSeconds,
} from "./playbackRate";
import { resolveCssStackingContextId } from "./stackingContext";
import { createRuntimeStartTimeResolver } from "./startResolver";
import { isClipOnScreenAt } from "./clipWindow";
import { isSceneLikeCompositionId } from "../slideshow/index.js";
import { COMPOSITION_CONTRACT_VERSION } from "../compositionContract.js";
import { runtimeProtocolMetadata } from "./protocol.js";
import { isElementNode, isMediaElement } from "./domRealm";
import { readSentTextLayer } from "./editingElement";
import { LOOP_INFLATED_TIMELINE_SECONDS } from "./compositionLength";
import { cutToHostSlots } from "../mediaTiming";

export function runtimeElementWindow(
  rawNode: Element,
  options: {
    timelineRegistry: Record<string, RuntimeTimelineLike | undefined>;
    resolver: ReturnType<typeof createRuntimeStartTimeResolver>;
  },
): { start: number; end: number } | null {
  const tag = rawNode.tagName.toLowerCase();
  if (tag === "script" || tag === "style" || tag === "link" || tag === "meta") {
    return null;
  }

  const isMedia = tag === "video" || tag === "audio";
  const inheritedHost =
    (rawNode.hasAttribute("data-composition-id") ? rawNode.parentElement : rawNode)?.closest(
      "[data-composition-id]",
    ) ?? null;
  const fallbackStart = inheritedHost
    ? options.resolver.resolveStartForElement(inheritedHost, 0)
    : 0;
  const start = isMedia
    ? options.resolver.resolveMediaStartForElement(rawNode)
    : options.resolver.resolveStartForElement(rawNode, fallbackStart);
  let duration = options.resolver.resolveDurationForElement(rawNode);
  const compId = rawNode.getAttribute("data-composition-id");
  if (compId) {
    const compTimeline = options.timelineRegistry[compId];
    const liveDuration = readTimelineDurationSeconds(compTimeline);
    const hasAuthoredTiming =
      rawNode.hasAttribute("data-duration") ||
      rawNode.hasAttribute("data-end") ||
      rawNode.hasAttribute(AUTHORED_DURATION_ATTR) ||
      rawNode.hasAttribute(AUTHORED_END_ATTR);
    if (
      !hasAuthoredTiming &&
      (duration == null || duration <= 0) &&
      liveDuration != null &&
      liveDuration > 0
    ) {
      duration = liveDuration;
    }
  }
  const isRoot = compId !== null && rawNode === findRootCompositionElement(rawNode.ownerDocument);
  return {
    start,
    end: !isRoot && duration != null && duration > 0 ? start + duration : Number.POSITIVE_INFINITY,
  };
}

export function isRuntimeElementVisibleAt(
  rawNode: Element,
  options: {
    currentTime: number;
    compositionDuration: number;
    canonicalFps: number;
    timelineRegistry: Record<string, RuntimeTimelineLike | undefined>;
    resolver: ReturnType<typeof createRuntimeStartTimeResolver>;
  },
): boolean {
  const span = runtimeElementWindow(rawNode, options);
  if (!span) return false;
  return isClipOnScreenAt(
    options.currentTime,
    span.start,
    span.end,
    options.canonicalFps,
    options.compositionDuration,
  );
}

function parseNum(value: string | null | undefined): number | null {
  return parseStrictFiniteTimingNumber(value);
}

export function parseElementDurationAttr(element: Element): number | null {
  const publicDuration = element.getAttribute("data-duration");
  const authoredDuration = element.getAttribute(AUTHORED_DURATION_ATTR);
  const resolved = resolveAuthoredTimingWindow({
    start: 0,
    duration: publicDuration,
    authoredDuration,
  })?.duration;
  if (resolved != null) return resolved;
  const hasExplicitNonpositive = [publicDuration, authoredDuration]
    .map(parseNum)
    .some((duration) => duration != null && duration <= 0);
  return hasExplicitNonpositive ? 0 : null;
}

function parseElementEndAttr(element: Element): number | null {
  return (
    resolveAuthoredTimingWindow({
      start: 0,
      end: element.getAttribute("data-end"),
      authoredEnd: element.getAttribute(AUTHORED_END_ATTR),
    })?.end ?? null
  );
}

function readInlineZIndex(element: Element): number {
  try {
    const inline = (element as HTMLElement).style?.zIndex;
    if (inline && inline !== "auto") {
      const parsed = parseInt(inline, 10);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  } catch {
    return 0;
  }
}

function maxDefinedNumber(...values: Array<number | null>): number | null {
  const finite = values.filter((value): value is number => Number.isFinite(value ?? null));
  if (finite.length === 0) return null;
  return Math.max(...finite);
}

/** An element's authored track, else `fallback` (parsers' authoredTrack, which laneClipsOf shares). */
export function parseAuthoredTrack(el: Element, fallback: number): number {
  return authoredTrack(
    el.getAttribute("data-track-index") ?? el.getAttribute("data-track"),
    fallback,
  );
}

function toAbsoluteAssetUrl(rawValue: string | null | undefined): string | null {
  const raw = String(rawValue ?? "").trim();
  if (!raw) return null;
  const lowered = raw.toLowerCase();
  if (lowered.startsWith("data:") || lowered.startsWith("javascript:")) return null;
  try {
    return new URL(raw, document.baseURI).toString();
  } catch {
    return raw;
  }
}

function resolveNodeAssetUrl(node: Element): string | null {
  const src = unproxiedSrc(node) ?? node.getAttribute("data-src");
  if (src) return toAbsoluteAssetUrl(src);
  const compositionSrc = node.getAttribute("data-composition-src");
  if (compositionSrc) return toAbsoluteAssetUrl(compositionSrc);
  const mediaDescendant = node.querySelector("img[src], video[src], audio[src], source[src]");
  if (!mediaDescendant) return null;
  return toAbsoluteAssetUrl(unproxiedSrc(mediaDescendant));
}

function getFirstClassToken(node: Element): string | null {
  const className = (node as HTMLElement).className;
  if (typeof className !== "string") return null;
  return (
    className
      .split(/\s+/)
      .map((value) => value.trim())
      .find((value) => value && value !== "clip" && !value.startsWith("__hf-")) ?? null
  );
}

function filenameFromAssetUrl(url: string | null): string | null {
  if (!url) return null;
  let filename: string | undefined;
  try {
    const parsed = new URL(url, document.baseURI);
    filename = parsed.pathname.split("/").filter(Boolean).at(-1);
  } catch {
    filename = url
      .replace(/[?#].*$/, "")
      .split(/[\\/]/)
      .filter(Boolean)
      .at(-1);
  }
  if (!filename) return null;
  try {
    return decodeURIComponent(filename);
  } catch {
    return filename;
  }
}

function textPreview(node: Element): string | null {
  const text = node.textContent?.replace(/\s+/g, " ").trim();
  if (!text) return null;
  // Cut between graphemes: slicing UTF-16 units splits an emoji at the edge into a lone surrogate.
  const graphemes = [...new Intl.Segmenter().segment(text)].map(({ segment }) => segment);
  return graphemes.length > 32 ? `${graphemes.slice(0, 31).join("")}...` : text;
}

function humanizeTimelineToken(value: string): string {
  const normalized = value
    .replace(/\.[^.]+$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return value;
  // \b and \w are ASCII-only: "música" became "MúSica", with the letter after "ú" taken as a word start.
  return normalized.replace(/(?<![\p{L}\p{N}])\p{L}/gu, (char) => char.toUpperCase());
}

function authoredCompositionId(node: Element): string | null {
  return (
    node.getAttribute("data-hf-original-composition-id") ?? node.getAttribute("data-composition-id")
  );
}

function buildTimelineClipLabel(node: Element, kind: RuntimeTimelineClip["kind"], ordinal: number) {
  const explicit =
    node.getAttribute("data-timeline-label") ??
    node.getAttribute("data-label") ??
    node.getAttribute("aria-label") ??
    null;
  if (explicit?.trim()) return explicit.trim();

  const compositionId = authoredCompositionId(node);
  if (compositionId) return humanizeTimelineToken(compositionId);

  const id = (node as HTMLElement).id;
  if (id) return humanizeTimelineToken(id);

  const classToken = getFirstClassToken(node);
  if (classToken) return humanizeTimelineToken(classToken);

  const assetName = filenameFromAssetUrl(resolveNodeAssetUrl(node));
  if (assetName) return humanizeTimelineToken(assetName);

  const text = textPreview(node);
  if (text) return text;

  return `${humanizeTimelineToken(kind)} ${ordinal + 1}`;
}

export type ParkedTimelineScene = { name: string; host: () => Element };

/** The root timeline's window and each clip's place on it, the one owner of a clip's start and duration: for the
 * runtime's payload, and for laneClipsOf, which reads a page with no timeline registry and no media loaded. */
export function createClipTiming(params: {
  doc: Document;
  timelineRegistry: Record<string, RuntimeTimelineLike | undefined>;
  root?: Element | null;
}) {
  const { doc, timelineRegistry } = params;
  const startResolver = createRuntimeStartTimeResolver({
    timelineRegistry,
    includeAuthoredTimingAttrs: true,
    documentRef: doc,
  });
  const resolveTimelineDurationSeconds = (compositionId: string | null): number | null => {
    if (!compositionId) return null;
    const duration = readTimelineDurationSeconds(timelineRegistry[compositionId]);
    return duration != null && duration > 0 ? duration : null;
  };
  const resolveMediaWindowEndSeconds = (): number | null => {
    const mediaNodes = Array.from(
      doc.querySelectorAll("video[data-start], audio[data-start]"),
    ) as Array<HTMLVideoElement | HTMLAudioElement>;
    if (mediaNodes.length === 0) return null;
    let maxWindowEndSeconds = 0;
    for (const mediaNode of mediaNodes) {
      const start = startResolver.resolveMediaStartForElement(mediaNode);
      if (!Number.isFinite(start)) continue;
      const duration = resolveMediaElementDurationSeconds(mediaNode);
      if (duration == null || duration <= 0) continue;
      maxWindowEndSeconds = Math.max(maxWindowEndSeconds, Math.max(0, start) + duration);
    }
    return maxWindowEndSeconds > 0 ? maxWindowEndSeconds : null;
  };
  const resolveNearestCompositionContext = (
    node: Element,
    root: Element | null,
  ): {
    parentCompositionId: string | null;
    compositionAncestors: string[];
    inheritedStart: number | null;
    inheritedDuration: number | null;
  } => {
    const ancestors: string[] = [];
    let inheritedStart: number | null = null;
    let inheritedDuration: number | null = null;
    let parentCompositionId: string | null = null;
    let cursor = node.parentElement;
    while (cursor) {
      const compositionId = cursor.getAttribute("data-composition-id");
      if (compositionId) {
        ancestors.push(compositionId);
        if (!parentCompositionId && cursor !== root) {
          parentCompositionId = compositionId;
        }
        if (inheritedStart == null) {
          inheritedStart = startResolver.resolveStartForElement(cursor, 0);
        }
        if (inheritedDuration == null) {
          inheritedDuration =
            parseNum(cursor.getAttribute("data-duration")) ??
            resolveTimelineDurationSeconds(compositionId) ??
            null;
        }
      }
      cursor = cursor.parentElement;
    }
    return {
      parentCompositionId,
      compositionAncestors: ancestors.reverse(),
      inheritedStart,
      inheritedDuration,
    };
  };

  const root = params.root !== undefined ? params.root : findRootCompositionElement(doc);
  const compositionNodes = Array.from(doc.querySelectorAll("[data-composition-id]"));
  const rootCompositionId = root?.getAttribute("data-composition-id") ?? null;
  const rootCompositionStart = root ? startResolver.resolveStartForElement(root, 0) : 0;
  const mediaWindowEnd = resolveMediaWindowEndSeconds();
  const mediaWindowDuration =
    mediaWindowEnd != null ? Math.max(0, mediaWindowEnd - Math.max(0, rootCompositionStart)) : null;
  const rootDurationFromTimeline = resolveTimelineDurationSeconds(rootCompositionId);
  const rootDurationNode = root ?? doc.body ?? doc.documentElement;
  const rootDurationFromAttr = rootDurationNode ? parseElementDurationAttr(rootDurationNode) : null;
  const compositionWindowEnd = maxDefinedNumber(
    ...compositionNodes
      .filter((node) => node !== root)
      .map((node) => {
        const start = startResolver.resolveStartForElement(node, 0);
        const duration =
          startResolver.resolveDurationForElement(node) ??
          resolveTimelineDurationSeconds(node.getAttribute("data-composition-id")) ??
          null;
        if (!Number.isFinite(start) || duration == null || duration <= 0) return null;
        return Math.max(0, start) + duration;
      }),
  );
  const compositionWindowDuration =
    compositionWindowEnd != null
      ? Math.max(0, compositionWindowEnd - Math.max(0, rootCompositionStart))
      : null;
  const timelineDurationCandidate =
    typeof rootDurationFromTimeline === "number" &&
    Number.isFinite(rootDurationFromTimeline) &&
    rootDurationFromTimeline > 0
      ? rootDurationFromTimeline
      : null;
  const attrDurationCandidate =
    typeof rootDurationFromAttr === "number" &&
    Number.isFinite(rootDurationFromAttr) &&
    rootDurationFromAttr > 0
      ? rootDurationFromAttr
      : null;
  const mediaWindowDurationCandidate =
    typeof mediaWindowDuration === "number" &&
    Number.isFinite(mediaWindowDuration) &&
    mediaWindowDuration > 0
      ? mediaWindowDuration
      : null;
  const compositionWindowDurationCandidate =
    typeof compositionWindowDuration === "number" &&
    Number.isFinite(compositionWindowDuration) &&
    compositionWindowDuration > 0
      ? compositionWindowDuration
      : null;
  const finiteWindowFloor = maxDefinedNumber(
    mediaWindowDurationCandidate,
    compositionWindowDurationCandidate,
  );
  const timelineLooksLoopInflated =
    timelineDurationCandidate != null &&
    finiteWindowFloor != null &&
    timelineDurationCandidate >= LOOP_INFLATED_TIMELINE_SECONDS;
  // Prefer explicit authored root duration first.
  // If absent, guard against loop-inflated GSAP durations by trusting finite media window.
  const preferredRootDuration =
    attrDurationCandidate ??
    (timelineLooksLoopInflated
      ? finiteWindowFloor
      : maxDefinedNumber(
          timelineDurationCandidate,
          mediaWindowDurationCandidate,
          compositionWindowDurationCandidate,
        ));
  const rootCompositionDuration = preferredRootDuration ?? null;
  const rootCompositionEnd =
    rootCompositionDuration != null ? rootCompositionStart + rootCompositionDuration : null;
  const timelineWindowEnd =
    rootCompositionEnd ??
    (typeof mediaWindowEnd === "number" && Number.isFinite(mediaWindowEnd) && mediaWindowEnd > 0
      ? mediaWindowEnd
      : null);
  const clampDurationToRootWindow = (start: number, duration: number): number => {
    if (!Number.isFinite(duration) || duration <= 0) return 0;
    if (timelineWindowEnd == null || !Number.isFinite(timelineWindowEnd)) return duration;
    if (!Number.isFinite(start) || start >= timelineWindowEnd) return 0;
    return Math.max(0, Math.min(duration, timelineWindowEnd - start));
  };
  /** A clip's place on the root timeline as the runtime draws it, or null when the timeline leaves it out. */
  const timingOf = (node: Element): ClipTiming | null => {
    if (node === root || isMountedCompositionRoot(node)) return null;
    if (["SCRIPT", "STYLE", "LINK", "META", "TEMPLATE", "NOSCRIPT"].includes(node.tagName))
      return null;
    const compositionContext = resolveNearestCompositionContext(node, root);
    const tag = node.tagName.toLowerCase();
    let start =
      tag === "video" || tag === "audio"
        ? startResolver.resolveMediaStartForElement(node)
        : startResolver.resolveStartForElement(node, compositionContext.inheritedStart ?? 0);
    const nodeCompositionId = node.getAttribute("data-composition-id");
    const isNestedHost = !!nodeCompositionId && nodeCompositionId !== rootCompositionId;
    let duration = parseElementDurationAttr(node);
    if (duration == null && isNestedHost) {
      duration = resolveTimelineDurationSeconds(nodeCompositionId);
    }
    if (duration == null && isMediaElement(node)) {
      if (Number.isFinite(sourceLengthOf(node))) {
        duration = resolveNaturalMediaTimelineDuration(node, sourceLengthOf(node));
      }
    }
    if (duration == null) duration = resolveTimedImageDurationSeconds(node, start);
    if (duration == null) {
      const inheritedDuration = compositionContext.inheritedDuration;
      if (inheritedDuration != null && inheritedDuration > 0) {
        const inheritedStart = compositionContext.inheritedStart ?? 0;
        const inheritedEnd = inheritedStart + inheritedDuration;
        duration = Math.max(0, inheritedEnd - start);
      }
    }
    if (duration == null || duration <= 0) return null;
    duration = clampDurationToRootWindow(start, duration);
    if (duration <= 0) return null;
    const slots = startResolver.resolveHostSlotsForElement(node);
    if (slots.length > 0) {
      const played = cutToHostSlots({ start, end: start + duration }, slots);
      const keepZeroLengthSoStudioNestsChildren = isNestedHost;
      if (played.end <= played.start && !keepZeroLengthSoStudioNestsChildren) return null;
      start = played.start;
      duration = played.end - played.start;
    }
    return { start, duration, tag, nodeCompositionId, isNestedHost, compositionContext };
  };
  return {
    root,
    rootCompositionDuration,
    compositionNodes,
    startResolver,
    resolveTimelineDurationSeconds,
    clampDurationToRootWindow,
    timingOf,
  };
}

interface ClipTiming {
  start: number;
  duration: number;
  tag: string;
  nodeCompositionId: string | null;
  isNestedHost: boolean;
  compositionContext: {
    parentCompositionId: string | null;
    compositionAncestors: string[];
    inheritedStart: number | null;
    inheritedDuration: number | null;
  };
}

export function collectRuntimeTimelinePayload(params: {
  canonicalFps: number;
  parked?: ParkedTimelineScene[];
  parkedClips?: Map<string, RuntimeTimelineClip[]>;
}): RuntimeTimelineMessage {
  const stackingByParent = new Map<Element | null, string>();
  const runtimeWindow = window as Window & {
    __timelines?: Record<string, RuntimeTimelineLike | undefined>;
  };
  const timelineRegistry = runtimeWindow.__timelines ?? {};
  const transitionLabels = transitionLabelsForDocument(document, timelineRegistry);
  const {
    root,
    rootCompositionDuration,
    compositionNodes,
    startResolver,
    resolveTimelineDurationSeconds,
    clampDurationToRootWindow,
    timingOf,
  } = createClipTiming({ doc: document, timelineRegistry });
  const ownTimelineLength = (compositionId: string): number | null => {
    try {
      const length = timelineRegistry[compositionId]?.duration?.();
      return typeof length === "number" && Number.isFinite(length) ? length : null;
    } catch (err) {
      swallow("runtime.timeline.ownLength", err);
      return null;
    }
  };
  const clips: RuntimeTimelineClip[] = [];
  const scenes: RuntimeTimelineScene[] = [];
  // Clips are only what declares timing (CLIP_NODES); a GSAP-only scene has none, so it shows as a scene below.
  const nodes = Array.from(document.querySelectorAll(CLIP_NODES));
  let maxEnd = 0;
  const clipOf = (node: Element, i: number): RuntimeTimelineClip | null => {
    const timing = timingOf(node);
    if (!timing) return null;
    const { start, duration, tag, nodeCompositionId, isNestedHost, compositionContext } = timing;
    const kind: RuntimeTimelineClip["kind"] = isNestedHost
      ? "composition"
      : tag === "video"
        ? "video"
        : tag === "audio"
          ? "audio"
          : tag === "img"
            ? "image"
            : "element";
    return {
      id: stableClipId(node) ?? nodeCompositionId ?? null,
      ...clipOwnIds(node),
      label: buildTimelineClipLabel(node, kind, clips.length),
      start,
      duration,
      track: parseAuthoredTrack(node, i),
      zIndex: readInlineZIndex(node),
      stackingContextId: resolveCssStackingContextId(node, stackingByParent),
      kind,
      tagName: tag,
      compositionId: node.getAttribute("data-composition-id"),
      compositionAncestors: compositionContext.compositionAncestors,
      parentCompositionId: compositionContext.parentCompositionId,
      nodePath: null,
      compositionSrc: toAbsoluteAssetUrl(node.getAttribute("data-composition-src")),
      playbackStart: readMediaStart(node),
      playbackRate: readElementPlaybackRate(node),
      assetUrl: resolveNodeAssetUrl(node),
      timelineRole: node.getAttribute("data-timeline-role"),
      timelineLabel: node.getAttribute("data-timeline-label"),
      timelineGroup: node.getAttribute("data-timeline-group"),
      timelinePriority: parseNum(node.getAttribute("data-timeline-priority")),
      text: readSentTextLayer(node),
      transitionLabel: transitionLabels.get(node) ?? null,
      timelineDuration:
        isNestedHost && nodeCompositionId ? ownTimelineLength(nodeCompositionId) : null,
    };
  };
  const addClip = (clip: RuntimeTimelineClip) => {
    clips.push(clip);
    maxEnd = Math.max(maxEnd, clip.start + clip.duration);
  };
  for (const [i, node] of nodes.entries()) {
    const clip = clipOf(node, i);
    if (clip) addClip(clip);
  }
  for (const scene of params.parked ?? []) {
    let parkedClips = params.parkedClips?.get(scene.name);
    if (!parkedClips) {
      const offset = nodes.length;
      parkedClips = Array.from(scene.host().querySelectorAll(CLIP_NODES)).flatMap(
        (node, j) => clipOf(node, offset + j) ?? [],
      );
      params.parkedClips?.set(scene.name, parkedClips);
    }
    for (const clip of parkedClips) addClip(clip);
  }
  // ── GSAP introspection ──────────────────────────────────────────────────
  // Discover elements animated by GSAP that weren't picked up by the DOM query
  // (e.g. scene divs controlled purely via opacity/display tweens).
  // Introspect the master timeline's tweens to find their targets and time ranges.
  // ── GSAP introspection ──────────────────────────────────────────────────
  // Discover scene-level elements animated by GSAP that weren't picked up by
  // the DOM query. Introspect the master timeline's tweens, resolve absolute
  // time ranges, and bubble child tween ranges up to their nearest scene-level
  // ancestor (direct child of root with an id).
  const gsapClipIds = new Set(clips.map((c) => c.id));
  const rootCompositionIdForGsap = root?.getAttribute("data-composition-id") ?? null;
  const masterTimeline = rootCompositionIdForGsap
    ? (timelineRegistry[rootCompositionIdForGsap] ?? null)
    : null;
  const realMasterTimeline =
    (masterTimeline as { __hfReal?: object } | null)?.__hfReal ?? masterTimeline;
  if (masterTimeline && root) {
    type GsapTween = {
      targets?: () => Element[];
      startTime?: () => number;
      duration?: () => number;
      parent?: GsapTween;
    };
    const tlWithChildren = masterTimeline as typeof masterTimeline & {
      getChildren?: (nested: boolean, tweens: boolean, timelines: boolean) => GsapTween[];
    };
    if (typeof tlWithChildren.getChildren === "function") {
      try {
        const tweens = tlWithChildren.getChildren(true, true, false) ?? [];
        // Build a set of direct children of root that have an id — these are
        // scene-level containers. Tween ranges on their descendants get bubbled
        // up to expand the scene's time range.
        const sceneElements = new Map<Element, { id: string; start: number; end: number }>();
        for (const child of root.children) {
          const childEl = child as HTMLElement;
          if (!childEl.id) continue;
          const tag = childEl.tagName.toLowerCase();
          if (tag === "script" || tag === "style" || tag === "link") continue;
          sceneElements.set(childEl, { id: childEl.id, start: Infinity, end: -Infinity });
        }
        // Find the scene-level ancestor for a given element
        const findSceneAncestor = (el: Element): Element | null => {
          let cursor: Element | null = el;
          while (cursor) {
            if (sceneElements.has(cursor)) return cursor;
            if (cursor === root) return null;
            cursor = cursor.parentElement;
          }
          return null;
        };
        // Walk all tweens and accumulate time ranges per scene element
        for (const tween of tweens) {
          if (typeof tween.targets !== "function") continue;
          if (typeof tween.startTime !== "function" || typeof tween.duration !== "function")
            continue;
          let tweenStart = tween.startTime();
          let parent = tween.parent;
          while (
            parent &&
            parent !== masterTimeline &&
            parent !== realMasterTimeline &&
            typeof parent.startTime === "function"
          ) {
            tweenStart += parent.startTime();
            parent = parent.parent;
          }
          const tweenEnd = tweenStart + tween.duration();
          if (!Number.isFinite(tweenStart) || !Number.isFinite(tweenEnd)) continue;
          for (const target of tween.targets()) {
            if (!isElementNode(target)) continue;
            // Bubble up to the scene-level ancestor
            const scene = findSceneAncestor(target);
            if (!scene) continue;
            const range = sceneElements.get(scene);
            if (!range) continue;
            range.start = Math.min(range.start, tweenStart);
            range.end = Math.max(range.end, tweenEnd);
          }
        }
        // Create clips for scene elements that have tween ranges
        const gsapTrack = clips.length > 0 ? Math.max(...clips.map((c) => c.track)) + 1 : 0;
        for (const [element, range] of sceneElements) {
          if (range.start === Infinity || range.end === -Infinity) continue;
          const el = element as HTMLElement;
          if (gsapClipIds.has(el.id)) continue;
          const duration = Math.max(0, range.end - range.start);
          if (duration <= 0) continue;
          const clampedDuration = clampDurationToRootWindow(range.start, duration);
          if (clampedDuration <= 0) continue;
          maxEnd = Math.max(maxEnd, range.start + clampedDuration);
          clips.push({
            id: el.id,
            ...clipOwnIds(el),
            label:
              el.getAttribute("data-timeline-label") ??
              el.getAttribute("data-label") ??
              el.getAttribute("aria-label") ??
              el.id,
            start: range.start,
            duration: clampedDuration,
            track: parseAuthoredTrack(el, gsapTrack),
            zIndex: readInlineZIndex(el),
            stackingContextId: resolveCssStackingContextId(el, stackingByParent),
            kind: "element",
            tagName: el.tagName.toLowerCase(),
            compositionId: el.getAttribute("data-composition-id"),
            compositionAncestors: rootCompositionIdForGsap ? [rootCompositionIdForGsap] : [],
            parentCompositionId: rootCompositionIdForGsap,
            nodePath: null,
            compositionSrc: null,
            playbackStart: readMediaStart(el),
            playbackRate: readElementPlaybackRate(el),
            assetUrl: null,
            timelineRole: el.getAttribute("data-timeline-role"),
            timelineLabel: el.getAttribute("data-timeline-label"),
            timelineGroup: el.getAttribute("data-timeline-group"),
            timelinePriority: parseNum(el.getAttribute("data-timeline-priority")),
            text: readSentTextLayer(el),
            transitionLabel: transitionLabels.get(el) ?? null,
            timelineDuration: null,
          });
          gsapClipIds.add(el.id);
        }
      } catch (err) {
        // GSAP introspection is best-effort — don't break timeline if it fails
        swallow("runtime.timeline.site1", err);
      }
    }
  }

  // ── Persistent overlays ─────────────────────────────────────────────────
  // Direct children of root that are pure structural overlays should only
  // surface in the timeline when authors explicitly opt them in. Otherwise
  // background layers like "backdrop" make the whole composition read as a
  // long clip, which is misleading in Studio.
  if (root && rootCompositionDuration != null && rootCompositionDuration > 0) {
    const overlayTrack = clips.length > 0 ? Math.max(...clips.map((c) => c.track)) + 1 : 0;
    for (const child of root.children) {
      const el = child as HTMLElement;
      if (!el.id) continue;
      if (gsapClipIds.has(el.id)) continue;
      const timelineRole = el.getAttribute("data-timeline-role");
      if (timelineRole !== "overlay" && timelineRole !== "persistent-overlay") continue;
      const tag = el.tagName.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "link" || tag === "meta") continue;
      // Skip elements that are invisible (display:none in their CSS class)
      const computed = window.getComputedStyle(el);
      if (computed.display === "none") continue;
      const clampedDuration = clampDurationToRootWindow(0, rootCompositionDuration);
      if (clampedDuration <= 0) continue;
      maxEnd = Math.max(maxEnd, clampedDuration);
      clips.push({
        id: el.id,
        ...clipOwnIds(el),
        label:
          el.getAttribute("data-timeline-label") ??
          el.getAttribute("data-label") ??
          el.getAttribute("aria-label") ??
          el.id,
        start: 0,
        duration: clampedDuration,
        track: parseAuthoredTrack(el, overlayTrack),
        zIndex: readInlineZIndex(el),
        stackingContextId: resolveCssStackingContextId(el, stackingByParent),
        kind: "element",
        tagName: tag,
        compositionId: el.getAttribute("data-composition-id"),
        compositionAncestors: rootCompositionIdForGsap ? [rootCompositionIdForGsap] : [],
        parentCompositionId: rootCompositionIdForGsap,
        nodePath: null,
        compositionSrc: null,
        playbackStart: readMediaStart(el),
        playbackRate: readElementPlaybackRate(el),
        assetUrl: null,
        timelineRole,
        timelineLabel: el.getAttribute("data-timeline-label"),
        timelineGroup: el.getAttribute("data-timeline-group"),
        timelinePriority: parseNum(el.getAttribute("data-timeline-priority")),
        text: readSentTextLayer(el),
        transitionLabel: transitionLabels.get(el) ?? null,
        timelineDuration: null,
      });
      gsapClipIds.add(el.id);
    }
  }

  // Track assignment honors the authored data-track-index verbatim: a clip stays
  // on the track it was placed on, regardless of kind. (Previously mixed-kind
  // tracks were split onto separate rows, but that renumbered tracks — breaking
  // "drop a clip onto an existing track" and causing the written track to drift
  // from the displayed one on every move. Track index is display-only; render
  // never reads it, so honoring it verbatim is the correct NLE behavior.)

  for (const compositionNode of compositionNodes) {
    if (compositionNode === root) continue;
    const compositionId = compositionNode.getAttribute("data-composition-id");
    if (!compositionId || !isSceneLikeCompositionId(compositionId)) continue;
    const start = startResolver.resolveStartForElement(compositionNode, 0);
    let durationFromAttr = parseElementDurationAttr(compositionNode);
    if (
      (durationFromAttr == null || durationFromAttr <= 0) &&
      parseElementEndAttr(compositionNode) != null
    ) {
      const end = parseElementEndAttr(compositionNode)!;
      durationFromAttr = Math.max(0, end - start);
    }
    const durationFromTimeline = resolveTimelineDurationSeconds(compositionId);
    const duration =
      durationFromAttr && durationFromAttr > 0 ? durationFromAttr : durationFromTimeline;
    if (duration == null || duration <= 0) continue;
    const clampedDuration = clampDurationToRootWindow(start, duration);
    if (clampedDuration <= 0) continue;
    scenes.push({
      id: compositionId,
      label:
        compositionNode.getAttribute("data-label") ??
        authoredCompositionId(compositionNode) ??
        compositionId,
      start,
      duration: clampedDuration,
      thumbnailUrl: toAbsoluteAssetUrl(compositionNode.getAttribute("data-thumbnail-url")),
      avatarName: null,
    });
  }
  // Timeline payload duration should reflect the playable composition window,
  // not just the furthest currently-surfaced clip. Studio can intentionally
  // hide structural/background tracks from the timeline UI; if we collapse the
  // payload duration down to the last visible clip end, the controls jump even
  // though playback still runs for the full authored root duration.
  const knownDuration = Math.max(maxEnd || 0, rootCompositionDuration ?? 0);
  const safeDuration = knownDuration > 0 ? knownDuration : 1;
  const durationInFrames = Math.max(1, Math.ceil(safeDuration * Math.max(1, params.canonicalFps)));
  return {
    ...runtimeProtocolMetadata(params.canonicalFps),
    source: "hf-preview",
    type: "timeline",
    compositionContractVersion: COMPOSITION_CONTRACT_VERSION,
    durationSeconds: safeDuration,
    durationInFrames,
    clips,
    scenes,
    compositionWidth: parseCompositionDimension(root?.getAttribute("data-width")) ?? 1920,
    compositionHeight: parseCompositionDimension(root?.getAttribute("data-height")) ?? 1080,
  };
}
