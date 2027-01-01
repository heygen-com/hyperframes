/**
 * Low-level helpers for building and identifying TimelineElement objects.
 *
 * Covers: duration reading, media-element metadata extraction, selector/key/
 * identity builders, and DOM node lookup. These are
 * intentionally dependency-free (no store, no hooks) so they can be used in
 * both the React hook and test environments.
 */

import type { TimelineElement } from "../store/playerStore";
import { readTimelineText } from "./timelineText";
import { indexTimelineNodes, matchTimelineNode, nodeMatchesClipTag } from "./timelineNodeIndex";
import type { ClipManifestClip } from "./playbackTypes";
import {
  previewElementFinder,
  previewElementSourceFile as getTimelineElementSourceFile,
} from "@hyperframes/core/studio-preview-mark";

export type { PreviewTarget } from "@hyperframes/core/studio-preview-mark";
export { getTimelineElementSourceFile, previewElementFinder };
import { isFinitePositive } from "./playbackAdapter";
import { getSourceScopedSelectorIndex } from "../../utils/sourceScopedSelectorIndex";
import { HF_AUDIO_GROUP_TAG } from "@hyperframes/core/audio-groups";
import { readElementFades } from "@hyperframes/core/audio-fade";
import { isHtmlElement, isImageElement, isMediaElement } from "@hyperframes/core/runtime/dom-realm";
import { parseStartExpression } from "@hyperframes/core/runtime/start-expression";
import { createRuntimeStartTimeResolver } from "@hyperframes/core/runtime/start-resolver";
import { cutToHostSlots } from "@hyperframes/parsers/media-timing";
import { elementVolume } from "./storedVolume";
import { HF_COLOR_GRADING_ATTR } from "@hyperframes/core/color-grading";
import { HF_AUDIO_CARVE_ATTR } from "@hyperframes/core/audio-carve";
import { committedClipPath } from "../../components/editor/committedClipPath";
import {
  type AttrReader,
  clampPlaybackRate,
  readMediaOffsetSeconds,
} from "@hyperframes/parsers/media-duration";

// ---------------------------------------------------------------------------
// Layer-reveal lift transparency
// ---------------------------------------------------------------------------

/**
 * Attributes carrying the pre-lift state of a Layers-panel selection reveal
 * (useLayerRevealOverride): while a layer is selected it PAINTS on top via a
 * temporary inline z-index, but the lift is a purely visual, ephemeral studio
 * affordance — every z reader must keep reporting the element's TRUE z
 * (stored here) so menus, badges, the lane mirror, and the panel sort never
 * reason on the lifted value. A z-reorder commit removes the attributes (the
 * commit is the new truth).
 */
export const LAYER_REVEAL_PRIOR_Z_ATTR = "data-hf-reveal-prior-z";
export const LAYER_REVEAL_PRIOR_POSITION_ATTR = "data-hf-reveal-prior-pos";

/** The lifted element's true (pre-lift) z, or null when no lift is active. */
export function readLayerRevealPriorZ(el: Element): number | null {
  const raw = el.getAttribute(LAYER_REVEAL_PRIOR_Z_ATTR);
  if (raw == null) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Duration attribute helpers
// ---------------------------------------------------------------------------

/**
 * Read a host element's effective CSS stacking order for the timeline's reverse
 * z→lane mapping. Prefers the inline `style.zIndex` (what the canvas context
 * menu and LayersPanel z-edits write via handleDomZIndexReorderCommit), falls
 * back to computed style; "auto" / empty / unparseable ⇒ 0. Works with a
 * detached parse Document (no defaultView) as well as a live iframe. Mirrors
 * canvasContextMenuZOrder.parseZIndex semantics so the two directions agree.
 * Reveal-lift transparent: an active lift reports the stored TRUE z.
 */
export function readTimelineElementZIndex(el: Element): number {
  const prior = readLayerRevealPriorZ(el);
  if (prior != null) return prior;
  const html = el as HTMLElement;
  const parseZ = (value: string | null | undefined): number | null => {
    if (value == null || value === "" || value === "auto") return null;
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) ? n : null;
  };
  const fromInline = parseZ(html.style?.zIndex);
  if (fromInline != null) return fromInline;
  const view = el.ownerDocument?.defaultView;
  if (view?.getComputedStyle) {
    const fromComputed = parseZ(view.getComputedStyle(html).zIndex);
    if (fromComputed != null) return fromComputed;
  }
  return 0;
}

