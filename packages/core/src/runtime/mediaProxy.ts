import { setRuntimeVolume } from "./runtimeVolume";
import type { HeldReason } from "./previewTrouble";
import { wallClearInterval, wallClearTimeout, wallSetInterval, wallSetTimeout } from "./wallClock";
import { runtimeLoad } from "./runtimeLoad";
import { mediaElementTime } from "./mediaClock";
import { postRuntimeMessage } from "./bridge";
import { swallow } from "./diagnostics";
import {
  clipEndSeconds,
  clipStartSeconds,
  evictMediaSyncState,
  HOLD_CAP_MS,
  isActiveAtPlayhead,
  playheadSeconds,
  sourceTimeAtPlayhead,
} from "./media";
import { findInjectedRenderFrame } from "./renderFrameSibling";
import type { RuntimeJson } from "./types";
import { isVideoElement } from "./domRealm";
import {
  codecMapKeyOf,
  currentSrcValue,
  deriveCodecMapKey,
  lookupCodecMapEntry,
  sourceFactsOf,
  sourceFactsOfSrc,
} from "./mediaSourceLookup";
import { naturalVideoSize } from "../mediaDisplaySize";
import { escapeCssString } from "./editingElement";
import {
  authoredSrcOf,
  heldForCopy,
  heldPosters,
  inPointOf,
  recordOpenedAtInPoint,
  swappedElements,
  unproxiedSrc,
} from "./proxySrc";
import { giveBackWhenDue, stopMediaDownload } from "./preloadMedia";
import { restartPlaybackHealth } from "./playbackHealth";
import {
  copiesReady,
  dropCopy,
  failedCopyElements,
  noteCopy,
  repostPreviewCopies,
  setCopyReportingLevel,
} from "./previewCopies";
import { waitForServedProxy } from "./proxyWait";
import { registerSeekCompletion } from "./adapters/seek-dispatch";
import {
  isHeavyForPreview,
  isOversizedForPreview,
  isPreviewQuality,
  PREVIEW_QUALITY_LEVELS,
  PREVIEW_PROXY_STILL_PARAM,
  previewCopyAddress,
  quantizePreviewProxyBox,
  scalePreviewProxyBox,
  type CopyWaitOutcome,
  type PreviewProxyBox,
  type PreviewQuality,
  type PreviewSourceFacts,
  wantsLighterCopy,
} from "../previewProxyBox";
import {
  CAPTURE_STILL_ATTR,
  capturePageIn,
  captureStillsIn,
  PREVIEW_FILE_SIZE_ATTR,
} from "../studioPreviewMark";

/**
 * One entry per project-root-relative asset pathname, injected by the
 * server as `window.__HF_MEDIA_CODEC_MAP__` (see the plan's server-contract
 * KTD). `representativeMime` is a coarse per-codec-family MIME string (e.g.
 * `video/mp4; codecs="hvc1.1.6.L120.B0"` for hevc) fed to `canPlayType`;
 * `null` when ffprobe couldn't produce one, in which case the browser check
 * is skipped and `browserHostile` alone decides.
 */
export type MediaCodecMapEntry = {
  codecName: string;
  browserHostile: boolean;
  representativeMime: string | null;
  /** Source carries an alpha channel and therefore needs a VP8/WebM proxy.
   * Optional so pre-alpha-aware maps stay assignable; absent means "no alpha detected". */
  hasAlpha?: boolean;
};

declare global {
  interface Window {
    __HF_MEDIA_CODEC_MAP__?: Record<string, MediaCodecMapEntry>;
  }
}

/** Fired whenever an element is swapped to its authoring proxy (any trigger). */
const DIAGNOSTIC_FALLBACK_CODE = "runtime_media_proxy_fallback";
/** Fired when the runtime detects an undecodable video but cannot (or already
 *  did) proxy it — a remote asset, or the proxy URL itself failing. */
const DIAGNOSTIC_UNAVAILABLE_CODE = "runtime_media_proxy_unavailable";

type ProxyTrigger = "proactive" | "reactive" | "tertiary" | "light";

// `swappedElements` gates every trigger, so a second undecodable-video signal never re-swaps.

// Elements that already got the "can't help you" diagnostic (cross-origin,
// or the proxy itself failing) — one-shot per element, independent of
// `swappedElements` so the proxy-failed case (which fires AFTER a real swap)
// still gets its own single diagnostic.
const unavailableDiagnosed = new WeakMap<HTMLMediaElement, Set<UnavailableReason>>();

// Elements whose swap has started, with the src it started for. Until the copy is served they
// keep that src, so nothing that reads it (timeline, player mirror) loads a copy still being made.
const proxyRequested = new WeakMap<HTMLMediaElement, string | null>();

const BUSY_COPY_CUTOFF_MS = 60_000;
const BACKGROUND_BUSY_COOLDOWN_MS = 30_000;

type PendingCopyRequest = {
  id: number;
  kind: "codec" | "light";
  source: string;
  originalAttr: string | null;
  variant: string;
  box: PreviewProxyBox | null;
  href: string;
  background: boolean;
  trackCopy: boolean;
  controller: AbortController;
  releaseFullTurn: (() => void) | null;
  forThisSource?: () => boolean;
};

type CopyNeed =
  | { kind: "none" }
  | {
      kind: "codec" | "light";
      source: string;
      variant: string;
      box: PreviewProxyBox | null;
      facts: PreviewSourceFacts | null;
      entry: MediaCodecMapEntry | null;
      tracked: boolean;
      canFailToRetry: boolean;
    };

let nextCopyRequestId = 0;
const activeCopyRequests = new WeakMap<HTMLMediaElement, PendingCopyRequest>();
const elementsWithActiveCopy = new Set<HTMLMediaElement>();
const undecodableSource = new WeakMap<HTMLMediaElement, string>();
const failedOnBusy = new Set<HTMLMediaElement>();
const backgroundBusyCooldownUntil = new WeakMap<HTMLMediaElement, number>();
let deferredCooldownTimer: ReturnType<typeof setTimeout> | null = null;
let hostCanRetryCopies = false;
const busyPolicyListeners = new Set<() => void>();

function subscribeBusyPolicy(listener: () => void): () => void {
  busyPolicyListeners.add(listener);
  return () => busyPolicyListeners.delete(listener);
}

function notifyBusyPolicyChanged(): void {
  for (const listener of [...busyPolicyListeners]) listener();
}

function isCurrentRequest(el: HTMLMediaElement, id: number): boolean {
  return activeCopyRequests.get(el)?.id === id;
}

function registerCopyRequest(el: HTMLMediaElement, req: PendingCopyRequest): void {
  cancelActiveCopyRequest(el);
  activeCopyRequests.set(el, req);
  elementsWithActiveCopy.add(el);
}

function clearCopyRequest(el: HTMLMediaElement, id: number): void {
  if (!isCurrentRequest(el, id)) return;
  activeCopyRequests.delete(el);
  elementsWithActiveCopy.delete(el);
}

function cancelActiveCopyRequest(el: HTMLMediaElement, expectedId?: number): void {
  const active = activeCopyRequests.get(el);
  if (!active) return;
  if (expectedId !== undefined && active.id !== expectedId) return;
  activeCopyRequests.delete(el);
  elementsWithActiveCopy.delete(el);
  active.controller.abort();
  const release = active.releaseFullTurn;
  active.releaseFullTurn = null;
  release?.();
  if (active.forThisSource) dropStill(el, active.forThisSource);
  if (active.background) backgroundLightJobs.delete(el);
}

function sameBox(a: PreviewProxyBox | null, b: PreviewProxyBox | null): boolean {
  if (a === null || b === null) return a === b;
  return a.width === b.width && a.height === b.height;
}

function isStaleSwap(el: HTMLMediaElement, attr: string | null): boolean {
  return swappedElements.has(el) && !heldSwaps.has(el) && attr !== null && !isCopyAddress(attr);
}

function clearStaleSourceState(el: HTMLMediaElement): void {
  const attr = el.getAttribute("src");
  const boxed = boxedElements.get(el);
  if (boxed && (!el.isConnected || attr !== boxed.href)) boxedElements.delete(el);
  if (isStaleSwap(el, attr)) swappedElements.delete(el);
  const recorded = undecodableSource.get(el);
  if (recorded !== undefined && recorded !== unproxiedSrc(el)) undecodableSource.delete(el);
}

function copySourceOf(el: HTMLMediaElement): string | null {
  const attr = unproxiedSrc(el);
  if (attr !== null) return attr;
  const boxed = boxedElements.get(el);
  if (boxed && el.getAttribute("src") === boxed.href) return boxed.originalSrc;
  const current = currentSrcValue(el);
  return current || null;
}

function codecEntryOfSrc(src: string): MediaCodecMapEntry | null {
  const map = window.__HF_MEDIA_CODEC_MAP__;
  const key = codecMapKeyOf(src);
  return map && key !== null ? lookupCodecMapEntry(key, map) : null;
}

function needsCodecProxy(
  el: HTMLMediaElement,
  source: string,
  entry: MediaCodecMapEntry | null,
): boolean {
  if (undecodableSource.get(el) === source) return true;
  if (!entry?.browserHostile) return false;
  const canPlay = entry.representativeMime ? el.canPlayType(entry.representativeMime) : "";
  return canPlay !== "probably" && canPlay !== "maybe";
}

function targetBoxForScale(el: HTMLMediaElement, scale: number | null): PreviewProxyBox | null {
  const shown = scale === null ? null : shownBox(el, scale);
  return shown && previewQuality < 1 ? scalePreviewProxyBox(shown, previewQuality) : shown;
}