function readDurationAttribute(el: Element | null | undefined): number {
  if (!el) return 0;
  const duration =
    Number.parseFloat(el.getAttribute("data-duration") ?? "") ||
    Number.parseFloat(el.getAttribute("data-hf-authored-duration") ?? "");
  return isFinitePositive(duration) ? duration : 0;
}

export function isTimelineIgnoredElement(el: Element): boolean {
  // An `<hf-audio-group>` is a mixer bus with no timing of its own, drawn as a group row, never a clip.
  if (el.tagName.toLowerCase() === HF_AUDIO_GROUP_TAG) return true;
  return Boolean(
    el.closest(
      [
        "[data-hyperframes-ignore]",
        "[data-hyperframes-picker-ignore]",
        "[data-hf-ignore]",
        "[data-hf-color-grading-canvas]",
      ].join(","),
    ),
  );
}

function absoluteClipEnd(start: number, duration: number): number {
  return start < 0 || duration <= 0 ? 0 : start + duration;
}

function authoredClipEnd(
  node: Element,
  resolver: ReturnType<typeof createRuntimeStartTimeResolver>,
): number {
  const expression = parseStartExpression(node.getAttribute("data-start"));
  if (!expression) return 0;
  const duration =
    resolver.resolveDurationForElement(node) ?? (isMediaElement(node) ? Infinity : 0);
  if (duration <= 0) return 0;

  const slots = resolver.resolveHostSlotsForElement(node);
  if (expression.kind === "absolute" && slots.length === 0) {
    return absoluteClipEnd(expression.value, duration);
  }

  const start = resolver.resolvePlaybackStartForElement(node);
  if (!Number.isFinite(start)) return 0;
  const played = cutToHostSlots({ start, end: start + duration }, slots);
  return played.end > played.start ? played.end : 0;
}

function localClipEnd(node: Element): number {
  const start = parseStartExpression(node.getAttribute("data-start"));
  return start?.kind === "absolute" ? absoluteClipEnd(start.value, readDurationAttribute(node)) : 0;
}

function measureClipEnd(doc: Document, preview: boolean): number {
  const root = doc.querySelector("[data-composition-id]");
  // The saved file owns the host. Both clips and references must stay in that file.
  const inSource = (node: Element) => preview || !getTimelineElementSourceFile(node);
  let pendingMedia = false;
  const resolver = createRuntimeStartTimeResolver({
    documentRef: doc,
    durationRoot: root,
    includeReferenceTarget: inSource,
    includeAuthoredTimingAttrs: true,
    onPendingMediaReference: () => {
      pendingMedia = true;
    },
  });
  let maxEnd = 0;
  for (const node of getTimelineDomNodes(doc)) {
    if (!inSource(node)) continue;
    // In a preview with no declared end, an unplayed nested scene cannot extend its own window.
    const nested = preview && node.parentElement?.closest("[data-composition-id]") !== root;
    const end = nested ? localClipEnd(node) : authoredClipEnd(node, resolver);
    if (end === Infinity) pendingMedia = true;
    else maxEnd = Math.max(maxEnd, end);
  }
  return pendingMedia ? Math.max(maxEnd, readDurationAttribute(root)) : maxEnd;
}

/** Use authored durations. Reading the live clips would feed the player's root clamp back into each save. */
export function furthestClipEndFromDocument(doc: Document | null | undefined): number {
  if (!doc) return 0;
  return measureClipEnd(doc, false);
}

export function readRootDeclaredDuration(doc: Document | null | undefined): number {
  return readDurationAttribute(doc?.querySelector("[data-composition-id]"));
}

export function readTimelineDurationFromDocument(doc: Document | null | undefined): number {
  if (!doc) return 0;
  const rootDuration = readDurationAttribute(doc.querySelector("[data-composition-id]"));
  if (rootDuration > 0) return rootDuration;

  return measureClipEnd(doc, true);
}

// ---------------------------------------------------------------------------
// DOM element type guards
// ---------------------------------------------------------------------------

function isCompositionHost(el: Element): boolean {
  return (
    el.hasAttribute("data-composition-id") ||
    el.hasAttribute("data-composition-src") ||
    el.hasAttribute("data-composition-file")
  );
}

export function resolveMediaElement(el: Element): HTMLMediaElement | HTMLImageElement | null {
  if (isMediaElement(el) || isImageElement(el)) return el;
  // A composition's media belongs to its own timeline, not the clip's: its length would cap a trim.
  if (isCompositionHost(el)) return null;
  const candidate = el.querySelector("video, audio, img");
  return isMediaElement(candidate) || isImageElement(candidate) ? candidate : null;
}

/** The in-point as playback reads it, and the attribute holding it; empty when neither is authored. */
export function readPlaybackStartAttributes(
  getAttr: AttrReader,
): Pick<TimelineElement, "playbackStart" | "playbackStartAttr"> {
  const playbackStartAttr =
    getAttr("data-playback-start") != null
      ? "playback-start"
      : getAttr("data-media-start") != null
        ? "media-start"
        : undefined;
  return playbackStartAttr
    ? { playbackStart: readMediaOffsetSeconds(getAttr), playbackStartAttr }
    : {};
}

export function playbackStartAttributeForElement(
  element: Pick<TimelineElement, "kind" | "playbackStartAttr">,
): "data-media-start" | "data-playback-start" {
  return element.playbackStartAttr === "playback-start" || element.kind === "composition"
    ? "data-playback-start"
    : "data-media-start";
}

function applyPlaybackMetadataFromElement(entry: TimelineElement, el: Element): void {
  Object.assign(
    entry,
    readPlaybackStartAttributes((n) => el.getAttribute(n)),
  );

  const authoredPlaybackRate = Number.parseFloat(el.getAttribute("data-playback-rate") ?? "");
  if (Number.isFinite(authoredPlaybackRate) && authoredPlaybackRate > 0) {
    entry.playbackRate = clampPlaybackRate(authoredPlaybackRate);
  }
}

/** Sets or clears an optional field, so a re-parse after the attribute is removed drops it. */
function setOptional<K extends keyof TimelineElement>(
  entry: TimelineElement,
  key: K,
  value: TimelineElement[K] | undefined,
): void {
  if (value === undefined) delete entry[key];
  else entry[key] = value;
}

/** The compiler's rule (timingCompiler): explicit data-has-audio wins; otherwise an unmuted <video> is audible. */
export function isVideoAudible(opts: {
  tag: string;
  hasAudioAttr: string | null | undefined;
  muted: boolean;
}): boolean {
  if (opts.hasAudioAttr === "true") return true;
  if (opts.hasAudioAttr === "false" || opts.hasAudioAttr === "") return false;
  return opts.tag.toLowerCase() === "video" && !opts.muted;
}

export function isAudibleVideoNode(el: Element): boolean {
  if (el.tagName.toLowerCase() !== "video" || el.hasAttribute("muted")) return false;
  return isVideoAudible({
    tag: "video",
    hasAudioAttr: el.getAttribute("data-has-audio"),
    muted: false,
  });
}