function resolveLightCopyNeed(
  source: string,
  entry: MediaCodecMapEntry | null,
  box: PreviewProxyBox | null,
  scale: number | null,
  options: { background?: boolean; trackCopy?: boolean },
): CopyNeed {
  if (capturePageIn(document)) return { kind: "none" };
  const facts = sourceFactsOfSrc(source);
  if (!facts) return { kind: "none" };
  if (scale !== null && !(box && wantsLighterCopy(facts, box, previewQuality))) {
    return { kind: "none" };
  }
  const isBg = options.background === true && options.trackCopy === false;
  const tracked = previewQuality < 1 && !isBg;
  return {
    kind: "light",
    source,
    variant: copyVariant(entry),
    box,
    facts,
    entry,
    tracked,
    canFailToRetry: tracked && hostCanRetryCopies,
  };
}

function resolveCopyNeed(
  el: HTMLMediaElement,
  options: { background?: boolean; trackCopy?: boolean; scale?: number | null } = {},
): CopyNeed {
  if (!el.isConnected || isRenderMode(el) || !isVideoElement(el)) return { kind: "none" };
  clearStaleSourceState(el);
  const source = copySourceOf(el);
  if (source === null) return { kind: "none" };
  const entry = codecEntryOfSrc(source);
  const scale = options.scale !== undefined ? options.scale : displayScale;
  const box = targetBoxForScale(el, scale);
  if (needsCodecProxy(el, source, entry)) {
    return {
      kind: "codec",
      source,
      variant: copyVariant(entry),
      box,
      facts: null,
      entry,
      tracked: true,
      canFailToRetry: hostCanRetryCopies,
    };
  }
  return resolveLightCopyNeed(source, entry, box, scale, options);
}

function busyDeadlineFor(el: HTMLMediaElement, light: boolean): number | null {
  if (backgroundLightJobs.has(el)) return BUSY_COPY_CUTOFF_MS;
  const trackedNow = !light || previewQuality < 1;
  return trackedNow && hostCanRetryCopies ? BUSY_COPY_CUTOFF_MS : null;
}

function enqueueBackgroundCooldown(el: HTMLMediaElement): void {
  backgroundBusyCooldownUntil.set(el, Date.now() + BACKGROUND_BUSY_COOLDOWN_MS);
  if (previewQuality < 1 && el.isConnected && !deferredLightQueue.includes(el)) {
    deferredLightQueue.push(el);
  }
  scheduleDeferredCooldownWake();
}

function scheduleDeferredCooldownWake(): void {
  if (deferredCooldownTimer !== null) {
    wallClearTimeout(deferredCooldownTimer);
    deferredCooldownTimer = null;
  }
  if (previewQuality >= 1) return;
  const now = Date.now();
  let earliest = Number.POSITIVE_INFINITY;
  for (const el of deferredLightQueue) {
    const until = backgroundBusyCooldownUntil.get(el);
    if (until !== undefined && until > now && until < earliest) earliest = until;
  }
  if (!Number.isFinite(earliest)) return;
  deferredCooldownTimer = wallSetTimeout(
    () => {
      deferredCooldownTimer = null;
      scheduleDeferredLightDrain();
    },
    Math.max(0, earliest - now),
  );
}

function dropCopyNeed(el: HTMLMediaElement): void {
  failedOnBusy.delete(el);
  backgroundBusyCooldownUntil.delete(el);
  retryNext.delete(el);
  const active = activeCopyRequests.get(el);
  cancelActiveCopyRequest(el);
  const boxed = boxedElements.get(el);
  if (boxed?.light) {
    restoreOriginal(el);
    scheduleDeferredLightDrain();
    return;
  }
  if (active && copiesMaking.get(el)) endCopyHold(el, active.originalAttr);
  if (active && proxyRequested.get(el) === active.originalAttr) proxyRequested.delete(el);
  pendingUpgrades.delete(el);
  dropCopy(el);
  kickFullLightQueue();
  scheduleDeferredLightDrain();
}

function reconcileCopy(el: HTMLMediaElement, options: LightCopyOptions = {}): boolean {
  const need = resolveCopyNeed(el, {
    background: options.background === true,
    trackCopy: options.trackCopy !== false,
  });
  if (need.kind === "none") {
    dropCopyNeed(el);
    return false;
  }
  if (boxedElements.has(el) && displayScale !== null) {
    return keepSized(el, displayScale, options);
  }
  if (need.kind === "codec") {
    return swapToProxy(el, need.entry, "reactive", undefined, options);
  }
  return swapToProxy(el, need.entry, "light", need.facts ?? undefined, options);
}

// Below 1, heavy files get lighter copies at the shown box times this level; at 1, files oversized for their box.
let previewQuality: PreviewQuality = 1;
let isPreviewPlaying: () => boolean = () => false;
let deferredLightQueue: HTMLMediaElement[] = [];
let deferredLightLevel: PreviewQuality = 1;
let deferredDraining = false;
let deferredDrainGen = 0;
const backgroundLightJobs = new WeakSet<HTMLMediaElement>();

type CopyTurnWaiter = {
  el: HTMLMediaElement;
  live: () => boolean;
  grant: (release: (() => void) | null) => void;
};
// Matches studio-server's default MAX_CONCURRENT_TRANSCODES (2); client does not read its env override.
const MAX_FULL_LIGHT_IN_FLIGHT = 2;
const activeFullLightCopies = new Set<CopyTurnWaiter>();
const fullLightWaiters: CopyTurnWaiter[] = [];
let fullLightKickScheduled = false;

function isClipOnScreen(el: HTMLMediaElement, now: number): boolean {
  if (isActiveAtPlayhead(el)) return true;
  const end = clipEndSeconds(el);
  return end !== undefined && now >= clipStartSeconds(el) && now < end;
}

function copyDueRank(el: HTMLMediaElement, now: number): [number, number] {
  const start = clipStartSeconds(el);
  const playingOwnFile = isPreviewPlaying() && el === playingItsFile;
  if (isClipOnScreen(el, now)) return [playingOwnFile ? 2 : 0, start];
  if (start >= now) return [playingOwnFile ? 2 : 1, start];
  return [2, start];
}

function takeNextDue<T>(items: T[], elementOf: (item: T) => HTMLMediaElement): T | undefined {
  const now = playheadSeconds();
  let bestIndex = -1;
  let bestRank: [number, number] | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const el = elementOf(items[i]!);
    if (!el.isConnected) continue;
    const rank = copyDueRank(el, now);
    if (
      bestRank === null ||
      rank[0] < bestRank[0] ||
      (rank[0] === bestRank[0] && rank[1] < bestRank[1])
    ) {
      bestIndex = i;
      bestRank = rank;
    }
  }
  if (bestIndex === -1) return items.shift();
  return items.splice(bestIndex, 1)[0];
}

function releaseStaleFullLightWaiters(): void {
  for (let i = fullLightWaiters.length - 1; i >= 0; i -= 1) {
    const waiter = fullLightWaiters[i]!;
    if (waiter.live()) continue;
    fullLightWaiters.splice(i, 1);
    waiter.grant(null);
  }
}

function grantFullLightTurn(waiter: CopyTurnWaiter): void {
  if (!waiter.live()) {
    waiter.grant(null);
    return;
  }
  activeFullLightCopies.add(waiter);
  waiter.grant(() => {
    if (!activeFullLightCopies.delete(waiter)) return;
    kickFullLightQueue();
  });
}

function kickFullLightQueue(): void {
  releaseStaleFullLightWaiters();
  while (activeFullLightCopies.size < MAX_FULL_LIGHT_IN_FLIGHT && fullLightWaiters.length > 0) {
    const next = takeNextDue(fullLightWaiters, (waiter) => waiter.el);
    if (!next) return;
    grantFullLightTurn(next);
  }
}

function scheduleFullLightKick(): void {
  if (fullLightKickScheduled) return;
  fullLightKickScheduled = true;
  queueMicrotask(() => {
    fullLightKickScheduled = false;
    kickFullLightQueue();
  });
}

function acquireFullLightTurn(
  el: HTMLMediaElement,
  live: () => boolean,
): Promise<(() => void) | null> {
  if (!live()) return Promise.resolve(null);
  releaseStaleFullLightWaiters();
  return new Promise<(() => void) | null>((resolve) => {
    fullLightWaiters.push({ el, live, grant: resolve });
    scheduleFullLightKick();
  });
}

/** Wires whether the preview plays (or waits on a clip to load) into proxy polling and copy swaps. */
export function setProxyPlayingReader(read: () => boolean): void {
  isPreviewPlaying = read;
}

type LightCopyOptions = {
  background?: boolean;
  trackCopy?: boolean;
  onSettled?: () => void;
};
// Elements whose next ask for a copy tells the server to forget its failure first.
const retryNext = new WeakSet<HTMLMediaElement>();

// How large the host shows this document, in its CSS pixels per ours (player fit x page zoom).
// A top-level page shows itself at 1; a framed one waits for its host to say.
let displayScale: number | null = window.parent === window ? 1 : null;
let displayScaleArrived: () => void = () => {};
const displayScaleKnown = new Promise<void>((arrived) => (displayScaleArrived = arrived));
// A host that never says (an older player) gets the source-size copy after this wait.
const DISPLAY_SCALE_WAIT_MS = 1000;

// Elements on a size-bounded copy: the source, the copy's URL and the box it was made for.
type BoxedCopy = {
  originalSrc: string;
  variant: string;
  href: string;
  box: PreviewProxyBox;
  light: boolean;
};
const boxedElements = new Map<HTMLMediaElement, BoxedCopy>();
// The larger copy each element waits for; a newer ask replaces it and the older wait stops.
const pendingUpgrades = new WeakMap<HTMLMediaElement, string>();

function shownScale(): Promise<number | null> {
  if (displayScale !== null) return Promise.resolve(displayScale);
  return Promise.race([
    displayScaleKnown.then(() => displayScale),
    new Promise<null>((give) => wallSetTimeout(() => give(null), DISPLAY_SCALE_WAIT_MS)),
  ]);
}