/** What the mixer gets: the compiler's `data-has-audio` rule, muted and volume. */
function applyAudioMetadataFromElement(entry: TimelineElement, el: Element): void {
  const media = resolveMediaElement(el) ?? el;
  const muted = el.hasAttribute("muted") || media.hasAttribute("muted");
  const sound = isVideoAudible({
    tag: el.tagName,
    hasAudioAttr: el.getAttribute("data-has-audio"),
    muted,
  });
  setOptional(entry, "hasAudio", sound ? true : undefined);
  setOptional(entry, "muted", muted ? true : undefined);
  setOptional(entry, "volume", elementVolume(el, media));
}

function applyFadeMetadataFromElement(entry: TimelineElement, el: Element): void {
  const fades = readElementFades(el);
  setOptional(entry, "fadeIn", fades.fadeIn > 0 ? fades.fadeIn : undefined);
  setOptional(entry, "fadeOut", fades.fadeOut > 0 ? fades.fadeOut : undefined);
}

export function readBadgeFields(el: Element) {
  return {
    colorGrading: el.getAttribute(HF_COLOR_GRADING_ATTR) ?? undefined,
    clipPath: committedClipPath(el) ?? undefined,
    carve: el.getAttribute(HF_AUDIO_CARVE_ATTR) ?? undefined,
  };
}

export function applyMediaMetadataFromElement(entry: TimelineElement, el: Element): void {
  setOptional(entry, "text", readTimelineText(el));
  const badge = readBadgeFields(el);
  setOptional(entry, "colorGrading", badge.colorGrading);
  setOptional(entry, "clipPath", badge.clipPath);
  setOptional(entry, "carve", badge.carve);
  applyPlaybackMetadataFromElement(entry, el);
  applyAudioMetadataFromElement(entry, el);
  applyFadeMetadataFromElement(entry, el);

  const mediaEl = resolveMediaElement(el);
  if (!mediaEl) return;

  entry.tag = mediaEl.tagName.toLowerCase();
  const src = mediaEl.getAttribute("src");
  if (src) entry.src = src;

  if (!isMediaElement(mediaEl)) return;

  const sourceDurationAttr =
    el.getAttribute("data-source-duration") ?? mediaEl.getAttribute("data-source-duration");
  const sourceDuration = sourceDurationAttr ? parseFloat(sourceDurationAttr) : mediaEl.duration;
  if (Number.isFinite(sourceDuration) && sourceDuration > 0) {
    entry.sourceDuration = sourceDuration;
  }
  setOptional(entry, "loop", mediaEl.hasAttribute("loop") ? true : undefined);

  const playbackRate = mediaEl.defaultPlaybackRate;
  if (entry.playbackRate == null && Number.isFinite(playbackRate) && playbackRate > 0) {
    entry.playbackRate = clampPlaybackRate(playbackRate);
  }
}

// ---------------------------------------------------------------------------
// Label helpers
// ---------------------------------------------------------------------------

export function getTimelineElementDisplayLabel(input: {
  id?: string | null;
  label?: string | null;
  tag?: string | null;
}): string {
  const label = input.label?.trim();
  if (label) return label;
  const id = input.id?.trim();
  if (id) return id;
  const tag = input.tag?.trim().toLowerCase();
  return tag ? `${tag} clip` : "Timeline clip";
}

// ---------------------------------------------------------------------------
// Selector / identity / key builders
// ---------------------------------------------------------------------------

export function getTimelineElementSelector(el: Element): string | undefined {
  if (isHtmlElement(el) && el.id) return `#${CSS.escape(el.id)}`;
  const compId = el.getAttribute("data-composition-id");
  if (compId) return `[data-composition-id="${CSS.escape(compId)}"]`;
  if (isHtmlElement(el)) {
    const classes = el.className.split(/\s+/).filter(Boolean);
    const firstClass = classes.find((className) => className !== "clip") ?? classes[0];
    if (firstClass) return `.${CSS.escape(firstClass)}`;
  }
  return undefined;
}

export function getTimelineElementSelectorIndex(
  doc: Document,
  el: Element,
  selector: string | undefined,
): number | undefined {
  return getSourceScopedSelectorIndex(
    doc,
    el,
    selector,
    getTimelineElementSourceFile(el),
    getTimelineElementSourceFile,
  );
}