/** The video's box in device pixels, at least the stage so a later zoom or a clip still hidden fits. */
function shownBox(el: HTMLMediaElement, scale: number): PreviewProxyBox | null {
  // These show the file at its own size when it fits, so a smaller copy would show smaller.
  if (["none", "scale-down"].includes(getComputedStyle(el).objectFit)) return null;
  const rect = el.getBoundingClientRect();
  const stage = document.documentElement;
  const pixels = scale * (window.devicePixelRatio || 1);
  return quantizePreviewProxyBox(
    Math.max(rect.width, stage.clientWidth) * pixels,
    Math.max(rect.height, stage.clientHeight) * pixels,
  );
}

export function pausedFrameMaxWidth(el: HTMLVideoElement): number | undefined {
  if (displayScale === null) return undefined;
  return shownBox(el, displayScale)?.width;
}

/** The host reports how large it shows this document; copies too small for it are replaced. */
export function setProxyDisplayScale(scale: number): void {
  if (!(scale > 0) || !Number.isFinite(scale)) return;
  displayScale = scale;
  displayScaleArrived();
  for (const el of [...boxedElements.keys()]) keepSized(el, scale);
  for (const el of [...elementsWithActiveCopy]) {
    if (boxedElements.has(el)) continue;
    const active = activeCopyRequests.get(el);
    if (active?.kind === "light" && resolveCopyNeed(el, { scale }).kind === "none") {
      dropCopyNeed(el);
    }
  }
  for (const el of [...failedOnBusy]) {
    if (!boxedElements.has(el) && resolveCopyNeed(el, { scale }).kind === "none") {
      dropCopyNeed(el);
    }
  }
}

function codecEntryOf(el: HTMLMediaElement): MediaCodecMapEntry | null {
  const map = window.__HF_MEDIA_CODEC_MAP__;
  const key = deriveCodecMapKey(el);
  return map && key !== null ? lookupCodecMapEntry(key, map) : null;
}

// fallow-ignore-next-line complexity
function keepSized(el: HTMLMediaElement, scale: number, options: LightCopyOptions = {}): boolean {
  const copy = boxedElements.get(el);
  if (!copy) return false;
  if (!el.isConnected || el.getAttribute("src") !== copy.href) {
    boxedElements.delete(el);
    return false;
  }
  const shown = shownBox(el, scale);
  const lowered = previewQuality < 1;
  const needed = shown && lowered ? scalePreviewProxyBox(shown, previewQuality) : shown;
  if (lowered && !needed) return false;
  if (needed && copy.light && lightCopyNoLongerNeeded(el, needed)) {
    restoreOriginal(el);
    return false;
  }
  if (boxCovers(copy.box, needed, lowered)) {
    dropUnneededCopy(el);
    return false;
  }
  return requestBox(el, copy, lowered || !needed ? needed : growOnly(needed, copy.box), options);
}

function dropUnneededCopy(el: HTMLMediaElement): void {
  const hadPending = pendingUpgrades.delete(el);
  const hadFailed = failedOnBusy.delete(el) || failedCopyElements().includes(el);
  cancelActiveCopyRequest(el);
  if (hadPending || hadFailed) {
    noteCopy(el, "ready", null, boxedElements.get(el)?.light ?? true);
    scheduleDeferredLightDrain();
  }
}

function lightCopyNoLongerNeeded(el: HTMLMediaElement, needed: PreviewProxyBox): boolean {
  const facts = sourceFactsOf(el);
  return facts !== null && !wantsLighterCopy(facts, needed, previewQuality);
}

function boxCovers(current: PreviewProxyBox, needed: PreviewProxyBox | null, exact: boolean) {
  if (exact) return needed?.width === current.width && needed.height === current.height;
  return needed !== null && needed.width <= current.width && needed.height <= current.height;
}

function growOnly(needed: PreviewProxyBox, current: PreviewProxyBox): PreviewProxyBox {
  return {
    width: Math.max(needed.width, current.width),
    height: Math.max(needed.height, current.height),
  };
}

function applyBoxUpgradeOutcome(
  el: HTMLMediaElement,
  copy: BoxedCopy,
  box: PreviewProxyBox | null,
  href: string,
  served: boolean,
  outcome: CopyWaitOutcome,
  tracked: boolean,
  wasBackground: boolean,
): void {
  if (outcome === "busy") return settleBusyBoxUpgrade(el, copy, box, wasBackground);
  if (served) {
    failedOnBusy.delete(el);
    if (tracked) noteCopy(el, "ready", null, copy.light);
    loadProxy(el, href, copy.originalSrc, copy.variant, box, copy.light);
    return;
  }
  if (tracked) noteCopy(el, "failed", null, copy.light);
}

function settleBoxUpgrade(
  el: HTMLMediaElement,
  req: PendingCopyRequest,
  copy: BoxedCopy,
  box: PreviewProxyBox | null,
  href: string,
  served: boolean,
  outcome: CopyWaitOutcome,
): void {
  if (!isCurrentRequest(el, req.id)) return;
  clearCopyRequest(el, req.id);
  const wasBackground = backgroundLightJobs.delete(el);
  const matchesUpgrade = pendingUpgrades.get(el) === href;
  if (matchesUpgrade) pendingUpgrades.delete(el);
  if (!matchesUpgrade || !el.isConnected || el.getAttribute("src") !== copy.href) {
    dropCopy(el);
    return;
  }
  applyBoxUpgradeOutcome(
    el,
    copy,
    box,
    href,
    served,
    outcome,
    req.trackCopy || !wasBackground,
    wasBackground,
  );
}

function settleBusyBoxUpgrade(
  el: HTMLMediaElement,
  copy: BoxedCopy,
  box: PreviewProxyBox | null,
  wasBackground: boolean,
): void {
  const need = resolveCopyNeed(el, { background: wasBackground, trackCopy: !wasBackground });
  if (need.kind === "none") {
    dropCopyNeed(el);
    return;
  }
  if (wasBackground) {
    enqueueBackgroundCooldown(el);
    return;
  }
  if (!need.canFailToRetry || need.source !== copy.originalSrc || !sameBox(need.box, box)) {
    reconcileCopy(el);
    return;
  }
  failedOnBusy.add(el);
  noteCopy(el, "failed", null, copy.light);
  emitUnavailableDiagnostic(el, "proxy_queue_busy", copy.originalSrc);
}

function requestBox(
  el: HTMLMediaElement,
  copy: BoxedCopy,
  box: PreviewProxyBox | null,
  options: LightCopyOptions = {},
): boolean {
  const href = appendProxyParam(
    copy.originalSrc,
    copy.variant,
    box,
    copy.light,
    retryNext.delete(el),
  );
  if (pendingUpgrades.get(el) === href) return false;
  pendingUpgrades.set(el, href);
  const background = options.background === true;
  const trackCopy = options.trackCopy !== false;
  const req: PendingCopyRequest = {
    id: ++nextCopyRequestId,
    kind: copy.light ? "light" : "codec",
    source: copy.originalSrc,
    originalAttr: copy.href,
    variant: copy.variant,
    box,
    href,
    background: background && !trackCopy,
    trackCopy,
    controller: new AbortController(),
    releaseFullTurn: null,
  };
  registerCopyRequest(el, req);
  const track = () => trackCopy || !backgroundLightJobs.has(el);
  if (req.background) backgroundLightJobs.add(el);
  else backgroundLightJobs.delete(el);
  const wanted = () =>
    isCurrentRequest(el, req.id) &&
    pendingUpgrades.get(el) === href &&
    el.isConnected &&
    el.getAttribute("src") === copy.href;
  if (track()) noteCopy(el, "making", null, copy.light);
  const waitState: { outcome: CopyWaitOutcome } = { outcome: "failed" };
  void waitForServedProxy(
    href,
    wanted,
    (fraction) => wanted() && track() && noteCopy(el, "making", fraction, copy.light),
    () => isActiveAtPlayhead(el),
    background,
    undefined,
    isPreviewPlaying,
    {
      signal: req.controller.signal,
      busyDeadlineMs: () => busyDeadlineFor(el, copy.light),
      onBusyPolicyChange: subscribeBusyPolicy,
      onOutcome: (result) => {
        waitState.outcome = result;
      },
    },
  )
    .then((served) => settleBoxUpgrade(el, req, copy, box, href, served, waitState.outcome))
    .finally(() => {
      if (isCurrentRequest(el, req.id)) {
        clearCopyRequest(el, req.id);
        if (req.background) backgroundLightJobs.delete(el);
      }
      options.onSettled?.();
      scheduleDeferredLightDrain();
    });
  return true;
}

/** Puts a video that only got a lighter copy back on its original. */
function restoreOriginal(el: HTMLMediaElement): void {
  if (!swapWhenStill(el, () => restoreOriginalNow(el))) restoreOriginalNow(el);
}

const heldSwaps = new WeakMap<HTMLMediaElement, { run: () => void; src: string | null }>();
const HELD_SWAP_CHECK_MS = 250;

/** A swap mid-play reloads the video from its start, out of step and silent until it catches up: put off until the
 * film stops (true), it keeps the video's time, mute and volume. The newest swap per video wins. */
function swapWhenStill(el: HTMLMediaElement, swap: () => void): boolean {
  if (!isPreviewPlaying() || !el.isConnected || el.getAttribute("src") === null) return false;
  const waiting = heldSwaps.has(el);
  heldSwaps.set(el, { run: swap, src: el.getAttribute("src") });
  if (waiting) return true;
  const check = () => {
    if (isPreviewPlaying() && el.isConnected) return void wallSetTimeout(check, HELD_SWAP_CHECK_MS);
    const held = heldSwaps.get(el);
    heldSwaps.delete(el);
    if (!held || !el.isConnected || el.getAttribute("src") !== held.src) return;
    const { currentTime, muted, volume } = el;
    held.run();
    el.muted = muted;
    setRuntimeVolume(el, volume);
    if (currentTime > 0)
      el.addEventListener(
        "loadedmetadata",
        () => {
          if (el.currentTime < 0.05) el.currentTime = mediaElementTime(currentTime);
        },
        { once: true },
      );
  };
  wallSetTimeout(check, HELD_SWAP_CHECK_MS);
  return true;
}