export function buildTimelineElementKey(params: {
  id: string;
  fallbackIndex: number;
  domId?: string;
  selector?: string;
  selectorIndex?: number;
  sourceFile?: string;
}): string {
  const scope = params.sourceFile ?? "index.html";
  if (params.domId) return `${scope}#${params.domId}`;
  if (params.selector) return `${scope}:${params.selector}:${params.selectorIndex ?? 0}`;
  return `${scope}:${params.id}:${params.fallbackIndex}`;
}

/**
 * Inverse of {@link buildTimelineElementKey} for the `sourceFile#domId` form.
 * A key with no `#` is a bare dom id and carries no source file of its own, so
 * the caller supplies the scope it wants to look that id up in.
 */
export function splitTimelineElementKey(key: string): {
  sourceFile: string | null;
  domId: string;
} {
  const hashIndex = key.lastIndexOf("#");
  if (hashIndex < 0) return { sourceFile: null, domId: key };
  return { sourceFile: key.slice(0, hashIndex), domId: key.slice(hashIndex + 1) };
}

export function buildTimelineElementIdentity(params: {
  preferredId?: string | null;
  label: string;
  fallbackIndex: number;
  domId?: string;
  selector?: string;
  selectorIndex?: number;
  sourceFile?: string;
}): { id: string; key: string } {
  const id =
    params.preferredId?.trim() ||
    buildTimelineElementKey({
      id: params.label,
      fallbackIndex: params.fallbackIndex,
      domId: params.domId,
      selector: params.selector,
      selectorIndex: params.selectorIndex,
      sourceFile: params.sourceFile,
    });
  const key = buildTimelineElementKey({
    id,
    fallbackIndex: params.fallbackIndex,
    domId: params.domId,
    selector: params.selector,
    selectorIndex: params.selectorIndex,
    sourceFile: params.sourceFile,
  });
  return { id, key };
}

export function getTimelineElementIdentity(element: { key?: string | null; id: string }): string {
  return element.key ?? element.id;
}

/**
 * The id space the RUNTIME matches on — a bare DOM id, never a store key.
 *
 * Studio addresses rows by `buildTimelineElementKey`'s composite
 * `<sourceFile>#<domId>`, but everything audio in `@hyperframes/core` keys off
 * the live document: `resolveAudioGroups` collects `member.id`,
 * `resolveCarveSourceIds` goes through `getElementById`. Anything crossing into
 * that space — a group membership list, a carve source — has to be
 * converted here first; a composite key silently matches nothing.
 *
 * `null` for a row with no DOM id at all (selector-addressed elements): such an
 * element cannot be grouped, because `resolveAudioGroups` skips
 * members without an `id` and would build a group that is half there.
 */
export function runtimeAudioId(element: { domId?: string | null }): string | null {
  return element.domId || null;
}

/**
 * Timeline store key for a z-reorder entry built OUTSIDE the timeline
 * expansion (canvas context menu / LayersPanel), so the reorder commit can
 * update the store's zIndex synchronously. Matches buildTimelineElementKey's
 * stable branches (`sourceFile#domId`, else the selector-based key). Undefined
 * when the element has neither a DOM id nor a selector — the timeline's
 * fallback branch needs its own fallbackIndex, which these callers don't have,
 * so such an entry simply skips the synchronous store update.
 */
export function deriveTimelineStoreKey(params: {
  domId?: string;
  hfId?: string;
  selector?: string;
  selectorIndex?: number;
  sourceFile?: string;
}): string | undefined {
  const domId = params.domId || params.hfId;
  if (!domId && !params.selector) return undefined;
  return buildTimelineElementKey({ id: "", fallbackIndex: 0, ...params, domId });
}

/**
 * {@link deriveTimelineStoreKey} for a caller that already has a DOM id in
 * hand (e.g. one it just minted), so the undefined branch never applies.
 */