function restoreOriginalNow(el: HTMLMediaElement): void {
  const original = swappedElements.get(el) ?? null;
  cancelActiveCopyRequest(el);
  failedOnBusy.delete(el);
  backgroundBusyCooldownUntil.delete(el);
  for (const state of [
    boxedElements,
    pendingUpgrades,
    proxyRequested,
    swappedElements,
    backgroundLightJobs,
  ]) {
    state.delete(el);
  }
  dropCopy(el);
  evictMediaSyncState(el);
  restartPlaybackHealth();
  if (original === null) {
    // No file loads, so no event would ever let a held still go.
    letGoOfStill.get(el)?.();
    el.removeAttribute("src");
  } else {
    holdShownFrame(el);
    el.setAttribute("src", original);
  }
  runtimeLoad(el);
}

// Wide enough to stand in for the picture for the moment a swap takes; small enough to encode in a few ms.
const HELD_STILL_WIDTH = 640;
const HAVE_CURRENT_DATA = 2;
// The new file can draw (and is not seeking), or it failed and holding would freeze the picture.
const RELEASE_EVENTS = ["loadeddata", "seeked", "error"] as const;
const letGoOfStill = new WeakMap<HTMLMediaElement, () => void>();

/** A swapped source empties the video until the new file decodes, which shows black. Until then it shows a still
 * of the frame it had, as its poster. */
function holdShownFrame(el: HTMLMediaElement): void {
  if (!isVideoElement(el) || heldPosters.has(el)) return;
  const still = stillOf(el);
  if (!still) return;
  heldPosters.set(el, { poster: pagePoster(el), since: performance.now() });
  el.setAttribute("poster", still);
  const letGo = () => {
    for (const type of RELEASE_EVENTS) el.removeEventListener(type, release);
    letGoOfStill.delete(el);
    const authored = heldPosters.get(el)?.poster ?? null;
    heldPosters.delete(el);
    if (authored === null) el.removeAttribute("poster");
    else el.setAttribute("poster", authored);
  };
  const release = (event: Event) => {
    if (event.type === "error" || (el.readyState >= HAVE_CURRENT_DATA && !el.seeking)) letGo();
  };
  for (const type of RELEASE_EVENTS) el.addEventListener(type, release);
  letGoOfStill.set(el, letGo);
}

/** The frame the video shows, as a JPEG data URL; null with no frame yet or one the page may not read. */
function stillOf(el: HTMLVideoElement): string | null {
  if (el.readyState < HAVE_CURRENT_DATA || !el.videoWidth || !el.videoHeight) return null;
  const scale = Math.min(1, HELD_STILL_WIDTH / el.videoWidth);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(el.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(el.videoHeight * scale));
  try {
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(el, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.85);
  } catch {
    // A cross-origin frame taints the canvas: the swap goes ahead with nothing held.
    return null;
  }
}

function loadProxy(
  el: HTMLMediaElement,
  href: string,
  originalSrc: string,
  variant: string,
  box: PreviewProxyBox | null,
  light = false,
): void {
  // A codec copy the clip cannot play without swaps at once; only a clip already on a playable file waits.
  const playable = light || isCopyAddress(el.getAttribute("src"));
  if (playable && swapWhenStill(el, () => loadProxyNow(el, href, originalSrc, variant, box, light)))
    return;
  loadProxyNow(el, href, originalSrc, variant, box, light);
}

function loadProxyNow(
  el: HTMLMediaElement,
  href: string,
  originalSrc: string,
  variant: string,
  box: PreviewProxyBox | null,
  light: boolean,
): void {
  if (box) boxedElements.set(el, { originalSrc, variant, href, box, light });
  else boxedElements.delete(el);
  // Sync state measured on the previous file would read the new file's buffering as drift.
  evictMediaSyncState(el);
  restartPlaybackHealth();
  holdShownFrame(el);
  keepFileSize(el, href, originalSrc);
  el.src = href;
  runtimeLoad(el);
}

// Each size this page pinned, keyed by mark and copy address, so a video given any other file is sized as before.
// ponytail: rules are never removed; at most one per copy and size this page asked for.
let copySizes: HTMLStyleElement | null = null;
const sizeRules = new Set<string>();
const pinnedSizes = new WeakMap<HTMLMediaElement, { href: string; mark: string }>();
// Read before a hold or a still lays the box out instead of the file.
const sizedBeforeCopy = new WeakMap<HTMLMediaElement, boolean>();
const isCopyAddress = (src: string | null) => /[?&]hf-proxy=/.test(src ?? "");

/** While a smaller copy plays, a video the film leaves unsized keeps the size its file gave it. */
function keepFileSize(el: HTMLMediaElement, href: string, originalSrc: string): void {
  const decided = sizedBeforeCopy.get(el);
  sizedBeforeCopy.delete(el);
  const size =
    isVideoElement(el) && (decided ?? sizedByItsFile(el)) ? fileSizeOf(el, originalSrc) : null;
  if (!size) {
    pinnedSizes.delete(el);
    el.removeAttribute(PREVIEW_FILE_SIZE_ATTR);
    return;
  }
  const mark = `${size.width}x${size.height}`;
  pinnedSizes.set(el, { href, mark });
  el.setAttribute(PREVIEW_FILE_SIZE_ATTR, mark);
  const rule =
    `:where(video[${PREVIEW_FILE_SIZE_ATTR}="${mark}"][src="${escapeCssString(href)}"]) ` +
    `{ width: ${size.width}px; height: ${size.height}px; flex-shrink: 0; }`;
  if (sizeRules.has(rule)) return;
  sizeRules.add(rule);
  copySizes ??= document.createElement("style");
  copySizes.textContent += `${rule}\n`;
  if (!copySizes.isConnected) document.head.appendChild(copySizes);
}

/** The film leaves the video's size to its file: its content box is the file's own size (300x150 with none). */
function sizedByItsFile(el: HTMLVideoElement): boolean {
  if (pinnedSizes.get(el)?.href === el.getAttribute("src")) return true;
  if (el.getClientRects().length === 0) return false;
  const style = getComputedStyle(el);
  const px = (value: string) => parseFloat(value) || 0;
  const width = el.clientWidth - px(style.paddingLeft) - px(style.paddingRight);
  const height = el.clientHeight - px(style.paddingTop) - px(style.paddingBottom);
  const [own, ownHeight] = el.videoWidth ? [el.videoWidth, el.videoHeight] : [300, 150];
  return Math.abs(width - own) < 1 && Math.abs(height - ownHeight) < 1;
}

/** The video's box at its file's size: the original's decoded size when it has one, else its facts. */
function fileSizeOf(
  el: HTMLVideoElement,
  originalSrc: string,
): { width: number; height: number } | null {
  const pinned = pinnedSizes.get(el);
  if (pinned?.href === el.getAttribute("src")) {
    const [width = 0, height = 0] = pinned.mark.split("x").map(Number);
    return { width, height };
  }
  if (!isCopyAddress(el.getAttribute("src")) && el.videoWidth > 0) {
    return withBoxEdges(el, { width: el.videoWidth, height: el.videoHeight });
  }
  const facts = sourceFactsOfSrc(originalSrc);
  return facts && withBoxEdges(el, naturalVideoSize(facts));
}

/** A border-box video's size with its padding and border added, so its content box stays `size`. */
function withBoxEdges(el: HTMLVideoElement, size: { width: number; height: number }) {
  const style = getComputedStyle(el);
  if (style.boxSizing !== "border-box") return size;
  const px = (...values: string[]) =>
    values.reduce((sum, value) => sum + (parseFloat(value) || 0), 0);
  return {
    width:
      size.width +
      px(style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth),
    height:
      size.height +
      px(style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth),
  };
}

/**
 * Render mode never proxies: the codec map arrives by injection (not a
 * fetch, so determinism holds) but render always decodes the original via
 * FFmpeg frame extraction, never a browser-side element. Mirrors the two
 * render-mode signals already used elsewhere in the runtime — the global
 * export-seek config (init.ts) and the per-element `__render_frame_<id>__`
 * sibling image the producer's frame-injection pipeline creates during
 * render (the same check `syncRuntimeMedia`'s `skipForInjectedVideo` makes
 * in media.ts).
 */
export function isRenderMode(el: HTMLMediaElement): boolean {
  if ((window as { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown }).__HF_EXPORT_RENDER_SEEK_CONFIG)
    return true;
  return isVideoElement(el) && !!findInjectedRenderFrame(el);
}

// The copy job (its source check) each clip's still is for, and the poster it put up (a URL or a data URL).
const stillOwners = new WeakMap<HTMLMediaElement, () => boolean>();
const stillPosters = new WeakMap<HTMLMediaElement, string>();

// The still each clip's copy job would put up, asked for on the tick the clip comes on screen, not at its next poll.
const stillsWhenDue = new WeakMap<HTMLMediaElement, () => void>();

export function showStillWhenDue(el: HTMLMediaElement, onScreen: boolean): void {
  if (onScreen) stillsWhenDue.get(el)?.();
}

/** While a file the browser cannot play is being copied, its own frame at the playhead stands in as the poster. */
function showStill(
  el: HTMLMediaElement,
  originalSrc: string,
  variant: string,
  box: PreviewProxyBox | null,
  light: boolean,
  forThisSource: () => boolean,
  copySrc: string,
): void {
  const at = sourceTimeAtPlayhead(el);
  const owned = stillOwners.get(el) === forThisSource;
  if (!forThisSource() || at === undefined || owned || el.hasAttribute("poster")) return;
  const url = new URL(appendProxyParam(originalSrc, variant, box, light), document.baseURI);
  url.searchParams.set(PREVIEW_PROXY_STILL_PARAM, at.toFixed(1));
  stillOwners.set(el, forThisSource);
  if (window.origin !== "null") return putUpStill(el, url.href);
  // A sealed frame's poster load can wait behind its other loads; its fetch goes out at once.
  void fetch(url.href)
    .then((res) => (res.ok ? dataUrlOf(res) : null))
    .then((still) => {
      if (
        still &&
        stillOwners.get(el) === forThisSource &&
        (forThisSource() || el.getAttribute("src") === copySrc) &&
        !el.hasAttribute("poster")
      )
        putUpStill(el, still);
    })
    .catch((err) => swallow("runtime.mediaProxy.still", err));
}

// A data URL, like the held frame's own still: nothing to release on any way the clip goes. Encoded natively.
async function dataUrlOf(res: Response): Promise<string> {
  const type = res.headers.get("content-type") ?? "image/jpeg";
  const blob = new Blob([await res.arrayBuffer()], { type });
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function putUpStill(el: HTMLMediaElement, poster: string): void {
  stillPosters.set(el, poster);
  el.setAttribute("poster", poster);
}

/** The poster as the page set it: none while the runtime's own still is up. */
function pagePoster(el: HTMLMediaElement): string | null {
  const poster = el.getAttribute("poster");
  return poster !== null && poster === stillPosters.get(el) ? null : poster;
}

function dropStill(el: HTMLMediaElement, owner: () => boolean): void {
  if (stillOwners.get(el) !== owner) return;
  stillOwners.delete(el);
  const poster = stillPosters.get(el);
  stillPosters.delete(el);
  if (poster === undefined) return;
  if (el.getAttribute("poster") === poster) el.removeAttribute("poster");
}

function appendProxyParam(
  src: string,
  variant: string,
  box: PreviewProxyBox | null,
  light = false,
  retry = false,
): string {
  return previewCopyAddress(src, document.baseURI, { variant, box, light, retry });
}

type UnavailableReason =
  | "cross_origin"
  | "proxy_playback_failed"
  | "proxy_queue_busy"
  | "browser_safe_codec"
  | "invalid_source_url";

const UNAVAILABLE_NOTES: Record<UnavailableReason, string> = {
  cross_origin:
    "video reports zero decodable width but its source is cross-origin; no local proxy can be served for it",
  proxy_playback_failed: "the authoring proxy itself failed to decode; render output is unaffected",
  proxy_queue_busy:
    "the preview converter queue stayed busy past the wait window; retry once the queue clears",
  browser_safe_codec:
    "the file errored but its codec is browser-decodable; a proxy cannot help (the file itself is likely corrupt)",
  invalid_source_url: "the media source URL is malformed and cannot be proxied",
};

function emitUnavailableDiagnostic(
  el: HTMLMediaElement,
  reason: UnavailableReason,
  asset: string,
): void {
  let seen = unavailableDiagnosed.get(el);
  if (seen?.has(reason)) return;
  if (!seen) {
    seen = new Set();
    unavailableDiagnosed.set(el, seen);
  }
  seen.add(reason);
  const note = UNAVAILABLE_NOTES[reason];
  const details: Record<string, RuntimeJson> = {
    asset,
    codecName: null,
    reason,
    note,
  };
  postRuntimeMessage({
    source: "hf-preview",
    type: "diagnostic",
    code: DIAGNOSTIC_UNAVAILABLE_CODE,
    details,
  });
  // Mirrors swapToProxy's fallback line: the stable diagnostic code is in the
  // text so checkBrowser.ts's console scraper can match a token, not prose.
  console.info(`[hyperframes] ${DIAGNOSTIC_UNAVAILABLE_CODE}: "${asset}" (${reason}): ${note}`);
}

export const heldReason = (el: HTMLMediaElement): HeldReason =>
  heldForCopy.has(el) ? "copy" : null;

/** Holds `el` with no src while its copy is made; false with no src to hold. Rules: README.md "Hold rules". */
function holdForCopy(el: HTMLMediaElement, holdsCaptures = true): boolean {
  const authored = unproxiedSrc(el);
  if (authored === null) return false;
  const attr = el.getAttribute("src");
  const inPoint = inPointOf(el);
  const record =
    inPoint && inPoint.written === attr
      ? inPoint
      : attr === null
        ? undefined
        : { authored, written: attr, holdsWhenIdle: false };
  heldForCopy.set(el, record);
  recordOpenedAtInPoint(el, authored, null, record?.holdsWhenIdle ?? false);
  stopMediaDownload(el);
  if (!holdsCaptures) return true;
  holdFrameCaptures(
    new Promise((landed) => {
      el.addEventListener("loadeddata", landed, { once: true });
      el.addEventListener("error", landed, { once: true });
    }),
  );
  return true;
}

// A file deeper than 8 bits plays only where the browser names its codec at that depth; elsewhere it stays held.
const DEEP_CODEC_MIME: Record<string, string> = {
  h264: 'video/mp4; codecs="avc1.6E0028"',
  hevc: 'video/mp4; codecs="hvc1.2.4.L120.B0"',
  vp9: 'video/webm; codecs="vp09.02.10.10"',
  av1: 'video/mp4; codecs="av01.0.08M.10"',
};

function decodesItsFile(el: HTMLMediaElement, file: string): boolean {
  const facts = sourceFactsOfSrc(file);
  if (!facts || facts.bitDepth <= 8) return true;
  const mime = facts.codec === undefined ? undefined : DEEP_CODEC_MIME[facts.codec];
  return mime !== undefined && el.canPlayType(mime) !== "";
}

let playingItsFile: HTMLMediaElement | null = null;

// The copy each clip's job is making, by whether the clip still has that source; a failed or finished job is gone.
const copiesMaking = new WeakMap<HTMLMediaElement, () => boolean>();

const copyStillComing = (el: HTMLMediaElement) =>
  el.isConnected && !swappedElements.has(el) && copiesMaking.get(el)?.() === true;

export function playsItsFileUntilCopy(el: HTMLMediaElement): boolean {
  return el === playingItsFile && copyStillComing(el);
}

function heldSrcToPlay(el: HTMLMediaElement): string | null {
  if (playingItsFile || !heldForCopy.has(el) || el.getAttribute("src") !== null) return null;
  if (captureStills.has(el)) return null;
  const before = heldForCopy.get(el);
  return before ? before.written : authoredSrcOf(el);
}

function giveFileTurn(el: HTMLMediaElement): void {
  const src = heldSrcToPlay(el);
  if (src === null || !decodesItsFile(el, src)) return;
  const before = heldForCopy.get(el);
  playingItsFile = el;
  heldForCopy.delete(el);
  recordOpenedAtInPoint(el, before?.authored ?? src, src, before?.holdsWhenIdle);
  el.setAttribute("src", src);
}

/** Each media tick re-decides a clip whose copy is still being made: the one on screen plays its own file, and every
 * other, one that played its file and left the screen included, is held, so at most one oversized file decodes. */
export function decideFileTurn(el: HTMLMediaElement, onScreen: boolean): void {
  if (onScreen && previewQuality < 1) promoteOnScreenCopy(el);
  if (el === playingItsFile && !(onScreen && copyStillComing(el))) {
    playingItsFile = null;
    if (copyStillComing(el)) holdForCopy(el);
  }
  if (playingItsFile && !playingItsFile.isConnected) playingItsFile = null;
  if (!onScreen) return;
  giveFileTurn(el);
}

/** Without a copy (`giveBack` set), a clip held until due stays held; any other gets its src back as the runtime's. */
function endCopyHold(el: HTMLMediaElement, giveBack: string | null): void {
  if (!heldForCopy.has(el)) return;
  const before = heldForCopy.get(el);
  heldForCopy.delete(el);
  if (giveBack === null || el.getAttribute("src") !== null) return;
  const src = before ? before.written : giveBack;
  recordOpenedAtInPoint(el, before?.authored ?? giveBack, src, before?.holdsWhenIdle);
  if (src !== null) el.setAttribute("src", src);
}

function holdFrameCaptures(until: Promise<unknown>): void {
  registerSeekCompletion(
    Promise.race([until, new Promise((cap) => wallSetTimeout(cap, HOLD_CAP_MS))]),
    "video-frame",
  );
}

type CopyJob = {
  req: PendingCopyRequest;
  originalSrc: string;
  originalAttr: string | null;
  variant: string;
  lightFacts?: PreviewSourceFacts;
  level: PreviewQuality;
  background: boolean;
  trackCopy: boolean;
  onSettled?: () => void;
  live: () => boolean;
  forThisSource: () => boolean;
  heldForAnother: () => boolean;
};

function settleBusyMakeCopy(
  el: HTMLMediaElement,
  req: PendingCopyRequest,
  wasBackground: boolean,
  originalSrc: string,
  finishCopy: () => void,
): void {
  const need = resolveCopyNeed(el, { background: wasBackground, trackCopy: !wasBackground });
  if (need.kind === "none") {
    failedOnBusy.delete(el);
    dropCopy(el);
    finishCopy();
    return;
  }
  if (wasBackground) {
    enqueueBackgroundCooldown(el);
    finishCopy();
    return;
  }
  if (
    !need.canFailToRetry ||
    need.source !== req.source ||
    need.kind !== req.kind ||
    !sameBox(need.box, req.box)
  ) {
    finishCopy();
    reconcileCopy(el);
    return;
  }
  failedOnBusy.add(el);
  noteCopy(el, "failed", null, req.kind === "light");
  emitUnavailableDiagnostic(el, "proxy_queue_busy", originalSrc);
  finishCopy();
}

// fallow-ignore-next-line complexity
async function makeCopy(el: HTMLMediaElement, job: CopyJob, scale: number | null) {
  const {
    req,
    originalSrc,
    originalAttr,
    variant,
    lightFacts,
    level,
    background,
    trackCopy,
    onSettled,
    live,
    forThisSource,
    heldForAnother,
  } = job;
  let settled = false;
  const finishCopy = () => {
    if (settled) return;
    settled = true;
    onSettled?.();
    scheduleDeferredLightDrain();
  };
  if (!isCurrentRequest(el, req.id)) {
    finishCopy();
    return;
  }
  // Asked once the shown size is known, so the copy is made at that size and only once.
  const shown = scale === null ? null : shownBox(el, scale);
  const box = shown && level < 1 ? scalePreviewProxyBox(shown, level) : shown;
  if (lightFacts && !(box && wantsLighterCopy(lightFacts, box, level))) {
    clearCopyRequest(el, req.id);
    if (proxyRequested.get(el) === originalAttr) proxyRequested.delete(el);
    finishCopy();
    return;
  }
  if (isVideoElement(el)) sizedBeforeCopy.set(el, sizedByItsFile(el));
  const held =
    lightFacts &&
    box &&
    isOversizedForPreview(lightFacts, box) &&
    el !== playingItsFile &&
    // Emptied mid-play, a clip that carries sound (no authored mute) is silent until its copy is served.
    (!isPreviewPlaying() || el.defaultMuted) &&
    holdForCopy(el);
  const proxiedSrc = appendProxyParam(
    originalSrc,
    variant,
    box,
    lightFacts !== undefined,
    retryNext.delete(el),
  );
  req.box = box;
  req.href = proxiedSrc;
  const light = lightFacts !== undefined;
  if (req.background) backgroundLightJobs.add(el);
  else backgroundLightJobs.delete(el);
  const track = () => trackCopy || !backgroundLightJobs.has(el);
  if (track()) noteCopy(el, "making", null, light);
  const still =
    light && !heldForCopy.has(el)
      ? undefined
      : () =>
          isCurrentRequest(el, req.id) &&
          showStill(el, originalSrc, variant, box, light, forThisSource, proxiedSrc);
  if (still) stillsWhenDue.set(el, still);
  const releaseFullTurn = light && level >= 1 ? await acquireFullLightTurn(el, live) : null;
  if (!isCurrentRequest(el, req.id)) {
    releaseFullTurn?.();
    finishCopy();
    return;
  }
  req.releaseFullTurn = releaseFullTurn;
  let served = false;
  const waitState: { outcome: CopyWaitOutcome } = { outcome: "failed" };
  try {
    if (!light || level < 1 || releaseFullTurn !== null) {
      served = await waitForServedProxy(
        proxiedSrc,
        live,
        (fraction) =>
          isCurrentRequest(el, req.id) && track() && noteCopy(el, "making", fraction, light),
        () => isActiveAtPlayhead(el),
        background,
        still,
        isPreviewPlaying,
        {
          signal: req.controller.signal,
          busyDeadlineMs: () => busyDeadlineFor(el, light),
          onBusyPolicyChange: subscribeBusyPolicy,
          onOutcome: (result) => {
            waitState.outcome = result;
          },
        },
      );
    }
  } finally {
    const release = req.releaseFullTurn;
    req.releaseFullTurn = null;
    release?.();
  }
  if (!isCurrentRequest(el, req.id)) {
    finishCopy();
    return;
  }
  clearCopyRequest(el, req.id);
  const wasBackground = backgroundLightJobs.delete(el);
  if (stillsWhenDue.get(el) === still) stillsWhenDue.delete(el);
  const wanted = forThisSource() && (!lightFacts || previewQuality === level);
  if (!served || !wanted) sizedBeforeCopy.delete(el);
  if (copiesMaking.get(el) === forThisSource && !heldForAnother())
    endCopyHold(el, served && wanted ? null : originalAttr);
  if (!wanted) {
    dropCopy(el);
    dropStill(el, forThisSource);
    if (proxyRequested.get(el) === originalAttr) proxyRequested.delete(el);
    if (
      lightFacts &&
      el.isConnected &&
      el.getAttribute("src") === originalAttr &&
      !deferredLightQueue.includes(el)
    ) {
      applyPreviewQuality(el);
    }
    finishCopy();
    return;
  }
  if (waitState.outcome === "busy") {
    dropStill(el, forThisSource);
    if (proxyRequested.get(el) === originalAttr) proxyRequested.delete(el);
    settleBusyMakeCopy(el, req, wasBackground, originalSrc, finishCopy);
    return;
  }
  if (!served) {
    dropStill(el, forThisSource);
    if (trackCopy || !wasBackground) noteCopy(el, "failed", null, light);
    emitUnavailableDiagnostic(el, "proxy_playback_failed", originalSrc);
    finishCopy();
    return;
  }
  failedOnBusy.delete(el);
  if (trackCopy || !wasBackground) noteCopy(el, "ready", null, light);
  swappedElements.set(el, held ? originalAttr : unproxiedSrc(el));
  loadProxy(el, proxiedSrc, originalSrc, variant, box, lightFacts !== undefined);
  // The shown size may have grown while this copy was being made.
  if (displayScale !== null) keepSized(el, displayScale);
  // Transcoding is done once the copy is served; off-screen clips do not wait for loadeddata to drain.
  finishCopy();
  return copyLoadEnds(el, proxiedSrc).then(() => dropStill(el, forThisSource));
}

const ENDS_A_LOAD = ["loadeddata", "error", "abort", "emptied"] as const;
const leaving = new Map<HTMLMediaElement, () => void>();
let leavingObserver: MutationObserver | null = null;

/** Settles once the copy draws or fails, the clip loads something else, or it leaves the page. */
function copyLoadEnds(el: HTMLMediaElement, href: string): Promise<void> {
  return new Promise((ended) => {
    const end = (event?: Event) => {
      const restarted = event?.type === "abort" || event?.type === "emptied";
      if (restarted && el.getAttribute("src") === href) return;
      for (const type of ENDS_A_LOAD) el.removeEventListener(type, end);
      if (leaving.get(el) === end) leaving.delete(el);
      if (leaving.size === 0) {
        leavingObserver?.disconnect();
        leavingObserver = null;
      }
      ended();
    };
    for (const type of ENDS_A_LOAD) el.addEventListener(type, end);
    leaving.set(el, end);
    if (leavingObserver || typeof MutationObserver === "undefined") return;
    leavingObserver = new MutationObserver(() => {
      for (const [clip, left] of leaving) if (!clip.isConnected) left();
    });
    leavingObserver.observe(document, { childList: true, subtree: true });
  });
}

/**
 * Swap `el` to its alpha-aware proxy URL, evict stale per-source sync state, and
 * emit the one-time diagnostic + console line. Safe to call from any of the
 * three triggers (proactive/reactive/tertiary); a no-op if already swapped.
 */
function copyVariant(entry: MediaCodecMapEntry | null): string {
  if (!entry) return "auto";
  return entry.hasAlpha ? "vp8" : "h264";
}

export function swapToProxy(
  el: HTMLMediaElement,
  entry: MediaCodecMapEntry | null = null,
  trigger: ProxyTrigger = "reactive",
  lightFacts?: PreviewSourceFacts,
  options: LightCopyOptions = {},
): boolean {
  if (swappedElements.has(el)) return false;
  giveBackWhenDue(el);
  if (proxyRequested.has(el) && proxyRequested.get(el) === el.getAttribute("src")) return false;
  const originalSrc = currentSrcValue(el) || (copySourceOf(el) ?? "");
  const variant = copyVariant(entry);
  try {
    new URL(originalSrc, document.baseURI);
  } catch (err) {
    swallow("runtime.mediaProxy.swap", err);
    emitUnavailableDiagnostic(el, "invalid_source_url", originalSrc);
    return false;
  }
  const originalAttr = el.getAttribute("src") ?? heldForCopy.get(el)?.written ?? null;
  proxyRequested.set(el, originalAttr);
  const level = previewQuality;
  // A lighter copy waits for no level but its own; a copy the file cannot play without finishes at any level.
  const source = unproxiedSrc(el) ?? originalSrc;
  const req: PendingCopyRequest = {
    id: ++nextCopyRequestId,
    kind: lightFacts ? "light" : "codec",
    source,
    originalAttr,
    variant,
    box: null,
    href: "",
    background: options.background === true && options.trackCopy === false,
    trackCopy: options.trackCopy !== false,
    controller: new AbortController(),
    releaseFullTurn: null,
  };
  registerCopyRequest(el, req);
  const forThisSource = () => {
    if (!el.isConnected) return false;
    if (el.getAttribute("src") !== null) return el.getAttribute("src") === originalAttr;
    return heldForCopy.has(el) ? unproxiedSrc(el) === source : originalAttr === null;
  };
  req.forThisSource = forThisSource;
  const live = () =>
    isCurrentRequest(el, req.id) && forThisSource() && (!lightFacts || previewQuality === level);
  let settled = false;
  const onSettled = () => {
    if (settled) return;
    settled = true;
    options.onSettled?.();
  };
  const job: CopyJob = {
    req,
    originalSrc,
    originalAttr,
    variant,
    lightFacts,
    level,
    background: options.background === true,
    trackCopy: options.trackCopy !== false,
    onSettled,
    live,
    forThisSource,
    heldForAnother: () =>
      heldForCopy.has(el) && el.getAttribute("src") === null && unproxiedSrc(el) !== source,
  };
  copiesMaking.set(el, forThisSource);
  const swap = shownScale()
    .then((scale) => makeCopy(el, job, scale))
    .finally(() => {
      if (copiesMaking.get(el) === forThisSource) copiesMaking.delete(el);
      if (isCurrentRequest(el, req.id)) {
        clearCopyRequest(el, req.id);
        if (req.background) backgroundLightJobs.delete(el);
      }
      onSettled();
      scheduleDeferredLightDrain();
    });
  if (lightFacts) return true;
  // A frame capture holds for the copy as it held for a loading video before, up to the same cap.
  holdFrameCaptures(swap);
  const codecName = entry?.codecName ?? null;
  const details: Record<string, RuntimeJson> = {
    asset: originalSrc,
    codecName,
    trigger,
    note: "render output is unaffected; only this preview element was swapped to an authoring proxy",
  };
  postRuntimeMessage({
    source: "hf-preview",
    type: "diagnostic",
    code: DIAGNOSTIC_FALLBACK_CODE,
    details,
  });
  // The diagnostic code doubles as the stable token check's console scraper
  // matches on (packages/cli/src/utils/checkBrowser.ts); keep it in the text.
  console.info(
    `[hyperframes] ${DIAGNOSTIC_FALLBACK_CODE}: "${originalSrc}" uses a codec (${codecName ?? "unknown"}) this browser can't decode; ` +
      "auto-swapped to an authoring proxy for this preview only. Render output is unaffected.",
  );
  return true;
}

/**
 * Proactive trigger: consult the codec map before an element's first
 * `load()` and swap ahead of time when the browser is known-unlikely to
 * decode it, avoiding an error flash. An `<audio>` is never swapped for its codec (an HEVC container's AAC track
 * demuxes fine); on a video file it plays the sound-only copy.
 */
export function maybeProxyProactively(el: HTMLMediaElement): void {
  if (isRenderMode(el)) return;
  if (!isVideoElement(el)) return playSoundOnly(el);
  clearStaleSourceState(el);
  const active = activeCopyRequests.get(el);
  if (active && active.source !== unproxiedSrc(el)) dropCopyNeed(el);
  if (swappedElements.has(el)) return;
  const entry = codecEntryOf(el);
  const canPlay = entry?.representativeMime ? el.canPlayType(entry.representativeMime) : "";
  const playable = canPlay === "probably" || canPlay === "maybe";
  if (entry?.browserHostile && !playable) swapToProxy(el, entry, "proactive");
  else lightenIfHeavy(el, entry);
}

/** An `<audio>` on a video file with sound plays its sound-only copy once served, so the picture's bytes never load. */
function playSoundOnly(el: HTMLMediaElement): void {
  if (swappedElements.has(el) || proxyRequested.has(el) || !sourceFactsOf(el)?.hasAudio) return;
  giveBackWhenDue(el);
  const source = unproxiedSrc(el);
  const originalSrc = currentSrcValue(el);
  const href = appendProxyParam(originalSrc, "audio", null);
  proxyRequested.set(el, el.getAttribute("src"));
  const live = () => el.isConnected && unproxiedSrc(el) === source;
  void waitForServedProxy(href, live).then((served) => {
    if (!served || !live()) return void proxyRequested.delete(el);
    swappedElements.set(el, source);
    loadProxy(el, href, originalSrc, "audio", null, true);
  });
}

function lightenIfHeavy(
  el: HTMLMediaElement,
  entry: MediaCodecMapEntry | null,
  options: LightCopyOptions = {},
): boolean {
  if (swappedElements.has(el) || proxyRequested.has(el)) return false;
  if (capturePageIn(document)) {
    holdForCaptureStill(el);
    return false;
  }
  const src = copySourceOf(el);
  const facts = src ? sourceFactsOfSrc(src) : null;
  return facts ? swapToProxy(el, entry, "light", facts, options) : false;
}

// Each held clip's own poster, given back with its file; and the one still ask whose answer counts.
const captureStills = new WeakMap<HTMLMediaElement, string | null>();
const stillAsks = new WeakMap<HTMLMediaElement, HTMLImageElement>();

/** At least twice the pixels it is drawn at (#7723's rule), and opaque: a JPEG still has no alpha. */
function stillStandsIn(el: HTMLMediaElement): boolean {
  const facts = isVideoElement(el) ? sourceFactsOf(el) : null;
  if (!facts || facts.hasAlpha || codecEntryOf(el)?.hasAlpha) return false;
  const box = shownBox(el, 1);
  return box !== null && isOversizedForPreview(facts, box);
}

/** On a one-shot capture, such a file is never decoded. */
function holdForCaptureStill(el: HTMLMediaElement): void {
  const poster = el.getAttribute("poster");
  if (captureStillsIn(document) && stillStandsIn(el) && holdForCopy(el, false))
    captureStills.set(el, poster);
}

/** Each media pass: such a clip on screen shows the server's frame at the playhead; a capture waits for it. */
export function standInCaptureStill(el: HTMLMediaElement, onScreen: boolean): void {
  const file = onScreen && captureStills.has(el) ? unproxiedSrc(el) : null;
  const at = file === null ? undefined : sourceTimeAtPlayhead(el);
  if (file === null || at === undefined) return;
  const url = new URL(
    appendProxyParam(file, copyVariant(codecEntryOf(el)), shownBox(el, 1), true),
    document.baseURI,
  );
  url.searchParams.set(PREVIEW_PROXY_STILL_PARAM, at.toFixed(3));
  if (el.getAttribute("poster") === url.href) return;
  el.setAttribute("poster", url.href);
  el.removeAttribute(CAPTURE_STILL_ATTR);
  const drawn = new Image();
  stillAsks.set(el, drawn);
  // The page may set its own poster meanwhile: an answer acts only on the poster its own ask put there.
  const ours = () => stillAsks.get(el) === drawn && el.getAttribute("poster") === url.href;
  holdFrameCaptures(
    new Promise<void>((landed) => {
      drawn.onload = () => {
        if (ours()) el.setAttribute(CAPTURE_STILL_ATTR, "");
        landed();
      };
      drawn.onerror = () => {
        if (ours()) decodeItsFile(el, file);
        landed();
      };
    }),
  );
  drawn.src = url.href;
}

/** A frame the server could not cut: the clip decodes its own file, as on any capture page, and the capture waits. */
function decodeItsFile(el: HTMLMediaElement, file: string): void {
  const poster = captureStills.get(el);
  captureStills.delete(el);
  el.removeAttribute(CAPTURE_STILL_ATTR);
  if (poster) el.setAttribute("poster", poster);
  else el.removeAttribute("poster");
  holdFrameCaptures(
    new Promise((landed) => {
      el.addEventListener("loadeddata", landed, { once: true });
      el.addEventListener("error", landed, { once: true });
    }),
  );
  endCopyHold(el, file);
}

function applyPreviewQuality(el: HTMLMediaElement, options: LightCopyOptions = {}): boolean {
  if (isRenderMode(el) || !isVideoElement(el)) return false;
  if (boxedElements.has(el) && displayScale !== null) return keepSized(el, displayScale, options);
  const src = copySourceOf(el);
  return lightenIfHeavy(el, src ? codecEntryOfSrc(src) : codecEntryOf(el), options);
}

function promoteOnScreenCopy(el: HTMLMediaElement): void {
  const hadCooldown = backgroundBusyCooldownUntil.delete(el);
  const index = deferredLightQueue.indexOf(el);
  if (index !== -1) {
    deferredLightQueue.splice(index, 1);
    reconcileCopy(el);
    return;
  }
  if (backgroundLightJobs.delete(el)) {
    noteCopy(el, "making", null, true);
    notifyBusyPolicyChanged();
    return;
  }
  if (hadCooldown) reconcileCopy(el);
}

function isOnBackgroundCooldown(el: HTMLMediaElement, now: number): boolean {
  const until = backgroundBusyCooldownUntil.get(el);
  if (until === undefined) return false;
  if (until <= now) {
    backgroundBusyCooldownUntil.delete(el);
    return false;
  }
  return true;
}

function takeNextEligibleDeferred(): HTMLMediaElement | undefined {
  const now = Date.now();
  const ready = deferredLightQueue.filter(
    (el) => el.isConnected && !isOnBackgroundCooldown(el, now),
  );
  for (let i = deferredLightQueue.length - 1; i >= 0; i -= 1) {
    if (!deferredLightQueue[i]!.isConnected) deferredLightQueue.splice(i, 1);
  }
  if (ready.length === 0) {
    scheduleDeferredCooldownWake();
    return undefined;
  }
  const next = takeNextDue(ready, (el) => el);
  if (!next) return undefined;
  const idx = deferredLightQueue.indexOf(next);
  if (idx !== -1) deferredLightQueue.splice(idx, 1);
  return next;
}

function canDrainDeferredLight(): boolean {
  if (deferredDraining || previewQuality !== deferredLightLevel || previewQuality >= 1)
    return false;
  if (!copiesReady() || deferredLightQueue.length === 0) return false;
  return ![...document.querySelectorAll("video")].some(
    (el) => copyStillComing(el) && !backgroundLightJobs.has(el),
  );
}

/** Drains off-screen lighter copies once copiesReady() is true; a failed copy pauses drain until retry. */
function scheduleDeferredLightDrain(): void {
  if (!canDrainDeferredLight()) return;
  const gen = deferredDrainGen;
  while (deferredLightQueue.length > 0) {
    const next = takeNextEligibleDeferred();
    if (!next) return;
    deferredDraining = true;
    const started = applyPreviewQuality(next, {
      background: true,
      trackCopy: false,
      onSettled: () => {
        if (gen !== deferredDrainGen) return;
        deferredDraining = false;
        scheduleDeferredLightDrain();
      },
    });
    if (started) return;
    deferredDraining = false;
  }
}

function updateHostRetryCapability(canRetryCopies: boolean | undefined): HTMLMediaElement[] {
  if (canRetryCopies === undefined || canRetryCopies === hostCanRetryCopies) return [];
  const withdrew = hostCanRetryCopies && !canRetryCopies;
  hostCanRetryCopies = canRetryCopies;
  notifyBusyPolicyChanged();
  if (!withdrew) return [];
  const toResume = [...failedOnBusy];
  failedOnBusy.clear();
  return toResume;
}

function cancelActiveLightRequests(releaseHold: boolean): void {
  for (const el of [...elementsWithActiveCopy]) {
    const active = activeCopyRequests.get(el);
    if (active?.kind !== "light") continue;
    cancelActiveCopyRequest(el);
    if (releaseHold && copiesMaking.get(el)) endCopyHold(el, active.originalAttr);
    if (proxyRequested.get(el) === active.originalAttr) proxyRequested.delete(el);
  }
}

function resetDeferredLightState(level: PreviewQuality): void {
  deferredLightQueue = [];
  deferredLightLevel = level;
  deferredDraining = false;
  deferredDrainGen += 1;
  if (deferredCooldownTimer !== null) {
    wallClearTimeout(deferredCooldownTimer);
    deferredCooldownTimer = null;
  }
}

function queueLowerQualityVideos(videos: HTMLVideoElement[]): void {
  const now = playheadSeconds();
  const onScreen = videos.filter((el) => isClipOnScreen(el, now));
  const pool = [...videos];
  const firstDue = onScreen.length === 0 ? takeNextDue(pool, (el) => el) : undefined;
  const immediate = onScreen.length > 0 ? onScreen : firstDue ? [firstDue] : [];
  const immediateSet = new Set(immediate);
  deferredLightQueue = videos.filter((el) => !immediateSet.has(el));
  let started = 0;
  for (const el of immediate) {
    if (applyPreviewQuality(el)) started += 1;
  }
  if (started === 0) scheduleDeferredLightDrain();
}

function resumeDisconnectedSafe(elements: HTMLMediaElement[], codecOnly = false): void {
  for (const el of elements) {
    if (!el.isConnected) continue;
    if (codecOnly && resolveCopyNeed(el).kind !== "codec") continue;
    reconcileCopy(el);
  }
}

/** The host's preview quality: below 1, heavy videos play lighter copies at the shown box times the level. */
export function setPreviewQuality(level: number, options?: { canRetryCopies?: boolean }): void {
  const resumed = updateHostRetryCapability(options?.canRetryCopies);
  if (!isPreviewQuality(level)) return resumeDisconnectedSafe(resumed);
  if (level === previewQuality) {
    resumeDisconnectedSafe(resumed);
    if (options?.canRetryCopies !== undefined) repostPreviewCopies();
    return;
  }
  previewQuality = level;
  resetDeferredLightState(level);
  cancelActiveLightRequests(level >= 1);
  releaseStaleFullLightWaiters();
  setCopyReportingLevel(level);
  restartPlaybackHealth();
  resumeDisconnectedSafe(resumed, true);
  const videos = [...document.querySelectorAll("video")];
  if (level >= 1) {
    for (const el of videos) applyPreviewQuality(el);
    return;
  }
  queueLowerQualityVideos(videos);
}

/** The lower levels at which at least one video would get a lighter copy, by the same rule that makes them. */
export function levelsWithLighterCopies(): PreviewQuality[] {
  if (displayScale === null) return [];
  const sized = [...document.querySelectorAll("video")].flatMap((el) => {
    const facts = sourceFactsOf(el);
    const shown = facts && shownBox(el, displayScale ?? 1);
    return facts && shown ? [{ facts, shown }] : [];
  });
  return PREVIEW_QUALITY_LEVELS.filter(
    (level) =>
      level < 1 &&
      sized.some(({ facts, shown }) =>
        isHeavyForPreview(facts, scalePreviewProxyBox(shown, level)),
      ),
  );
}

const COPY_AHEAD_CHECK_MS = 2000;
const COPY_AHEAD_LEVEL: PreviewQuality = 0.5;
let copiesAheadTimer: ReturnType<typeof setInterval> | null = null;
let copiesAheadController: AbortController | null = null;
let makingCopyAhead = false;
const copiesAheadDone = new Set<string>();
const copiesAheadCooldownUntil = new Map<string, number>();

function copyAheadBox(el: HTMLMediaElement, isShown: (el: HTMLMediaElement) => boolean) {
  if (displayScale === null || !isShown(el) || swappedElements.has(el)) return null;
  const shown = shownBox(el, displayScale);
  return shown && scalePreviewProxyBox(shown, COPY_AHEAD_LEVEL);
}

function copyAheadHref(
  el: HTMLMediaElement,
  isShown: (el: HTMLMediaElement) => boolean,
  now: number,
): string | null {
  const facts = sourceFactsOf(el);
  const box = facts && copyAheadBox(el, isShown);
  if (!facts || !box || !isHeavyForPreview(facts, box)) return null;
  const href = appendProxyParam(
    currentSrcValue(el),
    copyVariant(codecEntryOf(el)),
    box,
    true,
    false,
  );
  if (copiesAheadDone.has(href) || (copiesAheadCooldownUntil.get(href) ?? 0) > now) return null;
  return href;
}

/** The 1/2 copy of a clip on screen that is heavy at that size, not yet made. */
function nextCopyAhead(isShown: (el: HTMLMediaElement) => boolean): string | null {
  if (previewQuality < 1) return null;
  const now = Date.now();
  for (const el of document.querySelectorAll("video")) {
    const href = copyAheadHref(el, isShown, now);
    if (href !== null) return href;
  }
  return null;
}

/** While on, makes those copies one at a time, starting none while `isBusy`. Off by default. */
export function setCopiesAhead(
  on: boolean,
  isBusy: () => boolean,
  isShown: (el: HTMLMediaElement) => boolean = isActiveAtPlayhead,
): void {
  if (copiesAheadTimer !== null) wallClearInterval(copiesAheadTimer);
  copiesAheadTimer = null;
  copiesAheadController?.abort();
  copiesAheadController = null;
  if (!on) return;
  const live = () => copiesAheadTimer !== null && !isBusy();
  const check = () => {
    if (makingCopyAhead || isBusy()) return;
    const href = nextCopyAhead(isShown);
    if (href === null) return;
    makingCopyAhead = true;
    const controller = new AbortController();
    copiesAheadController = controller;
    const waitState: { outcome: CopyWaitOutcome } = { outcome: "failed" };
    void waitForServedProxy(href, live, undefined, undefined, true, undefined, undefined, {
      signal: controller.signal,
      busyDeadlineMs: () => BUSY_COPY_CUTOFF_MS,
      onOutcome: (result) => {
        waitState.outcome = result;
      },
    }).then((served) => {
      if (copiesAheadController === controller) copiesAheadController = null;
      makingCopyAhead = false;
      if (waitState.outcome === "busy") {
        copiesAheadCooldownUntil.set(href, Date.now() + BACKGROUND_BUSY_COOLDOWN_MS);
        return;
      }
      if (served || (waitState.outcome !== "cancelled" && live())) copiesAheadDone.add(href);
    });
  };
  copiesAheadTimer = wallSetInterval(check, COPY_AHEAD_CHECK_MS);
  check();
}

/** The video files the composition plays, grouped by what they are, never by name. */
export function describeVideoSources(): Array<{
  codec: string;
  width: number;
  height: number;
  bitDepth: number;
  count: number;
}> {
  const groups = new Map<string, ReturnType<typeof describeVideoSources>[number]>();
  for (const el of document.querySelectorAll("video")) {
    const key = deriveCodecMapKey(el);
    const map = window.__HF_MEDIA_CODEC_MAP__;
    const { width = 0, height = 0, bitDepth = 0, codec: probed } = sourceFactsOf(el) ?? {};
    const hostile = map && key !== null ? lookupCodecMapEntry(key, map)?.codecName : undefined;
    const codec = probed ?? hostile ?? "unknown";
    const id = `${codec}|${width}|${height}|${bitDepth}`;
    const group = groups.get(id) ?? { codec, width, height, bitDepth, count: 0 };
    group.count += 1;
    groups.set(id, group);
  }
  return [...groups.values()];
}

/** Asks again for the copies that failed, telling the server to forget why they did. */
export function retryPreviewCopies(): void {
  for (const el of failedCopyElements()) {
    failedOnBusy.delete(el);
    backgroundBusyCooldownUntil.delete(el);
    retryNext.add(el);
    proxyRequested.delete(el);
    pendingUpgrades.delete(el);
    reconcileCopy(el);
  }
}

/**
 * Reactive trigger (the primary catch-all per the plan's KTD): a `<video>`
 * reporting `videoWidth === 0` at `loadedmetadata` has an undecodable (or
 * absent) video track — the common case for an HEVC+AAC file, which fires
 * no error event because the AAC track satisfies the demuxer. Swaps once
 * per element; if the element is already on its proxy src, the proxy
 * itself is the one failing, so this only emits the failure diagnostic.
 *
 * No map, no swaps: the codec map global is only injected on surfaces where
 * auto-proxying is enabled and served, so its absence means a `?hf-proxy=`
 * request would 404 — never swap there. When the map is present but has no
 * entry for this key, swapping stays allowed (unlisted-asset rescue). A
 * mapped alpha entries select the VP8/WebM proxy variant.
 */
export function handleMetadataForProxy(el: HTMLMediaElement): void {
  if (isRenderMode(el)) return;
  if (!isVideoElement(el)) return;
  if (el.videoWidth !== 0) return;
  swapOrDiagnose(el, "reactive");
}

/**
 * Tertiary trigger: the `error` event, for the rarer zero-decodable-stream
 * file (video-only hostile codec) where the demuxer has nothing to satisfy
 * it and `loadedmetadata` never fires. Same guards and once-per-element
 * behavior as the reactive path, plus one extra skip: an entry the scan
 * mapped as browser-SAFE that still errors is a corrupt-but-safe file — an
 * proxy of a broken source can't help, so only diagnose.
 */
export function handleErrorForProxy(el: HTMLMediaElement): void {
  if (isRenderMode(el)) return;
  if (!isVideoElement(el)) return;
  swapOrDiagnose(el, "tertiary");
}

function swapOrDiagnose(el: HTMLMediaElement, trigger: ProxyTrigger): void {
  const src = currentSrcValue(el);
  if (swappedElements.has(el)) {
    emitUnavailableDiagnostic(el, "proxy_playback_failed", src);
    return;
  }
  const map = window.__HF_MEDIA_CODEC_MAP__;
  if (!map) return;
  const key = deriveCodecMapKey(el);
  if (key === null) {
    emitUnavailableDiagnostic(el, "cross_origin", src);
    return;
  }
  const entry = lookupCodecMapEntry(key, map);
  if (entry && !entry.browserHostile) {
    emitUnavailableDiagnostic(el, "browser_safe_codec", src);
    return;
  }
  const authored = unproxiedSrc(el);
  if (authored !== null) undecodableSource.set(el, authored);
  swapToProxy(el, entry, trigger);
}