export function deriveTimelineStoreKeyForDomId(domId: string, sourceFile?: string): string {
  return deriveTimelineStoreKey({ domId, sourceFile })!;
}

// ---------------------------------------------------------------------------
// DOM node querying
// ---------------------------------------------------------------------------

function getTimelineDomNodes(doc: Document): Element[] {
  const rootComp = doc.querySelector("[data-composition-id]");
  return Array.from(doc.querySelectorAll("[data-start]")).filter(
    (node) => node !== rootComp && !isTimelineIgnoredElement(node),
  );
}

/** Whether `node` sits in the composition the clip was read from, the chain the runtime records outermost first
 * (`resolveNearestCompositionContext` in core's runtime/timeline.ts). A clip without that scope accepts any node. */
function nodeInClipScope(node: Element, clip: ClipManifestClip): boolean {
  const scope = clip.compositionAncestors;
  if (!scope) return true;
  const ids: string[] = [];
  for (let cursor = node.parentElement; cursor; cursor = cursor.parentElement) {
    const id = cursor.getAttribute("data-composition-id");
    if (id) ids.unshift(id);
  }
  return ids.length === scope.length && ids.every((id, index) => id === scope[index]);
}

/** The first match in the clip's composition across `selectors`; a lone match stands only when none is in scope, as a
 * healed host can stale the clip's chain for a pass. An id can repeat in a sub-composition earlier in the document. */
function findInClipScope(
  doc: Document,
  clip: ClipManifestClip,
  selectors: string[],
): Element | null {
  let lone: Element | null = null;
  for (const selector of selectors) {
    const nodes = Array.from(doc.querySelectorAll(selector));
    const scoped = nodes.find((node) => nodeInClipScope(node, clip));
    if (scoped) return scoped;
    if (nodes.length === 1) lone ??= nodes[0];
  }
  return lone;
}

export function findClipElementById(doc: Document, clip: ClipManifestClip): Element | null {
  if (!clip.id) return null;
  const first = doc.getElementById(clip.id);
  if (!first || nodeInClipScope(first, clip)) return first;
  return findInClipScope(doc, clip, [`[id="${CSS.escape(clip.id)}"]`]);
}

function findTimelineDomNode(doc: Document, clip: ClipManifestClip): Element | null {
  if (!clip.id) return null;
  const first = doc.getElementById(clip.id);
  if (first && nodeInClipScope(first, clip)) return first;
  const id = CSS.escape(clip.id);
  const byOtherKeys = [`[data-hf-id="${id}"]`, `[data-composition-id="${id}"]`, `.${id}`];
  return findInClipScope(doc, clip, first ? [`[id="${id}"]`, ...byOtherKeys] : byOtherKeys);
}

export function findTimelineDomNodeForClip(
  doc: Document,
  clip: ClipManifestClip,
  fallbackIndex: number,
  usedNodes = new Set<Element>(),
  getCandidates = () => indexTimelineNodes(getTimelineDomNodes(doc)),
): Element | null {
  const byIdentity = findTimelineDomNode(doc, clip);
  if (byIdentity && !usedNodes.has(byIdentity) && nodeMatchesClipTag(byIdentity, clip))
    return byIdentity;

  return matchTimelineNode(getCandidates(), clip, usedNodes, fallbackIndex);
}

/** One synchronous hydration pass: snapshot only on a miss, never across reloads. */
export function createTimelineDomNodeResolver(doc: Document) {
  let candidates: ReturnType<typeof indexTimelineNodes> | undefined;
  const usedNodes = new Set<Element>();
  const getCandidates = () => (candidates ??= indexTimelineNodes(getTimelineDomNodes(doc)));
  return (clip: ClipManifestClip, index: number): Element | null => {
    const node = findTimelineDomNodeForClip(doc, clip, index, usedNodes, getCandidates);
    if (node) usedNodes.add(node);
    return node;
  };
}
