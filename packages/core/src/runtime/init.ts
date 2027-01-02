// fallow-ignore-file code-duplication complexity
import { readMediaStart } from "./playbackRate";
import { setRuntimeVolume } from "./runtimeVolume";
import { rememberSourceLength, sourceLengthOf } from "./sourceLength";
import { restSceneAt, sceneRestingAt, takeSceneRedrawDue } from "./sceneRest";
import { wallClearTimeout, wallSetTimeout } from "./wallClock";
import { runtimeLoad } from "./runtimeLoad";
import { setPreviewRasterScale } from "./previewRasterHints";
import { createFarSceneSkip } from "./farScenes";
import {
  clipLengthsWritten,
  ownWindow,
  hostOf as sceneHostOf,
  isParked,
  parkedClips,
  parkedSceneMarkup,
  parkedTimelineScenes,
  park as parkScene,
  rememberScene,
  isInScene,
  scenesWanted,
  unpark,
  windowedScenes,
} from "./sceneWindow";
import { clipsFirstRenderedIn, roundGsapTime } from "./firstRenderReveal";
import { refreshSvgSelectorAliases } from "../compiler/svgSelectorAliases";
import { RUNTIME_FILLER } from "./protocol";
import {
  comesBackWhenDue,
  giveBackWhenDue,
  preloadMedia,
  prefetchMedia,
  hidingNotPainted,
  prepareUpcomingMedia,
  releaseMedia,
  isLongSource,
  lengthIsAuthored,
  silentVideoSection,
  stopMediaDownload,
  wholeFileBuffered,
  waitsForHidingToPaint,
} from "./preloadMedia";
import {
  heldByMedia,
  notePlaybackFrame,
  noteDisplayScale,
  readMotionBlurSummary,
  readPreviewFrameShape,
  watchMediaFetches,
} from "./playbackHealth";
import { audibleHere, noteTroubleTick, watchMediaErrors } from "./previewTrouble";
import { noteSetupStart, noteTimingTick, sceneStartAt } from "./previewTiming";
import { sourceFactsOfSrc } from "./mediaSourceLookup";
import { hasFrozenPicture } from "./frozenPicture";
import { createPreviewSeek, HELD_VIDEO_ATTR } from "./previewSeek";
import {
  copyLeavingPicture,
  createPausedVideoFrames,
  createPausedPictures,
  createRevealBacking,
  getPausedVideoFrame,
  releasePausedVideoFrame,
  type ReleasePicture,
  reportsSeekedBeforePainting,
} from "./pausedVideoFrames";
import { copiesReady } from "./previewCopies";
import {
  installRuntimeControlBridge,
  postPageStep,
  postRuntimeMessage,
  recordStartupFailure,
  setRuntimeProtocolFps,
} from "./bridge";
import { createScrubAudio } from "./scrubAudio";
import { installEditingAgent } from "./editingAgent";
import { instantTolerance } from "../clipFacts";
import { isClipOnScreenAt, isInClipWindow } from "./clipWindow";
import {
  browserReadyState,
  freezesIfSoughtBeforeFirstPicture,
  hasKeptSeek,
  isIOS,
  isMutedForVolume,
  isChromium,
  isWebKit,
  noteVideosSoughtAsTheyLoadUntil,
  seekMediaElement,
  pageReadyState,
  seekOnceSoSafariKeepsThePicture,
} from "./mediaClock";
import {
  CLIP_HIDDEN_ATTR,
  revealTimedClipsAfterFirstPass,
  SKIPPED_CLIP,
  showClips,
  showHiddenClips,
  defersMedia,
  skipsHiddenImages,
} from "./timedClipHide";
import { markHiddenByDisplay } from "./clipReveal";
import {
  capturePageIn,
  inPlayerFrame,
  STUDIO_PREVIEW_MARK_META,
  PREVIEW_ONLY_ATTRS,
  RUNTIME_STAMPED_ATTR,
  STUDIO_PREVIEW_FAR_SCENE_ATTR as FAR_SCENE_ATTR,
  STUDIO_PREVIEW_PARKED_SCENE_ATTR,
  STUDIO_PREVIEW_LAZY_ATTR,
  STUDIO_PREVIEW_UPCOMING_ATTR,
} from "../studioPreviewMark";
import { initRuntimeAnalytics, emitAnalyticsEvent } from "./analytics";
import { injectCompositionCssVariables } from "./getVariables";
import { createCssAdapter } from "./adapters/css";
import {
  createGsapAdapter,
  holdFrameMarks,
  muteDiscreteCallbacks,
  redrawGsapTimelineAt,
  gsapTimelineOf,
  seekGsapTimeline,
  type GsapStructureKey,
} from "./adapters/gsap";
import { stampAuthoredOrder } from "./adapters/gsapAuthoredOrder";
import { createAnimeJsAdapter } from "./adapters/animejs";
import { createLottieAdapter } from "./adapters/lottie";
import { createThreeAdapter } from "./adapters/three";
import { createMapboxAdapter } from "./adapters/mapbox";
import { createLeafletAdapter } from "./adapters/leaflet";
import { createGoogleMapsAdapter } from "./adapters/google-maps";
import { createMaplibreAdapter } from "./adapters/maplibre";
import { createD3Adapter } from "./adapters/d3";
import { createTypegpuAdapter } from "./adapters/typegpu";
import { createFrameSourceAdapter } from "./frameSources";
import {
  patchVideoTextureCompat,
  patchWebGLVideoTextureCompat,
  patchCanvasVideoFrameCompat,
  patchExternalVideoTextureCompat,
} from "./adapters/video-texture-compat";
import {
  forceDispatchSeekEvent,
  dropPendingSeeks,
  pendingSeekHolds,
  registerSeekCompletion,
  waitForSeekCompletion,
} from "./adapters/seek-dispatch";
import { createTimelinePostWait } from "./timelinePostWait";
import { sourceTimeAt } from "../speedRamp";
import { createWaapiAdapter } from "./adapters/waapi";
import {
  MEDIA_SYNC_TOLERANCE_SECONDS,
  MEDIA_HARD_SYNC_SECONDS,
  failedToLoad,
  isUnplayable,
  mediaSourceTimeAt,
  pictureTimeAt,
  primeMediaForLaterStarts,
  readElementPlaybackRate,
  readElementPlaybackStart,
  readElementRateSpec,
  refreshRuntimeMediaCache,
  resolveNaturalMediaTimelineDuration,
  resolveRuntimeMediaClipDuration,
  syncRuntimeMedia,
  MEDIA_PRESEEK_SECONDS,
  type RuntimeMediaClip,
  stoppedByRefusal,
} from "./media";
import {
  PREVIEW_QUALITY_LEVELS,
  withoutAssetRevision,
  type PreviewQuality,
} from "../previewProxyBox";
import {
  handleErrorForProxy,
  handleMetadataForProxy,
  isRenderMode,
  maybeProxyProactively,
  standInCaptureStill,
  showStillWhenDue,
  decideFileTurn,
  heldReason,
  playsItsFileUntilCopy,
  describeVideoSources,
  levelsWithLighterCopies,
  pausedFrameMaxWidth,
  retryPreviewCopies,
  setPreviewQuality,
  setProxyPlayingReader,
  setCopiesAhead,
  setProxyDisplayScale,
} from "./mediaProxy";
import {
  probeAndCacheElementVolume,
  volumeMoversOf,
  type VolumeKeyframe,
  type VolumeMovers,
} from "./mediaVolumeEnvelope.js";
import { createPickerModule } from "./picker";
import { createRuntimePlayer, resolveRenderSeekTime, type RuntimePlayerTransport } from "./player";
import { createRuntimeState } from "./state";
import {
  collectRuntimeTimelinePayload,
  isRuntimeElementVisibleAt,
  runtimeElementWindow,
  parseAuthoredTrack,
} from "./timeline";
import { findRootCompositionElement, parseLayoutDimension } from "./compositionDimension";
import { resolveCompositionDuration } from "@hyperframes/parsers/composition-duration";
import { sceneCssUrlMatches } from "@hyperframes/parsers/css-url-scans";
import {
  LOOP_INFLATED_TIMELINE_SECONDS,
  MIN_VALID_TIMELINE_DURATION_SECONDS,
  readCompositionSize,
  resolveAuthoredCompositionFloorSeconds,
  longestMediaWindow as longestMediaWindowIn,
  resolveCompositionLength,
  type CompositionLengthFrom,
  resolveContentDerivedDuration as resolveContentDerivedDurationFor,
} from "./compositionLength";
import { parseStartExpression } from "./startExpression";
import { createRuntimeStartTimeResolver } from "./startResolver";
import { createClipTree } from "./clipTree";
import { inlineMountTemplate, loadCompositions } from "./compositionLoader";
import { runScriptsAfterFonts, waitForFonts } from "./afterFonts";
import {
  applyCaptionOverrides,
  applyFetchedCaptionOverrides,
  fetchCaptionOverrides,
} from "./captionOverrides";
import {
  SCENE_FONTS_ATTR,
  SCENE_NO_SWAP_ATTR,
  SCENE_PART_ATTR,
  SCENE_PARTS_META,
  fontFaceBlocks,
  type SceneParts,
} from "../sceneParts";
import {
  applyPositionEdits,
  EDIT_BASE_X_ATTR,
  EDIT_BASE_Y_ATTR,
  EDIT_ORIGINAL_TRANSLATE_ATTR,
  EDIT_SUSPENDED_ATTR,
  forgetPositionEdit,
  installPositionEditsSeekReapply,
  suspendPositionEdits,
} from "./positionEdits";
import { stillStandsIn, unheldPoster, unproxiedSrc } from "./proxySrc";
import { applyVariableBindings, unproxiedMediaSrc } from "./applyVariableBindings";
import { holdRenderUntilRuntimeGifsAreRead, scriptSetGifs } from "./runtimeGif";
import { createColorGradingRuntime } from "./colorGrading";
import type { RuntimeColorGradingApi } from "./colorGradingApi";
import { COLOR_GRADING_AUTHORED_OPACITY_ATTR } from "../colorGrading";
import { initVfx, paintVfx, rebuildLostVfx } from "./vfx";
import { watchSceneWebglContexts } from "./webglContextRecovery";
import {
  captureMotionBlurBusy,
  initCaptureMotionBlur,
  motionBlurLighterLevels,
  paintCaptureMotionBlur,
  releaseCaptureMotionBlurFrame,
  setMotionBlurPreviewQuality,
  teardownCaptureMotionBlur,
} from "./captureMotionBlur";
import { TransportClock } from "./clock";
import { WebAudioTransport } from "./webAudioTransport";
import { adjacentVideoSplits, decodesFirst } from "./decodesFirst";
import { watchAudioLoadErrors } from "./mediaLoadFailure";
import {
  classifyWebAudioMediaRoute,
  isRouteSelectionSettled,
  reportWebAudioMediaRoute,
} from "./webAudioRoute.js";
import {
  audioGroupOf,
  ensureAudioGroupInertStyle,
  HF_AUDIO_GROUP_TAG,
  isSilencedByHidden,
  readMasterFxChain,
} from "../audioGroups";
import { ensureColorGroupInertStyle } from "../colorGroups";
import { clampNativeMediaVolume } from "../audioGain";
import { quantizeTimeToFrame } from "../inline-scripts/parityContract";
import { createManualEditGestureWatch } from "./manualEditGestureWatch";
import type {
  HeldSeek,
  PreviewShape,
  RuntimeDeterministicAdapter,
  RuntimeJson,
  RuntimeSeekOptions,
  RuntimeTimelineChildLike,
  RuntimeTimelineLike,
  SceneAnimation,
} from "./types";
import type { PlayerAPI } from "../core.types";
import { parseFps } from "../fps";
import { recordBuildReadyRejection, SCENE_CALLBACK_ERROR_PREFIX, swallow } from "./diagnostics";
import { readTimelineDurationSeconds } from "./timelineDuration";
import {
  CHANGE_DRIVEN_SERVICE_MIN_INTERVAL_MS,
  MEDIA_BIND_INTERVAL_FRAMES,
  PLAYING_POLL_INTERVAL_MS,
  TIMELINE_POST_INTERVAL_FRAMES,
  shouldAttemptPeriodicTimelineBind,
} from "./timelineRebindPolicy";
import { installStudioCustomEase } from "./customEase";
import { parseStrictFiniteTimingNumber, resolveMediaElementDurationSeconds } from "./playbackRate";
import { cutToHostSlots, MEDIA_START_BASIS_ATTR } from "../mediaTiming";
import { settleFirstFrameCompositionReadiness } from "../compositionReadiness";
import { AUTHORED_DURATION_ATTR, AUTHORED_END_ATTR } from "./authoredTiming";
import { createRecordFilter, createTimingRecordFilter } from "./mutationRecords";
import {
  clearRuntimeData,
  setRuntimeData,
  setRuntimeDataAppliedReporter,
  setRuntimeDataErrorReporter,
} from "./runtimeData";
import {
  isAudioElement,
  isElementNode,
  isHtmlElement,
  isImageElement,
  isMediaElement,
  isStylableElement,
  isVideoElement,
  type StylableElement,
} from "./domRealm";
import {
  audibleVideoNeedsWebAudio,
  isAudibleVideoElement,
  PARENT_COPY_ATTRIBUTES,
  parentCopyLayers,
  parentCopyKey,
} from "../audibleVideo";
import { setRuntimePreload } from "./runtimeAttributes";

/**
 * A `window.__timelines` entry is authored content and may be a PARTIAL
 * RuntimeTimelineLike — e.g. duration/seek only, no `pause()`. Such
 * compositions render fine (the render path only seeks and never pauses), so
 * timeline resolution stays permissive by design; the interactive transport
 * must not crash on the missing method (top recurring studio:unhandled_error:
 * "E.pause is not a function"). One analytics event per page so the
 * composition author can find the partial timeline.
 */
let warnedTimelineMissingPause = false;
function pauseTimelineIfPossible(tl: RuntimeTimelineLike | null | undefined): void {
  if (!tl) return;
  if (typeof tl.pause !== "function") {
    if (!warnedTimelineMissingPause) {
      warnedTimelineMissingPause = true;
      emitAnalyticsEvent("timeline_missing_pause", {});
    }
    return;
  }
  try {
    tl.pause();
  } catch (err) {
    swallow("runtime.timeline.pause", err);
  }
}

/** A timeline the runtime already padded is padded again from scratch, as a fresh load pads it. */
function dropRuntimeFillers(timeline: RuntimeTimelineLike): void {
  const removable = timeline as RuntimeTimelineLike & { remove?: (child: unknown) => unknown };
  if (typeof removable.remove !== "function") return;
  for (const child of timeline.getChildren?.(false, true, false) ?? []) {
    if (child.data === RUNTIME_FILLER) removable.remove(child);
  }
}

type ExportRenderFpsResolution = {
  fps: number | null;
  source: "render-options" | "default" | "unknown";
  rawFpsSource: unknown;
  rawFps: unknown;
  fallbackReason?: "missing" | "invalid";
};

function resolveExportRenderFps(): ExportRenderFpsResolution {
  const config = window.__HF_EXPORT_RENDER_SEEK_CONFIG;
  const rawFps = config?.fps;
  const rawFpsSource = config?.fpsSource;
  const fps = Number(rawFps);
  if (!config || rawFps == null) {
    return { fps: null, source: "default", rawFpsSource, rawFps, fallbackReason: "missing" };
  }
  if (!Number.isFinite(fps) || fps <= 0) {
    return { fps: null, source: "default", rawFpsSource, rawFps, fallbackReason: "invalid" };
  }
  const source =
    rawFpsSource === "render-options" || rawFpsSource === "default" ? rawFpsSource : "unknown";
  return {
    fps,
    source,
    rawFpsSource,
    rawFps,
    fallbackReason: config.fpsFallbackReason,
  };
}

/** Levels below Full that make the preview lighter: a heavy video's copy, or blur's fewer copies. */
function lighterLevels(): PreviewQuality[] {
  const videos = levelsWithLighterCopies();
  const blur = motionBlurLighterLevels();
  return PREVIEW_QUALITY_LEVELS.filter((level) => videos.includes(level) || blur.includes(level));
}

function compositionFps(): number | null {
  const declared = parseFps(findRootCompositionElement()?.getAttribute("data-fps") ?? "");
  return declared.ok ? declared.value.num / declared.value.den : null;
}

function samePromiseSet(a: PromiseLike<unknown>[], b: PromiseLike<unknown>[] | null): boolean {
  return b !== null && a.length === b.length && a.every((p, i) => p === b[i]);
}

class BuildReadyRejection extends Error {
  constructor(
    readonly key: string,
    readonly reason: unknown,
    /** The other keys that had not settled when this one rejected. */
    readonly pending: string[],
  ) {
    super(`window.__hf.buildReady[${JSON.stringify(key)}] rejected`);
  }
}

// `Promise.all` allocates a fresh promise every call, so comparing ITS
// identity across repeat polls is never stable — that re-arms a `.then()`
// on every poll and never lets the caller observe "settled", even once the
// underlying work is done. Compares the source promises themselves instead.
function createSettledTracker(
  collectPromises: () => PromiseLike<unknown>[],
  onSettled: () => void,
  onError: (err: unknown) => void,
): () => boolean {
  let tracked: PromiseLike<unknown>[] | null = null;
  let settled = true;
  return () => {
    const promises = collectPromises();
    if (promises.length === 0) {
      tracked = null;
      settled = true;
      return true;
    }
    if (samePromiseSet(promises, tracked)) return settled;
    tracked = promises;
    settled = false;
    const combined: PromiseLike<unknown> =
      promises.length === 1 ? promises[0]! : Promise.all(promises);
    void Promise.resolve(combined).then(
      () => {
        if (tracked !== promises) return;
        settled = true;
        onSettled();
      },
      (err) => {
        if (tracked !== promises) return;
        settled = true;
        onError(err);
        onSettled();
      },
    );
    return settled;
  };
}

function readSceneParts(doc: Document): SceneParts | null {
  const content = doc.querySelector(`meta[name="${SCENE_PARTS_META}"]`)?.getAttribute("content");
  if (!content) return null;
  try {
    return JSON.parse(content) as SceneParts;
  } catch {
    return null;
  }
}

// A media element's attributes and content, less the grading capture stamped on it at parse time.
const authoredShape = (el: Element): string =>
  JSON.stringify([
    Array.from(el.attributes, (a) => [a.name, a.value]).filter(
      ([name]) => name !== COLOR_GRADING_AUTHORED_OPACITY_ATTR,
    ),
    el.innerHTML,
  ]);

// What the runtime writes on a video or audio: style (reset on a kept one), preload, playsinline, the opacity stamp,
// a moved element's original translate, preview marks and its own __hf- classes. A proxied src is compared as written.
const RUNTIME_MEDIA_ATTRS = new Set([
  "style",
  "preload",
  "playsinline",
  "src",
  COLOR_GRADING_AUTHORED_OPACITY_ATTR,
  EDIT_ORIGINAL_TRANSLATE_ATTR,
  CLIP_HIDDEN_ATTR,
  ...PREVIEW_ONLY_ATTRS,
]);
const ownClasses = (value: string) =>
  value
    .split(/\s+/)
    .filter((c) => c && !c.startsWith("__hf-"))
    .join(" ");
const writtenShape = (el: Element): string =>
  JSON.stringify([
    Array.from(el.attributes, ({ name, value }) => [
      name,
      name === "class" ? ownClasses(value) : name === "poster" ? unheldPoster(el) : value,
    ])
      .filter(
        ([name, value]) =>
          !RUNTIME_MEDIA_ATTRS.has(name!) && !((name === "class" || name === "poster") && !value),
      )
      .sort(([a], [b]) => (a! < b! ? -1 : 1)),
    el.hasAttribute("data-var-src") ? null : unproxiedSrc(el),
    el.innerHTML,
  ]);

// Each video and audio as written, recorded as the page parses: a scene script can write to it before init.
const authoredMedia = new WeakMap<Element, string>();
const isMedia = (el: Element) => el.localName === "video" || el.localName === "audio";
const recordAuthoredMedia = (node: Node) => {
  if (!isElementNode(node)) return;
  // The parser adds one childless element at a time, so most nodes stop at the first check.
  const media = isMedia(node)
    ? [node]
    : node.firstElementChild
      ? node.querySelectorAll("video, audio")
      : [];
  for (const el of media) if (!authoredMedia.has(el)) authoredMedia.set(el, authoredShape(el));
};
let authoredMediaObserver: MutationObserver | null = null;

/** On a page with a scene manifest, records media as it parses, before scene scripts run; init stops it. */
export function installAuthoredMediaCapture(): void {
  if (typeof MutationObserver === "undefined" || !readSceneParts(document)) return;
  recordAuthoredMedia(document.documentElement);
  authoredMediaObserver = new MutationObserver((records) => {
    for (const record of records) {
      record.addedNodes.forEach(recordAuthoredMedia);
      // The parser can yield inside a <video>, so its <source> children may arrive after it.
      const { target } = record;
      if (isElementNode(target) && isMedia(target))
        authoredMedia.set(target, authoredShape(target));
    }
  });
  authoredMediaObserver.observe(document.documentElement, { childList: true, subtree: true });
}

// Elements parsed by from()/fromTo()/set() before runtime boot cached GSAP's default force3D: "auto".
function flattenCachedGsapElements(root: ParentNode): void {
  for (const el of root.querySelectorAll("*")) {
    const cache = (el as Element & { _gsap?: { force3D?: boolean | "auto" } })._gsap;
    if (cache?.force3D === "auto") cache.force3D = false;
    if (el.shadowRoot) flattenCachedGsapElements(el.shadowRoot);
  }
}

// A put-off (lazy) write lands over an earlier move at the next seek. Building scripts may still measure before it.
export function stopPutOffWrites(timeline: RuntimeTimelineLike, seen = new Set<unknown>()): void {
  if (seen.has(timeline)) return;
  seen.add(timeline);
  const tweens: unknown = timeline.getChildren?.(true, true, false);
  if (!Array.isArray(tweens)) return;
  for (const tween of tweens) {
    if (tween?.vars) tween.vars.lazy ??= false;
    const keyframesOrStagger = tween?.timeline;
    if (keyframesOrStagger) stopPutOffWrites(keyframesOrStagger, seen);
  }
}

// Mid-tween, GSAP's default force3D writes translate3d, and Chrome snaps a crop edge on it to whole pixels.
// Runs at script evaluation, as GSAP's bundle assigns window.gsap and before a composition's set() or from() parses
// an element: force3D off, and tweens numbered by write order. Chains to an accessor already there (the early stub).
export function installFlatGsapTransforms(): void {
  const flatten = (g: Window["gsap"]) => {
    g?.config?.({ force3D: false });
    if (g && typeof document !== "undefined") flattenCachedGsapElements(document);
    stampAuthoredOrder(g);
  };
  const prior = Object.getOwnPropertyDescriptor(window, "gsap");
  let loaded = window.gsap;
  flatten(loaded);
  if (prior?.configurable === false || (prior?.get as { hfFlat?: true } | undefined)?.hfFlat)
    return;
  const get = Object.assign(() => (prior?.get ? prior.get.call(window) : loaded), {
    hfFlat: true,
  });
  Object.defineProperty(window, "gsap", {
    configurable: true,
    enumerable: true,
    get,
    set: (g: Window["gsap"]) => {
      if (prior?.set) prior.set.call(window, g);
      else loaded = g;
      flatten(g);
    },
  });
}

// URL attributes a scene swap checks besides src, poster and srcset, by tag.
const MEDIA_URL_ATTRS = new Map([
  ["image", ["href", "xlink:href"]],
  ["object", ["data"]],
]);

const SLOW_IDLE_HEARTBEAT_MS = 1000;
const STILL_AFTER_MS = 5000;
const HIDDEN_TRANSPORT_TICK_MS = 16;

// One document.getAnimations() per seek and the pause after it, read on first use, shared by all adapters.
function pageAnimationsForOnePass(): () => Animation[] {
  let list: Animation[] | undefined;
  return () => (list ??= document.getAnimations());
}

// These elements need the graph even without a split.
const joinsWebAudio = (el: Element): el is HTMLMediaElement =>
  isAudioElement(el) ||
  (isVideoElement(el) &&
    isAudibleVideoElement(el) &&
    audibleVideoNeedsWebAudio({
      volume: Number.parseFloat(el.dataset.volume ?? ""),
      fxChain: el.getAttribute("data-fx-chain"),
      automation: el.getAttribute("data-automation"),
      audioGroup: el.getAttribute("data-audio-group"),
      masterChain: readMasterFxChain(el.ownerDocument),
    }));
const WEB_AUDIO_MEDIA = "audio[data-start], video[data-start]";
const timedMediaIn = (root: ParentNode) =>
  Array.from(root.querySelectorAll(WEB_AUDIO_MEDIA)).filter(isMediaElement);
const ADAPTERS_PAINTING_CANVAS_ON_HF_SEEK: ReadonlySet<string> = new Set(["three", "typegpu"]);

const listedCopyKeys = new WeakMap<HTMLMediaElement, string>();
const parentCopies = (layered: ReturnType<typeof parentCopyLayers>) => {
  const mastered = Boolean(readMasterFxChain(document));
  return layered(timedMediaIn(document)).map(({ el, copy }) => {
    listedCopyKeys.set(el, parentCopyKey(copy));
    return mastered ? { ...copy, mastered } : copy;
  });
};

/** Studio's lazy images in `root` load now: a hidden clip has no layout box, so lazy ones would never fetch. */
function loadPreviewImagesIn(root: Element): void {
  const images = root.matches(`[${STUDIO_PREVIEW_LAZY_ATTR}]`)
    ? [root]
    : Array.from(root.querySelectorAll(`img[${STUDIO_PREVIEW_LAZY_ATTR}]`)).filter(
        (img) => img.closest("[data-start]") === root,
      );
  for (const img of images) img.setAttribute("loading", "eager");
}

export function initSandboxRuntimeModular(): void {
  noteSetupStart(performance.now());
  const state = createRuntimeState();
  let previewSeek: ReturnType<typeof createPreviewSeek> | undefined;
  const pausedFrames = createPausedVideoFrames();
  let nativePlayGeneration = 0;
  let nativePlayTime: number | undefined;
  let nativeWarmTimer: ReturnType<typeof wallSetTimeout> | undefined;
  const stampsForStudio = window.parent !== window;
  // Studio's discovery stamps time a clip for the timeline only; nothing hides it at their end.
  const isDiscoveryStamped = (el: Element) =>
    stampsForStudio && el.hasAttribute(RUNTIME_STAMPED_ATTR);
  authoredMediaObserver?.disconnect();
  authoredMediaObserver = null;
  if (readSceneParts(document)) recordAuthoredMedia(document.documentElement);
  // Runtime-data handlers may replace the timeline object they mutate. Keep the
  // reconciliation callback late-bound because the reporter is installed before
  // the timeline resolver/binder is declared below. Delivery cannot complete
  // until after init has installed the final callback.
  let reconcileTimelineAfterRuntimeData: () => void = () => undefined;
  // Own the analytics bridge before any best-effort runtime installation so
  // early failures are observable instead of disappearing before player setup.
  initRuntimeAnalytics(postRuntimeMessage as (payload: unknown) => void);
  setRuntimeDataErrorReporter((channel, requestId, error) => {
    postRuntimeMessage({
      source: "hf-preview",
      type: "runtime-data-error",
      channel,
      requestId,
      message: error instanceof Error ? error.message : String(error),
    });
  });
  setRuntimeDataAppliedReporter((channel, requestId) => {
    try {
      reconcileTimelineAfterRuntimeData();
    } catch (error) {
      postRuntimeMessage({
        source: "hf-preview",
        type: "runtime-data-error",
        channel,
        requestId,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    postRuntimeMessage({
      source: "hf-preview",
      type: "runtime-data-applied",
      channel,
      requestId,
    });
  });
  // Declarative variable bindings (data-var-src / data-var-text / --{id} CSS
  // custom props) — values are fixed for the page's lifetime, so applying
  // once at init keeps renders deterministic and seeks safe.
  applyVariableBindings(document);
  // `<hf-audio-group>` is metadata, so it must not occupy a box — see
  // ensureAudioGroupInertStyle. Injected here, before timelines bind, so no
  // captured frame ever sees the group as a layout item.
  ensureAudioGroupInertStyle(document);
  ensureColorGroupInertStyle(document);
  const exportRenderFps = resolveExportRenderFps();
  state.canonicalFps = exportRenderFps.fps ?? compositionFps() ?? state.canonicalFps;
  const renderFps =
    exportRenderFps.fps ?? (window.__HF_REPLAY_SKIPPED_FRAMES ? state.canonicalFps : undefined);
  setRuntimeProtocolFps(state.canonicalFps);
  if (window.__HF_EXPORT_RENDER_SEEK_CONFIG) {
    const fpsDetail = JSON.stringify({
      canonicalFps: state.canonicalFps,
      source: exportRenderFps.source,
      rawFpsSource: exportRenderFps.rawFpsSource,
      rawFps: exportRenderFps.rawFps,
      fallbackReason: exportRenderFps.fallbackReason,
    });
    console.info(`[hyperframes] render runtime fps ${fpsDetail}`);
  }
  let colorGradingRuntime: RuntimeColorGradingApi | null = null;
  let runtimeErrorListener: ((event: ErrorEvent) => void) | null = null;
  let runtimeUnhandledRejectionListener: ((event: PromiseRejectionEvent) => void) | null = null;
  const runtimeCleanupCallbacks: Array<() => void> = [];
  const postedDiagnosticKeys = new Set<string>();
  let rootStageDiagnosticRafId: number | null = null;
  const reportedRuntimeIssues = new Set<string>();
  const reportRuntimeIssueOnce = (
    key: string,
    event: "auto_marker_install_failed" | "custom_ease_install_failed",
    properties: Record<string, string>,
  ): void => {
    if (reportedRuntimeIssues.has(key)) return;
    reportedRuntimeIssues.add(key);
    emitAnalyticsEvent(event, properties);
  };
  if (typeof window.__hfRuntimeTeardown === "function") {
    try {
      window.__hfRuntimeTeardown();
    } catch (err) {
      // keep runtime resilient across reinits
      swallow("runtime.init.site1", err);
    }
  }
  // Transport resources are initialized before any player or media closures.
  // This removes the old temporal-dead-zone fallback and lets the public player
  // be constructed once with its final clock-backed behavior.
  const clock = new TransportClock();
  state.transportClock = clock;
  const webAudio = new WebAudioTransport();
  const splitVideos = new WeakMap<HTMLMediaElement, HTMLVideoElement>();
  const deferredSplits = new WeakSet<HTMLMediaElement>();
  const webAudioMediaIn = (root: ParentNode) => {
    const media = timedMediaIn(root);
    // A replaced source must leave the budget before its replacement is evaluated.
    if (root === document) webAudio.releaseDecodedExcept(media);
    for (const el of media) deferredSplits.delete(el);
    const splits =
      state.playbackRate === 1 ? adjacentVideoSplits(media, webAudio, deferredSplits) : null;
    return media.filter((el) => {
      const source = splits?.get(el);
      if (source) splitVideos.set(el, source);
      else splitVideos.delete(el);
      return splitVideos.has(el) || joinsWebAudio(el);
    });
  };
  let webAudioOpened: boolean | null = null;
  const openWebAudio = () => (webAudioOpened ??= webAudio.open());
  window.__hf = window.__hf || {};
  const listRuntimeGifs = () => scriptSetGifs(document);
  window.__hfRuntimeGifs = listRuntimeGifs;
  runtimeCleanupCallbacks.push(() => {
    if (window.__hfRuntimeGifs === listRuntimeGifs) delete window.__hfRuntimeGifs;
  });
  holdRenderUntilRuntimeGifsAreRead(listRuntimeGifs);
  // `_auto` is a Studio-internal keyframe marker (an auto-tracked endpoint the
  // parser reads back), NOT an animatable property. Register it as a no-op GSAP
  // plugin so GSAP doesn't log "Invalid property _auto" on every tween build —
  // that per-frame warning destabilizes the preview and makes the selection
  // overlay stop tracking the pointer. Idempotent + best-effort.
  const ensureAutoMarkerNoop = (): void => {
    const g = window.gsap as { registerPlugin?: (plugin: unknown) => void } | undefined;
    const w = window as Window & { __hfAutoNoopRegistered?: boolean };
    if (!g?.registerPlugin || w.__hfAutoNoopRegistered) return;
    try {
      g.registerPlugin({ name: "_auto", init: () => false });
      w.__hfAutoNoopRegistered = true;
    } catch (err) {
      reportRuntimeIssueOnce("auto_marker_install_failed", "auto_marker_install_failed", {
        reason: "threw",
      });
      swallow("runtime.autoMarker.install", err);
      // a stray warning is preferable to a broken runtime
    }
  };
  const ensureStudioCustomEase = (): void => {
    const g = window.gsap;
    if (!g) {
      reportRuntimeIssueOnce("custom_ease_missing_gsap", "custom_ease_install_failed", {
        reason: "missing_gsap",
      });
      return;
    }
    try {
      if (!installStudioCustomEase(g)) {
        reportRuntimeIssueOnce("custom_ease_no_parse_ease", "custom_ease_install_failed", {
          reason: "no_parseEase",
        });
      }
    } catch (err) {
      reportRuntimeIssueOnce("custom_ease_install_threw", "custom_ease_install_failed", {
        reason: "threw",
      });
      swallow("runtime.customEase.install", err);
      // falling back to GSAP's default ease is preferable to a broken runtime
    }
  };
  ensureAutoMarkerNoop();
  ensureStudioCustomEase();
  // Normalize html/body so browser defaults (8px margin, white background) never
  // bleed into renders as white bars. Runs in both preview and render contexts,
  // eliminating the preview/render parity gap that existed when only the React
  // component's normalizePreviewViewport call applied this normalization.
  if (document.documentElement) {
    document.documentElement.style.margin = "0";
    document.documentElement.style.padding = "0";
    document.documentElement.style.overflow = "hidden";
  }
  if (document.body) {
    document.body.style.margin = "0";
    document.body.style.padding = "0";
    document.body.style.overflow = "hidden";
  }

  // figma brand-token chain: define declared composition variables as CSS
  // custom properties so imported var(--slug, literal) fills resolve from the
  // live variable instead of always falling back to the frozen literal.
  try {
    injectCompositionCssVariables(document);
  } catch (err) {
    swallow("runtime.init.cssVariables", err);
  }

  window.__timelines = window.__timelines || {};

  // Agents often write `window.__timelines = [tl]` (array) instead of the
  // keyed-by-composition-id object the runtime expects. Normalize at init so
  // the rest of the pipeline can assume a Record<string, timeline>.
  if (Array.isArray(window.__timelines)) {
    const arr = window.__timelines as unknown[];
    const rootId = findRootCompositionElement()?.getAttribute("data-composition-id") ?? "root";
    const normalized: Record<string, unknown> = {};
    if (arr.length === 1) {
      normalized[rootId] = arr[0];
    } else {
      for (let i = 0; i < arr.length; i++) normalized[`tl-${i}`] = arr[i];
    }
    (window as unknown as Record<string, unknown>).__timelines = normalized;
  }

  // Agents sometimes omit data-start on the root composition element. The
  // runtime skips timed-visibility for elements without it, making clips
  // invisible and timelines non-seekable. Default to 0 for the root.
  const rootComp = findRootCompositionElement();
  if (rootComp && !rootComp.hasAttribute("data-start")) {
    rootComp.setAttribute("data-start", "0");
  }

  const registerRuntimeCleanup = (callback: () => void) => {
    runtimeCleanupCallbacks.push(callback);
  };
  registerRuntimeCleanup(() => {
    nativePlayGeneration++;
    nativePlayTime = undefined;
    wallClearTimeout(nativeWarmTimer);
    pausedFrames.destroy();
    delete window.__hf?.setPausedVideoFrameProvider;
  });
  const postRuntimeDiagnosticOnce = (
    code: string,
    details: Record<string, RuntimeJson>,
    dedupeKey?: string,
  ) => {
    const key = dedupeKey ?? `${code}:${JSON.stringify(details)}`;
    if (postedDiagnosticKeys.has(key)) {
      return;
    }
    postedDiagnosticKeys.add(key);
    postRuntimeMessage({
      source: "hf-preview",
      type: "diagnostic",
      code,
      details,
    });
  };
  const createPlayerApiCompat = (basePlayer: {
    _timeline: RuntimeTimelineLike | null;
    play: () => void;
    pause: () => void;
    seek: (timeSeconds: number, options?: { keepPlaying?: boolean; settled?: boolean }) => HeldSeek;
    getTime: () => number;
    getDuration: () => number;
    isPlaying: () => boolean;
    renderSeek: (timeSeconds: number, options?: RuntimeSeekOptions) => void;
  }): PlayerAPI => {
    const defaultStageZoom: ReturnType<PlayerAPI["getStageZoom"]> = {
      scale: 1,
      focusX: 960,
      focusY: 540,
    };
    const emptyStageZoomKeyframes: ReturnType<PlayerAPI["getStageZoomKeyframes"]> = [];
    const emptyVisibleElements: ReturnType<PlayerAPI["getVisibleElements"]> = [];
    const defaultRenderState: ReturnType<PlayerAPI["getRenderState"]> = {
      time: basePlayer.getTime(),
      duration: basePlayer.getDuration(),
      isPlaying: basePlayer.isPlaying(),
      renderMode: false,
      timelineDirty: false,
    };
    return {
      play: basePlayer.play,
      pause: basePlayer.pause,
      seek: basePlayer.seek,
      getTime: basePlayer.getTime,
      getDuration: basePlayer.getDuration,
      isPlaying: basePlayer.isPlaying,
      getMainTimeline: () => null,
      getElementBounds: () => {},
      getElementsAtPoint: () => {},
      setElementPosition: () => {},
      previewElementPosition: () => {},
      setElementKeyframes: () => {},
      setElementScale: () => {},
      setElementFontSize: () => {},
      setElementTextContent: () => {},
      setElementTextColor: () => {},
      setElementTextShadow: () => {},
      setElementTextFontWeight: () => {},
      setElementTextFontFamily: () => {},
      setElementTextOutline: () => {},
      setElementTextHighlight: () => {},
      setElementVolume: () => {},
      setStageZoom: () => {},
      getStageZoom: () => defaultStageZoom,
      setStageZoomKeyframes: () => {},
      getStageZoomKeyframes: () => emptyStageZoomKeyframes,
      addElement: () => false,
      removeElement: () => false,
      updateElementTiming: () => false,
      setElementTiming: () => {},
      updateElementSrc: () => false,
      updateElementLayer: () => false,
      updateElementBasePosition: () => false,
      markTimelineDirty: () => {},
      isTimelineDirty: () => false,
      rebuildTimeline: () => {},
      ensureTimeline: () => {},
      enableRenderMode: () => {},
      disableRenderMode: () => {},
      renderSeek: basePlayer.renderSeek,
      getElementVisibility: () => ({ visible: false }),
      getVisibleElements: () => emptyVisibleElements,
      getRenderState: () => ({
        ...defaultRenderState,
        time: basePlayer.getTime(),
        duration: basePlayer.getDuration(),
        isPlaying: basePlayer.isPlaying(),
      }),
    };
  };

  const TIMELINE_FLOOR_COVERAGE_RATIO = 0.75;
  const METADATA_REBIND_MIN_DURATION_CHANGE_SECONDS = 0.05;
  const METADATA_REBIND_DEBOUNCE_MS = 100;
  const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 240;

  const normalizeDiagnosticMessage = (value: unknown): string => {
    if (value instanceof Error) {
      return value.message || String(value);
    }
    if (typeof value === "string") {
      return value;
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value ?? "");
    }
  };

  const classifyRuntimeScriptFailure = (
    rawMessage: string,
  ): {
    code: string;
    category: string;
  } => {
    const message = rawMessage.toLowerCase();
    if (
      message.includes("cannot read properties of null") ||
      message.includes("cannot set properties of null")
    ) {
      return { code: "runtime_null_dom_access", category: "dom-null-access" };
    }
    if (message.includes("failed to execute 'queryselector'")) {
      return { code: "runtime_invalid_selector", category: "selector-invalid" };
    }
    if (message.includes("is not defined")) {
      return { code: "runtime_reference_missing", category: "reference-missing" };
    }
    return { code: "runtime_script_error", category: "script-error" };
  };

  const parseDimensionPx = (value: string | null): string | null => {
    const parsed = parseLayoutDimension(value);
    return parsed === null ? null : `${parsed}px`;
  };

  let rootCompositionCache: { revision: number; el: HTMLElement | null } | null = null;
  let rootCompositionCacheReady = false;
  const resolveRootCompositionElement = (): HTMLElement | null => {
    if (!rootCompositionCacheReady) return findRootCompositionElement();
    watchCompositionTimingInputs();
    if (
      compositionTimingObserver &&
      !renderCaptureSeekStarted &&
      rootCompositionCache?.revision === compositionTimingRevision &&
      (rootCompositionCache.el === null || rootCompositionCache.el.isConnected)
    )
      return rootCompositionCache.el;
    const el = findRootCompositionElement();
    rootCompositionCache = { revision: compositionTimingRevision, el };
    return el;
  };

  const applyCompositionSizing = () => {
    const rootEl = resolveRootCompositionElement();
    if (!rootEl) return;
    const forcedWidth = parseDimensionPx(rootEl.getAttribute("data-width"));
    const forcedHeight = parseDimensionPx(rootEl.getAttribute("data-height"));
    if (forcedWidth) rootEl.style.width = forcedWidth;
    if (forcedHeight) rootEl.style.height = forcedHeight;
    if (forcedWidth) rootEl.style.setProperty("--comp-width", forcedWidth);
    if (forcedHeight) rootEl.style.setProperty("--comp-height", forcedHeight);
    // A scaffolded project's `html, body` CSS is fixed at init time to whatever
    // resolution the template shipped with. An agent that edits ONLY the root's
    // data-width/data-height (without `hyperframes init --resolution`, which
    // rewrites html/body together with the root) leaves body at the stale
    // size, so its `overflow: hidden` (set unconditionally above, to keep
    // browser-default margins from bleeding into renders as white bars)
    // clips this composition — sized correctly above — at the stale height.
    // Mirror the SAME forced values onto documentElement/body (not a second
    // read of the root's own dimensions): once body's own size agrees with
    // the root it contains, `overflow: hidden` clips nothing that matters and
    // the white-bar guard stays intact. `findRootCompositionElement` returns
    // the outermost `[data-root="true"]` composition by convention, not by a
    // structural guarantee — this only ever affects a document whose author
    // marked a NESTED composition `data-root="true"` too, which nothing in
    // this runtime currently validates.
    if (forcedWidth) document.documentElement.style.width = forcedWidth;
    if (forcedHeight) document.documentElement.style.height = forcedHeight;
    if (document.body) {
      if (forcedWidth) document.body.style.width = forcedWidth;
      if (forcedHeight) document.body.style.height = forcedHeight;
    }
  };

  const sanitizeCompositionDurationAttributes = () => {
    const rootEl = resolveRootCompositionElement();
    const compositionNodes = Array.from(document.querySelectorAll("[data-composition-id]")).filter(
      (n) => n.hasAttribute("data-duration") || n.hasAttribute("data-end"),
    ) as HTMLElement[];
    for (const node of compositionNodes) {
      // Preserve explicit root duration so timeline payload can distinguish
      // authored finite duration from loop-inflated timeline duration.
      if (rootEl && node === rootEl) continue;
      // Preserve authored timing for reference-start resolution in Studio and
      // timeline payload generation. The runtime still strips the public attrs
      // so visibility/parity continues to derive from the live sub-timeline.
      const authoredDuration = node.getAttribute("data-duration");
      const authoredEnd = node.getAttribute("data-end");
      if (authoredDuration != null && !node.hasAttribute(AUTHORED_DURATION_ATTR)) {
        node.setAttribute(AUTHORED_DURATION_ATTR, authoredDuration);
      }
      if (authoredEnd != null && !node.hasAttribute(AUTHORED_END_ATTR)) {
        node.setAttribute(AUTHORED_END_ATTR, authoredEnd);
      }
      // Strip public timing attrs on non-root compositions after preserving
      // authored values privately. Runtime timing can still distinguish
      // authored host windows from live child timeline durations.
      node.removeAttribute("data-duration");
      node.removeAttribute("data-end");
    }
  };

  const clipLayoutInputs = new WeakMap<Element, string>();
  const clipLayoutKey = (el: HTMLElement) =>
    [
      el.className,
      el.style.position,
      el.style.top,
      el.style.left,
      el.style.width,
      el.style.height,
      el.style.transform,
      el.getAttribute("data-width"),
      el.getAttribute("data-height"),
    ].join("|");

  const applyClipLayout = () => {
    const rootEl = resolveRootCompositionElement();
    if (!rootEl) return;
    if (!rootEl.style.position) {
      rootEl.style.position = "relative";
    }
    rootEl.style.overflow = "hidden";
    const rootWidth = parseDimensionPx(rootEl.getAttribute("data-width"));
    const rootHeight = parseDimensionPx(rootEl.getAttribute("data-height"));
    if (rootWidth) rootEl.style.width = rootWidth;
    if (rootHeight) rootEl.style.height = rootHeight;
    const clips = (Array.from(rootEl.children) as HTMLElement[]).filter((el) => {
      const tag = el.tagName.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "link" || tag === "meta") return false;
      if (!el.hasAttribute("data-start")) return false;
      // Runtime-stamped clips are NOT authored overlay clips. In Studio/preview
      // the runtime stamps `data-start` onto ID'd or GSAP-targeted flow children
      // (a <header>/<footer> in a flex column) so the design panel can discover
      // them — see the stamping pass in bindCapturedTimeline. Forcing those out
      // of document flow collapses the layout: the footer shrink-wraps and its
      // `justify-content: space-between` clusters in the top-left. Leave them in
      // flow so the preview matches the rendered video, which never stamps
      // (production renders run as the top-level page, not in an iframe).
      if (el.hasAttribute(RUNTIME_STAMPED_ATTR)) return false;
      return clipLayoutInputs.get(el) !== clipLayoutKey(el);
    });
    const displayNoneLiftedToMeasureShown = clips
      .filter((el) => el.style.getPropertyValue("display") === "none")
      .map((el) => ({ el, priority: el.style.getPropertyPriority("display") }));
    for (const { el } of displayNoneLiftedToMeasureShown) el.style.removeProperty("display");
    for (const el of clips) {
      const tag = el.tagName.toLowerCase();
      const hasLegacyAnchoredDefaults =
        (el.style.top === "0px" || el.style.top === "0") &&
        (el.style.left === "0px" || el.style.left === "0") &&
        el.style.width === "100%" &&
        el.style.height === "100%";
      const hasCenteringTransform = /translate\(\s*-50%\s*,\s*-50%\s*\)/.test(el.style.transform);
      if (
        hasLegacyAnchoredDefaults &&
        hasCenteringTransform &&
        !el.hasAttribute("data-width") &&
        !el.hasAttribute("data-height")
      ) {
        const previousTop = el.style.top;
        const previousLeft = el.style.left;
        const previousWidth = el.style.width;
        const previousHeight = el.style.height;
        el.style.top = "";
        el.style.left = "";
        el.style.width = "";
        el.style.height = "";
        const clearedComputed = window.getComputedStyle(el);
        const cssProvidesClipLayout =
          clearedComputed.top !== "auto" ||
          clearedComputed.bottom !== "auto" ||
          clearedComputed.left !== "auto" ||
          clearedComputed.right !== "auto" ||
          clearedComputed.width !== "0px" ||
          clearedComputed.height !== "0px";
        if (!cssProvidesClipLayout) {
          el.style.top = previousTop;
          el.style.left = previousLeft;
          el.style.width = previousWidth;
          el.style.height = previousHeight;
        }
      }
      const computed = window.getComputedStyle(el);
      const computedPosition = computed.position;
      // Root-level timed clips should stack in the same viewport layer.
      // Relative positioning keeps clips in document flow and can push later
      // compositions below the viewport (eg. checkerboard-style overlays).
      const shouldForceAbsolute = computedPosition !== "absolute" && computedPosition !== "fixed";
      if (shouldForceAbsolute) {
        el.style.position = "absolute";
      }
      if (tag !== "audio") {
        const sizedByItsFile = tag === "img" || tag === "video";
        const forcedWidth = parseDimensionPx(el.getAttribute("data-width"));
        const forcedHeight = parseDimensionPx(el.getAttribute("data-height"));
        const hasMeaningfulComputedWidth = computed.width !== "0px" && computed.width !== "auto";
        const hasMeaningfulComputedHeight = computed.height !== "0px" && computed.height !== "auto";
        if (forcedWidth) {
          if (!el.style.width && !hasMeaningfulComputedWidth) {
            el.style.width = forcedWidth;
          }
        } else if (!sizedByItsFile && !el.style.width && computed.width === "0px") {
          el.style.width = "100%";
        }
        if (forcedHeight) {
          if (!el.style.height && !hasMeaningfulComputedHeight) {
            el.style.height = forcedHeight;
          }
        } else if (!sizedByItsFile && !el.style.height && computed.height === "0px") {
          el.style.height = "100%";
        }
      }
    }
    for (const { el, priority } of displayNoneLiftedToMeasureShown) {
      el.style.setProperty("display", "none", priority);
    }
    if (document.readyState === "complete")
      for (const el of clips) clipLayoutInputs.set(el, clipLayoutKey(el));
  };

  const createTimingResolver = (includeAuthoredTimingAttrs: boolean) =>
    createRuntimeStartTimeResolver({
      timelineRegistry: (window.__timelines ?? {}) as Record<
        string,
        RuntimeTimelineLike | undefined
      >,
      includeAuthoredTimingAttrs,
    });

  // `createRuntimeStartTimeResolver` memoizes starts and durations in WeakMaps,
  // but a resolver built per call throws those caches away before the second
  // lookup ever happens, so one pass re-walks every ancestor chain once per
  // element. `withTimingResolver` installs ONE resolver for the duration of a
  // synchronous callback; every resolve inside shares its caches.
  //
  // NEVER widen these into a single scope spanning a whole media pass.
  // `syncRuntimeMedia` calls `el.load()` on the seek-past-buffered-range retry
  // (media.ts), which synchronously resets `el.duration` to NaN, and
  // `resolveDurationForElement` reads `element.duration` (startResolver.ts). A
  // cache living across `refreshRuntimeMediaCache` -> `syncRuntimeMedia` ->
  // `syncTimedElementVisibility` would serve the pre-`load()` duration to a
  // post-`load()` read. Two scopes with the write in between is what makes that
  // impossible. Do not merge them.
  let activeTimingResolver: ReturnType<typeof createTimingResolver> | null = null;

  const withTimingResolver = <T>(fn: () => T): T => {
    const previous = activeTimingResolver;
    activeTimingResolver = createTimingResolver(true);
    try {
      return fn();
    } finally {
      activeTimingResolver = previous;
    }
  };

  // The installed resolver carries authored timing attrs; a caller that opts
  // out gets its own, exactly as before.
  const timingResolverFor = (includeAuthoredTimingAttrs: boolean) =>
    includeAuthoredTimingAttrs && activeTimingResolver
      ? activeTimingResolver
      : createTimingResolver(includeAuthoredTimingAttrs);

  const resolveStartForElement = (
    element: Element,
    fallback = 0,
    opts?: { includeAuthoredTimingAttrs?: boolean },
  ): number =>
    timingResolverFor(opts?.includeAuthoredTimingAttrs ?? true).resolveStartForElement(
      element,
      fallback,
    );

  const resolveDurationForElement = (
    element: Element,
    opts?: { includeAuthoredTimingAttrs?: boolean },
  ): number | null =>
    timingResolverFor(opts?.includeAuthoredTimingAttrs ?? true).resolveDurationForElement(element);

  const resolveMediaCompositionContext = (element: Element) => {
    const compositionRoot = element.closest("[data-composition-id]");
    const inheritedStart = compositionRoot ? resolveStartForElement(compositionRoot, 0) : null;
    const inheritedDuration = compositionRoot
      ? resolveDurationForElement(compositionRoot, { includeAuthoredTimingAttrs: true })
      : null;
    return { compositionRoot, inheritedStart, inheritedDuration };
  };

  const resolveMediaHostSlots = (element: Element) =>
    timingResolverFor(true).resolveHostSlotsForElement(element);

  /** A clip's own window from `start` and `data-duration`, cut by its in-point hosts. */
  const playedMediaWindow = (element: HTMLMediaElement, start: number) => {
    const duration = parseStrictFiniteTimingNumber(element.dataset.duration);
    const end = duration != null && duration > 0 ? start + duration : Infinity;
    return cutToHostSlots({ start, end }, resolveMediaHostSlots(element));
  };

  // Single owner: `createRuntimeStartTimeResolver` (startResolver.ts). The clip
  // manifest resolves media starts through the same method, so what the studio
  // draws and what the transport plays cannot drift apart.
  const resolveAbsoluteMediaStartSeconds = (element: Element): number =>
    timingResolverFor(true).resolveMediaStartForElement(element);

  window.__hfResolveMediaStartSeconds = resolveAbsoluteMediaStartSeconds;
  runtimeCleanupCallbacks.push(() => {
    if (window.__hfResolveMediaStartSeconds === resolveAbsoluteMediaStartSeconds) {
      delete window.__hfResolveMediaStartSeconds;
    }
  });

  const hasExternalCompositions = !!document.querySelector("[data-composition-src]");
  let hasInlineTemplateCompositions = false;
  {
    const candidates = document.querySelectorAll(
      "[data-composition-id]:not([data-composition-src])",
    );
    for (const el of candidates) {
      const cid = el.getAttribute("data-composition-id");
      if (cid && el.children.length === 0 && inlineMountTemplate(document, cid)) {
        hasInlineTemplateCompositions = true;
        break;
      }
    }
  }
  let externalCompositionsReady = !hasExternalCompositions && !hasInlineTemplateCompositions;

  const getTimelineDurationSeconds = (timeline: RuntimeTimelineLike | null): number | null => {
    const raw = readTimelineDurationSeconds(timeline);
    return raw == null ? null : Math.max(0, raw);
  };

  const isUsableTimelineDuration = (durationSeconds: number | null): durationSeconds is number =>
    typeof durationSeconds === "number" &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > MIN_VALID_TIMELINE_DURATION_SECONDS;

  type TimelineResolution = {
    timeline: RuntimeTimelineLike | null;
    selectedTimelineIds?: string[];
    selectedDurationSeconds?: number | null;
    mediaDurationFloorSeconds?: number | null;
    diagnostics?: {
      code: string;
      details: Record<string, string | number | boolean | null | string[]>;
    };
  };

  // Scope 3 of 3 (see `withTimingResolver`). Every media element resolves its
  // composition ancestry here, and this runs on every transport tick via
  // `getSafeTimelineDurationSeconds`, so it is the heaviest consumer of the
  // per-call resolvers.
  //
  // The scope sits HERE and not on `getSafeTimelineDurationSeconds`, which
  // would look like the tidier boundary: that function also calls
  // `timeline.duration()` (author-supplied GSAP) and every adapter's
  // `getInferredDurationSeconds()` (third-party runtimes). Foreign code inside
  // a cache scope can touch the DOM between two resolves. This loop is DOM
  // reads only, so nothing can change under it.
  const longestMediaWindow = (): ReturnType<typeof longestMediaWindowIn> => {
    const mediaNodes = Array.from(
      document.querySelectorAll("video[data-start], audio[data-start]"),
    ) as HTMLMediaElement[];
    // Checked before the scope opens: a composition with no timed media runs
    // this every tick, and it should not pay for a resolver it never uses.
    if (mediaNodes.length === 0) return null;
    return withTimingResolver(() =>
      longestMediaWindowIn(document, {
        mediaStart: resolveAbsoluteMediaStartSeconds,
        mediaDuration: resolveMediaElementDurationSeconds,
      }),
    );
  };

  const resolveAuthoredCompositionDurationFloorSeconds = (): number | null => {
    const rootEl = resolveRootCompositionElement();
    if (!rootEl) return null;
    const timelines = (window.__timelines ?? {}) as Record<string, RuntimeTimelineLike | undefined>;
    const startResolver = createRuntimeStartTimeResolver({
      timelineRegistry: timelines,
      includeAuthoredTimingAttrs: true,
    });
    // getSafeTimelineDurationSeconds returns the declared length first; here it only sizes the
    // stand-in timeline that resolveRootTimelineFromDocument builds for a root timeline with no
    // length.
    return resolveAuthoredCompositionFloorSeconds(rootEl, startResolver);
  };

  /** The last-resort length: the latest end among the root's timed clips, used only when no
   *  timeline, floor or caller-supplied length exists. Pending media is counted, not guessed. */
  // Lottie registers its animations from author scripts, often after the runtime is ready, and
  // nothing in the DOM says when: a loaded library means a length that is still pending.
  const hasLottieLibrary = (): boolean => {
    const lottieWindow = window as Window & { lottie?: unknown; DotLottie?: unknown };
    return Boolean(lottieWindow.lottie || lottieWindow.DotLottie);
  };
  const resolveContentDerivedDuration = () => {
    const rootEl = resolveRootCompositionElement();
    if (!rootEl)
      return resolveCompositionDuration({ authoredDurationSeconds: null, clipEndsSeconds: [] });
    const startResolver = createRuntimeStartTimeResolver({
      timelineRegistry: (window.__timelines ?? {}) as Record<
        string,
        RuntimeTimelineLike | undefined
      >,
      includeAuthoredTimingAttrs: true,
    });
    return resolveContentDerivedDurationFor(rootEl, startResolver, {
      unregisteredLottie: hasLottieLibrary(),
    });
  };

  let contentDerivedCache: {
    revision: number;
    result: ReturnType<typeof resolveContentDerivedDuration>;
  } | null = null;
  /** Cached per timing revision like the floors; the render path never reads a cache. */
  const readContentDerivedDuration = () => {
    if (renderCaptureSeekStarted) return resolveContentDerivedDuration();
    const revision = readCompositionTimingRevision();
    if (contentDerivedCache?.revision !== revision) {
      contentDerivedCache = { revision, result: resolveContentDerivedDuration() };
    }
    return contentDerivedCache.result;
  };

  /** Which input set the composition's length; a media clip is named by tag, src and whether it is trimmed. */
  const publishLengthSource = (from: CompositionLengthFrom, media: HTMLMediaElement | null) => {
    window.__hf = window.__hf || {};
    window.__hf.lengthSource = media
      ? {
          from: "media",
          tag: media.tagName.toLowerCase(),
          src: unproxiedSrc(media) ?? media.currentSrc ?? "",
          trimmed: media.hasAttribute("data-duration") || media.hasAttribute("data-end"),
        }
      : { from };
  };

  /** Carries how a length that no timeline supplied was found, for render telemetry. */
  const publishDerivedDuration = (result: ReturnType<typeof resolveCompositionDuration>) => {
    window.__hf = window.__hf || {};
    window.__hf.durationSource = {
      source: result.source,
      seconds: result.seconds,
      pendingClips: result.pendingClips,
    };
    if (result.source !== "derived") return;
    postRuntimeDiagnosticOnce(
      "composition_duration_derived",
      { source: result.source, seconds: result.seconds, pendingClips: result.pendingClips },
      `composition_duration_derived:${result.seconds}`,
    );
  };

  const resolveMediaDurationFloor = (): { seconds: number; element: HTMLMediaElement } | null => {
    const longest = longestMediaWindow();
    return longest && resolveMediaDurationFloorSeconds(longest.seconds) !== null ? longest : null;
  };

  const resolveMediaDurationFloorSeconds = (mediaWindowDuration: number | null): number | null => {
    if (
      typeof mediaWindowDuration !== "number" ||
      !Number.isFinite(mediaWindowDuration) ||
      mediaWindowDuration <= MIN_VALID_TIMELINE_DURATION_SECONDS
    ) {
      return null;
    }
    return mediaWindowDuration;
  };

  const resolveMinCandidateDurationSeconds = (mediaDurationFloorSeconds: number | null): number => {
    if (!isUsableTimelineDuration(mediaDurationFloorSeconds)) {
      return MIN_VALID_TIMELINE_DURATION_SECONDS;
    }
    return Math.max(
      MIN_VALID_TIMELINE_DURATION_SECONDS,
      mediaDurationFloorSeconds * TIMELINE_FLOOR_COVERAGE_RATIO,
    );
  };

  // Non-GSAP runtimes (CSS, WAAPI, Lottie) have no window.__timelines entry
  // and thus no authored source of truth for total duration. Adapters that
  // implement getInferredDurationSeconds() report the longest end time they
  // can discover from their own animations (see runtime/types.ts). Folding
  // that into the duration floor here — the same mechanism data-duration and
  // media windows already use — makes data-duration optional wherever the
  // runtime can figure the duration out on its own, instead of hard-failing
  // capture with "Composition has zero duration".
  const resolveAdapterDurationFloorSeconds = (oneCycle = false): number | null => {
    let maxSeconds = 0;
    for (const adapter of state.deterministicAdapters) {
      const getter = oneCycle
        ? adapter.getAnimationCycleEndSeconds
        : adapter.getInferredDurationSeconds;
      if (typeof getter !== "function") continue;
      let inferred: number | null = null;
      try {
        inferred = getter();
      } catch (err) {
        swallow("runtime.init.adapterDuration", err);
      }
      if (typeof inferred === "number" && Number.isFinite(inferred) && inferred > 0) {
        maxSeconds = Math.max(maxSeconds, inferred);
      }
    }
    return maxSeconds > MIN_VALID_TIMELINE_DURATION_SECONDS ? maxSeconds : null;
  };

  // Flips true on the first renderSeek call — the render/producer capture
  // protocol's signal that it has started deterministically driving frames.
  // One-way for this page lifetime; every producer render gets a fresh runtime.
  // See scheduleMetadataDurationHydration for why this gates the async
  // metadata rebind off once set, and resolveDurationFloors for why the
  // derived-duration cache is bypassed entirely once it is set.
  let renderCaptureSeekStarted = false;
  let deferredGpuSeekTime: number | null = null;

  /**
   * An export render is driving frames deterministically.
   *
   * The PAIR, never `renderCaptureSeekStarted` alone: `renderSeek` is also what
   * Studio's own preview falls back to for overhanging timelines
   * (`playbackAdapter.createStaticSeekPlaybackAdapter`), so the flag alone
   * latches on the first Studio scrub of such a project and stays true for the
   * rest of that session. `__HF_EXPORT_RENDER_SEEK_CONFIG` is injected by the
   * producer's page script before a single frame is driven, so the pair is
   * true for a real render and nothing else.
   *
   * Two callers rely on this being one decision with one owner: the async
   * metadata rebind, which must not race the capture loop, and the transport
   * loop, which must not park while a render is in charge of frames.
   */
  const isExportRenderDrivingFrames = (): boolean =>
    renderCaptureSeekStarted && window.__HF_EXPORT_RENDER_SEEK_CONFIG != null;

  const isStillCaptureDrivingFrames = (): boolean =>
    renderCaptureSeekStarted && window.__HF_REPLAY_SKIPPED_FRAMES === true;

  // The media and authored-composition duration floors are derived from the
  // DOM and the timeline registry — never from the playhead — so they change
  // only when the composition changes. transportTick asks for them on EVERY
  // animation frame, and deriving them scans every media element and walks
  // each one's composition ancestry, which is the largest single cost of a
  // paused, untouched editor. Derive once and reuse until an input changes.
  //
  // Every input that can change the answer, and the signal that catches it:
  //   - timing attributes edited (Studio live editing, variables re-applied,
  //     the runtime's own autostamping)      -> MutationObserver, attribute filter below
  //   - media or timed elements added/removed (nested compositions mount
  //     asynchronously, well after init)     -> MutationObserver, childList + subtree
  //   - media metadata arriving or being reset (`el.load()` puts `duration`
  //     back to NaN) — no DOM mutation at all -> capture-phase media events below
  //   - a timeline registered, or an existing one's duration changing, in
  //     `window.__timelines` (a plain object, not observable) -> registry
  //     signature compared on read
  // The bias is deliberate: a redundant derivation is a missed optimisation,
  // a missed one is a wrong duration.
  type DurationFloors = {
    media: number | null;
    mediaElement: HTMLMediaElement | null;
    authoredComposition: number | null;
  };
  const DURATION_FLOOR_INPUT_ATTRIBUTES = [
    "data-start",
    "data-duration",
    "data-end",
    "data-composition-id",
    "data-composition-src",
    "data-composition-file",
    "data-root",
    "data-hf-authored-duration",
    "data-hf-authored-end",
    "data-hf-auto-start",
    "muted",
    MEDIA_START_BASIS_ATTR,
    "data-playback-rate",
    "data-automation",
    "loop",
    "data-playback-start",
    "data-media-start",
    // `data-start` may be an expression referencing another element by id, and
    // a media element's `duration` follows its source.
    "id",
    "src",
  ];
  // Sizing inputs too: postTimeline applies them, and it runs when this revision moves.
  const COMPOSITION_TIMING_ATTRIBUTES = [
    ...DURATION_FLOOR_INPUT_ATTRIBUTES,
    "data-width",
    "data-height",
  ];
  const recordsMoveTiming = createTimingRecordFilter(COMPOSITION_TIMING_ATTRIBUTES);
  const MEMBERSHIP_ATTRIBUTES = ["data-hidden"];
  const recordsMoveMembership = createRecordFilter(
    MEMBERSHIP_ATTRIBUTES.map((name) => `[${name}]`).join(","),
  );
  const COMPOSITION_TIMING_MEDIA_EVENTS = ["loadedmetadata", "durationchange", "emptied"] as const;
  let durationFloorsCache: DurationFloors | null = null;
  let durationFloorsRevision = -1;
  let timelineRegistrySignature: string | null = null;
  let registrySignatureReadAtMs = Number.NEGATIVE_INFINITY;
  let compositionTimingObserver: MutationObserver | null = null;

  // Bumped whenever anything above can have moved a clip's window. Two caches
  // read it: the duration floors, and the media clip index below. It is a
  // counter rather than a per-cache flag because DRAINING the observer is what
  // detects a change, and only the first reader in a task gets the records — a
  // second cache checking for itself would be told nothing changed.
  let compositionTimingRevision = 0;

  const queryCache = new Map<string, Element[]>();
  const queryForTransport = (selector: string): Element[] => {
    if (!compositionTimingObserver || renderCaptureSeekStarted)
      return Array.from(document.querySelectorAll(selector));
    takeTimingRecords(compositionTimingObserver.takeRecords());
    const cached = queryCache.get(selector);
    if (cached) return cached;
    const nodes = Array.from(document.querySelectorAll(selector));
    queryCache.set(selector, nodes);
    return nodes;
  };

  // Restarts the transport loop when it has parked itself (see
  // `scheduleNextTransportFrame`). Held as a reassignable binding because the
  // invalidation hooks below are installed long before the transport exists,
  // and reaching forward into its `const` would be a temporal-dead-zone throw
  // during init.
  let wakeTransport: () => void = () => {};

  const timelineWait = createTimelinePostWait(
    (video) => needsCopy(video),
    () => postTimeline(),
  );
  runtimeCleanupCallbacks.push(timelineWait.cancel);
  const invalidateCompositionTimingCaches = () => {
    timelineWait.refresh();
    compositionTimingRevision += 1;
    queryCache.clear();
    // The same records that stale the duration caches are what a parked
    // transport is waiting for: a timing attribute edited, a sub-composition
    // mounted, media metadata arriving. One signal, two readers.
    wakeTransport();
  };

  const takeTimingRecords = (records: readonly MutationRecord[]) => {
    const timing = records.filter(
      (record) =>
        record.type !== "attributes" || !MEMBERSHIP_ATTRIBUTES.includes(record.attributeName ?? ""),
    );
    if (recordsMoveTiming(timing)) invalidateCompositionTimingCaches();
    else if (recordsMoveMembership(records)) queryCache.clear();
  };

  const deriveDurationFloors = (): DurationFloors => {
    const media = resolveMediaDurationFloor();
    return {
      media: media?.seconds ?? null,
      mediaElement: media?.element ?? null,
      authoredComposition: resolveAuthoredCompositionDurationFloorSeconds(),
    };
  };

  const readTimelineRegistrySignature = (): string => {
    const timelines = (window.__timelines ?? {}) as Record<string, RuntimeTimelineLike | undefined>;
    let signature = "";
    for (const timelineId of Object.keys(timelines)) {
      const timeline = timelines[timelineId];
      if (!timeline) continue;
      signature += `${timelineId}=${getTimelineDurationSeconds(timeline) ?? "?"};`;
    }
    return signature;
  };

  const invalidateOnMediaTimingEvent = (event: Event) => {
    const target = event.target;
    if (isMediaElement(target)) rememberSourceLength(target);
    if (isMediaElement(target) && lengthIsAuthored(target)) return;
    invalidateCompositionTimingCaches();
  };

  const invalidateOnDefaultRate = ({ target }: Event) => {
    if (!isMediaElement(target)) return;
    const kept = mediaClipIndex?.clips.find(({ el }) => el === target);
    if (kept && kept.playbackRate !== readElementPlaybackRate(target))
      invalidateCompositionTimingCaches();
  };

  const withoutOwnTimingRecords = (el: Element, write: () => void) => {
    const pending = compositionTimingObserver?.takeRecords() ?? [];
    write();
    const ours = compositionTimingObserver?.takeRecords() ?? [];
    takeTimingRecords([...pending, ...ours.filter((record) => record.target !== el)]);
  };

  const withoutOwnCompositionRecords = (write: () => void) => {
    const pending = compositionTimingObserver?.takeRecords() ?? [];
    write();
    compositionTimingObserver?.takeRecords();
    takeTimingRecords(pending);
  };

  const watchCompositionTimingInputs = () => {
    if (compositionTimingObserver || typeof MutationObserver === "undefined") return;
    compositionTimingObserver = new MutationObserver(takeTimingRecords);
    compositionTimingObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [...COMPOSITION_TIMING_ATTRIBUTES, ...MEMBERSHIP_ATTRIBUTES],
    });
    // Media duration changes are published as events, not DOM mutations, and
    // they do not bubble — so listen in the capture phase, which reaches every
    // media element including ones added long after this binds.
    for (const eventType of COMPOSITION_TIMING_MEDIA_EVENTS) {
      document.addEventListener(eventType, invalidateOnMediaTimingEvent, true);
    }
    document.addEventListener("ratechange", invalidateOnDefaultRate, true);
    runtimeCleanupCallbacks.push(() => {
      compositionTimingObserver?.disconnect();
      compositionTimingObserver = null;
      invalidateCompositionTimingCaches();
      for (const eventType of COMPOSITION_TIMING_MEDIA_EVENTS) {
        document.removeEventListener(eventType, invalidateOnMediaTimingEvent, true);
      }
      document.removeEventListener("ratechange", invalidateOnDefaultRate, true);
    });
  };
  rootCompositionCacheReady = true;

  /**
   * The current revision, after taking every signal that could have moved it.
   * Call this exactly once per read, and compare it with the revision a cache
   * was built at.
   */
  const readCompositionTimingRevision = (): number => {
    watchCompositionTimingInputs();
    // MutationObserver records are delivered in a microtask, so a caller that
    // edits a timing attribute and reads a window back in the SAME synchronous
    // block would otherwise be served the pre-edit value. Draining the queue
    // here makes the caches correct within a task, not just across tasks.
    // Taking the records suppresses the callback for them, which is exactly
    // equivalent since the callback only bumps the revision.
    if (compositionTimingObserver) takeTimingRecords(compositionTimingObserver.takeRecords());
    // `window.__timelines` is a plain object: no MutationObserver and no event
    // can see a composition script registering into it or lengthening what it
    // already registered, so its shape is polled like everything else no
    // observer sees: on every read paused, on the playing poll timer playing.
    const now = Date.now();
    if (!clock.isPlaying() || now - registrySignatureReadAtMs >= PLAYING_POLL_INTERVAL_MS) {
      registrySignatureReadAtMs = now;
      const signature = readTimelineRegistrySignature();
      if (signature !== timelineRegistrySignature) {
        timelineRegistrySignature = signature;
        invalidateCompositionTimingCaches();
      }
    }
    return compositionTimingRevision;
  };

  /**
   * `revision` lets a caller that has ALREADY read the revision in this task
   * hand it over instead of paying for a second read. Reading is not free —
   * it rebuilds a signature over every registered timeline — and it is also
   * what DRAINS the observer, so a second read in the same task is told
   * nothing changed and the work is pure duplication.
   */
  const resolveDurationFloors = (revision?: number): DurationFloors => {
    // The render path never reads a cached floor. Capture depends on the exact
    // duration and a frame that rendered against a wrong one cannot be
    // recovered, so it pays the full derivation on every frame exactly as
    // before — a correct slow render beats a fast wrong one.
    if (renderCaptureSeekStarted) return deriveDurationFloors();
    revision ??= readCompositionTimingRevision();
    if (durationFloorsCache && durationFloorsRevision === revision) return durationFloorsCache;
    durationFloorsRevision = revision;
    durationFloorsCache = deriveDurationFloors();
    return durationFloorsCache;
  };

  const getSafeTimelineDurationSeconds = (
    timeline: RuntimeTimelineLike | null,
    fallback = 0,
    timingRevision?: number,
  ): number => {
    let derivedDuration: ReturnType<typeof resolveContentDerivedDuration> | null = null;
    let mediaElement: HTMLMediaElement | null = null;
    const length = resolveCompositionLength({
      declared: parseStrictFiniteTimingNumber(
        resolveRootCompositionElement()?.getAttribute("data-duration"),
      ),
      timeline: () => getTimelineDurationSeconds(timeline),
      floors: () => {
        const floors = resolveDurationFloors(timingRevision);
        const { media, authoredComposition } = floors;
        mediaElement = floors.mediaElement;
        // Deliberately NOT cached: adapters infer their duration from live animation objects
        // (CSS/WAAPI/Lottie), which can change without any DOM mutation to observe.
        return [media, authoredComposition, resolveAdapterDurationFloorSeconds()];
      },
      fallback,
      derived: () => {
        derivedDuration = readContentDerivedDuration();
        return derivedDuration.seconds ?? 0;
      },
    });
    // The published source describes only a length that was derived; any other source clears it.
    if (derivedDuration) publishDerivedDuration(derivedDuration);
    else if (window.__hf?.durationSource) delete window.__hf.durationSource;
    publishLengthSource(length.from, length.floorIndex === 0 ? mediaElement : null);
    return length.seconds;
  };

  // Sub-composition timelines the runtime nested into the root: the host composition id, and where.
  const autoNested = new WeakMap<object, { hostId: string; parent: unknown; at: number }>();
  // The composite that holds the children of a root with no timeline, and how many it holds.
  let missingRootComposite: { timeline: RuntimeTimelineLike; size: number } | null = null;
  // Roots the runtime built. One it no longer holds would stay on GSAP's global timeline with all it last held.
  const builtRoots = new Set<RuntimeTimelineLike>();
  const dropUnusedBuiltRoots = () => {
    for (const root of builtRoots) {
      if (root === state.capturedTimeline || root === missingRootComposite?.timeline) continue;
      builtRoots.delete(root);
      (root as { kill?: () => void }).kill?.();
    }
  };

  type RestingScene = { timeline: RuntimeTimelineLike; at: number };
  const restingWhereTransportPutIt = (timeline: RuntimeTimelineLike): RestingScene[] => {
    const at = sceneRestingAt(timeline);
    try {
      const rests =
        at !== undefined &&
        (timeline.paused as () => unknown)() === true &&
        Math.abs(Number(timeline.totalTime?.()) - at) < 1e-4;
      return rests ? [{ timeline, at }] : [];
    } catch {
      return [];
    }
  };
  const restAgain = ({ timeline, at }: RestingScene): void => {
    try {
      timeline.pause();
      timeline.totalTime?.(at);
    } catch (err) {
      swallow("runtime.init.restAgain", err);
    }
  };

  const durationFloorRoots = new WeakMap<RuntimeTimelineLike, RuntimeTimelineLike | null>();
  const createDurationFloorTimeline = (
    durationSeconds: number,
    existingRootTimeline: RuntimeTimelineLike | null,
  ): RuntimeTimelineLike | null => {
    if (!isUsableTimelineDuration(durationSeconds)) return null;
    const gsapApi = window.gsap;
    if (!gsapApi || typeof gsapApi.timeline !== "function") return null;
    const fallbackTimeline = gsapApi.timeline({ paused: true }) as RuntimeTimelineLike;
    builtRoots.add(fallbackTimeline);
    const withTween = fallbackTimeline as RuntimeTimelineLike & {
      to?: (target: object, vars: { duration?: number; data?: string }) => unknown;
    };
    if (typeof withTween.to === "function") {
      try {
        withTween.to({}, { duration: durationSeconds, data: RUNTIME_FILLER });
      } catch (err) {
        // no-op; if tween creation fails, caller will discard by unusable duration
        swallow("runtime.init.site3", err);
      }
    }
    if (!isUsableTimelineDuration(getTimelineDurationSeconds(fallbackTimeline))) {
      builtRoots.delete(fallbackTimeline);
      (fallbackTimeline as { kill?: () => void }).kill?.();
      return null;
    }
    if (existingRootTimeline) {
      try {
        fallbackTimeline.add(existingRootTimeline, 0);
      } catch (err) {
        swallow("runtime.init.site2", err);
      }
      // A paused child never renders under its parent's seek; the wrapper drives it now.
      ensureChildCandidatesActive(
        nestedCandidates(fallbackTimeline, [{ timeline: existingRootTimeline }]),
      );
    }
    durationFloorRoots.set(fallbackTimeline, existingRootTimeline);
    return fallbackTimeline;
  };
  // Read back from the parent rather than trusting add(): a child the parent
  // does not hold stays on GSAP's global ticker, where unpaused means free-running.
  const nestedCandidates = <C extends { timeline: RuntimeTimelineLike }>(
    parent: RuntimeTimelineLike | null,
    candidates: C[],
  ): C[] => {
    if (!parent || typeof parent.getChildren !== "function") return [];
    try {
      const held = parent.getChildren(true, true, true);
      return Array.isArray(held)
        ? candidates.filter((c) => held.includes(gsapTimelineOf(c.timeline)))
        : [];
    } catch {
      return [];
    }
  };
  const ensureChildCandidatesActive = (
    candidates: Array<{ timeline: RuntimeTimelineLike }>,
  ): void => {
    for (const candidate of candidates) {
      const timelineWithPaused = candidate.timeline as RuntimeTimelineLike & {
        paused?: (value?: boolean) => unknown;
      };
      if (typeof timelineWithPaused.paused !== "function") continue;
      try {
        timelineWithPaused.paused(false);
      } catch (err) {
        // keep runtime resilient against timeline API quirks
        swallow("runtime.init.site5", err);
      }
    }
  };

  const resolveRootTimelineFromDocument = (): TimelineResolution => {
    const timelines = (window.__timelines ?? {}) as Record<string, RuntimeTimelineLike | undefined>;
    for (const timeline of Object.values(timelines)) {
      try {
        if (timeline) stopPutOffWrites(timeline);
      } catch (err) {
        swallow("runtime.init.site18", err);
      }
    }
    // DX fallback (#6): when the root timeline cannot be resolved by id but
    // EXACTLY ONE usable timeline is registered, bind it rather than silently
    // rendering the frozen t=0 DOM. Safe because with a single registered
    // timeline there is no ambiguity about which one is the composition's
    // root. Multiple registered → ambiguous, so we still return null and let
    // the loud warning fire.
    const resolveSoleTimelineFallback = (reason: string): TimelineResolution => {
      const usable = Object.entries(timelines).filter(
        (entry): entry is [string, RuntimeTimelineLike] =>
          !!entry[1] && typeof entry[1].play === "function" && typeof entry[1].pause === "function",
      );
      if (usable.length !== 1) return { timeline: null };
      const sole = usable[0];
      if (!sole) return { timeline: null };
      const [soleId, soleTimeline] = sole;
      return {
        timeline: soleTimeline,
        selectedTimelineIds: [soleId],
        selectedDurationSeconds: getTimelineDurationSeconds(soleTimeline),
        diagnostics: {
          code: "root_timeline_sole_registered_fallback",
          details: { reason, soleTimelineId: soleId },
        },
      };
    };
    const startResolver = createRuntimeStartTimeResolver({
      timelineRegistry: timelines,
      includeAuthoredTimingAttrs: true,
    });
    const {
      media: mediaDurationFloorSeconds,
      authoredComposition: authoredCompositionDurationFloorSeconds,
    } = resolveDurationFloors();
    const durationFloorSeconds =
      Math.max(mediaDurationFloorSeconds ?? 0, authoredCompositionDurationFloorSeconds ?? 0) ||
      null;
    const minCandidateDurationSeconds = resolveMinCandidateDurationSeconds(durationFloorSeconds);
    const resolveCompositionStartSeconds = (compositionId: string): number => {
      const node = document.querySelector(
        `[data-composition-id="${CSS.escape(compositionId)}"]`,
      ) as Element | null;
      if (!node) return 0;
      return startResolver.resolveStartForElement(node, 0);
    };
    const nestAtHostStart = (
      parent: RuntimeTimelineLike,
      candidate: { compositionId: string; timeline: RuntimeTimelineLike },
    ): void => {
      const at = resolveCompositionStartSeconds(candidate.compositionId);
      parent.add(candidate.timeline, at);
      autoNested.set(gsapTimelineOf(candidate.timeline), {
        hostId: candidate.compositionId,
        parent,
        at,
      });
    };
    /** Placed by the runtime in `root` and still there; under another root a re-run script owns its place. */
    const placedIn = (
      root: RuntimeTimelineLike,
      candidate: { compositionId: string; timeline: RuntimeTimelineLike },
    ) => {
      const nested = gsapTimelineOf(candidate.timeline) as RuntimeTimelineChildLike;
      const placed = autoNested.get(nested);
      return placed && placed.parent === root && nested.parent === gsapTimelineOf(root)
        ? placed
        : null;
    };
    const atHostStart = (placed: { at: number }, candidate: { compositionId: string }) =>
      Math.abs(placed.at - resolveCompositionStartSeconds(candidate.compositionId)) < 1e-6;
    const followHostStart = (
      root: RuntimeTimelineLike,
      candidate: { compositionId: string; timeline: RuntimeTimelineLike },
    ): boolean => {
      const placed = placedIn(root, candidate);
      if (!placed || atHostStart(placed, candidate)) return false;
      // GSAP takes a child out of its parent before adding it; the rebind's unpause aligns it to the root.
      nestAtHostStart(root, candidate);
      return true;
    };
    const createCompositeTimelineFromCandidates = (
      candidates: Array<{
        compositionId: string;
        timeline: RuntimeTimelineLike;
        durationSeconds: number;
      }>,
    ): RuntimeTimelineLike | null => {
      const gsapApi = window.gsap;
      if (!gsapApi || typeof gsapApi.timeline !== "function") return null;
      const compositeTimeline = gsapApi.timeline({ paused: true }) as RuntimeTimelineLike;
      builtRoots.add(compositeTimeline);
      const resting = candidates.flatMap(({ timeline }) => restingWhereTransportPutIt(timeline));
      for (const candidate of candidates) nestAtHostStart(compositeTimeline, candidate);
      // GSAP leaves paused children out of the duration it caches, so it is read while they are active.
      ensureChildCandidatesActive(nestedCandidates(compositeTimeline, candidates));
      getTimelineDurationSeconds(compositeTimeline);
      resting.forEach(restAgain);
      return compositeTimeline;
    };
    const addMissingChildCandidatesToRootTimeline = (
      rootTimeline: RuntimeTimelineLike,
      candidates: Array<{
        compositionId: string;
        timeline: RuntimeTimelineLike;
        durationSeconds: number;
      }>,
    ): { addedIds: string[]; nested: typeof candidates; resting: RestingScene[] } => {
      const rootWithChildren = rootTimeline as RuntimeTimelineLike & {
        getChildren?: (...args: unknown[]) => unknown[];
      };
      const none = { addedIds: [], nested: [], resting: [] };
      if (typeof rootWithChildren.getChildren !== "function") return none;
      try {
        const existingChildren = rootWithChildren.getChildren(true, true, true) ?? [];
        if (!Array.isArray(existingChildren)) return none;
        const addedIds: string[] = [];
        const movedIds: string[] = [];
        for (const candidate of candidates) {
          if (existingChildren.includes(gsapTimelineOf(candidate.timeline))) {
            if (followHostStart(rootTimeline, candidate)) movedIds.push(candidate.compositionId);
            continue;
          }
          try {
            nestAtHostStart(rootTimeline, candidate);
            addedIds.push(candidate.compositionId);
          } catch (err) {
            // ignore broken child add attempts
            swallow("runtime.init.site4", err);
          }
        }
        const nested = nestedCandidates(rootTimeline, candidates);
        const resting = nested
          .filter(({ compositionId }) => !movedIds.includes(compositionId))
          .flatMap(({ timeline }) => restingWhereTransportPutIt(timeline));
        return { addedIds, nested, resting };
      } catch {
        return none;
      }
    };
    const rootCompositionNode = resolveRootCompositionElement();
    const rootCompositionId = rootCompositionNode?.getAttribute("data-composition-id") ?? null;
    if (!rootCompositionId) {
      return resolveSoleTimelineFallback("root_missing_composition_id");
    }
    const rootTimeline = timelines[rootCompositionId] ?? null;
    const collectRootChildCandidates = (): Array<{
      compositionId: string;
      timeline: RuntimeTimelineLike;
      durationSeconds: number;
    }> => {
      if (!rootCompositionNode) return [];
      const seen = new Set<string>();
      const childNodes = Array.from(rootCompositionNode.querySelectorAll("[data-composition-id]"));
      const candidates: Array<{
        compositionId: string;
        timeline: RuntimeTimelineLike;
        durationSeconds: number;
      }> = [];
      for (const childNode of childNodes) {
        const childId = childNode.getAttribute("data-composition-id");
        if (!childId || childId === rootCompositionId) continue;
        if (seen.has(childId)) continue;
        seen.add(childId);
        const candidateTimeline = timelines[childId] ?? null;
        if (!candidateTimeline) continue;
        if (
          typeof candidateTimeline.play !== "function" ||
          typeof candidateTimeline.pause !== "function"
        ) {
          continue;
        }
        const candidateDuration = getTimelineDurationSeconds(candidateTimeline);
        candidates.push({
          compositionId: childId,
          timeline: candidateTimeline,
          durationSeconds: candidateDuration ?? 0,
        });
      }
      return candidates;
    };
    const rootChildCandidates = collectRootChildCandidates();
    if (rootTimeline) {
      // Only a child the root actually holds may run unpaused: the paused root
      // drives it. A standalone registry child is re-seeked by the transport and
      // must stay paused, or it free-runs on the global ticker while paused.
      const nesting =
        rootChildCandidates.length > 0
          ? addMissingChildCandidatesToRootTimeline(rootTimeline, rootChildCandidates)
          : { addedIds: [], nested: [], resting: [] };
      const autoNestedChildren = nesting.addedIds;
      ensureChildCandidatesActive(nesting.nested);
      // Mark children as bound so the polling loop stops re-resolving
      if (
        rootChildCandidates.length > 0 ||
        !document.querySelector(
          "[data-composition-id]:not([data-composition-id='" + rootCompositionId + "'])",
        )
      ) {
        childrenBound = true;
      }

      // Force GSAP to render the current frame so child animations show their correct state.
      // Without this, children added after the root was created may still show initial styles.
      if (autoNestedChildren.length > 0) {
        try {
          seekGsapTimeline(rootTimeline, rootTimeline.time(), false);
        } catch {
          /* ignore */
        }
      }
      dropRuntimeFillers(rootTimeline);
      const rootDurationSeconds = getTimelineDurationSeconds(rootTimeline);
      // Unpausing moved them to the root's second, without in-point and rate; the length needed them unpaused.
      nesting.resting.forEach(restAgain);
      if (!isUsableTimelineDuration(rootDurationSeconds) && rootChildCandidates.length > 0) {
        const selectedTimelineIds = rootChildCandidates.map((candidate) => candidate.compositionId);
        const compositeTimeline = createCompositeTimelineFromCandidates(rootChildCandidates);
        const compositeDurationSeconds = getTimelineDurationSeconds(compositeTimeline);
        if (compositeTimeline && isUsableTimelineDuration(compositeDurationSeconds)) {
          return {
            timeline: compositeTimeline,
            selectedTimelineIds,
            selectedDurationSeconds: compositeDurationSeconds,
            mediaDurationFloorSeconds,
            diagnostics: {
              code: "root_timeline_unusable_fallback",
              details: {
                rootCompositionId,
                rootDurationSeconds,
                fallbackKind: "composite_by_root_children",
                minCandidateDurationSeconds,
                selectedDurationSeconds: compositeDurationSeconds,
                mediaDurationFloorSeconds,
                authoredCompositionDurationFloorSeconds,
                selectedTimelineIds,
                autoNestedChildren,
              },
            },
          };
        }
        const durationFloorTimeline = createDurationFloorTimeline(
          durationFloorSeconds ?? 0,
          rootTimeline,
        );
        const floorTimelineDurationSeconds = getTimelineDurationSeconds(durationFloorTimeline);
        if (durationFloorTimeline && isUsableTimelineDuration(floorTimelineDurationSeconds)) {
          return {
            timeline: durationFloorTimeline,
            selectedTimelineIds: [rootCompositionId],
            selectedDurationSeconds: floorTimelineDurationSeconds,
            mediaDurationFloorSeconds,
            diagnostics: {
              code: "root_timeline_unusable_media_floor_fallback",
              details: {
                rootCompositionId,
                rootDurationSeconds,
                fallbackKind: "media_duration_floor",
                mediaDurationFloorSeconds,
                authoredCompositionDurationFloorSeconds,
                selectedDurationSeconds: floorTimelineDurationSeconds,
                selectedTimelineIds: [rootCompositionId],
                autoNestedChildren,
              },
            },
          };
        }
      }
      if (!isUsableTimelineDuration(rootDurationSeconds) && rootChildCandidates.length === 0) {
        const durationFloorTimeline = createDurationFloorTimeline(
          durationFloorSeconds ?? 0,
          rootTimeline,
        );
        const floorTimelineDurationSeconds = getTimelineDurationSeconds(durationFloorTimeline);
        if (durationFloorTimeline && isUsableTimelineDuration(floorTimelineDurationSeconds)) {
          return {
            timeline: durationFloorTimeline,
            selectedTimelineIds: [rootCompositionId],
            selectedDurationSeconds: floorTimelineDurationSeconds,
            mediaDurationFloorSeconds,
            diagnostics: {
              code: "root_timeline_unusable_media_floor_fallback",
              details: {
                rootCompositionId,
                rootDurationSeconds,
                fallbackKind: "media_duration_floor",
                mediaDurationFloorSeconds,
                authoredCompositionDurationFloorSeconds,
                selectedDurationSeconds: floorTimelineDurationSeconds,
                selectedTimelineIds: [rootCompositionId],
              },
            },
          };
        }
      }
      // If the authored composition schedule meaningfully exceeds the captured
      // GSAP timeline, extend the timeline in-place with a zero-duration no-op
      // tween. Studio previews can inline only part of the timeline registry
      // while preserving the full host schedule in data-hf-authored-duration.
      const rootDeclaredDur = parseStrictFiniteTimingNumber(
        rootCompositionNode?.getAttribute("data-duration"),
      );
      const rootDurationFloorSeconds = Math.max(
        isUsableTimelineDuration(rootDeclaredDur) ? rootDeclaredDur : 0,
        authoredCompositionDurationFloorSeconds ?? 0,
      );
      if (rootDurationFloorSeconds > 0) {
        if (
          isUsableTimelineDuration(rootDurationFloorSeconds) &&
          isUsableTimelineDuration(rootDurationSeconds) &&
          // Only pad when the gap is meaningful (>= 0.5s) to avoid floating-point
          // false positives on compositions whose GSAP duration is already close
          // to data-duration.
          rootDurationFloorSeconds >= rootDurationSeconds + 0.5
        ) {
          const tlWithTo = rootTimeline as RuntimeTimelineLike & {
            to?: (
              target: object,
              vars: { duration: number; data: string },
              position: number,
            ) => unknown;
          };
          if (typeof tlWithTo.to === "function") {
            try {
              // Placing a zero-duration tween at the floor extends
              // timeline.duration() to exactly that point.
              tlWithTo.to({}, { duration: 0, data: RUNTIME_FILLER }, rootDurationFloorSeconds);
            } catch (err) {
              // keep runtime resilient
              swallow("runtime.init.site6", err);
            }
          }
          const newDur = getTimelineDurationSeconds(rootTimeline);
          if (isUsableTimelineDuration(newDur)) {
            return {
              timeline: rootTimeline,
              selectedTimelineIds: [rootCompositionId],
              selectedDurationSeconds: newDur,
              mediaDurationFloorSeconds,
              diagnostics: {
                code: "root_timeline_padded_to_declared_duration",
                details: {
                  rootCompositionId,
                  rootDurationSeconds,
                  rootDeclaredDur,
                  authoredCompositionDurationFloorSeconds,
                  newDur,
                },
              },
            };
          }
        }
      }
      return {
        timeline: rootTimeline,
        selectedTimelineIds: [rootCompositionId],
        selectedDurationSeconds: rootDurationSeconds,
        mediaDurationFloorSeconds,
        diagnostics:
          autoNestedChildren.length > 0
            ? {
                code: "root_timeline_auto_nested_children",
                details: {
                  rootCompositionId,
                  selectedDurationSeconds: rootDurationSeconds,
                  autoNestedChildren,
                },
              }
            : undefined,
      };
    }
    if (rootChildCandidates.length > 0) {
      const selectedTimelineIds = rootChildCandidates.map((candidate) => candidate.compositionId);
      // A rebuild re-parents every child at time 0 and paints it there, under a paused drag too,
      // so the same children, each still at its host's start, keep the composite they sit in.
      const held = missingRootComposite;
      const reused =
        held?.size === rootChildCandidates.length &&
        isUsableTimelineDuration(getTimelineDurationSeconds(held.timeline)) &&
        rootChildCandidates.every((candidate) => {
          const placed = placedIn(held.timeline, candidate);
          return placed !== null && atHostStart(placed, candidate);
        })
          ? held.timeline
          : null;
      const compositeTimeline =
        reused ?? createCompositeTimelineFromCandidates(rootChildCandidates);
      const compositeDurationSeconds = getTimelineDurationSeconds(compositeTimeline);
      if (compositeTimeline) {
        if (!reused) {
          missingRootComposite = { timeline: compositeTimeline, size: rootChildCandidates.length };
        }
        return {
          timeline: compositeTimeline,
          selectedTimelineIds,
          selectedDurationSeconds: compositeDurationSeconds,
          mediaDurationFloorSeconds,
          diagnostics: {
            code: "root_timeline_missing_fallback",
            details: {
              rootCompositionId,
              fallbackKind: "composite_by_root_children",
              minCandidateDurationSeconds,
              selectedDurationSeconds: compositeDurationSeconds,
              mediaDurationFloorSeconds,
              selectedTimelineIds,
            },
          },
        };
      }
    }
    return resolveSoleTimelineFallback("root_composition_id_unmatched_in_registry");
  };

  // Track whether child composition timelines have been added to the root.
  // This prevents the polling loop from skipping rebind when TARGET_DURATION
  // makes the root "usable" before children register. Assumption: child scripts
  // must register timelines synchronously or in the immediate microtask queue
  // (setTimeout(0)). Scripts using requestAnimationFrame or longer delays may
  // not be discovered.
  let childrenBound = false;
  // A GSAP keyframes tween (`{ keyframes: {...}, ease }`) builds an INNER timeline
  // whose own `_ease` GSAP resolves ONCE, at build time, via the internal
  // `_parseEase(vars.ease)` (gsap-core: `tl._ease = _parseEase(keyframes.ease ||
  // vars.ease || "none")`). On render it calls that inner `timeline._ease(...)`.
  // The composition's inline `<script>` runs and builds these tweens BEFORE this
  // runtime finishes registering the custom eases (hold/spring/wiggle/custom) in
  // GSAP's internal ease map — so for a custom container ease the inner `_ease`
  // bakes to `undefined`, and the first render throws "_ease is not a function"
  // (a masked cross-origin Script error). Registering the eases afterward can't
  // retro-fix that already-baked value, so re-resolve every keyframes tween's
  // inner `_ease` here, once the eases are registered.
  const repairKeyframeInnerEase = (tlLike: unknown): void => {
    const g = (window as unknown as { gsap?: { parseEase?: (e: unknown) => unknown } }).gsap;
    const tl = tlLike as { getChildren?: (a: boolean, b: boolean, c: boolean) => unknown[] } | null;
    if (!tl || typeof tl.getChildren !== "function" || !g || typeof g.parseEase !== "function")
      return;
    for (const child of tl.getChildren(true, true, true)) {
      const k = child as {
        timeline?: { _ease?: unknown };
        vars?: { ease?: unknown; keyframes?: unknown };
      };
      const inner = k.timeline;
      if (!inner || !("_ease" in inner) || typeof inner._ease === "function") continue;
      const kf = k.vars?.keyframes;
      const kfEase = kf && !Array.isArray(kf) ? (kf as { ease?: unknown }).ease : undefined;
      const ease = kfEase ?? k.vars?.ease ?? "none";
      try {
        const resolved = g.parseEase(ease);
        if (typeof resolved === "function") inner._ease = resolved;
      } catch (err) {
        emitAnalyticsEvent("keyframe_ease_repair_failed", {
          ease: typeof ease === "string" ? ease : String(ease),
        });
        swallow("runtime.keyframeEase.repair", err);
      }
    }
  };
  // fallow-ignore-next-line complexity
  const rootBindingSettled = (): boolean =>
    !!state.capturedTimeline &&
    isUsableTimelineDuration(getTimelineDurationSeconds(state.capturedTimeline)) &&
    childrenBound;
  const bindRootTimelineIfAvailable = (): boolean => {
    // Custom eases (hold/spring/wiggle/custom) must be registered in GSAP's
    // internal ease map BEFORE this function's prime render (progress/totalTime
    // below), or a keyframe segment using one resolves to a non-function ease
    // and GSAP throws "_ease is not a function" at render. The one-shot call in
    // init runs early, but if GSAP wasn't ready then (load-order race) it's a
    // no-op with no retry — so re-assert here, at the render site. Idempotent.
    ensureStudioCustomEase();
    if (!externalCompositionsReady) return false;
    const currentTimeline = state.capturedTimeline;
    // Skip rebind ONLY if we already have a usable timeline AND children have been bound.
    // Without childrenBound check, the TARGET_DURATION spacer makes the timeline "usable"
    // before child composition timelines are added, causing them to never be discovered.
    if (rootBindingSettled()) return false;
    const resolution = resolveRootTimelineFromDocument();
    if (!resolution.timeline) return false;
    if (currentTimeline && currentTimeline === resolution.timeline) {
      if (typeof currentTimeline.timeScale === "function") {
        currentTimeline.timeScale(state.playbackRate);
      }
      return false;
    }
    state.capturedTimeline = resolution.timeline;
    dropUnusedBuiltRoots();
    if (typeof state.capturedTimeline.timeScale === "function") {
      state.capturedTimeline.timeScale(state.playbackRate);
    }
    // Repair keyframe inner-timeline eases before any prime render (see helper above).
    repairKeyframeInnerEase(state.capturedTimeline);
    const boundDuration = getSafeTimelineDurationSeconds(state.capturedTimeline, 0);
    if (boundDuration <= 0) {
      // No resolvable duration (e.g. a set()-only timeline, or one whose
      // duration isn't known yet). Kick GSAP off the creation position so the
      // set() renders. For a finite-but-zero timeline progress(1) === progress(0);
      // for an infinite-repeat timeline this lands on the first iteration's end
      // frame, which is the best we can do without a known cycle length.
      if (typeof state.capturedTimeline.progress === "function") {
        state.capturedTimeline.progress(1, true);
        state.capturedTimeline.progress(0, false);
        pauseTimelineIfPossible(state.capturedTimeline);
      }
    }
    if (boundDuration > 0) {
      try {
        clock.setDuration(boundDuration);
      } catch {
        // clock not yet initialized — duration will be set during TransportClock setup
      }

      if (typeof state.capturedTimeline.totalTime === "function") {
        // GSAP won't render tl.set() at position 0 when the paused timeline
        // starts there — play/pause/seek/totalTime are all no-ops at the
        // creation position. Force the set to render by cycling progress past
        // 0 (when the timeline implements it), then seek to the prior playhead
        // (state.currentTime) so a rebind after a user scrub or soft-reload
        // restore doesn't snap back to 0.
        if (typeof state.capturedTimeline.progress === "function") {
          state.capturedTimeline.progress(0.0001, true);
        }
        const seekTime = Math.max(0, state.currentTime || 0);
        state.capturedTimeline.totalTime(seekTime, false);
        pauseTimelineIfPossible(state.capturedTimeline);
      }

      // GSAP bakes the CSS `translate` into style.transform on seek.
      // The Studio seek wrapper (installStudioManualEditSeekReapply) calls
      // reapplyPositionEditsAfterSeek to un-bake it. Call the apply hook
      // directly here as well, since the wrapper may not be installed yet
      // during initial rebind (timing race on first load / soft reload).
      const applyFn = (window as unknown as Record<string, unknown>).__hfStudioManualEditsApply;
      if (typeof applyFn === "function") applyFn();

      // GSAP can reset inline styles on its first draw. Apply moves after it.
      applyPositionEdits(document);
    }
    if (resolution.diagnostics) {
      postRuntimeMessage({
        source: "hf-preview",
        type: "diagnostic",
        code: resolution.diagnostics.code,
        details: resolution.diagnostics.details,
      });
    }
    postRuntimeMessage({
      source: "hf-preview",
      type: "diagnostic",
      code: "timeline_bound",
      details: {
        selectedTimelineIds: resolution.selectedTimelineIds ?? [],
        selectedDurationSeconds: resolution.selectedDurationSeconds ?? null,
        mediaDurationFloorSeconds: resolution.mediaDurationFloorSeconds ?? null,
      },
    });
    // Stamp data-start / data-duration on GSAP-targeted elements that lack
    // them so the Studio timeline can discover individual animated elements.
    // Only when embedded in an iframe (Studio preview) — production renders
    // run as the top-level page and must not mutate element timing.
    if (stampsForStudio) {
      const rootComp = resolveRootCompositionElement();
      const rootDuration = boundDuration > 0 ? boundDuration : 0;
      const dur = String(rootDuration > 0 ? rootDuration : 1);
      const seen = new Set<Element>();

      // Only an AUTHORED clip (data-start already in the source, captured before
      // we stamp anything) should suppress stamping its descendants. An animated
      // scene container we auto-stamp below (e.g. an opacity-crossfaded scene)
      // must NOT suppress its own animated children — otherwise those children
      // never become timeline clips and that scene can't inline-expand.
      // A bus is not a clip. `<hf-audio-group>` carries a group's label, fader,
      // mute and FX chain and has no timing of its own, so stamping it put it in
      // `__clipManifest` as a full-duration element — which the studio drew as an
      // ordinary clip row above the real group header. That row was draggable,
      // trimmable and deletable, and deleting it removed the bus, taking the
      // group's automation lanes and FX rack with it.
      const isAudioGroupBus = (el: Element): boolean =>
        el.tagName.toLowerCase() === HF_AUDIO_GROUP_TAG;
      const isRuntimeOwned = (el: Element): boolean =>
        el.closest("[data-hf-ignore], [data-hyperframes-ignore]") !== null;
      const authoredTimed = new Set<Element>(document.querySelectorAll("[data-start]"));
      const hasAuthoredTimedAncestor = (element: HTMLElement): boolean => {
        let node = element.parentElement;
        while (node && node !== rootComp) {
          if (authoredTimed.has(node)) return true;
          node = node.parentElement;
        }
        return false;
      };

      // Stamp GSAP-targeted elements
      if (state.capturedTimeline.getChildren) {
        try {
          for (const child of state.capturedTimeline.getChildren(true)) {
            if (typeof child.targets !== "function") continue;
            for (const target of child.targets()) {
              if (!isHtmlElement(target)) continue;
              if (target === rootComp) continue;
              if (isAudioGroupBus(target)) continue;
              if (isRuntimeOwned(target)) continue;
              if (target.hasAttribute("data-start")) continue;
              if (hasAuthoredTimedAncestor(target)) continue;
              if (seen.has(target)) continue;
              seen.add(target);
              target.setAttribute("data-start", "0");
              target.setAttribute("data-duration", dur);
              // Mark as runtime-stamped so applyClipLayout leaves it in document
              // flow instead of treating it as an authored overlay clip.
              target.setAttribute(RUNTIME_STAMPED_ATTR, "1");
            }
          }
        } catch {
          /* timeline access guard */
        }
      }

      // Stamp all ID'd children of the composition root so they appear
      // in the timeline even without animations. Enables selecting and
      // adding animations from the design panel on a blank canvas.
      if (isHtmlElement(rootComp)) {
        for (const el of rootComp.querySelectorAll("[id]")) {
          if (!isHtmlElement(el)) continue;
          if (el === rootComp) continue;
          if (el.hasAttribute("data-start")) continue;
          if (hasAuthoredTimedAncestor(el)) continue;
          if (seen.has(el)) continue;
          if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "LINK") continue;
          if (isAudioGroupBus(el)) continue;
          if (isRuntimeOwned(el)) continue;
          seen.add(el);
          el.setAttribute("data-start", "0");
          el.setAttribute("data-duration", dur);
          // Mark as runtime-stamped so applyClipLayout leaves it in document
          // flow instead of treating it as an authored overlay clip.
          el.setAttribute(RUNTIME_STAMPED_ATTR, "1");
        }
      }
    }

    // (Re-)probe all already-bound media elements against the new timeline.
    // Clear the cache first so elements probed against a prior timeline get fresh keyframes.
    const rebindMovers = passMovers();
    for (const el of metadataBoundMedia) {
      volumeKeyframeCache.delete(el);
      probeAndCacheVolumeKeyframes(el, rebindMovers);
    }
    return true;
  };

  const renderRootBackAtPlayheadAfterRenest = () => {
    const root = state.capturedTimeline;
    if (
      typeof root?.time !== "function" ||
      typeof root.totalTime !== "function" ||
      typeof root.duration !== "function"
    )
      return;
    const target = Math.min(Math.max(0, state.currentTime || 0), root.duration());
    if (Math.abs(root.time() - target) > 1e-3) root.totalTime(target, true);
  };
  const reconcileTimeline = () => {
    if (state.tornDown) return;
    const resolution = resolveRootTimelineFromDocument();
    if (!resolution.timeline) {
      // A successful clear must not leave the player seeking a killed timeline.
      state.capturedTimeline = null;
      childrenBound = false;
      clock.setDuration(getSafeTimelineDurationSeconds(null, 0));
      syncTimedElementVisibility(state.currentTime);
      return;
    }

    // Avoid needlessly invalidating the child-binding cache when a handler
    // updates data in place. A replacement object is the signal that a rebind
    // is required.
    if (state.capturedTimeline !== resolution.timeline) {
      childrenBound = false;
      bindRootTimelineIfAvailable();
    } else {
      const length = getSafeTimelineDurationSeconds(state.capturedTimeline, 0);
      if (length > 0 && length !== clock.getDuration()) {
        clock.setDuration(length);
        postTimeline();
      }
      renderRootBackAtPlayheadAfterRenest();
    }
    syncTimedElementVisibility(state.currentTime);
  };
  reconcileTimelineAfterRuntimeData = () => {
    reconcileTimeline();
    // The parent treats runtime-data-applied as permission to re-seek immediately. Publish the
    // replacement duration first; otherwise that seek is clamped by the bootstrap timeline (often
    // one second) and a style switch appears frozen on the first caption segment until some later
    // polling tick happens to post the rebuilt timeline.
    postTimeline();
  };
  (window as Window & { __hfForceTimelineRebind?: () => void }).__hfForceTimelineRebind =
    reconcileTimeline;

  const emitRootStageLayoutDiagnostics = () => {
    const rootNode = resolveRootCompositionElement();
    if (!isHtmlElement(rootNode)) {
      return;
    }
    const rect = rootNode.getBoundingClientRect();
    const declaredWidth = parseLayoutDimension(rootNode.getAttribute("data-width"));
    const declaredHeight = parseLayoutDimension(rootNode.getAttribute("data-height"));
    const computedStyle = window.getComputedStyle(rootNode);
    const hasDeclaredDimensions = declaredWidth !== null && declaredHeight !== null;
    const looksCollapsed =
      rect.width <= 0 ||
      rect.height <= 0 ||
      rootNode.clientWidth <= 0 ||
      rootNode.clientHeight <= 0;
    if (!hasDeclaredDimensions || !looksCollapsed) {
      return;
    }
    postRuntimeDiagnosticOnce(
      "root_stage_layout_zero",
      {
        compositionId: rootNode.getAttribute("data-composition-id") ?? null,
        declaredWidth,
        declaredHeight,
        rectWidth: Math.round(rect.width),
        rectHeight: Math.round(rect.height),
        clientWidth: rootNode.clientWidth,
        clientHeight: rootNode.clientHeight,
        display: computedStyle.display,
        visibility: computedStyle.visibility,
        overflow: computedStyle.overflow,
      },
      `root-stage-layout-zero:${rootNode.getAttribute("data-composition-id") ?? "unknown"}`,
    );
  };

  const scheduleRootStageLayoutDiagnostics = () => {
    if (state.tornDown) {
      return;
    }
    if (rootStageDiagnosticRafId != null) {
      window.cancelAnimationFrame(rootStageDiagnosticRafId);
    }
    rootStageDiagnosticRafId = window.requestAnimationFrame(() => {
      rootStageDiagnosticRafId = null;
      emitRootStageLayoutDiagnostics();
    });
  };

  const installRuntimeErrorDiagnostics = () => {
    runtimeErrorListener = (event: ErrorEvent) => {
      const normalized = normalizeDiagnosticMessage(event.error ?? event.message).slice(
        0,
        MAX_DIAGNOSTIC_MESSAGE_LENGTH,
      );
      if (!normalized) {
        return;
      }
      const classified = classifyRuntimeScriptFailure(normalized);
      postRuntimeMessage({
        source: "hf-preview",
        type: "diagnostic",
        code: classified.code,
        details: {
          category: classified.category,
          message: normalized,
          filename: event.filename || null,
          line: Number.isFinite(event.lineno) ? event.lineno : null,
          column: Number.isFinite(event.colno) ? event.colno : null,
        },
      });
    };
    runtimeUnhandledRejectionListener = (event: PromiseRejectionEvent) => {
      const normalized = normalizeDiagnosticMessage(event.reason).slice(
        0,
        MAX_DIAGNOSTIC_MESSAGE_LENGTH,
      );
      if (!normalized) {
        return;
      }
      const classified = classifyRuntimeScriptFailure(normalized);
      postRuntimeMessage({
        source: "hf-preview",
        type: "diagnostic",
        code: `${classified.code}_unhandled_rejection`,
        details: {
          category: `${classified.category}-unhandled-rejection`,
          message: normalized,
        },
      });
    };
    window.addEventListener("error", runtimeErrorListener);
    window.addEventListener("unhandledrejection", runtimeUnhandledRejectionListener);
  };

  const assetNodesWithDiagnostics = new WeakSet<Element>();
  const installAssetFailureDiagnostics = () => {
    const assetNodes = Array.from(
      document.querySelectorAll("img, video, audio, source, link[rel='stylesheet']"),
    );
    for (const node of assetNodes) {
      if (assetNodesWithDiagnostics.has(node)) continue;
      assetNodesWithDiagnostics.add(node);
      const onError = () => {
        if (!isElementNode(node)) {
          return;
        }
        const tagName = node.tagName.toLowerCase();
        const assetUrl =
          unproxiedSrc(node) ?? node.getAttribute("href") ?? node.getAttribute("poster") ?? null;
        const diagnosticCode =
          tagName === "link" ? "runtime_stylesheet_load_failed" : "runtime_asset_load_failed";
        postRuntimeDiagnosticOnce(
          diagnosticCode,
          {
            tagName,
            assetUrl,
            currentSrc:
              isImageElement(node) || isMediaElement(node) ? node.currentSrc || null : null,
            readyState: isMediaElement(node) ? browserReadyState(node) : null,
            networkState: isMediaElement(node) ? node.networkState : null,
          },
          `${diagnosticCode}:${tagName}:${assetUrl ?? "unknown"}`,
        );
      };
      node.addEventListener("error", onError);
      registerRuntimeCleanup(() => {
        node.removeEventListener("error", onError);
      });
    }

    const fontSet = document.fonts;
    if (!fontSet) {
      return;
    }
    void fontSet.ready
      .then(() => {
        if (state.tornDown) {
          return;
        }
        const failedFamilies = Array.from(fontSet)
          .filter((face) => face.status === "error")
          .map((face) => face.family)
          .filter((family) => Boolean(family))
          .slice(0, 10);
        if (failedFamilies.length === 0) {
          return;
        }
        postRuntimeDiagnosticOnce(
          "runtime_font_load_issue",
          {
            failedFamilies,
            totalFaces: Array.from(fontSet).length,
          },
          `runtime-font-load-issue:${failedFamilies.join("|")}`,
        );
      })
      .catch(() => {
        // ignore font readiness failures
      });
  };

  const rebindTimelineFromResolution = (
    resolution: TimelineResolution,
    reason: "loop_guard" | "manual",
  ): boolean => {
    if (!resolution.timeline) return false;
    const previousTimeline = state.capturedTimeline;
    if (previousTimeline && previousTimeline === resolution.timeline) {
      return false;
    }
    const previousTime = Math.max(0, state.currentTime || 0);
    state.capturedTimeline = resolution.timeline;
    dropUnusedBuiltRoots();
    if (typeof state.capturedTimeline.timeScale === "function") {
      state.capturedTimeline.timeScale(state.playbackRate);
    }
    try {
      // pause guarded separately: a PARTIAL timeline without pause() must not
      // abort restoring the transport time below (the catch would swallow it too).
      pauseTimelineIfPossible(state.capturedTimeline);
      if (typeof state.capturedTimeline.seek === "function") {
        seekGsapTimeline(state.capturedTimeline, previousTime, false);
      }
    } catch (err) {
      // keep runtime resilient even if a timeline implementation throws
      swallow("runtime.init.site7", err);
    }
    postRuntimeMessage({
      source: "hf-preview",
      type: "diagnostic",
      code: "timeline_loop_guard_rebind",
      details: {
        reason,
        previousTime,
        selectedTimelineIds: resolution.selectedTimelineIds ?? [],
        selectedDurationSeconds: resolution.selectedDurationSeconds ?? null,
        mediaDurationFloorSeconds: resolution.mediaDurationFloorSeconds ?? null,
      },
    });
    return true;
  };

  let metadataRebindDebounceTimerId: ReturnType<typeof wallSetTimeout> | null = null;
  const metadataBoundMedia = new Set<HTMLMediaElement>();
  const volumeKeyframeCache = new WeakMap<HTMLMediaElement, VolumeKeyframe[]>();
  const passMovers = (): (() => VolumeMovers) => {
    let movers: VolumeMovers | undefined;
    return () =>
      (movers ??= volumeMoversOf(
        state.capturedTimeline ?? {},
        document.querySelectorAll<HTMLMediaElement>("audio, video"),
      ));
  };

  const scheduleMetadataDurationHydration = () => {
    if (state.tornDown) return;
    if (metadataRebindDebounceTimerId != null) {
      wallClearTimeout(metadataRebindDebounceTimerId);
    }
    metadataRebindDebounceTimerId = wallSetTimeout(() => {
      if (state.tornDown) return;
      metadataRebindDebounceTimerId = null;
      // The render/producer capture protocol drives frames deterministically
      // via renderSeek — once it has claimed the timeline, an async
      // loadedmetadata/durationchange rebind racing that loop is exactly the
      // "double composite" hazard from HF#2550: this handler runs off its own
      // debounced browser-side timer, uncoordinated with the capture loop's
      // own seeks, so a rebind mid-capture can reflow the DOM between one
      // BeginFrame call and the next. Render-mode duration correction has
      // already happened deterministically during the probe stage before
      // capture starts, so once frames are being driven there is nothing left
      // for this self-correction to usefully do.
      //
      // Gated on the pair rather than renderCaptureSeekStarted alone, because
      // the flag alone would silently disable this self-correction for a live
      // Studio scrub too, where duration hasn't been pre-resolved by a probe
      // stage and still needs it. See isExportRenderDrivingFrames.
      if (
        isExportRenderDrivingFrames() ||
        isStillCaptureDrivingFrames() ||
        !externalCompositionsReady
      )
        return;
      const { media: mediaDurationFloorSeconds, authoredComposition } = resolveDurationFloors();
      if (!isUsableTimelineDuration(mediaDurationFloorSeconds)) return;
      const currentTimeline = state.capturedTimeline;
      if (!currentTimeline) {
        if (bindRootTimelineIfAvailable()) {
          postTimeline();
          postState(true);
        }
        return;
      }
      const currentDuration = getTimelineDurationSeconds(currentTimeline);
      const nextDuration = Math.max(mediaDurationFloorSeconds, authoredComposition ?? 0);
      const floorRoot = durationFloorRoots.get(currentTimeline);
      if (isUsableTimelineDuration(currentDuration)) {
        if (
          floorRoot === undefined ||
          Math.abs(nextDuration - currentDuration) < METADATA_REBIND_MIN_DURATION_CHANGE_SECONDS
        )
          return;
      } else if (builtRoots.has(currentTimeline) && floorRoot === undefined) {
        return;
      }
      // Metadata can supply a duration for an empty root, but must not run
      // the scene-nesting resolver against the film the transport is seeking.
      const timeline = createDurationFloorTimeline(
        nextDuration,
        floorRoot === undefined ? currentTimeline : floorRoot,
      );
      if (!timeline) return;
      const resolution: TimelineResolution = {
        timeline,
        selectedDurationSeconds: nextDuration,
        mediaDurationFloorSeconds,
      };
      if (rebindTimelineFromResolution(resolution, "manual")) {
        postRuntimeMessage({
          source: "hf-preview",
          type: "diagnostic",
          code: "timeline_rebind_after_media_metadata",
          details: {
            previousDurationSeconds: currentDuration ?? null,
            selectedDurationSeconds: nextDuration ?? null,
            selectedTimelineIds: resolution.selectedTimelineIds ?? [],
            mediaDurationFloorSeconds: resolution.mediaDurationFloorSeconds ?? null,
          },
        });
        postTimeline();
        postState(true);
      }
    }, METADATA_REBIND_DEBOUNCE_MS);
  };

  // Reactive/tertiary undecodable-media triggers (see mediaProxy.ts). Wrapped
  // as event listeners here — rather than exported directly — because
  // `addEventListener` hands the listener an `Event`, not the element;
  // `event.currentTarget` recovers it. Bound/unbound alongside the metadata
  // listeners below, reusing `metadataBoundMedia` as the once-per-element
  // dedupe (no separate tracking set needed).
  const onMediaLoadedMetadataForProxy = (event: Event) => {
    if (isMediaElement(event.currentTarget)) {
      handleMetadataForProxy(event.currentTarget);
    }
  };
  const placeAtPausedPlayhead = (el: HTMLMediaElement) => {
    if (state.tornDown || previewSeek?.time !== undefined || clock.isPlaying() || isRenderMode(el))
      return;
    syncMediaForCurrentState(undefined, el);
  };
  const onMediaLoadedMetadataForPlayhead = (event: Event) => {
    if (isMediaElement(event.currentTarget)) placeAtPausedPlayhead(event.currentTarget);
  };
  // Chromium's software decoders cost threads per loaded video; WebKit's reload of a shared file stalls audio.
  const freesBufferedVideo = (el: unknown): el is HTMLVideoElement =>
    isVideoElement(el) && !isWebKit();
  const remembersLength = (el: unknown): el is HTMLVideoElement =>
    mediaDeferred &&
    freesBufferedVideo(el) &&
    el.hasAttribute("data-start") &&
    !lengthIsAuthored(el);
  const learnsLength = (el: unknown): el is HTMLVideoElement => loadsAhead && remembersLength(el);
  // The src each clip loaded its length for; the document's timing listener (sourceLength.ts) keeps it, and runs first.
  const learned = new WeakMap<HTMLMediaElement, string>();
  const knowsLength = (el: HTMLMediaElement) => learned.get(el) === el.src;
  const hasMeasuredLength = (el: HTMLMediaElement) =>
    Number.isFinite(el.duration) && el.duration > 0;
  const armLength = (el: HTMLMediaElement) => {
    if (learnsLength(el) && preloadStart(el) > state.currentTime + LOOKAHEAD_SECONDS) {
      setRuntimePreload(el, "metadata");
      el.load();
    } else preloadMedia(el);
  };
  const swappedAfterLearning = (el: HTMLMediaElement) =>
    learnsLength(el) &&
    !canWaitForSection(el) &&
    (learned.has(el) || mediaNearPlayhead.has(el)) &&
    !knowsLength(el) &&
    el.preload === "none";
  // A far clip can finish a load the parser started before its window was decided.
  const onMediaLoadedWhileFar = (event: Event) => {
    const el = event.currentTarget;
    if (remembersLength(el) && !knowsLength(el) && (loadsAhead || hasMeasuredLength(el))) {
      rememberSourceLength(el);
      learned.set(el, el.src);
      if (mediaNearPlayhead.get(el) === false) mediaNearPlayhead.delete(el);
      syncTimedElementVisibility(state.currentTime, [el]);
      return;
    }
    if (
      !freesBufferedVideo(el) ||
      mediaNearPlayhead.get(el) !== false ||
      browserReadyState(el) === 0
    )
      return;
    setRuntimePreload(el, "none");
    withoutOwnTimingRecords(el, () => releaseMedia(el, true));
  };
  const onMediaErrorForProxy = (event: Event) => {
    if (isMediaElement(event.currentTarget)) {
      handleErrorForProxy(event.currentTarget);
    }
  };

  // Only media `joinsWebAudio` admits when a play is scheduled reaches
  // `createMediaElementSource`, so no other cross-origin media may be reported as if it did.
  const reportWebAudioRoute = (mediaEl: HTMLMediaElement) => {
    if (!joinsWebAudio(mediaEl)) return;
    // Before resource selection settles, the verdict is built from `<source>`
    // children the browser might still pass over — good enough for the
    // schedule path's conservative withhold, not good enough to put in front
    // of a human as a diagnostic. Skip; the `loadedmetadata` call to this same
    // function (see below) always has a settled `currentSrc` and will report
    // for real once the guess would no longer be one.
    if (!isRouteSelectionSettled(mediaEl)) return;
    reportWebAudioMediaRoute(mediaEl, classifyWebAudioMediaRoute(mediaEl));
  };

  const onMediaLoadedMetadataForRoute = (event: Event) => {
    const target = event.currentTarget;
    if (!isMediaElement(target)) return;
    reportWebAudioRoute(target);
    if (deferredSplits.has(target)) joinDeferredSplit(target);
  };

  const unbindMedia = (mediaEl: HTMLMediaElement) => {
    mediaEl.removeEventListener("loadedmetadata", scheduleMetadataDurationHydration);
    mediaEl.removeEventListener("durationchange", scheduleMetadataDurationHydration);
    mediaEl.removeEventListener("loadedmetadata", onMediaLoadedMetadataForProxy);
    mediaEl.removeEventListener("loadedmetadata", onMediaLoadedMetadataForPlayhead);
    mediaEl.removeEventListener("loadedmetadata", onMediaLoadedWhileFar);
    mediaEl.removeEventListener("loadedmetadata", onMediaLoadedMetadataForRoute);
    mediaEl.removeEventListener("error", onMediaErrorForProxy);
    metadataBoundMedia.delete(mediaEl);
    if (isVideoElement(mediaEl)) pictures.get(mediaEl)?.stop();
  };
  const unbindMediaMetadataListeners = () => {
    for (const mediaEl of metadataBoundMedia) unbindMedia(mediaEl);
  };
  // A swapped-out scene's media is detached but still buffering: stop it and drop its sources.
  const releaseDetachedMedia = () => {
    for (const mediaEl of metadataBoundMedia) {
      if (mediaEl.isConnected) continue;
      unbindMedia(mediaEl);
      mediaEl.pause();
      stopMediaDownload(mediaEl);
      // An element Web Audio captured lives as long as the audio context: alone, it keeps no detached tree.
      mediaEl.remove();
    }
    webAudio.releaseDetached();
  };

  const authoredMediaVolume = (el: HTMLMediaElement): number | null => {
    const parsed = Number.parseFloat(el.dataset.volume ?? "");
    return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : null;
  };

  const bindMediaMetadataListeners = () => {
    if (state.tornDown) return;
    const mediaEls = Array.from(document.querySelectorAll("video, audio")) as HTMLMediaElement[];
    const nearPlayheadPending: HTMLMediaElement[] = [];
    const bindMovers = passMovers();
    for (const mediaEl of mediaEls) {
      if (metadataBoundMedia.has(mediaEl)) continue;
      metadataBoundMedia.add(mediaEl);
      const volume = authoredMediaVolume(mediaEl);
      if (volume !== null) setRuntimeVolume(mediaEl, volume);
      mediaEl.addEventListener("loadedmetadata", scheduleMetadataDurationHydration);
      mediaEl.addEventListener("durationchange", scheduleMetadataDurationHydration);
      // Web Audio eligibility, reported at DISCOVERY rather than only at
      // schedule time. `hyperframes check` seeks, it never calls play(), so a
      // diagnostic raised from the transport would be invisible to the one
      // gate whose job is to surface exactly this class of silent failure.
      // Bound twice on purpose: now, for a `src`/committed-`currentSrc`
      // element so a composition that never plays still reports promptly, and
      // again at `loadedmetadata`, when `currentSrc` is unconditionally
      // authoritative. `reportWebAudioRoute` itself skips the "now" call when
      // selection hasn't settled (see `isRouteSelectionSettled`) — with only
      // `<source>` children to go on, the browser could still pick a
      // different one than the classifier just judged, and a diagnostic is a
      // claim of fact, not a guess. `reportWebAudioMediaRoute` latches per
      // element, so the deferred-to-`loadedmetadata` case still reports once.
      mediaEl.addEventListener("loadedmetadata", onMediaLoadedMetadataForRoute);
      reportWebAudioRoute(mediaEl);
      // Reactive (zero-videoWidth) + tertiary (error event) proxy-fallback
      // triggers. Inert in render mode / when the codec map is absent /
      // for <audio> — all guarded inside mediaProxy.ts itself.
      mediaEl.addEventListener("loadedmetadata", onMediaLoadedMetadataForProxy);
      mediaEl.addEventListener("loadedmetadata", onMediaLoadedMetadataForPlayhead);
      mediaEl.addEventListener("loadedmetadata", onMediaLoadedWhileFar);
      mediaEl.addEventListener("error", onMediaErrorForProxy);

      // Proactive proxy-fallback trigger: swap BEFORE the eager load() below, so a
      // known-hostile asset never error-flashes. No-op in render mode, for
      // <audio>, or when the codec map is absent.
      maybeProxyProactively(mediaEl);

      if (
        !loadsAhead &&
        remembersLength(mediaEl) &&
        !knowsLength(mediaEl) &&
        hasMeasuredLength(mediaEl)
      ) {
        rememberSourceLength(mediaEl);
        learned.set(mediaEl, mediaEl.src);
      }

      // Studio's preview loads a timed clip only near the playhead; the visibility pass decides.
      if (inPreloadWindow(mediaEl)) nearPlayheadPending.push(mediaEl);
      else armLength(mediaEl);

      // Probe volume automation from the GSAP timeline — same approach as the
      // renderer (see discoverAudioVolumeAutomationFromTimeline / audioMixer).
      // Runs only when the timeline is already captured; elements bound before
      // the timeline is ready are re-probed the first time bindMediaMetadataListeners
      // fires after the timeline has been captured (every 30 transport ticks).
      probeAndCacheVolumeKeyframes(mediaEl, bindMovers);
      // Compiled pages start the runtime after web fonts, which Chrome reports once the page's clips have loaded.
      const metadataEventHasPassed = browserReadyState(mediaEl) >= 1;
      if (metadataEventHasPassed) {
        handleMetadataForProxy(mediaEl);
        placeAtPausedPlayhead(mediaEl);
      }
    }
    if (nearPlayheadPending.length === 0) return;
    const pending =
      playerFrame && !studioPreview && nearPlayheadPending.length > 1
        ? withTimingResolver(() =>
            inPrefetchOrder(nearPlayheadPending).map(({ element }) => element),
          )
        : nearPlayheadPending;
    syncTimedElementVisibility(state.currentTime, pending);
  };

  const probeAndCacheVolumeKeyframes = (mediaEl: HTMLMediaElement, movers?: () => VolumeMovers) => {
    if (volumeKeyframeCache.has(mediaEl)) return;
    probeAndCacheElementVolume(
      mediaEl,
      state.capturedTimeline,
      getSafeTimelineDurationSeconds(state.capturedTimeline, 0),
      volumeKeyframeCache,
      {
        allowLiveTimelineSeek: !(window as Window & { __HF_RENDER_CAPTURE_MODE?: boolean })
          .__HF_RENDER_CAPTURE_MODE,
        ...(movers && { movers }),
      },
    );
  };

  // fallow-ignore-next-line complexity
  // Whether a timed clip participates in normal flow (static/relative/sticky).
  // In-flow clips must leave the flow when hidden — `visibility:hidden` reserves
  // their layout box, so a split sibling would stack below the active half
  // instead of overlapping it. Positioned clips keep `visibility:hidden` (cheaper,
  // and avoids disturbing absolute media playback). Computed once per element.
  let timedClipInFlow = new WeakMap<Element, boolean>();
  const isTimedClipInFlow = (el: Element): boolean => {
    const cached = timedClipInFlow.get(el);
    if (cached !== undefined) return cached;
    const pos = window.getComputedStyle(el).position;
    const inFlow = pos === "static" || pos === "relative" || pos === "sticky";
    timedClipInFlow.set(el, inFlow);
    return inFlow;
  };

  // `display:none` is only safe on a LEAF timed clip (no nested timed clips). On a
  // container it removes the whole subtree, hiding descendants that are still inside
  // their OWN visibility window — e.g. an in-flow composition root whose window
  // clamps to the timeline end would black out a child video that should still
  // show. `visibility:hidden` doesn't have this problem (a child can override it
  // with `visibility:visible`), so containers keep that and only leaves leave-flow.
  let timedClipIsLeaf = new WeakMap<Element, boolean>();
  const isTimedClipLeaf = (el: Element): boolean => {
    const cached = timedClipIsLeaf.get(el);
    if (cached !== undefined) return cached;
    const leaf = el.querySelector("[data-start]") === null;
    timedClipIsLeaf.set(el, leaf);
    return leaf;
  };

  // Both caches key on live DOM facts that change when the timed-element set
  // changes: leaf status flips when a clip gains/loses a nested `[data-start]`
  // descendant (sub-composition load/unload, studio insert/delete), and a swapped
  // element can reuse an identity whose in-flow status differs. WeakMap has no
  // `clear()`, so drop both maps wholesale — re-derived lazily on next access.
  const invalidateTimedClipCaches = () => {
    timedClipInFlow = new WeakMap<Element, boolean>();
    timedClipIsLeaf = new WeakMap<Element, boolean>();
  };

  // The author's inline display (value and priority) under each `display:none` the
  // visibility pass applied, so showing the element puts exactly that back. Keyed on
  // what was applied, not on `isTimedClipInFlow`: that answer can flip between the hide
  // and the show pass once `applyClipLayout` force-absolutizes the clip.
  const displayBeforeHide = new WeakMap<StylableElement, { value: string; priority: string }>();
  const hideByDisplay = (el: StylableElement, plainNoneMayBeLeftover: boolean) => {
    if (!displayBeforeHide.has(el)) {
      const value = el.style.getPropertyValue("display");
      const priority = el.style.getPropertyPriority("display");
      // On the timed hide, a plain none may be a hide left behind (a Studio reveal restoring ours).
      const isLeftoverHide = plainNoneMayBeLeftover && value === "none" && !priority;
      displayBeforeHide.set(el, isLeftoverHide ? { value: "", priority: "" } : { value, priority });
    }
    el.style.display = "none";
  };
  const restoreDisplay = (el: StylableElement) => {
    const before = displayBeforeHide.get(el);
    if (!before) return;
    displayBeforeHide.delete(el);
    if (before.value) el.style.setProperty("display", before.value, before.priority);
    else el.style.removeProperty("display");
  };
  const dataHiddenDisplayNodes = new Set<StylableElement>();
  // A data-hidden toggle on (or affecting) an audio element must re-schedule
  // WebAudio playback so the hidden clip's source is dropped/restored mid-
  // playback. Batched to one call per syncTimedElementVisibility pass, not
  // one per toggled node.
  //
  // Pair the reschedule with `stopAll()` because scheduling only invalidates
  // stale work still in flight; already-started sources keep playing.
  let hiddenAudioDirty = false;
  const affectsAudio = (el: Element): boolean =>
    isMediaElement(el) &&
    el.hasAttribute("data-start") &&
    (joinsWebAudio(el) || splitVideos.has(el) || webAudio.routesElement(el));
  const nodeAffectsAudio = (node: Element): boolean =>
    affectsAudio(node) || Array.from(node.querySelectorAll(WEB_AUDIO_MEDIA)).some(affectsAudio);

  // An `<hf-audio-group>` carries no `data-start`, so it is never among
  // `visibilityNodes` above — group mute needs its own small diff pass.
  // Preview-side only (render reads the group's `data-hidden` directly at
  // export time, per B4); this just keeps the live WebAudio group bus in
  // sync with a `data-hidden` toggle made mid-playback.
  const groupHiddenLast = new WeakMap<Element, boolean>();
  const groupHasUncapturedMember = (groupId: string, currentTime: number): boolean => {
    for (const el of webAudioMediaIn(document)) {
      if (audioGroupOf(el) !== groupId) continue;
      if (webAudio.routesElement(el) || isSilencedByHidden(el)) continue;
      const start = resolveAbsoluteMediaStartSeconds(el);
      const duration = parseStrictFiniteTimingNumber(el.dataset.duration);
      const end = duration != null && duration > 0 ? start + duration : Infinity;
      if (Number.isFinite(start) && currentTime < end) return true;
    }
    return false;
  };
  /** The bus gain owns a group's mute; true when an unmute leaves a member still to play outside the graph. */
  const syncAudioGroupMute = (currentTime: number): boolean => {
    let needsCapture = false;
    for (const groupEl of queryForTransport(HF_AUDIO_GROUP_TAG)) {
      const hidden = groupEl.hasAttribute("data-hidden");
      const last = groupHiddenLast.get(groupEl);
      if (last === hidden) continue;
      groupHiddenLast.set(groupEl, hidden);
      if (!groupEl.id) continue;
      webAudio.setGroupMuted(groupEl.id, hidden);
      if (last && !hidden && groupHasUncapturedMember(groupEl.id, currentTime)) needsCapture = true;
    }
    return needsCapture;
  };

  const timedVisibilityAt = (timingRevision?: number) => {
    const compositionDuration = getSafeTimelineDurationSeconds(
      state.capturedTimeline,
      0,
      timingRevision,
    );
    return (node: Element, time: number) =>
      isRuntimeElementVisibleAt(node, {
        currentTime: time,
        compositionDuration,
        canonicalFps: state.canonicalFps,
        timelineRegistry: window.__timelines ?? {},
        resolver: timingResolverFor(true),
      });
  };

  const clipChainVisibleAt = (
    from: Element | null,
    time: number,
    visibleAt: ReturnType<typeof timedVisibilityAt>,
    rootComp: HTMLElement | null,
  ) => {
    for (let node = from; node && node !== rootComp; node = node.parentElement)
      if (
        isStylableElement(node) &&
        node.hasAttribute("data-start") &&
        !isDiscoveryStamped(node) &&
        !visibleAt(node, time)
      )
        return false;
    return true;
  };

  /** Whether a clip hidden inside a hidden clip is due on that clip's frame nearest to `time`, the one a copy shows. */
  const dueInHiddenAncestor = (
    el: Element,
    time: number,
    visibleAt: ReturnType<typeof timedVisibilityAt>,
    rootComp: HTMLElement | null,
  ): boolean => {
    let hidden: Element | null = null;
    for (let up = el.parentElement; up && up !== rootComp; up = up.parentElement)
      if (up.hasAttribute("data-start") && !isDiscoveryStamped(up) && !visibleAt(up, time))
        hidden = up;
    const span =
      hidden &&
      runtimeElementWindow(hidden, {
        timelineRegistry: window.__timelines ?? {},
        resolver: timingResolverFor(true),
      });
    if (!span) return true;
    const lastFrame = Math.max(span.start, span.end - 1 / state.canonicalFps);
    const nearest = time < span.start ? span.start : lastFrame;
    return clipChainVisibleAt(el, nearest, visibleAt, rootComp);
  };

  // A parked scene's clips stay on the timeline, read from its markup.
  const timelinePayloadParams = () => ({
    canonicalFps: state.canonicalFps,
    parked: parkedTimelineScenes(),
    parkedClips,
  });
  const hiddenImagesSkipped = skipsHiddenImages();
  const mediaDeferred = defersMedia();
  const studioPreview = document.querySelector(`meta[name="${STUDIO_PREVIEW_MARK_META}"]`) !== null;
  const loadsAhead = !capturePageIn(document);
  // Nested clips can only show in their intersection. Keep the original source clock when seeking into it.
  const sectionWindow = (el: Element) => {
    if (!studioPreview || !mediaDeferred) return null;
    const section = silentVideoSection(el);
    if (!section || isDiscoveryStamped(section)) return null;
    const options = {
      timelineRegistry: window.__timelines ?? {},
      resolver: timingResolverFor(true),
    };
    let span = runtimeElementWindow(section, options);
    for (let parent = section.parentElement; span && parent; parent = parent.parentElement) {
      if (parent.hasAttribute("data-composition-id")) break;
      if (!parent.hasAttribute("data-start") || isDiscoveryStamped(parent)) continue;
      const outer = runtimeElementWindow(parent, options);
      if (outer) span = cutToHostSlots(span, [outer]);
    }
    return span;
  };
  // A film without a fixed end or a clip timed from this source needs its length before playback.
  let referenceRevision = -1;
  const timingTargets = new Set<string>();
  const canWaitForSection = (el: HTMLMediaElement) => {
    if (!sectionWindow(el)) return false;
    const root = resolveRootCompositionElement();
    if ((parseStrictFiniteTimingNumber(root?.getAttribute("data-duration")) ?? 0) <= 0)
      return false;
    if (!el.id) return true;
    if (referenceRevision !== compositionTimingRevision) {
      timingTargets.clear();
      for (const node of document.querySelectorAll("[data-start]")) {
        const value = parseStartExpression(node.getAttribute("data-start"));
        if (value && value.kind !== "absolute") timingTargets.add(value.refId);
      }
      referenceRevision = compositionTimingRevision;
    }
    return !timingTargets.has(el.id);
  };
  const preloadStart = (el: HTMLMediaElement) =>
    sectionWindow(el)?.start ?? resolveAbsoluteMediaStartSeconds(el);
  const visibleForLoad = (
    el: HTMLMediaElement,
    time: number,
    visibleAt: ReturnType<typeof timedVisibilityAt>,
  ) => {
    const span = sectionWindow(el);
    return (!span || (time >= span.start && time < span.end)) && visibleAt(el, time);
  };
  const skipFarScenes = createFarSceneSkip((host) =>
    runtimeElementWindow(host, {
      timelineRegistry: window.__timelines ?? {},
      resolver: timingResolverFor(true),
    }),
  );
  // A clip's first visible style pass is slow; playing, each hidden clip gets it once just before its start.
  const clipsNeverStyledVisible = new Set<StylableElement>();
  const clipsStyledVisible = new WeakSet<Element>();
  let neverStyledStarts = { revision: -1, starts: new WeakMap<StylableElement, number>() };
  const neverStyledStart = (el: StylableElement, revision: number): number => {
    if (neverStyledStarts.revision !== revision)
      neverStyledStarts = { revision, starts: new WeakMap() };
    let start = neverStyledStarts.starts.get(el);
    if (start === undefined) {
      start = resolveStartForElement(el, Number.NaN);
      neverStyledStarts.starts.set(el, start);
    }
    return start;
  };
  const styleClipsDueVisibleOnce = (t: number, revision: number) => {
    if (clipsNeverStyledVisible.size === 0 || !clock.isPlaying()) return;
    const clips: StylableElement[] = [];
    for (const el of clipsNeverStyledVisible) {
      const start = neverStyledStart(el, revision);
      if (!(start <= t + LOOKAHEAD_SECONDS) && el.isConnected && el.hasAttribute(CLIP_HIDDEN_ATTR))
        continue;
      clipsNeverStyledVisible.delete(el);
      if (el.isConnected && el.hasAttribute(CLIP_HIDDEN_ATTR) && start > t) clips.push(el);
    }
    if (clips.length === 0) return;
    const farHosts = new Set(clips.flatMap((el) => el.closest(`[${FAR_SCENE_ATTR}]`) ?? []));
    for (const host of farHosts) host.removeAttribute(FAR_SCENE_ATTR);
    const hideAgain = showClips(clips);
    void getComputedStyle(clips[0]!).visibility;
    hideAgain();
    for (const host of farHosts) host.setAttribute(FAR_SCENE_ATTR, "");
    for (const el of clips) clipsStyledVisible.add(el);
  };
  // Set once the scene swap is in place; true while a scene playing at the time is still parked.
  let moveSceneWindow = (_time: number): boolean => false;
  const LOOKAHEAD_SECONDS = 2;
  const RELEASE_LOOKAHEAD_SECONDS = 4;
  // The player keeps a connection per file for the clips on screen and the next take only (see inPlayerFrame).
  const playerFrame = inPlayerFrame(document);
  const NEXT_TAKE_SPAN_SECONDS = 0.5;
  let nextTakes: { t: number; bound: number; clips: Set<HTMLMediaElement> } | null = null;
  const fileOf = (el: HTMLMediaElement) =>
    unproxiedSrc(el) ?? el.querySelector("source")?.getAttribute("src") ?? "";
  const nextTakeClips = (t: number): Set<HTMLMediaElement> => {
    if (nextTakes?.t === t && nextTakes.bound === metadataBoundMedia.size) return nextTakes.clips;
    const byFile = new Map<string, { el: HTMLMediaElement; start: number }[]>();
    for (const el of metadataBoundMedia) {
      const file = fileOf(el);
      const start = preloadStart(el);
      if (!el.isConnected || !file || !(start > t)) continue;
      byFile.set(file, [...(byFile.get(file) ?? []), { el, start }]);
    }
    const clips = new Set<HTMLMediaElement>();
    for (const later of byFile.values()) {
      const next = Math.min(...later.map((clip) => clip.start));
      for (const clip of later) if (clip.start <= next + NEXT_TAKE_SPAN_SECONDS) clips.add(clip.el);
    }
    nextTakes = { t, bound: metadataBoundMedia.size, clips };
    return clips;
  };
  // An edit can land a paused playhead on the clip before the one it shows (Delete, Undo), and a clip freed there is
  // black until the next seek. One at most, never while playing: each holds a connection and a decoder.
  let clipBefore: { t: number; index: MediaClipIndex; el: HTMLMediaElement | null } | null = null;
  const isClipBefore = (el: HTMLMediaElement, t: number): boolean => {
    if (!playerFrame || !isVideoElement(el) || playingOrHeldForData()) return false;
    if (mediaNearPlayhead.get(el) !== true || el.error || browserReadyState(el) < 2) return false;
    // Kept only once loaded, never asked for: an open request holds up the clip a jump lands on and the next take.
    if (el.networkState === HTMLMediaElement.NETWORK_LOADING) return false;
    // Chrome and Firefox report no loading for a paused clip whose request is still open with unread bytes.
    if (isWebKit() ? isLongSource(el) : !wholeFileBuffered(el)) return false;
    const index = resolveMediaClipIndex(compositionTimingRevision);
    if (clipBefore?.t !== t || clipBefore.index !== index) {
      const duration = getSafeTimelineDurationSeconds(state.capturedTimeline, 0);
      const isShown = ({ start, end }: RuntimeMediaClip) =>
        isClipOnScreenAt(t, start, end, state.canonicalFps, duration);
      const trackOf = (clip: RuntimeMediaClip) => parseAuthoredTrack(clip.el, Number.NaN);
      const shown = index.clips.filter((clip) => isShown(clip) && isVideoElement(clip.el));
      const before = [...index.byEnd]
        .reverse()
        .find(
          (clip) =>
            clip.start < t &&
            !isShown(clip) &&
            isVideoElement(clip.el) &&
            shown.some((on) => trackOf(on) === trackOf(clip) && hostOf(on.el) === hostOf(clip.el)),
        );
      clipBefore = { t, index, el: before?.el ?? null };
    }
    return clipBefore.el === el;
  };
  // Unskipped while within the window on either side of the playhead, so a step or shuttle back
  // across a cut finds the clip it left still loaded; the edge checks catch a clip shorter than it.
  const dueSoon = (
    node: Element,
    visibleAt: ReturnType<typeof timedVisibilityAt>,
    t: number,
    ahead = LOOKAHEAD_SECONDS,
  ) => {
    const span = sectionWindow(node);
    if (span) return span.start < span.end && span.start <= t + ahead && span.end >= t - ahead;
    const start = isMediaElement(node)
      ? resolveAbsoluteMediaStartSeconds(node)
      : resolveStartForElement(node, Number.NaN);
    const end = start + (resolveDurationForElement(node) ?? Number.NaN);
    return (
      (start > t && start <= t + ahead) ||
      (end <= t && end >= t - ahead) ||
      visibleAt(node, t + ahead)
    );
  };
  // Where Studio's loop wraps to (window.__hf.setLoopStart); null when it does not loop.
  let loopStartSeconds: number | null = null;
  // Unauthored-length videos enter the window once their length is cached (sourceLength.ts); on a capture page
  // an unloaded one also waits until due, or a long film's clips exhaust renderer/GPU decoders.
  const inPreloadWindow = (el: HTMLMediaElement) =>
    mediaDeferred &&
    el.hasAttribute("data-start") &&
    (lengthIsAuthored(el) ||
      canWaitForSection(el) ||
      (remembersLength(el) && knowsLength(el) && Number.isFinite(sourceLengthOf(el))) ||
      (!loadsAhead && browserReadyState(el) === HTMLMediaElement.HAVE_NOTHING));

  // Media on screen or due within the look-ahead loads; the rest stops holding a connection to
  // the origin that also serves Studio's thumbnails.
  const mediaNearPlayhead = new WeakMap<HTMLMediaElement, boolean>();
  // During playback a clip that starts arms the next clip on its track, which a cold 2 s look-ahead
  // cannot fetch in time on a slow link.
  const armedBy = new WeakMap<HTMLMediaElement, HTMLMediaElement>();
  const armedFrom = new WeakSet<HTMLMediaElement>();
  const approachingMedia = new WeakSet<HTMLMediaElement>();
  const prepareInWindow = (el: HTMLMediaElement) => {
    if (waitsForHidingToPaint(el)) return;
    prepareUpcomingMedia(
      el,
      () => !state.tornDown && mediaNearPlayhead.get(el) === true && preloadStart(el) > clock.now(),
    );
  };
  // Moved in the step that hides it, a video can show its new picture before the screen gets the hiding.
  const prepareOnceHidingIsPainted = (el: HTMLVideoElement) => {
    if (!loadsAhead || window.__HF_EXPORT_RENDER_SEEK_CONFIG) return;
    if (document.visibilityState === "hidden") return;
    const hiding = {};
    hidingNotPainted.set(el, hiding);
    const prepare = () => {
      document.removeEventListener("visibilitychange", prepare);
      if (hidingNotPainted.get(el) !== hiding) return;
      const mayBeLandedOn = !state.tornDown && previewSeek?.targetTime !== undefined;
      if (mayBeLandedOn) return void requestAnimationFrame(prepare);
      hidingNotPainted.delete(el);
      if (approachingMedia.has(el)) prepareInWindow(el);
    };
    requestAnimationFrame(() => requestAnimationFrame(prepare));
    document.addEventListener("visibilitychange", prepare);
  };
  // An untracked clip (NaN) shares a track with nothing, as in the timeline payload.
  const hostOf = (el: Element) => el.parentElement?.closest("[data-composition-id]");
  // Clips due soon fetch a few at a time, earliest first: a fast cut sequence has dozens inside the
  // look-ahead, and fetching them all queues the clip that is due behind clips that are not.
  const PREFETCH_SLOTS = 3;
  const prefetching = new Set<HTMLMediaElement>();
  type WaitingPrefetch = { element: HTMLMediaElement; start: number };
  const waitingForSlot = new Map<HTMLMediaElement, WaitingPrefetch>();
  let waitingForSlotOrder: WaitingPrefetch[] = [];
  let waitingForSlotHead = 0;
  let waitingForSlotRevision = -1;
  const comparePrefetchStart = (left: WaitingPrefetch, right: WaitingPrefetch) => {
    const difference = left.start - right.start;
    return Number.isNaN(difference) ? 0 : difference;
  };
  const inPrefetchOrder = (elements: Iterable<HTMLMediaElement>) =>
    Array.from(elements, (element) => ({
      element,
      start: preloadStart(element),
    })).sort(comparePrefetchStart);
  const refreshWaitingForSlotOrder = (revision: number) => {
    if (waitingForSlotRevision === revision) return;
    waitingForSlotOrder = inPrefetchOrder(waitingForSlot.keys());
    waitingForSlotHead = 0;
    for (const entry of waitingForSlotOrder) waitingForSlot.set(entry.element, entry);
    waitingForSlotRevision = revision;
  };
  const compactWaitingForSlot = () => {
    const remaining = waitingForSlotOrder.length - waitingForSlotHead;
    if (waitingForSlotHead > 64 && waitingForSlotHead >= remaining) {
      waitingForSlotOrder = waitingForSlotOrder.slice(waitingForSlotHead);
      waitingForSlotHead = 0;
    }
    if (waitingForSlotOrder.length - waitingForSlotHead > waitingForSlot.size * 2 + 64) {
      waitingForSlotOrder = waitingForSlotOrder
        .slice(waitingForSlotHead)
        .filter((entry) => waitingForSlot.get(entry.element) === entry);
      waitingForSlotHead = 0;
    }
  };
  const addWaitingForSlot = (element: HTMLMediaElement) => {
    if (waitingForSlot.has(element)) return;
    compactWaitingForSlot();
    const entry = { element, start: preloadStart(element) };
    let low = waitingForSlotHead;
    let high = waitingForSlotOrder.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (comparePrefetchStart(waitingForSlotOrder[middle]!, entry) <= 0) low = middle + 1;
      else high = middle;
    }
    waitingForSlotOrder.splice(low, 0, entry);
    waitingForSlot.set(element, entry);
  };
  const removeWaitingForSlot = (element: HTMLMediaElement) => {
    if (waitingForSlot.delete(element)) compactWaitingForSlot();
  };
  const DUE_SOON_SECONDS = 2;
  // Enough for its picture and a start. More would hold back the first insert on another track until it is late.
  const ENOUGH_AHEAD_SECONDS = 1;
  const LINE_IS_FREE_EVENTS = [
    "progress",
    "suspend",
    "canplaythrough",
    "stalled",
    "error",
    "emptied",
  ];
  const getsNothing = new WeakSet<HTMLMediaElement>();
  // Loading, and without its next second: the others would take the line from it.
  const needsTheLine = (el: HTMLMediaElement): boolean => {
    const { networkState } = el;
    // Without a `src` this state also means every <source> failed, with no error on the clip.
    const starts = networkState === HTMLMediaElement.NETWORK_NO_SOURCE && el.hasAttribute("src");
    if ((networkState !== HTMLMediaElement.NETWORK_LOADING && !starts) || el.error) return false;
    if (!el.isConnected || mediaNearPlayhead.get(el) === false || getsNothing.has(el)) return false;
    if (el.closest("[data-hidden]")) return false;
    const inPoint = readMediaStart(el);
    const from = Math.max(el.currentTime, inPoint);
    const outPoint =
      inPoint + (resolveDurationForElement(el) ?? Infinity) * (el.defaultPlaybackRate || 1);
    const until = Math.min(from + ENOUGH_AHEAD_SECONDS, outPoint, el.duration || Infinity) - 0.1;
    for (let i = 0; i < el.buffered.length; i++)
      if (el.buffered.start(i) <= from + 0.1 && el.buffered.end(i) >= until) return false;
    return true;
  };
  const NO_DATA_FOR_MS = 4000;
  const takingTheLine = new Map<HTMLMediaElement, ReturnType<typeof wallSetTimeout>>();
  const expectData = (el: HTMLMediaElement) => {
    wallClearTimeout(takingTheLine.get(el));
    const noDataCame = () => {
      if (!needsTheLine(el)) return expectData(el);
      getsNothing.add(el);
      fillPrefetchSlots();
    };
    takingTheLine.set(el, wallSetTimeout(noDataCame, NO_DATA_FOR_MS));
  };
  const lineMayBeFree = ({ currentTarget, type }: Event) => {
    const el = currentTarget as HTMLMediaElement;
    if (type === "stalled" || type === "error") getsNothing.add(el);
    else getsNothing.delete(el);
    if (type === "progress" || type === "emptied") expectData(el);
    if (!needsTheLine(el)) fillPrefetchSlots();
  };
  const giveUpTheLine = (el: HTMLMediaElement): boolean => {
    if (!takingTheLine.has(el)) return false;
    for (const type of LINE_IS_FREE_EVENTS) el.removeEventListener(type, lineMayBeFree, true);
    wallClearTimeout(takingTheLine.get(el));
    return takingTheLine.delete(el);
  };
  runtimeCleanupCallbacks.push(() => {
    for (const el of takingTheLine.keys()) giveUpTheLine(el);
  });
  const takeTheLine = (el: HTMLMediaElement) => {
    if (!isChromium() || takingTheLine.has(el)) return;
    expectData(el);
    // Captured: a failed <source> reports on itself, and that does not bubble. Real Safari gains nothing by this.
    for (const type of LINE_IS_FREE_EVENTS) el.addEventListener(type, lineMayBeFree, true);
  };
  const noSlotFor = (el: HTMLMediaElement, start?: number): boolean => {
    if (prefetching.size >= PREFETCH_SLOTS) return true;
    for (const other of takingTheLine.keys()) {
      const loaded =
        other.networkState === HTMLMediaElement.NETWORK_IDLE && browserReadyState(other) >= 3;
      if (loaded || !other.isConnected) giveUpTheLine(other);
      else if (other !== el && needsTheLine(other)) {
        start ??= preloadStart(el);
        if (start <= clock.now() + DUE_SOON_SECONDS * state.playbackRate) return false;
        // The next clip on a track loads however late it starts; it holds back none that comes before it.
        if (preloadStart(other) < start) return true;
      }
    }
    return false;
  };
  // Safari loads a later clip in full, so beside a visible one it takes the line its picture needs. Only a frame
  // painted for the clip's second counts: data, time and no seek are all reported while the old one still shows.
  const LONGEST_HEAD_START_FOR_A_PICTURE_MS = 8000;
  const PICTURE_OF_ITS_TIME_SECONDS = 0.25;
  const A_LONGER_FRAME_IS_THE_PICTURE_AFTER_MS = 500;
  type Picture = {
    visible: boolean;
    mediaTime: number;
    paintedAtMs: number;
    missingSinceMs: number | null;
    stop: () => void;
  };
  const pictures = new Map<HTMLVideoElement, Picture>();
  const picturesGoFirst = () =>
    isWebKit() &&
    loadsAhead &&
    typeof HTMLVideoElement.prototype.requestVideoFrameCallback === "function";
  const followPicture = (el: HTMLVideoElement, visible: boolean) => {
    const known = pictures.get(el);
    if (known) known.visible = visible;
    if (known || !visible || !picturesGoFirst()) return;
    const none = { mediaTime: Number.NaN, paintedAtMs: Number.POSITIVE_INFINITY };
    const picture: Picture = { visible, ...none, missingSinceMs: null, stop: () => {} };
    const onPainted: VideoFrameRequestCallback = (_now, { mediaTime }) => {
      Object.assign(picture, { mediaTime, paintedAtMs: performance.now() });
      frame = el.requestVideoFrameCallback(onPainted);
      if (picture.missingSinceMs !== null) fillPrefetchSlots();
    };
    let frame = el.requestVideoFrameCallback(onPainted);
    const onEmptied = () => Object.assign(picture, none, { missingSinceMs: null });
    const onSeeking = () => void (picture.paintedAtMs = none.paintedAtMs);
    el.addEventListener("emptied", onEmptied);
    el.addEventListener("seeking", onSeeking);
    picture.stop = () => {
      el.cancelVideoFrameCallback(frame);
      el.removeEventListener("emptied", onEmptied);
      el.removeEventListener("seeking", onSeeking);
      pictures.delete(el);
    };
    pictures.set(el, picture);
  };
  const isPictureMissing = (el: HTMLVideoElement, picture: Picture): boolean => {
    const hasNoPicture = browserReadyState(el) >= 2 && el.videoWidth === 0;
    if (!picture.visible || isUnplayable(el) || hasNoPicture) return false;
    const { mediaTime, paintedAtMs } = picture;
    // Its first picture came before the player listened, and is the right one at the file's start.
    if (Number.isNaN(mediaTime) && el.currentTime <= PICTURE_OF_ITS_TIME_SECONDS)
      return el.seeking || hasKeptSeek(el) || browserReadyState(el) < 2;
    if (Math.abs(mediaTime - el.currentTime) <= PICTURE_OF_ITS_TIME_SECONDS) return hasKeptSeek(el);
    // A screen recording holds one frame for seconds. The file's first is no such sign in a paused clip: iOS paints
    // it before the one a seek asked for.
    const longFrame = !el.seeking && (mediaTime > PICTURE_OF_ITS_TIME_SECONDS || !el.paused);
    return !(longFrame && performance.now() - paintedAtMs > A_LONGER_FRAME_IS_THE_PICTURE_AFTER_MS);
  };
  // The jump and its pass tell anew what is on screen: no pass visits a scene's video without a data-start of its own.
  const startPicturesOver = () => {
    for (const picture of pictures.values())
      Object.assign(picture, { visible: false, missingSinceMs: null });
  };
  let pictureTimer: ReturnType<typeof wallSetTimeout> | undefined;
  // In a playing film the next clip is due by the clock: one that has its data and is only slow to draw gains
  // nothing from the line, and the next would come on screen before its seek landed.
  const needsNoLine = (el: HTMLVideoElement) =>
    playingOrHeldForData() &&
    !hasKeptSeek(el) &&
    canResumeFrom(el) &&
    // Right after a jump the element can still tell the readiness of the place it left.
    (!el.seeking || buffersAhead(el));
  const awaitsPicture = (): boolean => {
    if (!picturesGoFirst()) return false;
    let awaited = previewSeek?.time !== undefined;
    for (const [el, picture] of pictures) {
      if (!el.isConnected) picture.stop();
      else if (!isPictureMissing(el, picture)) picture.missingSinceMs = null;
      else {
        picture.missingSinceMs ??= performance.now();
        const waited = performance.now() - picture.missingSinceMs;
        awaited ||= waited < LONGEST_HEAD_START_FOR_A_PICTURE_MS && !needsNoLine(el);
      }
    }
    wallClearTimeout(pictureTimer);
    if (awaited)
      pictureTimer = wallSetTimeout(fillPrefetchSlots, A_LONGER_FRAME_IS_THE_PICTURE_AFTER_MS);
    return awaited;
  };
  runtimeCleanupCallbacks.push(() => {
    wallClearTimeout(pictureTimer);
    for (const { stop } of pictures.values()) stop();
  });
  const PREFETCH_SETTLED_EVENTS = ["canplay", "suspend", "error"];
  const endPrefetch = (el: HTMLMediaElement) => {
    for (const type of PREFETCH_SETTLED_EVENTS) el.removeEventListener(type, onPrefetchSettled);
    return prefetching.delete(el);
  };
  const onPrefetchSettled = (event: Event) => {
    const el = event.currentTarget as HTMLMediaElement;
    // A load() queues a suspend of the stopped fetch before the new one starts; only a playable clip is done.
    if (event.type !== "error" && browserReadyState(el) < 3) return;
    endPrefetch(el);
    fillPrefetchSlots();
  };
  let fillingSlots = false;
  const fillPrefetchSlots = () => {
    if (state.tornDown || (waitingForSlot.size > 0 && awaitsPicture())) return;
    const start = (el: HTMLMediaElement) => {
      waitingForSlot.delete(el);
      if (el.isConnected) syncTimedElementVisibility(state.currentTime, [el]);
    };
    fillingSlots = true;
    try {
      if (picturesGoFirst())
        for (const el of [...waitingForSlot.keys()]) if (isArmed(el)) start(el);
      withTimingResolver(() => refreshWaitingForSlotOrder(readCompositionTimingRevision()));
      while (waitingForSlotHead < waitingForSlotOrder.length) {
        const entry = waitingForSlotOrder[waitingForSlotHead]!;
        if (waitingForSlot.get(entry.element) === entry && noSlotFor(entry.element, entry.start))
          break;
        waitingForSlotHead++;
        if (waitingForSlot.get(entry.element) === entry) start(entry.element);
      }
    } finally {
      fillingSlots = false;
    }
    compactWaitingForSlot();
  };
  let fillQueued = false;
  const fillSlotsAfterThisPass = () => {
    if (fillQueued) return;
    fillQueued = true;
    queueMicrotask(() => {
      fillQueued = false;
      fillPrefetchSlots();
    });
  };
  const isArmed = (el: HTMLMediaElement) => {
    const armer = armedBy.get(el);
    return armer !== undefined && armedFrom.has(armer);
  };
  const startPrefetch = (el: HTMLMediaElement) => {
    prefetchMedia(el);
    takeTheLine(el);
    prepareInWindow(el);
    if (prefetching.has(el) || browserReadyState(el) >= 3) return;
    prefetching.add(el);
    for (const type of PREFETCH_SETTLED_EVENTS) el.addEventListener(type, onPrefetchSettled);
  };
  const armNextOnTrack = (el: HTMLMediaElement) => {
    const track = parseAuthoredTrack(el, Number.NaN);
    const clips = buildRuntimeMediaCache(
      Array.from(metadataBoundMedia).filter(
        (m) =>
          m.isConnected && parseAuthoredTrack(m, Number.NaN) === track && hostOf(m) === hostOf(el),
      ),
    ).mediaClips;
    const end = clips.find((clip) => clip.el === el)?.end ?? Number.NaN;
    let next: (typeof clips)[number] | undefined;
    for (const clip of clips)
      if (
        clip.el !== el &&
        clip.start >= end - instantTolerance(end) &&
        !(next && next.start <= clip.start)
      )
        next = clip;
    if (!next || !inPreloadWindow(next.el)) return;
    armedBy.set(next.el, el);
    if (mediaNearPlayhead.get(next.el) !== true) {
      if (picturesGoFirst()) {
        addWaitingForSlot(next.el);
        return fillSlotsAfterThisPass();
      }
      mediaNearPlayhead.set(next.el, true);
      removeWaitingForSlot(next.el);
      startPrefetch(next.el);
    }
  };
  let bufferingFor: HTMLMediaElement[] = [];
  const playingOrHeldForData = () => clock.isPlaying() || bufferingFor.length > 0;
  let keepLateMedia = false;
  // Clips the film gave up waiting for. Each stays paused, out of the media sync's hands, until it can play from the
  // film's place; the film then waits for that seek as for any other.
  const playedOnWithout = new Map<HTMLMediaElement, { src: string; soughtAtMs?: number }>();
  const isPlayedWithout = (el: HTMLMediaElement): boolean =>
    playedOnWithout.get(el)?.src === el.currentSrc;
  // A sealed player copies only the clips this list names. ponytail: once blocked, every watched
  // change re-reads all media; scope the observer to media records if that shows in a profile.
  const listParentCopies = parentCopyLayers();
  const postParentCopiesWhileTheyChange = (type: "media-autoplay-blocked" | "parent-copies") => {
    let posted = "";
    const post = () => {
      const media = parentCopies(listParentCopies);
      const next = JSON.stringify(media);
      if (next === posted || state.tornDown) return;
      posted = next;
      postRuntimeMessage({ source: "hf-preview", type, media });
    };
    post();
    if (typeof MutationObserver === "undefined") return;
    let queued = false;
    const observer = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        post();
      });
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        ...DURATION_FLOOR_INPUT_ATTRIBUTES,
        "data-hidden",
        "src",
        "preload",
        "muted",
        "loop",
        "data-has-audio",
        "data-playback-start",
        ...PARENT_COPY_ATTRIBUTES,
      ],
    });
    runtimeCleanupCallbacks.push(() => observer.disconnect());
  };
  // The parent plays these clips from decoded buffers; the film keeps its own copy of each silent.
  const parentMuted = new Set<HTMLMediaElement>();
  const claimedByParent = (el: HTMLMediaElement): boolean => {
    if (state.parentAudioClips.size === 0) return false;
    const key = listedCopyKeys.get(el);
    const claimed = key !== undefined && state.parentAudioClips.has(key);
    if (claimed) parentMuted.add(el);
    return claimed;
  };
  const preloadNearPlayhead = (
    el: HTMLMediaElement,
    visible: boolean,
    upcoming: boolean,
    time: number,
    forLoop: boolean,
  ) => {
    // A hold for data is still playing: fetching other clips now would take bandwidth from the starved one.
    const playing = clock.isPlaying() || bufferingFor.length > 0;
    if (visible) takeTheLine(el);
    if (!(visible && playing)) armedFrom.delete(el);
    else if (!armedFrom.has(el)) {
      armedFrom.add(el);
      armNextOnTrack(el);
    }
    // An arm lasts while the clip that set it plays on screen, so a jump away drops it.
    const armed = isArmed(el);
    const decided = mediaNearPlayhead.get(el);
    if (isVideoElement(el)) followPicture(el, visible);
    // While playing, a clip that has passed is not fetched again, and one still downloading is released:
    // either only takes bandwidth from the next ones. A loaded clip stays for a scrub back.
    const passed =
      !visible &&
      !forLoop &&
      playing &&
      (sectionWindow(el)?.end ??
        resolveAbsoluteMediaStartSeconds(el) + (resolveDurationForElement(el) ?? Number.NaN)) <=
        time;
    const spent =
      passed && (decided !== true || (el.networkState === 2 && browserReadyState(el) < 4));
    // Safari's later clips start from the queue, once the pass has told which clips are visible.
    const yields =
      picturesGoFirst() &&
      !fillingSlots &&
      !visible &&
      decided !== true &&
      (armed || (upcoming && !spent));
    const blocked = upcoming && !visible && !armed && decided !== true && noSlotFor(el);
    const unslotted = yields || blocked;
    if (unslotted) addWaitingForSlot(el);
    else removeWaitingForSlot(el);
    if (yields && !blocked) fillSlotsAfterThisPass();
    const near = visible || (armed && !yields) || (upcoming && !unslotted && !spent);
    decideFileTurn(el, visible);
    if (near) giveBackWhenDue(el);
    const slotIsFree = (visible || !near) && endPrefetch(el);
    const lineIsFree = !near && giveUpTheLine(el);
    if (slotIsFree || lineIsFree) queueMicrotask(fillPrefetchSlots);
    const approaching = near && !visible && preloadStart(el) > clock.now();
    const wasApproaching = approachingMedia.has(el);
    if (approaching) approachingMedia.add(el);
    else approachingMedia.delete(el);
    if (decided === near) {
      if (approaching && !wasApproaching) prepareInWindow(el);
      return;
    }
    mediaNearPlayhead.set(el, near);
    if (!near) {
      const wasPreloading = el.preload !== "none";
      setRuntimePreload(el, "none");
      const video = freesBufferedVideo(el);
      const holdsPipeline = video
        ? decided || browserReadyState(el) > 0 || el.networkState === 2
        : wasPreloading && decided;
      if (holdsPipeline) withoutOwnTimingRecords(el, () => releaseMedia(el, video || !loadsAhead));
    } else if (!visible || decided === undefined) {
      // Not a clip a jump lands on: the media sync arms that one, and load() would undo its seek.
      if (visible) preloadMedia(el);
      else startPrefetch(el);
    }
  };
  const freeFailedClipBefore = ({ target }: Event) => {
    if (!clipBefore?.el || target !== clipBefore.el || playingOrHeldForData()) return;
    // A jump may be landing on it.
    if (previewSeek?.time !== undefined || clipBefore.t !== clock.now()) return;
    preloadNearPlayhead(clipBefore.el, false, false, clipBefore.t, false);
  };
  document.addEventListener("error", freeFailedClipBefore, true);
  runtimeCleanupCallbacks.push(() =>
    document.removeEventListener("error", freeFailedClipBefore, true),
  );
  const hasVisibleVideoPicture = (el: HTMLMediaElement): boolean =>
    isVideoElement(el) &&
    visibilityDecided.get(el) === true &&
    el.videoWidth > 0 &&
    (browserReadyState(el) >= HTMLMediaElement.HAVE_CURRENT_DATA ||
      (browserReadyState(el) >= HTMLMediaElement.HAVE_METADATA && el.seeking)) &&
    !el.hasAttribute(HELD_VIDEO_ATTR) &&
    !getPausedVideoFrame(el);
  const moveMediaWindow = (time: number, clips: RuntimeMediaClip[]) =>
    withTimingResolver(() => {
      const visibleAt = timedVisibilityAt();
      for (const el of metadataBoundMedia) armedFrom.delete(el);
      for (const el of metadataBoundMedia) {
        if (mediaNearPlayhead.get(el) !== true || clips.some((clip) => clip.el === el)) continue;
        if (
          visibleForLoad(el, time, visibleAt) ||
          (loadsAhead &&
            (dueSoon(el, visibleAt, time, RELEASE_LOOKAHEAD_SECONDS) ||
              hasVisibleVideoPicture(el) ||
              isClipBefore(el, time) ||
              (playerFrame && !failedToLoad(el) && nextTakeClips(time).has(el))))
        )
          continue;
        preloadNearPlayhead(el, false, false, time, false);
      }
      for (const { el } of clips) {
        if (mediaNearPlayhead.get(el) === false) mediaNearPlayhead.set(el, true);
        giveBackWhenDue(el);
        // Its picture can be painted before the jump lands and a pass sees it.
        if (isVideoElement(el)) followPicture(el, true);
      }
    });
  // Held past the look-ahead so a scrub across its edge does not refetch, and while playing when
  // due at the loop start.
  const dueAtLoopStart = (el: HTMLMediaElement, visibleAt: ReturnType<typeof timedVisibilityAt>) =>
    loopStartSeconds !== null &&
    clock.isPlaying() &&
    (visibleForLoad(el, loopStartSeconds, visibleAt) ||
      dueSoon(el, visibleAt, loopStartSeconds, RELEASE_LOOKAHEAD_SECONDS));
  const mediaStaysDue = (
    el: HTMLMediaElement,
    visibleAt: ReturnType<typeof timedVisibilityAt>,
    t: number,
  ) =>
    (mediaNearPlayhead.get(el) === true && dueSoon(el, visibleAt, t, RELEASE_LOOKAHEAD_SECONDS)) ||
    dueAtLoopStart(el, visibleAt);

  const shownVideos = new WeakSet<Element>();
  const visibilityDecided = new WeakMap<Element, boolean>();
  // The pass hides with `!important`; a script's write replaces the declaration and drops it. So a
  // plain inline hidden on a clip in its window is the script's, except on a clip authored that way.
  const clipsSeen = new WeakSet<Element>();
  const authoredInlineHidden = new WeakSet<Element>();
  const scriptVisibility = new WeakMap<Element, string>();
  const hiddenByScript = (el: StylableElement): boolean =>
    el.style.visibility === "hidden" &&
    el.style.getPropertyPriority("visibility") !== "important" &&
    !authoredInlineHidden.has(el);
  const hiddenUnderScript = new WeakMap<Element, boolean>();
  const underScriptHiddenClip = (el: Element, rootComp: Element | null): boolean => {
    for (let up = el.parentElement; up && up !== rootComp; up = up.parentElement) {
      if (up.hasAttribute("data-start") && isStylableElement(up) && hiddenByScript(up)) return true;
    }
    return false;
  };
  // Every time at which an element's visibility, upcoming or preload decision can flip: its own window
  // edges, the look-ahead and release edges around them, and the window edges of each timed ancestor.
  const decisionEdges = new Map<Element, number[] | null>();
  let decisionEdgesRevision = -1;
  const VISIBILITY_REACH_SECONDS = RELEASE_LOOKAHEAD_SECONDS + LOOKAHEAD_SECONDS + 1;
  const PLAYED_STEP_MAX_SECONDS = 1;
  const decisionEdgesOf = (
    node: Element,
    rootComp: HTMLElement,
    windowOf: (el: Element) => { start: number; end: number } | null,
  ): number[] | null => {
    const own = sectionWindow(node) ?? windowOf(node);
    if (!own || !Number.isFinite(own.start)) return null;
    // Which clip is next on its file flips at every other clip's start.
    if (playerFrame && isMediaElement(node)) return null;
    const edges: number[] = [];
    for (const ahead of [0, LOOKAHEAD_SECONDS, RELEASE_LOOKAHEAD_SECONDS])
      edges.push(own.start - ahead, own.end - ahead, own.end + ahead);
    for (let el = node.parentElement; el && el !== rootComp; el = el.parentElement) {
      if (!el.hasAttribute("data-start")) continue;
      const span = windowOf(el);
      if (!span || !Number.isFinite(span.start)) return null;
      edges.push(span.start, span.end);
    }
    return edges.filter((edge) => Number.isFinite(edge));
  };
  const unchangedSincePlayedFrom = (
    from: number,
    to: number,
    rootComp: HTMLElement | null,
    timingRevision: number,
  ): ((node: Element) => boolean) | null => {
    if (!rootComp || !(Math.abs(to - from) <= PLAYED_STEP_MAX_SECONDS)) return null;
    if (decisionEdgesRevision !== timingRevision) {
      decisionEdges.clear();
      decisionEdgesRevision = timingRevision;
      return null;
    }
    const windowOptions = {
      timelineRegistry: window.__timelines ?? {},
      resolver: timingResolverFor(true),
    };
    const windowOf = (el: Element) => runtimeElementWindow(el, windowOptions);
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    return (node) => {
      const decided = visibilityDecided.get(node);
      if (
        decided === undefined ||
        (isMediaElement(node) && (armedBy.has(node) || armedFrom.has(node)))
      )
        return false;
      // A script that changed a clip's visibility gets it decided again, as a full pass would.
      if (
        !node.hasAttribute(RUNTIME_STAMPED_ATTR) &&
        (node as HTMLElement).style.visibility !== (decided ? "visible" : "hidden")
      )
        return false;
      if (underScriptHiddenClip(node, rootComp) !== (hiddenUnderScript.get(node) ?? false))
        return false;
      let edges = decisionEdges.get(node);
      if (edges === undefined) {
        edges = decisionEdgesOf(node, rootComp, windowOf);
        decisionEdges.set(node, edges);
      }
      if (!edges) return false;
      for (const edge of edges) {
        if (edge >= lo && edge <= hi) return false;
        if (
          loopStartSeconds !== null &&
          Math.abs(edge - loopStartSeconds) <= VISIBILITY_REACH_SECONDS
        )
          return false;
      }
      return true;
    };
  };

  const applyTimedElementVisibility = (
    currentTime: number,
    visibilityNodes: Element[],
    timingRevision?: number,
    playedFromSeconds?: number,
  ) => {
    if (timingRevision !== undefined) refreshWaitingForSlotOrder(timingRevision);
    // While the scene the playhead landed in mounts, the page keeps what it last drew.
    if (moveSceneWindow(currentTime)) return;
    const seekOwnsMedia = previewSeek?.targetTime !== undefined && !previewSeek.committing;
    const rootComp = resolveRootCompositionElement();
    let decidedTimedClip = false;
    // The clips on screen take the line first, wherever they stand in the page.
    const decideAfterThoseOnScreen: (() => void)[] = [];
    const visibleAt = timedVisibilityAt(timingRevision);
    const unchanged =
      playedFromSeconds === undefined || timingRevision === undefined
        ? null
        : unchangedSincePlayedFrom(playedFromSeconds, currentTime, rootComp, timingRevision);
    for (const node of dataHiddenDisplayNodes) {
      if (node.isConnected && node.hasAttribute("data-hidden")) continue;
      restoreDisplay(node);
      dataHiddenDisplayNodes.delete(node);
      if (nodeAffectsAudio(node)) hiddenAudioDirty = true;
    }
    for (const rawNode of visibilityNodes) {
      if (!isStylableElement(rawNode)) continue;

      if (rawNode.hasAttribute("data-hidden")) {
        if (isVideoElement(rawNode)) followPicture(rawNode, false);
        if (!dataHiddenDisplayNodes.has(rawNode)) {
          dataHiddenDisplayNodes.add(rawNode);
          if (nodeAffectsAudio(rawNode)) hiddenAudioDirty = true;
        }
        hideByDisplay(rawNode, false);
        if (isVideoElement(rawNode) || isImageElement(rawNode)) {
          colorGradingRuntime?.setSourceVisibility(rawNode, false);
        }
        continue;
      }

      const hasClipWindow = rawNode.hasAttribute("data-start");
      if (!hasClipWindow) continue;

      if (unchanged?.(rawNode)) continue;

      // Descendants must not override a hidden ancestor clip. CSS visibility can
      // otherwise leak child pixels through inactive scenes because a descendant
      // with visibility:visible escapes an ancestor's visibility:hidden.
      const underScript = underScriptHiddenClip(rawNode, rootComp);
      hiddenUnderScript.set(rawNode, underScript);
      const isVisibleNow =
        visibleAt(rawNode, currentTime) &&
        clipChainVisibleAt(rawNode.parentElement, currentTime, visibleAt, rootComp) &&
        !underScript;
      if (isVisibleNow && isVideoElement(rawNode)) {
        if (clock.isPlaying() && visibilityDecided.get(rawNode) === false)
          revealedByPlayback.push(rawNode);
        shownVideos.add(rawNode);
      }
      if (!isVisibleNow && isVideoElement(rawNode) && visibilityDecided.get(rawNode)) {
        prepareOnceHidingIsPainted(rawNode);
        if (coversCuts() && clock.isPlaying()) leftByPlayback.push(copyLeavingPicture(rawNode));
      }
      visibilityDecided.set(rawNode, isVisibleNow);
      const isRuntimeStamped = isDiscoveryStamped(rawNode);
      if (!clipsSeen.has(rawNode)) {
        clipsSeen.add(rawNode);
        if (rawNode.style.visibility === "hidden") authoredInlineHidden.add(rawNode);
      }
      if (!isRuntimeStamped && !(isVisibleNow && hiddenByScript(rawNode))) {
        const style = rawNode.style;
        const passHid = style.getPropertyPriority("visibility") === "important";
        if (!isVisibleNow && !passHid && !authoredInlineHidden.has(rawNode))
          scriptVisibility.set(rawNode, style.getPropertyValue("visibility"));
        const shown = isVisibleNow
          ? (passHid && scriptVisibility.get(rawNode)) || "visible"
          : "hidden";
        style.setProperty("visibility", shown, isVisibleNow ? "" : "important");
      }
      rawNode.toggleAttribute(CLIP_HIDDEN_ATTR, !isRuntimeStamped && !isVisibleNow);
      if (
        !isRuntimeStamped &&
        !isVisibleNow &&
        !clipsStyledVisible.has(rawNode) &&
        rawNode.isConnected
      )
        clipsNeverStyledVisible.add(rawNode);
      const upcoming =
        (hiddenImagesSkipped || mediaDeferred) &&
        !isVisibleNow &&
        dueSoon(rawNode, visibleAt, currentTime);
      if (upcoming && !rawNode.hasAttribute(STUDIO_PREVIEW_UPCOMING_ATTR))
        loadPreviewImagesIn(rawNode);
      rawNode.toggleAttribute(STUDIO_PREVIEW_UPCOMING_ATTR, upcoming);
      const managed = !seekOwnsMedia && isMediaElement(rawNode) && metadataBoundMedia.has(rawNode);
      if (managed && swappedAfterLearning(rawNode)) {
        mediaNearPlayhead.delete(rawNode);
        armLength(rawNode);
      } else if (managed && inPreloadWindow(rawNode)) {
        const stays =
          loadsAhead &&
          (playerFrame
            ? nextTakeClips(currentTime).has(rawNode) || isClipBefore(rawNode, currentTime)
            : upcoming || mediaStaysDue(rawNode, visibleAt, currentTime));
        const forLoop = loadsAhead && dueAtLoopStart(rawNode, visibleAt);
        const decide = () =>
          preloadNearPlayhead(rawNode, isVisibleNow, stays, currentTime, forLoop);
        const asksForTheLine = stays && !isVisibleNow && mediaNearPlayhead.get(rawNode) !== true;
        if (asksForTheLine && isChromium()) decideAfterThoseOnScreen.push(decide);
        else decide();
      }
      if (isMediaElement(rawNode)) {
        standInCaptureStill(rawNode, isVisibleNow);
        showStillWhenDue(rawNode, isVisibleNow);
      }
      if (!isMediaElement(rawNode) && !isImageElement(rawNode)) decidedTimedClip = true;
      if (isVideoElement(rawNode) || isImageElement(rawNode)) {
        colorGradingRuntime?.setSourceVisibility(rawNode, isVisibleNow);
      }
      if (isVisibleNow) {
        restoreDisplay(rawNode);
      } else if (isTimedClipInFlow(rawNode) && isTimedClipLeaf(rawNode)) {
        hideByDisplay(rawNode, true);
        const due = dueInHiddenAncestor(rawNode, currentTime, visibleAt, rootComp);
        if (!isRuntimeStamped)
          markHiddenByDisplay(rawNode, due ? displayBeforeHide.get(rawNode)! : null);
      }
    }
    for (const decide of decideAfterThoseOnScreen) decide();
    if (decidedTimedClip && revealTimedClipsAfterFirstPass()) colorGradingRuntime?.refresh();
    skipFarScenes(currentTime);
    // Only when a `data-hidden` mutation actually moved something: the skips
    // this reschedule exists to re-run are what change the active set, so
    // firing it otherwise was an audible stop-and-restart across the whole mix
    // that rebuilt an identical set.
    const groupNeedsCapture = syncAudioGroupMute(currentTime);
    if ((hiddenAudioDirty || groupNeedsCapture) && clock.isPlaying()) {
      webAudio.stopAll();
      for (const el of webAudioMediaIn(document)) {
        if (isSilencedByHidden(el)) setRuntimeVolume(el, 0);
      }
      scheduleWebAudioForActiveClips();
    }
    hiddenAudioDirty = false;
  };

  // The timeline writes after the pass on a preview seek, so clips under a clip it just hid or showed
  // are decided again.
  const decideClipsUnderScriptHidden = (currentTime: number) => {
    const rootComp = resolveRootCompositionElement();
    const stale = queryForTransport("[data-start]").filter(
      (el) =>
        visibilityDecided.has(el) &&
        underScriptHiddenClip(el, rootComp) !== (hiddenUnderScript.get(el) ?? false),
    );
    if (stale.length > 0) syncTimedElementVisibility(currentTime, stale);
  };

  const STOP_HOLDING_FOR_A_CLIP_WITHOUT_NEW_DATA_MS = 8000;
  const revealBacking = createRevealBacking(
    STOP_HOLDING_FOR_A_CLIP_WITHOUT_NEW_DATA_MS,
    () => bufferingFor.length > 0,
  );
  runtimeCleanupCallbacks.push(revealBacking.clear);
  let revealedByPlayback: HTMLVideoElement[] = [];
  let leftByPlayback: (ReleasePicture | null)[] = [];
  const coversCuts = () =>
    playerFrame &&
    !studioPreview &&
    reportsSeekedBeforePainting() &&
    !state.nativeMediaSyncDisabled &&
    !isExportRenderDrivingFrames();

  // Scope 2 of 3 (see `withTimingResolver`). One resolver for the whole
  // visibility pass: every node costs 2 x (1 + ancestor depth) resolves, and
  // ancestor chains are shared between siblings. Its `el.load()` calls reach only clips timed by an
  // authored length, and it never awaits, so no duration the cache read can change.
  const syncTimedElementVisibility = (
    currentTime: number,
    visibilityNodes: Element[] = queryForTransport("[data-start], [data-hidden]"),
    timingRevision?: number,
    playedFromSeconds?: number,
  ) =>
    withTimingResolver(() => {
      revealedByPlayback = [];
      leftByPlayback = [];
      applyTimedElementVisibility(currentTime, visibilityNodes, timingRevision, playedFromSeconds);
      revealBacking.sync();
      const left = leftByPlayback.filter((release) => release !== null);
      if (revealedByPlayback.length > 0) backRevealedVideos(revealedByPlayback, left);
      else for (const release of left) release();
    });

  // Images a seek to `time` would reveal undecoded: skipped with their hidden clip, or still loading.
  const undecodedImagesShownAt = (time: number): HTMLImageElement[] =>
    withTimingResolver(() => {
      if (!hiddenImagesSkipped) return [];
      const rootComp = resolveRootCompositionElement();
      const visibleAt = timedVisibilityAt();
      return Array.from(document.images).filter(
        (img) =>
          img.closest(
            `[data-start]:not([${RUNTIME_STAMPED_ATTR}])[style*="visibility: hidden"]`,
          ) !== null &&
          (img.closest(SKIPPED_CLIP) !== null || !img.complete) &&
          clipChainVisibleAt(img, time, visibleAt, rootComp),
      );
    });

  /**
   * Clip windows sorted by each endpoint, so a seek can ask which windows it
   * crossed instead of asking every clip whether it is active.
   *
   * Rebuilt whenever the composition's timing inputs move — the same revision
   * the duration floors ride on, because the two are derived from the same
   * attributes, the same media metadata events and the same timeline registry.
   */
  interface MediaClipIndex {
    revision: number;
    clips: RuntimeMediaClip[];
    byStart: RuntimeMediaClip[];
    byEnd: RuntimeMediaClip[];
  }
  let mediaClipIndex: MediaClipIndex | null = null;
  // The transport time the last sync ran at, and the clips whose authored window
  // contained it. `null` means "unknown": the next pass visits everything and
  // reseeds. Only ever advanced when `syncRuntimeMedia` actually ran, so a pass
  // skipped for any reason widens the next sweep rather than skipping the
  // boundaries crossed in between.
  let lastSyncedMediaTimeSeconds: number | null = null;
  let mediaClipsInWindow: RuntimeMediaClip[] = [];
  let syncedClipIndex: MediaClipIndex | null = null;
  // Clips due now that could not play: every track holds until they can, so none runs on alone.

  // The one definition of "media the transport drives": timed itself, or hosted
  // by a composition whose timing it inherits. Both the media cache and the
  // paused-side enforcement read it, so neither can be narrower than the other.
  const isTransportManagedMedia = (element: HTMLMediaElement): boolean =>
    element.hasAttribute("data-start") ||
    Boolean(resolveMediaCompositionContext(element).compositionRoot);

  const buildRuntimeMediaCache = (elements?: Array<HTMLVideoElement | HTMLAudioElement>) =>
    refreshRuntimeMediaCache({
      elements,
      shouldIncludeElement: isTransportManagedMedia,
      resolveStartSeconds: (element) => {
        return resolveAbsoluteMediaStartSeconds(element);
      },
      resolveDurationSeconds: (element) => {
        const context = resolveMediaCompositionContext(element);
        const start = resolveAbsoluteMediaStartSeconds(element);
        const hostRemaining =
          context.inheritedStart != null &&
          context.inheritedDuration != null &&
          context.inheritedDuration > 0
            ? Math.max(0, context.inheritedStart + context.inheritedDuration - start)
            : null;
        const sourceDuration = Number.isFinite(sourceLengthOf(element))
          ? resolveNaturalMediaTimelineDuration(element, sourceLengthOf(element))
          : null;
        // The element's own data-duration is an explicit clip-length trim
        // (the studio writes it when you drag the clip edge). It must bound
        // playback so a trimmed track stops at its edge instead of running on
        // to the source-file or host-composition end. Absent → no cap (an
        // untrimmed clip plays its natural source length).
        const ownDuration = parseStrictFiniteTimingNumber(element.dataset.duration);
        const explicitDuration = ownDuration != null && ownDuration > 0 ? ownDuration : null;
        return resolveRuntimeMediaClipDuration({
          isVideo: element.tagName === "VIDEO",
          loops: element.loop,
          sourceDuration,
          hostRemaining,
          explicitDuration,
        });
      },
      resolveHostSlots: (el) => {
        const slots = resolveMediaHostSlots(el);
        const section = sectionWindow(el);
        return section ? [...slots, section] : slots;
      },
    });

  const resolveMediaClipIndex = (revision = readCompositionTimingRevision()): MediaClipIndex => {
    if (mediaClipIndex && mediaClipIndex.revision === revision) return mediaClipIndex;
    const clips = buildRuntimeMediaCache().mediaClips;
    mediaClipIndex = {
      revision,
      clips,
      byStart: [...clips].sort((a, b) => a.start - b.start),
      byEnd: [...clips].sort((a, b) => a.end - b.end),
    };
    return mediaClipIndex;
  };

  const clipWindows = (revision?: number): RuntimeMediaClip[] =>
    renderCaptureSeekStarted
      ? buildRuntimeMediaCache().mediaClips
      : resolveMediaClipIndex(revision).clips;

  /** Clips whose `endpoint` lies in [lo, hi], via binary search on the sorted
   *  array. Inclusive at both ends: over-visiting is free, under-visiting is a
   *  clip left playing. */
  const clipsWithEndpointBetween = (
    sorted: RuntimeMediaClip[],
    endpoint: (clip: RuntimeMediaClip) => number,
    lo: number,
    hi: number,
  ): RuntimeMediaClip[] => {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (endpoint(sorted[mid]!) < lo) low = mid + 1;
      else high = mid;
    }
    const crossed: RuntimeMediaClip[] = [];
    for (let i = low; i < sorted.length && endpoint(sorted[i]!) <= hi; i += 1)
      crossed.push(sorted[i]!);
    return crossed;
  };

  /**
   * The media elements this pass must visit, and the argument that the rest can
   * be skipped.
   *
   * `isActive` requires `isInClipWindow` (or, for audio, a start within the early-start
   * margin), so a clip outside that is inactive there whatever its element state. A clip that
   * is in neither the previous in-window set nor the set of windows whose
   * endpoint the transport just crossed was therefore out of window BEFORE and
   * is out of window NOW — the pass would only have evicted sync state that is
   * already empty and paused an element already paused, both of which it was
   * left in the last time it went out of window, by a pass that did visit it.
   *
   * The endpoint search is what makes a jump honest rather than lucky: seeking
   * over a hundred clips visits the hundred boundaries it crossed, and a
   * single-frame step visits the one or two that flip.
   */
  const collectMediaElementsToVisit = (
    index: MediaClipIndex,
    toSeconds: number,
    cueAheadSeconds: number,
  ): Array<HTMLVideoElement | HTMLAudioElement> => {
    const fromSeconds = lastSyncedMediaTimeSeconds;
    if (fromSeconds === null) return index.clips.map((clip) => clip.el);
    const sameInstantMargin =
      2 * instantTolerance(Math.max(Math.abs(fromSeconds), Math.abs(toSeconds)));
    const lo = Math.min(fromSeconds, toSeconds) - sameInstantMargin;
    const hi = Math.max(fromSeconds, toSeconds) + sameInstantMargin;
    const visiting = new Set<HTMLVideoElement | HTMLAudioElement>();
    for (const clip of mediaClipsInWindow) visiting.add(clip.el);
    for (const clip of clipsWithEndpointBetween(
      index.byStart,
      (c) => c.start,
      lo,
      hi + cueAheadSeconds,
    )) {
      visiting.add(clip.el);
    }
    for (const clip of clipsWithEndpointBetween(index.byEnd, (c) => c.end, lo, hi)) {
      visiting.add(clip.el);
    }
    if (state.isPlaying && !window.__HF_EXPORT_RENDER_SEEK_CONFIG) {
      // An endpoint-only pass reaches a trimmed clip too late: its first active tick starts a seek.
      for (const clip of clipsWithEndpointBetween(
        index.byStart,
        (c) => c.start,
        toSeconds,
        toSeconds + MEDIA_PRESEEK_SECONDS * state.playbackRate,
      )) {
        visiting.add(clip.el);
      }
    }
    return [...visiting];
  };

  /** Elements whose paused-time playback is borrowed by a feature that legitimately
   *  runs media with the clock stopped: the grading preview, the Studio's scrub.
   *  Anything playing while paused without a lease is the defect the enforcement
   *  exists for. On `window.__hf` because the Studio is across the iframe boundary. */
  const pausedMediaLeases = new WeakSet<HTMLMediaElement>();
  const leasePausedMedia = (el: HTMLMediaElement): void => {
    if (isVideoElement(el)) releasePausedVideoFrame(el);
    pausedMediaLeases.add(el);
  };
  const releasePausedMedia = (el: HTMLMediaElement): void => {
    pausedMediaLeases.delete(el);
    wakeTransport();
  };
  window.__hf.leasePausedMedia = leasePausedMedia;
  window.__hf.releasePausedMedia = releasePausedMedia;
  window.__hf.setPausedVideoFrameProvider = (provider) => {
    const resumePlay = nativePlayTime !== undefined;
    const destination =
      previewSeek?.targetTime ?? (pausedFrames.active ? state.currentTime : undefined);
    nativePlayGeneration++;
    nativePlayTime = undefined;
    wallClearTimeout(nativeWarmTimer);
    previewSeek?.cancel(true);
    pausedFrames.setProvider(provider);
    if (!provider) pausedFrames.prepareNative();
    if (destination !== undefined) {
      const landed = seekWhenReady(destination);
      const generation = nativePlayGeneration;
      if (resumePlay)
        void Promise.resolve(landed).then(() => {
          if (!state.tornDown && generation === nativePlayGeneration) transport.play();
        });
    }
  };
  // Clips the transport may move now (not a paused lease); null while the host drives media.
  const transportMovableClips = (clips: RuntimeMediaClip[]): RuntimeMediaClip[] | null => {
    if (state.nativeMediaSyncDisabled) return null;
    return state.isPlaying
      ? clips
      : clips.filter(
          (clip) => !pausedMediaLeases.has(clip.el) && !previewSeek?.ownsRecovery(clip.el),
        );
  };
  window.__hf.setLoopStart = (seconds) => {
    loopStartSeconds = seconds != null && Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  };
  // A sub-composition is hidden after its host clip, so its animation counts only until then.
  const autoNestedHostEndSeconds = (child: RuntimeTimelineChildLike): number => {
    const hostId = autoNested.get(child)?.hostId;
    const host = hostId
      ? document.querySelector(`[data-composition-id="${CSS.escape(hostId)}"]`)
      : null;
    const duration = host ? resolveDurationForElement(host) : null;
    return host && duration ? resolveStartForElement(host, 0) + duration : Infinity;
  };
  // GSAP's duration() of a tween is one iteration; a timeline's duration() counts its children's repeats.
  const readOneCycleEndSeconds = (children: RuntimeTimelineChildLike[]): number => {
    let end = 0;
    for (const child of children) {
      if (child.data === RUNTIME_FILLER) continue;
      // A stagger or keyframes tween runs an inner timeline; its duration() counts per-item repeats.
      const nested = child.getChildren
        ? child
        : (child as { timeline?: RuntimeTimelineChildLike }).timeline;
      // GSAP plays a tween's inner timeline stretched to the tween's own duration() (1 for a timeline).
      const stretch = Number(child.duration?.()) / Number(nested?.duration?.());
      const cycle = nested?.getChildren
        ? readOneCycleEndSeconds(nested.getChildren(false, true, true)) *
          (Number.isFinite(stretch) && stretch > 0 ? stretch : 1)
        : Number(child.duration?.()) || 0;
      // startTime() is in the parent's time, the cycle in the child's own; reversed reports -1.
      const scale = Math.abs(Number((child as { timeScale?: () => number }).timeScale?.()) || 1);
      const childEnd = (Number(child.startTime?.()) || 0) + cycle / scale;
      // A child still endless here reports ~1e10 s; skip it, as the adapters skip loops.
      if (childEnd >= LOOP_INFLATED_TIMELINE_SECONDS) continue;
      end = Math.max(end, Math.min(childEnd, autoNestedHostEndSeconds(child)));
    }
    return end;
  };
  window.__hf.animationEnd = () => {
    const timeline = state.capturedTimeline;
    const timelineEnd = timeline?.getChildren
      ? readOneCycleEndSeconds(timeline.getChildren(false, true, true))
      : (getTimelineDurationSeconds(timeline) ?? 0);
    const end = Math.max(timelineEnd, resolveAdapterDurationFloorSeconds(true) ?? 0);
    return end > 0 && end < LOOP_INFLATED_TIMELINE_SECONDS ? end : null;
  };
  window.__hf.clipWindow = (element) =>
    runtimeElementWindow(element, {
      timelineRegistry: window.__timelines ?? {},
      resolver: timingResolverFor(true),
    });
  window.__hf.audioMeter = {
    start: () => webAudio.startMetering(),
    stop: () => webAudio.stopMetering(),
    read: () => webAudio.readLevels(),
  };

  // Same predicate the media cache uses, so the paused side sees exactly the
  // media the transport drives. Reads attributes only; no cache rebuild.
  const hasRunningTimedMedia = (): boolean => {
    for (const el of document.querySelectorAll("video, audio")) {
      if (
        isMediaElement(el) &&
        !el.paused &&
        isTransportManagedMedia(el) &&
        !pausedMediaLeases.has(el)
      ) {
        return true;
      }
    }
    return false;
  };

  // A parked transport runs no ticks, so the check above would never see a media
  // element that starts while the preview sits idle. `play` does not bubble;
  // capture-phase on the document reaches every element, including later ones
  // (same reasoning as the media events watchCompositionTimingInputs binds).
  const onMediaPlayWakeTransport = () => wakeTransport();
  document.addEventListener("play", onMediaPlayWakeTransport, true);
  const onClipHasPicture = (event: Pick<Event, "target">) => {
    const el = event.target as HTMLMediaElement;
    if (isMediaElement(el) && isTransportManagedMedia(el)) seekOnceSoSafariKeepsThePicture(event);
  };
  const notingSeeks = new AbortController();
  noteVideosSoughtAsTheyLoadUntil(notingSeeks.signal, document);
  document.addEventListener("loadeddata", onClipHasPicture, true);
  for (const target of document.querySelectorAll("video"))
    if (browserReadyState(target) >= 2) onClipHasPicture({ target });
  runtimeCleanupCallbacks.push(() => {
    document.removeEventListener("play", onMediaPlayWakeTransport, true);
    document.removeEventListener("loadeddata", onClipHasPicture, true);
    notingSeeks.abort();
  });
  runtimeCleanupCallbacks.push(watchAudioLoadErrors(document));
  runtimeCleanupCallbacks.push(watchMediaFetches(document));
  runtimeCleanupCallbacks.push(watchMediaErrors(document));

  let lastVisibilityPassSeconds: number | null = null;
  const syncMediaForCurrentState = (timingRevision?: number, onlyReloaded?: HTMLMediaElement) => {
    if (previewSeek?.time !== undefined && !previewSeek.committing) return;
    // Scope 1 of 3 (see `withTimingResolver`). Closes before `syncRuntimeMedia`,
    // which may call `el.load()` and invalidate every cached duration.
    //
    // The render/export path never consults the index: capture depends on the
    // exact state of every element on every frame and a frame captured against a
    // stale one cannot be recovered, so it visits all of them exactly as before.
    // Same reasoning, and the same latch, as the duration floors above.
    const indexed = !renderCaptureSeekStarted;
    const cueAheadSeconds =
      state.isPlaying && !state.mediaForceSyncNextTick && lastSyncedMediaTimeSeconds !== null
        ? Math.min(
            Math.max(0, state.currentTime - lastSyncedMediaTimeSeconds),
            MEDIA_SYNC_TOLERANCE_SECONDS * Math.min(1, state.playbackRate),
          )
        : 0;
    const mediaClips = withTimingResolver(() => {
      if (onlyReloaded) return buildRuntimeMediaCache([onlyReloaded]).mediaClips;
      if (!indexed) return buildRuntimeMediaCache().mediaClips;
      const index = resolveMediaClipIndex(timingRevision);
      if (index !== syncedClipIndex) {
        // The windows moved, so what the sweep remembers being in-window is about
        // clips that no longer describe this composition. Reseed on this pass.
        syncedClipIndex = index;
        lastSyncedMediaTimeSeconds = null;
        mediaClipsInWindow = [];
      }
      // Windows come from the index, but every field handed to `syncRuntimeMedia`
      // is re-read here: `el.duration` is reset by any `el.load()` the retry path
      // made last pass, and a cached copy of it would be exactly the stale
      // duration the two-scope rule exists to prevent.
      return buildRuntimeMediaCache(
        collectMediaElementsToVisit(index, state.currentTime, cueAheadSeconds),
      ).mediaClips;
    });
    // Attach probed volume keyframes to clips so syncRuntimeMedia can use the
    // same envelope the renderer uses instead of tracking GSAP-change diffs.
    for (const clip of mediaClips) {
      const kf = volumeKeyframeCache.get(clip.el as HTMLMediaElement);
      if (kf) clip.volumeKeyframes = kf;
    }

    // Filtered here rather than out of `mediaClips` so the in-window bookkeeping
    // below still records a leased clip and the pass after its release visits it.
    const syncedClips = transportMovableClips(mediaClips)?.filter(({ el }) => !isPlayedWithout(el));

    const forceSync = onlyReloaded !== undefined || state.mediaForceSyncNextTick;
    if (!onlyReloaded) state.mediaForceSyncNextTick = false;
    if (syncedClips) {
      syncRuntimeMedia({
        clips: syncedClips,
        timeSeconds: state.currentTime,
        playing: state.isPlaying,
        playbackRate: state.playbackRate,
        outputMuted: state.mediaOutputMuted,
        userMuted: state.bridgeMuted,
        userVolume: state.bridgeVolume,
        forceSync,
        keepLateMedia,
        cueAheadSeconds,
        clockAhead: (el) => clock.aheadOf(el),
        clockAdvancing:
          clock.getSource() !== "audio" ||
          lastSyncedMediaTimeSeconds === null ||
          state.currentTime > lastSyncedMediaTimeSeconds,
        getCompositionDuration: () =>
          getSafeTimelineDurationSeconds(state.capturedTimeline, 0, timingRevision),
        canonicalFps: state.canonicalFps,
        onElementVolume: (el, _effectiveVolume, authorVolume, clipGain, unfadedVolume) =>
          webAudio.setElementVolume(el, authorVolume, clipGain, unfadedVolume),
        isWebAudioOwned: (el) => webAudio.ownsElement(el) || claimedByParent(el),
        isWebAudioRouted: (el) => webAudio.routesElement(el),
        seekUnderDip: (el, target) => webAudio.seekUnderDip(el, target),
        onAutoplayBlocked: () => {
          if (state.mediaAutoplayBlockedPosted) return;
          state.mediaAutoplayBlockedPosted = true;
          postParentCopiesWhileTheyChange("media-autoplay-blocked");
        },
      });
    }
    // A reload moves no clip window, so the sweep's cursor and in-window set still hold.
    if (onlyReloaded) {
      syncTimedElementVisibility(state.currentTime, [onlyReloaded]);
      return;
    }
    if (syncedClips && indexed) {
      lastSyncedMediaTimeSeconds = state.currentTime;
      // Unvisited clips were out of window at both ends of this seek: only visited ones can be in.
      mediaClipsInWindow = mediaClips.filter((clip) =>
        isInClipWindow(state.currentTime, clip.start - MEDIA_SYNC_TOLERANCE_SECONDS, clip.end),
      );
    } else if (syncedClips) {
      lastSyncedMediaTimeSeconds = null;
      mediaClipsInWindow = [];
    }
    const playedFrom =
      indexed && state.isPlaying && !forceSync && lastVisibilityPassSeconds !== null
        ? lastVisibilityPassSeconds
        : undefined;
    syncTimedElementVisibility(state.currentTime, undefined, timingRevision, playedFrom);
    lastVisibilityPassSeconds = state.currentTime;
  };

  let lastHandledPlaySeq = 0;
  let lastPostedPlaySeq = 0;

  const postState = (force: boolean) => {
    // Every transport mutation — play, pause, seek, renderSeek, a control-bridge
    // command, the player's own state posts — ends in a forced post. That makes
    // this the one place a parked transport needs to hear about, instead of a
    // wake call bolted onto each mutator (and forgotten on the next one).
    if (force) wakeTransport();
    if (force && timelinePostHeld && !clock.isPlaying()) postTimeline();
    const currentTime = previewSeek?.time ?? state.currentTime ?? 0;
    const frame = Math.max(0, Math.round(currentTime * state.canonicalFps));
    const now = Date.now();
    const shouldPost =
      force ||
      frame !== state.bridgeLastPostedFrame ||
      (state.isPlaying || bufferingFor.length > 0) !== state.bridgeLastPostedPlaying ||
      state.bridgeMuted !== state.bridgeLastPostedMuted ||
      lastHandledPlaySeq !== lastPostedPlaySeq ||
      now - state.bridgeLastPostedAt >= state.bridgeMaxPostIntervalMs;
    if (!shouldPost) return;
    state.bridgeLastPostedFrame = frame;
    state.bridgeLastPostedPlaying = state.isPlaying || bufferingFor.length > 0;
    state.bridgeLastPostedMuted = state.bridgeMuted;
    state.bridgeLastPostedAt = now;
    lastPostedPlaySeq = lastHandledPlaySeq;
    postRuntimeMessage({
      source: "hf-preview",
      type: "state",
      frame,
      currentTime,
      ended: previewSeek?.time === undefined && clock.reachedEnd(),
      isPlaying: state.bridgeLastPostedPlaying,
      buffering: bufferingFor.length > 0,
      muted: state.bridgeMuted,
      playbackRate: state.playbackRate,
      playSeq: lastHandledPlaySeq,
    });
  };

  // Signature the live __clipTree was built from; rebuild only when the set of
  // timed elements changes (e.g. a sub-composition finishes loading), not every
  // transport tick. A plain count misses same-count swaps (one sub-comp unloads
  // as another loads), so the signature keys on id+tag in document order.
  let clipTreeSignature = "";
  let assetsReadyStarted = false;
  let assetsSettled = false;
  let liveRootDurationOverrideSeconds = 0;
  let lastPostedManifest = "";
  let lastTimeline: ReturnType<typeof collectRuntimeTimelinePayload> | null = null;
  // Only a preview served with a scene manifest can swap; elsewhere the caller reloads directly.
  const scenesSwappable = readSceneParts(document) !== null;
  const timelineMessage = (payload: ReturnType<typeof collectRuntimeTimelinePayload>) => ({
    ...payload,
    assetsReady: assetsSettled,
    sceneSwap: scenesSwappable,
  });
  const computeClipTreeSignature = (): string => {
    let sig = "";
    for (const el of document.querySelectorAll("[data-start]")) {
      sig += `${el.id}:${el.tagName}|`;
    }
    return sig;
  };
  // Studio re-reads the whole manifest on every post, so playback holds them until it stops.
  let timelinePostHeld = false;
  // A jump paints its frame first; the posts its scene mounts cause become one after.
  let jumpLanding = false;
  // Undo can land while a later clip has preload=none, so its copy may have no first frame until playback.
  const needsCopy = (video: HTMLVideoElement, time = state.currentTime) => {
    if (!video.isConnected) return false;
    return withTimingResolver(() => {
      if (!isTransportManagedMedia(video)) return true;
      const visibleAt = timedVisibilityAt();
      return (
        visibleAt(video, time) &&
        clipChainVisibleAt(video.parentElement, time, visibleAt, resolveRootCompositionElement())
      );
    });
  };
  const startsSoon = (start: number) =>
    start > state.currentTime && start <= state.currentTime + LOOKAHEAD_SECONDS;
  const boxShowsSoon = (video: HTMLVideoElement) => {
    let box = video.parentElement?.closest("[data-start]");
    for (; box; box = box.parentElement?.closest("[data-start]")) {
      const start = resolveStartForElement(box, 0);
      if (startsSoon(start) && needsCopy(video, start)) return true;
    }
    return false;
  };
  const needsCopySoon = (video: HTMLVideoElement) => {
    if (needsCopy(video)) return true;
    if (!video.isConnected) return false;
    const loads = approachingMedia.has(video) || waitingForSlot.has(video);
    if (loads && startsSoon(preloadStart(video))) return true;
    // A copy the preload window keeps out never arrives while the film stands.
    const keptOut = mediaNearPlayhead.get(video) === false && !waitingForSlot.has(video);
    return !keptOut && boxShowsSoon(video);
  };
  let measuredRootObserver: ResizeObserver | null = null;
  const postStageSize = () => {
    const root = resolveRootCompositionElement();
    if (!root) return;
    const { width, height } = readCompositionSize(root);
    if (width !== null && height !== null) {
      postRuntimeMessage({ source: "hf-preview", type: "stage-size", width, height });
      return;
    }
    if (!measuredRootObserver && typeof ResizeObserver !== "undefined") {
      measuredRootObserver = new ResizeObserver(postStageSize);
      measuredRootObserver.observe(root);
    }
    const measuredSize = { width: root.offsetWidth, height: root.offsetHeight };
    if (measuredSize.width > 0 && measuredSize.height > 0)
      postRuntimeMessage({ source: "hf-preview", type: "stage-size", measuredSize });
  };
  const postTimeline = () => {
    sanitizeCompositionDurationAttributes();
    applyCompositionSizing();
    applyClipLayout();
    // Post resolved stage size so the parent can scale the iframe container
    postStageSize();
    bindRootTimelineIfAvailable();
    timelinePostHeld = clock.isPlaying();
    if (timelinePostHeld) {
      // Stale until the held post rebuilds it, and its elements would keep unmounted scenes alive meanwhile.
      delete window.__clipTree;
      return;
    }
    if (jumpLanding && !renderCaptureSeekStarted && timelineWait.defer()) return;
    timelineWait.cancel();
    jumpLanding = false;
    const payload = collectRuntimeTimelinePayload(timelinePayloadParams());
    window.__clipManifest = payload;
    lastPostedManifest = JSON.stringify(payload);

    const currentSignature = computeClipTreeSignature();
    if (clipTreeSignature !== currentSignature) {
      // The timed-element set changed — leaf/in-flow caches may be stale.
      invalidateTimedClipCaches();
    }
    if (!window.__clipTree || clipTreeSignature !== currentSignature) {
      const runtimeWindow = window as Window & {
        __timelines?: Record<string, RuntimeTimelineLike | undefined>;
      };
      window.__clipTree = createClipTree({
        startResolver: createRuntimeStartTimeResolver({
          timelineRegistry: runtimeWindow.__timelines ?? {},
          includeAuthoredTimingAttrs: true,
        }),
        timelineRegistry: runtimeWindow.__timelines ?? {},
        rootDuration: payload.durationInFrames / state.canonicalFps,
      });
      clipTreeSignature = currentSignature;
    }

    lastTimeline = payload;
    postRuntimeMessage(timelineMessage(payload));
    if (!assetsReadyStarted) {
      assetsReadyStarted = true;
      const playsFrom = (time: number) =>
        time >= clock.getPlayStart() && time < clock.getStopTime() ? time : clock.getPlayStart();
      const settled = ({ timedOut }: { timedOut: boolean }) => {
        if (state.tornDown) return;
        assetsSettled = true;
        postRuntimeMessage({ source: "hf-preview", type: "assets-ready", timedOut });
      };
      settleFirstFrameCompositionReadiness(document, settled, { playsFrom });
    }
    scheduleRootStageLayoutDiagnostics();
  };

  // What no observer sees (a label, a track or an inline z-index edited on a playing clip) still reaches Studio.
  const postTimelineIfManifestChanged = () => {
    const manifest = JSON.stringify(collectRuntimeTimelinePayload(timelinePayloadParams()));
    if (manifest !== lastPostedManifest) postTimeline();
  };

  const finitePositiveDuration = (value: number | null | undefined): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

  const growRootDurationLive = (durationSeconds: number) => {
    const nextDuration = finitePositiveDuration(Number(durationSeconds));
    if (nextDuration <= 0) return;
    const rootEl = resolveRootCompositionElement();
    const rootAttrDuration = finitePositiveDuration(
      parseStrictFiniteTimingNumber(rootEl?.getAttribute("data-duration")),
    );
    const currentDuration = Math.max(
      liveRootDurationOverrideSeconds,
      finitePositiveDuration(clock.getDuration()),
      rootAttrDuration,
    );
    if (nextDuration <= currentDuration) return;

    liveRootDurationOverrideSeconds = nextDuration;
    rootEl?.setAttribute("data-duration", String(nextDuration));
    clock.setDuration(nextDuration);
    postTimeline();
    postState(true);
  };

  /** A discover returns the GSAP timeline it drew; passed that timeline still at the time, it skips drawing it. */
  const runAdapters = (
    method: "discover" | "pause" | "play",
    timeSeconds = 0,
    pageAnimations?: () => Animation[],
    gsapDrawn: RuntimeTimelineLike | null = null,
  ): RuntimeTimelineLike | null => {
    let drewGsap: RuntimeTimelineLike | null = null;
    for (const adapter of state.deterministicAdapters) {
      try {
        if (method === "discover") adapter.discover();
        if (method === "pause") adapter.pause({ pageAnimations });
        if (method === "play" && adapter.play) adapter.play();
      } catch (err) {
        // keep runtime resilient against adapter-specific failures
        swallow("runtime.init.site8", err);
      }
      if (method !== "discover") continue;
      if (
        adapter.name === "gsap" &&
        gsapDrawn &&
        gsapDrawn === state.capturedTimeline &&
        Number(gsapDrawn.totalTime?.()) === timeSeconds
      ) {
        drewGsap = gsapDrawn;
        continue;
      }
      try {
        adapter.seek({ time: timeSeconds, suppressEvents: true });
        if (adapter.name === "gsap") drewGsap = state.capturedTimeline;
      } catch (err) {
        // ignore seek bootstrap failures
        swallow("runtime.init.site9", err);
      }
    }
    return drewGsap;
  };

  let maybePublishRenderReady = () => {
    window.__renderReady = false;
  };

  // Internal adapter-readiness tracking. Adapters with outstanding async work
  // (Three.js `DefaultLoadingManager`, future fetch/font/image detectors) expose
  // a `getReadyPromise()` method; the runtime waits for whatever they return
  // before publishing render-ready. This is purely internal — there is no
  // authored-code-facing flag (LLMs should not need to know about render
  // readiness, the framework handles async asset gating automatically).
  const isAdapterReadinessSettled = createSettledTracker(
    () => {
      const promises: PromiseLike<unknown>[] = [];
      for (const adapter of state.deterministicAdapters) {
        const getter = adapter.getReadyPromise;
        if (typeof getter !== "function") continue;
        try {
          const p = getter();
          if (p) promises.push(p);
        } catch (err) {
          // A throwing readiness gate must not permanently block render; swallow
          // and continue, matching the rest of the runtime's adapter-resilience
          // pattern.
          swallow("runtime.init.adapterReady", err);
        }
      }
      return promises;
    },
    () => maybePublishRenderReady(),
    (err) => swallow("runtime.init.adapterReady", err),
  );

  // window.__hf.buildReady[key]: a piece registers a promise for setup no
  // adapter can observe (mesh building, shader compiles). Waited the same
  // way as adapter readiness, so render and preview both hold on it.
  // A rejection still releases the hold, but it is recorded as a startup error (with the key that
  // failed) so render, snapshot and check fail instead of capturing a scene that was never built.
  // Each entry is wrapped once and cached so the tracker sees the same promise set on every poll.
  const keyedBuildReadyPromises = new WeakMap<object, PromiseLike<unknown>>();
  let buildReadyRejectionMessage: string | null = null;
  const unsettledBuildReadyKeys = new Set<string>();
  const isBuildReadinessSettled = createSettledTracker(
    () => {
      const registry = window.__hf?.buildReady;
      if (!registry) return [];
      const promises: PromiseLike<unknown>[] = [];
      for (const [key, p] of Object.entries(registry)) {
        if (p == null || typeof (p as PromiseLike<unknown>).then !== "function") continue;
        let keyed = keyedBuildReadyPromises.get(p);
        if (!keyed) {
          unsettledBuildReadyKeys.add(key);
          keyed = Promise.resolve(p).then(
            (value) => {
              unsettledBuildReadyKeys.delete(key);
              return value;
            },
            (reason: unknown) => {
              unsettledBuildReadyKeys.delete(key);
              const rejection = new BuildReadyRejection(key, reason, []);
              // Read after the handlers already queued, so a key that had settled by now is not counted.
              queueMicrotask(() => rejection.pending.push(...unsettledBuildReadyKeys));
              throw rejection;
            },
          );
          keyedBuildReadyPromises.set(p, keyed);
        }
        promises.push(keyed);
      }
      return promises;
    },
    () => maybePublishRenderReady(),
    (err) => {
      if (err instanceof BuildReadyRejection) {
        buildReadyRejectionMessage = recordBuildReadyRejection(err.key, err.reason, err.pending);
        postPageStep("startup-error");
        return;
      }
      swallow("runtime.init.buildReady", err);
    },
  );

  // Passes that must see scene DOM, which arrives after init: when scenes mount, or when one is
  // swapped. Resolves when caption overrides have landed.
  // Capture motion blur (data-motion-blur="on" on the root). Its pose reads seek the timeline
  // and adapters only: media and transport bookkeeping stay on the frame's seek.
  function initMotionBlur(): void {
    const root = resolveRootCompositionElement();
    if (!root) return;
    initCaptureMotionBlur({
      root,
      fps: state.canonicalFps,
      durationSeconds: () =>
        getSafeTimelineDurationSeconds(state.capturedTimeline, 0) ||
        Number(root.getAttribute("data-duration")) ||
        0,
      timeline: () => state.capturedTimeline,
      now: () => Math.max(0, state.currentTime || 0),
      seek: (t, suppressEvents) => {
        seekRootChildrenAndAdapters(state.capturedTimeline, t, { suppressEvents });
      },
      // hf-seek is a callback: a silent read skips the adapters that dispatch it.
      measure: (t, suppressEvents) => {
        seekRootChildrenAndAdapters(state.capturedTimeline, t, {
          suppressEvents,
          measuringDomPosesOnly: suppressEvents,
        });
      },
      // Silent pose reads re-arm GSAP's landing marks (a step at t would fire again), and a render
      // seek, which has no structure, lands back on t without same-time steps' authored order.
      holdFrame: () => {
        const land = holdFrameMarks({
          scenes: sceneTimelines().map(([, timeline]) => timeline),
          root: state.capturedTimeline,
          structureOf: gsapStructureOf,
        });
        return (t) =>
          land(() =>
            seekRootChildrenAndAdapters(state.capturedTimeline, t, {
              suppressEvents: true,
              measuringDomPosesOnly: true,
            }),
          );
      },
      muteCallbacks: () =>
        muteDiscreteCallbacks([
          ...sceneTimelines().map(([, timeline]) => timeline),
          ...(state.capturedTimeline ? [state.capturedTimeline] : []),
        ]),
      ignoreMutations: withoutOwnCompositionRecords,
    });
  }
  const settleSceneDom = (): Promise<void> => {
    bindMediaMetadataListeners();
    installAssetFailureDiagnostics();
    const captionsApplied = applyCaptionOverrides();
    // Per-instance scoped values: data-var-* / --{id} bindings inside scenes. Idempotent.
    applyVariableBindings(document);
    // An unregistered vfx chain paints nothing and logs nothing, so re-scan the new DOM.
    initVfx(document.body ?? document.documentElement, state.canonicalFps);
    initMotionBlur();
    return captionsApplied;
  };
  if (!externalCompositionsReady) {
    const compositionLoaderParams = {
      injectedStyles: state.injectedCompStyles,
      injectedScripts: state.injectedCompScripts,
      injectedLinks: state.injectedCompLinks,
      parseDimensionPx,
      onDiagnostic: ({
        code,
        details,
      }: {
        code: string;
        details: Record<string, string | number | boolean | null | string[]>;
      }) => {
        postRuntimeMessage({
          source: "hf-preview",
          type: "diagnostic",
          code,
          details,
        });
      },
    };
    void loadCompositions(compositionLoaderParams).finally(() => {
      externalCompositionsReady = true;
      void settleSceneDom();
      maybePublishRenderReady();
    });
  } else {
    // No external/inline compositions to load — apply caption overrides immediately
    void applyCaptionOverrides();
  }

  const sceneUrls = (parts: Element[]): Set<string> => {
    const urls = new Set<string>();
    const add = (url: string) => urls.add(withoutAssetRevision(url));
    const addCssUrls = (css: string | null) => {
      for (const { parts: m } of sceneCssUrlMatches(css ?? "")) add(m[2] ?? m[4]!);
      for (const set of (css ?? "").matchAll(/image-set\((?:[^()]|\([^()]*\))*\)/gi))
        for (const m of set[0].matchAll(/(['"])(.*?)\1/g)) add(m[2]!);
    };
    for (const part of parts) {
      if (part.tagName === "STYLE") addCssUrls(part.textContent);
      if (part.tagName === "STYLE" || part.tagName === "SCRIPT") continue;
      for (const el of [part, ...part.querySelectorAll("*")]) {
        const attrs = MEDIA_URL_ATTRS.get(el.localName) ?? [];
        const values = [
          unproxiedMediaSrc(el),
          ...[...attrs, "poster", "srcset"].map((a) => el.getAttribute(a)),
        ];
        for (const value of values) if (value) add(value);
        addCssUrls(el.getAttribute("style"));
      }
    }
    return urls;
  };
  let sceneSwapGeneration = 0;
  // A video or audio the edit left as written keeps playing, unless the scene's scripts changed: what the
  // old script wrote to it directly is unknown. A rebuilt one is recorded from the new markup.
  const keepUnchangedMedia = (oldHost: Element, host: Element, sameScripts: boolean) => {
    const byShape = new Map<string, Element[]>();
    for (const el of sameScripts ? oldHost.querySelectorAll("video, audio") : []) {
      const shape = authoredMedia.get(el);
      // Its grading canvas sits beside it in the old scene and cannot follow it.
      if (!shape || colorGradingRuntime?.isGraded(el)) continue;
      // A stream, output device or key session a script gave it is not in the markup.
      const { srcObject, sinkId, mediaKeys } = el as HTMLMediaElement;
      if (srcObject || sinkId || mediaKeys) continue;
      byShape.set(shape, [...(byShape.get(shape) ?? []), el]);
    }
    for (const el of host.querySelectorAll("video, audio")) {
      const shape = authoredShape(el);
      const kept = byShape.get(shape)?.shift();
      // Anything a script wrote on it, under the old markup or not, is not in a fresh load's copy.
      if (!kept || writtenShape(kept) !== writtenShape(el)) {
        authoredMedia.set(el, shape);
        continue;
      }
      el.replaceWith(kept);
      // Back as written, the tween cache emptied, so the new script's tweens read what a fresh load's do.
      window.gsap?.set?.(kept, { clearProps: "all" });
      const style = el.getAttribute("style");
      if (style === null) kept.removeAttribute("style");
      else kept.setAttribute("style", style);
      // The swap's closing pass puts its move back, as a load's first pass does.
      forgetPositionEdit(kept as HTMLElement);
      // Properties no attribute shows, as a load sets them.
      const media = kept as HTMLMediaElement;
      setRuntimeVolume(media, authoredMediaVolume(media) ?? 1);
      media.muted = state.bridgeMuted || state.mediaOutputMuted || media.defaultMuted;
      media.defaultPlaybackRate = 1;
      media.playbackRate = state.playbackRate;
      media.preservesPitch = true;
    }
  };
  const compositionIdsIn = (host: Element) =>
    [host, ...host.querySelectorAll("[data-composition-id]")].flatMap(
      (el) => el.getAttribute("data-composition-id") || [],
    );
  // A timeline a scene's animation drives (a tween of its time, as tweenFromTo makes) is the scene's too, unless
  // another owner registered it. A timeline the script built after it returned, after a font wait, is known only so.
  // What is never a scene's own: the runtime's roots and the timelines other compositions registered.
  const ownedElsewhere = (ids: string[]): Set<unknown> => {
    const others = new Set<unknown>([
      state.capturedTimeline,
      window.gsap?.globalTimeline,
      ...builtRoots,
    ]);
    for (const [id, timeline] of Object.entries(window.__timelines ?? {}))
      if (!ids.includes(id)) others.add(timeline);
    return others;
  };
  const drivenBy = (animation: SceneAnimation, ids: string[]): SceneAnimation[] => {
    const others = ownedElsewhere(ids);
    const tweens = animation.getChildren ? animation.getChildren(true, true, false) : [animation];
    return tweens.flatMap((tween) =>
      (tween.targets?.() ?? []).filter(
        (target): target is SceneAnimation =>
          typeof (target as SceneAnimation | null)?.totalTime === "function" &&
          typeof (target as SceneAnimation).kill === "function" &&
          !others.has(target),
      ),
    );
  };
  // gsap binds a tween to elements, so one from outside the scene would go on moving the replaced copy.
  const refuseOutsideTweens = (
    name: string,
    host: Element,
    timelines: Record<string, RuntimeTimelineLike | undefined>,
    sceneAnimations: Record<string, SceneAnimation[]>,
  ) => {
    const ids = compositionIdsIn(host);
    const own = new Set<unknown>(
      ids.flatMap((id) => [timelines[id], ...(sceneAnimations[id] ?? [])]),
    );
    // A Set visits what is added while it is iterated, so this follows drives of drives.
    for (const animation of own as Set<SceneAnimation | undefined>)
      if (animation) for (const driven of drivenBy(animation, ids)) own.add(driven);
    const inScene = new Set<unknown>([host, ...host.querySelectorAll("*")]);
    for (const tween of window.gsap?.globalTimeline?.getChildren?.(true, true, false) ?? []) {
      if (!tween.targets?.().some((target) => inScene.has(target))) continue;
      let owner: RuntimeTimelineChildLike | undefined = tween;
      while (owner && !own.has(owner)) owner = owner.parent;
      if (!owner) {
        throw new Error(
          `scene ${name} cannot be swapped: an animation outside it moves its elements`,
        );
      }
    }
    // A revert can leave a value on what the swap keeps; kept media are reset, page nodes outside are refused.
    const outside = (target: unknown) =>
      typeof (target as Node | null)?.nodeType === "number" && !inScene.has(target);
    for (const animation of own as Set<SceneAnimation | undefined>) {
      for (const tween of animation
        ? [animation, ...(animation.getChildren?.(true, true, false) ?? [])]
        : []) {
        if (tween.targets?.().some(outside)) {
          throw new Error(
            `scene ${name} cannot be swapped: its animations write outside the scene`,
          );
        }
      }
    }
  };
  // GSAP reads the transform of an element it cannot lay out by moving it out and back before its next
  // element, past the text between; a host the visibility pass hid by display is laid out, unseen and inert, meanwhile.
  const layOutHiddenHosts = (hosts: Element[]): (() => void) => {
    const hidden = hosts.filter((host): host is StylableElement =>
      displayBeforeHide.has(host as StylableElement),
    );
    const opacities = hidden.map((host) => {
      const before = displayBeforeHide.get(host)!;
      if (before.value) host.style.setProperty("display", before.value, before.priority);
      else host.style.removeProperty("display");
      const opacity = {
        value: host.style.getPropertyValue("opacity"),
        priority: host.style.getPropertyPriority("opacity"),
        inert: host.hasAttribute("inert"),
      };
      host.style.setProperty("opacity", "0", "important");
      host.setAttribute("inert", "");
      return opacity;
    });
    return () =>
      hidden.forEach((host, i) => {
        const ours =
          host.style.getPropertyValue("opacity") === "0" &&
          host.style.getPropertyPriority("opacity") === "important";
        const { value, priority, inert } = opacities[i]!;
        if (ours && value) host.style.setProperty("opacity", value, priority);
        else if (ours) host.style.removeProperty("opacity");
        if (!inert) host.removeAttribute("inert");
        if (displayBeforeHide.has(host)) host.style.display = "none";
      });
  };
  const runSceneScripts = async (hosts: Element[], scripts: Element[]) => {
    const putHidesBack = layOutHiddenHosts(hosts);
    try {
      // A render seek can write moves while the scene loads. settleChangedScenes restores them.
      for (const host of hosts) {
        host.setAttribute(EDIT_SUSPENDED_ATTR, "");
        suspendPositionEdits([host, ...host.querySelectorAll(`[${EDIT_ORIGINAL_TRANSLATE_ATTR}]`)]);
      }
      await runSceneScriptsLaidOut(hosts, scripts);
    } finally {
      for (const host of hosts) host.removeAttribute(EDIT_SUSPENDED_ATTR);
      putHidesBack();
    }
  };
  // Runs a scene's scripts, then records what they started after returning: a script resumed by a font
  // wait builds there, past the recorder that wraps it. With several scenes, a late animation's scene is unknown.
  const runSceneScriptsLaidOut = async (hosts: Element[], scripts: Element[]) => {
    const globalTimeline = window.gsap?.globalTimeline;
    const before = new Set<unknown>(globalTimeline?.getChildren?.(false, true, true));
    await runScriptsAfterFonts(scripts);
    const recorded = window.__hfSceneAnimations;
    const id = hosts.length === 1 ? compositionIdsIn(hosts[0]!)[0] : undefined;
    if (!recorded || !id || !globalTimeline?.getChildren) return;
    // The gate lets a scene's script wait on fonts only, so their settling ends it.
    await waitForFonts(scripts.map((script) => script.textContent ?? ""));
    await new Promise((resolve) => wallSetTimeout(resolve, 0));
    // The runtime rebuilds its root while the scene settles; that root, and other scenes' records, are not its.
    const known = new Set<unknown>([...Object.values(recorded).flat(), ...ownedElsewhere([id])]);
    const late = globalTimeline
      .getChildren(false, true, true)
      .filter((animation) => !before.has(animation) && !known.has(animation));
    (recorded[id] ??= []).push(...(late as SceneAnimation[]));
  };
  // Stops every animation a scene's scripts started, newest first, and forgets them. `check` runs once they stop.
  const stopSceneAnimations = (hosts: Element[], check: () => void = () => {}) => {
    const timelines = () =>
      (window.__timelines ??= {}) as Record<string, RuntimeTimelineLike | undefined>;
    const sceneAnimations = () => (window.__hfSceneAnimations ??= {});
    const root = state.capturedTimeline as
      | (RuntimeTimelineLike & { remove?: (child: unknown) => unknown })
      | null;
    const oldIds = hosts.flatMap((host) => compositionIdsIn(host));
    const stopped = new Set<unknown>();
    const stop = (previous: unknown) => {
      if (!previous || stopped.has(previous)) return;
      stopped.add(previous);
      const old = previous as SceneAnimation;
      if (old.revert) old.revert();
      else old.totalTime?.(0, true);
      root?.remove?.(previous);
      // revert() has already killed it; a second kill() fires onInterrupt again.
      if (!old.revert) old.kill?.();
    };
    const stopOldAnimations = () => {
      const before = stopped.size;
      // Newest first: each revert restores what the animation before it wrote.
      const own = oldIds.flatMap((id) => [
        ...(sceneAnimations()[id] ?? []).slice().reverse(),
        timelines()[id],
      ]);
      // What they drive goes last: a driver's revert sets its time, which puts a stopped one back on GSAP's
      // global timeline, keeping the scene alive. A Set visits what is added while it is iterated.
      const driven = new Set<unknown>();
      for (const animation of own)
        if (animation) drivenBy(animation as SceneAnimation, oldIds).forEach((d) => driven.add(d));
      for (const animation of driven)
        drivenBy(animation as SceneAnimation, oldIds).forEach((d) => driven.add(d));
      for (const previous of [...own.filter((animation) => !driven.has(animation)), ...driven])
        stop(previous);
      return stopped.size > before;
    };
    // A revert fires the animation's onInterrupt, which can register more; stop those too, until none appear.
    let passes = 0;
    while (stopOldAnimations()) {
      if (++passes > 8) throw new Error("the old scene keeps starting animations as they stop");
    }
    check();
    for (const id of oldIds) {
      delete timelines()[id];
      delete sceneAnimations()[id];
    }
  };
  // A scene mounting under a playing film joins it: what already plays is neither stopped nor seeked.
  const joinPlayback = (hosts: Element[]) => {
    const pageAnimations = seekTimelineAndAdapters(state.currentTime);
    runAdapters("pause", 0, pageAnimations);
    runAdapters("play");
    webAudio.releaseDecodedExcept(timedMediaIn(document));
    const clips = hosts.flatMap(webAudioMediaIn);
    const mayRoute =
      clips.length > 0 && !state.nativeMediaSyncDisabled && !state.webAudioMediaDisabled;
    if (mayRoute && openWebAudio()) scheduleWebAudioFor(clips, webAudio.currentGeneration());
  };
  // What a load does after scene markup changed: bindings, media, captions, the root timeline, then a redraw.
  const settleChangedScenes = (
    swappedHosts: Element[],
    captionHosts: Element[],
    captionOverrides: Awaited<ReturnType<typeof fetchCaptionOverrides>>,
    joining = false,
  ) => {
    // Boot's order: bindings settle each src before media binding proxies and loads it.
    for (const host of swappedHosts) applyVariableBindings(document, host);
    bindMediaMetadataListeners();
    // Rewound before the rewrite, so each rewritten tween re-reads its start from the reset word.
    const rewindCaptionTimelines = () => {
      for (const host of captionHosts) {
        for (const el of [host, ...host.querySelectorAll("[data-composition-id]")]) {
          const id = el.getAttribute("data-composition-id");
          if (id) window.__timelines?.[id]?.totalTime?.(0, true);
        }
      }
    };
    initVfx(document.body ?? document.documentElement, state.canonicalFps);
    initMotionBlur();
    applyFetchedCaptionOverrides(captionOverrides, captionHosts, rewindCaptionTimelines);
    releaseDetachedMedia();
    childrenBound = false;
    bindRootTimelineIfAvailable();
    // Probed before the scene was nested, so the new media found no volume envelope.
    const swapMovers = passMovers();
    for (const host of swappedHosts) {
      for (const el of host.querySelectorAll<HTMLMediaElement>("video, audio")) {
        volumeKeyframeCache.delete(el);
        probeAndCacheVolumeKeyframes(el, swapMovers);
      }
    }
    const duration = getSafeTimelineDurationSeconds(state.capturedTimeline, 0);
    if (duration > 0) clock.setDuration(duration);
    // Adapters drive only the elements they found at discover time; the new scene's are new.
    runAdapters("discover", state.currentTime);
    // The rebind above skips these when the root timeline object did not change.
    applyPositionEdits(document);
    // Redraw the current frame as a seek does; a playing film cut to end at or before it stops there, as at its end.
    const cutShort = clock.isPlaying() && duration > 0 && state.currentTime >= duration;
    if (joining && clock.isPlaying() && !cutShort) joinPlayback(swappedHosts);
    else if (previewSeek?.targetTime !== undefined) previewSeek.refresh();
    else transport.seek(cutShort ? duration : state.currentTime, { keepPlaying: !cutShort });
    if (previewSeek?.time === undefined) syncTimedElementVisibility(state.currentTime);
    postTimeline();
  };
  // Only the rules not here yet: rewriting a loaded rule's style would load its font again.
  const addNewFontFaces = (next: Document) => {
    const holders = (doc: Document) =>
      Array.from(doc.querySelectorAll(`style[${SCENE_FONTS_ATTR}]`));
    const live = holders(document);
    const have = new Set(live.flatMap((el) => fontFaceBlocks(el.textContent ?? "")));
    const added = new Set(
      holders(next)
        .flatMap((el) => fontFaceBlocks(el.textContent ?? ""))
        .filter((face) => !have.has(face)),
    );
    if (added.size === 0) return;
    const style = document.createElement("style");
    style.setAttribute(SCENE_FONTS_ATTR, "");
    style.textContent = [...added].join("\n");
    if (live.length > 0) live.at(-1)!.after(style);
    else document.head.prepend(style);
  };
  // Swap edited scenes in place from a rebuilt preview document. Refuses before changing anything unless
  // the documents differ only inside existing scenes; a later failure is left to the caller's reload.
  const swapScenes = async (html: string, signal?: AbortSignal): Promise<void> => {
    const generation = sceneSwapGeneration;
    const next = new DOMParser().parseFromString(html, "text/html");
    const liveParts = readSceneParts(document);
    const nextParts = readSceneParts(next);
    if (!liveParts || !nextParts) throw new Error("no scene manifest");
    if (liveParts.shared !== nextParts.shared)
      throw new Error("the film changed outside its scenes");
    const names = Object.keys(nextParts.scenes);
    if (
      names.length !== Object.keys(liveParts.scenes).length ||
      names.some((name) => !(name in liveParts.scenes))
    ) {
      throw new Error("scenes were added or removed");
    }
    const edited = names.filter((name) => nextParts.scenes[name] !== liveParts.scenes[name]);
    if (edited.length === 0) throw new Error("no scene changed");
    const partsOf = (doc: Document, name: string) =>
      Array.from(doc.querySelectorAll(`[${SCENE_PART_ATTR}="${CSS.escape(name)}"]`));
    // A parked scene runs nothing, so only the markup it mounts with changes.
    const parkedHost = (name: string) => {
      const host = sceneHostOf(name);
      return host !== null && isParked(host);
    };
    const styles = (parts: Element[]) => parts.filter((el) => el.tagName === "STYLE");
    const parkedEdits = edited.filter(parkedHost).map((name) => {
      const parts = partsOf(next, name);
      const host = parts.find((el) => el.tagName !== "STYLE" && el.tagName !== "SCRIPT");
      if (!host) throw new Error(`scene ${name} cannot be swapped: it has no single host`);
      // A mount runs the scene as a load would, so only what keeps it parkable is checked.
      const refusal = host.getAttribute(SCENE_NO_SWAP_ATTR);
      if (refusal !== null) throw new Error(`scene ${name} cannot be swapped: ${refusal}`);
      if (!clipLengthsWritten(host))
        throw new Error(`scene ${name} cannot be swapped: a clip's length is not written`);
      if (!ownWindow(host))
        throw new Error(`scene ${name} cannot be swapped: its start or length is not in seconds`);
      const oldStyles = styles(partsOf(document, name));
      if (oldStyles.length !== styles(parts).length)
        throw new Error(`scene ${name} cannot be swapped: its styles moved`);
      return { name, parts, host, oldStyles };
    });
    if (parkedEdits.length > 0) addNewFontFaces(next);
    for (const { name, parts, host, oldStyles } of parkedEdits) {
      const newStyles = styles(parts);
      oldStyles.forEach((el, i) => el.replaceWith(document.importNode(newStyles[i]!, true)));
      rememberScene(
        name,
        host,
        parts.filter((el) => el.tagName === "SCRIPT"),
      );
    }
    const changed = edited.filter((name) => !parkedHost(name));
    if (changed.length === 0) {
      document
        .querySelector(`meta[name="${SCENE_PARTS_META}"]`)
        ?.setAttribute("content", JSON.stringify(nextParts));
      windowScenes = windowedScenes();
      postTimeline();
      return;
    }
    const swaps = changed.map((name) => {
      const isHost = (el: Element) => el.tagName !== "STYLE" && el.tagName !== "SCRIPT";
      const oldParts = partsOf(document, name);
      const newParts = partsOf(next, name);
      const oldHosts = oldParts.filter(isHost);
      const newHosts = newParts.filter(isHost);
      const oldHost = oldHosts[0];
      const newHost = newHosts[0];
      if (!oldHost || !newHost || oldHosts.length > 1 || newHosts.length > 1) {
        throw new Error(`scene ${name} cannot be swapped: it has no single host`);
      }
      // A duplicated scene's script also registers under its shared original id.
      if (oldHost.hasAttribute("data-hf-original-composition-id")) {
        throw new Error(`scene ${name} cannot be swapped: it is a duplicated instance`);
      }
      const refusal =
        oldHost.getAttribute(SCENE_NO_SWAP_ATTR) ?? newHost.getAttribute(SCENE_NO_SWAP_ATTR);
      if (refusal !== null) throw new Error(`scene ${name} cannot be swapped: ${refusal}`);
      const loaded = sceneUrls(oldParts);
      if ([...sceneUrls(newParts)].some((url) => !loaded.has(url))) {
        throw new Error(
          `scene ${name} cannot be swapped: it loads media this scene has not loaded`,
        );
      }
      if (styles(oldParts).length !== styles(newParts).length) {
        throw new Error(`scene ${name} cannot be swapped: its styles moved`);
      }
      return {
        name,
        oldParts,
        homes: oldParts.map((el) => el.parentNode),
        newParts,
        oldHost,
        newHost,
      };
    });
    // Each parent on a scene host's way up to the film root, once, with its children in order. The runtime marks
    // what it inserts beside media, such as grading canvases, as ignored.
    const sceneLayout = () => {
      const film = resolveRootCompositionElement();
      const parents = new Set<Element>();
      for (const el of document.querySelectorAll(`[${SCENE_PART_ATTR}]`)) {
        if (el.tagName === "STYLE" || el.tagName === "SCRIPT") continue;
        let node = el.parentElement;
        for (; node; node = node === film ? null : node.parentElement) {
          parents.add(node);
        }
      }
      return [...parents].flatMap((parent) => [
        parent,
        ...Array.from(parent.children).filter((child) => !child.hasAttribute("data-hf-ignore")),
        null,
      ]);
    };
    const layout = sceneLayout();
    // Fetched before the first write, so a stalled or failed request leaves the page as it was.
    const captionOverrides = swaps.some(({ newHost }) => newHost.querySelector(".caption-group"))
      ? await fetchCaptionOverrides()
      : [];
    if (state.tornDown) throw new Error("the preview was torn down during the swap");
    if (signal?.aborted) throw new Error("the swap was cancelled");
    if (generation !== sceneSwapGeneration) {
      throw new Error("the preview changed while this swap waited");
    }
    // A data handler or a revert callback can replace or move a scene's parts; the swap would then lose the scene.
    const refuseReplacedScenes = () => {
      const moved = ({ oldParts, homes }: (typeof swaps)[number]) =>
        oldParts.some((el, i) => !el.isConnected || el.parentNode !== homes[i]);
      const now = sceneLayout();
      const relaidOut = now.length !== layout.length || now.some((node, i) => node !== layout[i]);
      if (relaidOut || swaps.some(moved)) {
        throw new Error("a scene changed while this swap waited");
      }
    };
    refuseReplacedScenes();
    // Read at each use: a data handler or an animation's callback may replace the registry mid-swap.
    const timelines = () =>
      (window.__timelines ??= {}) as Record<string, RuntimeTimelineLike | undefined>;
    const sceneAnimations = () => (window.__hfSceneAnimations ??= {});
    const refuseAnyOutsideTweens = () => {
      for (const { name, oldHost } of swaps)
        refuseOutsideTweens(name, oldHost, timelines(), sceneAnimations());
    };
    // Checked after the wait, which a tween could start in, and before anything changes.
    refuseAnyOutsideTweens();
    sceneSwapGeneration += 1;
    // Overrides re-dim every word they touch, so only the swapped scenes' captions get them.
    const captionHosts: Element[] = [];
    const swappedHosts: Element[] = [];
    stopSceneAnimations(
      swaps.map(({ oldHost }) => oldHost),
      () => {
        refuseReplacedScenes();
        refuseAnyOutsideTweens();
      },
    );
    // Released before kept media is reset: a later stop puts back the mute and volume it saved under the old script.
    webAudio.stopAll();
    clock.detachAudioSource();
    for (const { oldParts, newParts, oldHost, newHost } of swaps) {
      // Each new style takes its own old one's place: same-named @keyframes resolve by order.
      const newStyles = styles(newParts);
      styles(oldParts).forEach((el, i) => el.replaceWith(document.importNode(newStyles[i]!, true)));
      for (const el of oldParts) if (el !== oldHost) el.remove();
      const host = document.importNode(newHost, true);
      // Text only: a live script that ran no longer carries the deferred type its new copy has.
      const scripts = (parts: Element[]) =>
        JSON.stringify(parts.flatMap((el) => (el.tagName === "SCRIPT" ? el.textContent : [])));
      keepUnchangedMedia(oldHost, host, scripts(oldParts) === scripts(newParts));
      oldHost.replaceWith(host);
      swappedHosts.push(host);
      if (host.querySelector(".caption-group")) captionHosts.push(host);
    }
    addNewFontFaces(next);
    // Run once every host is replaced, so no new script binds to a scene still to be swapped.
    refreshSvgSelectorAliases();
    const sceneScripts = swaps.flatMap(({ newParts }) =>
      newParts
        .filter((el) => el.tagName === "SCRIPT")
        .map((el) => document.body.appendChild(document.importNode(el, true))),
    );
    await runSceneScripts(swappedHosts, sceneScripts);
    if (state.tornDown) throw new Error("the preview was torn down during the swap");
    document
      .querySelector(`meta[name="${SCENE_PARTS_META}"]`)
      ?.setAttribute("content", JSON.stringify(nextParts));
    for (const { name, newParts, newHost } of swaps)
      rememberScene(
        name,
        newHost,
        newParts.filter((el) => el.tagName === "SCRIPT"),
      );
    settleChangedScenes(swappedHosts, captionHosts, captionOverrides);
    windowScenes = windowedScenes();
  };

  // Preview only: scenes away from the playhead were parked at boot; the window mounts and retires them as it moves.
  let windowScenes = windowedScenes();
  /** The project's size now: one reading for the preview's facts and its timing. */
  function previewShape(): PreviewShape {
    const media = Array.from(document.querySelectorAll<HTMLMediaElement>("video, audio"));
    const sizes = new Map<string, number>();
    for (const el of media) {
      const src = unproxiedSrc(el);
      const bytes = src === null ? undefined : sourceFactsOfSrc(src)?.bytes;
      if (src !== null && bytes !== undefined) sizes.set(src, bytes);
    }
    return {
      durationSeconds: clock.getDuration(),
      scenes: windowScenes.length,
      elements: (document.body ?? document.documentElement)?.querySelectorAll("*").length ?? 0,
      media: media.length,
      scripts: document.scripts.length,
      mediaBytes: [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0),
    };
  }
  const parkedNames = new Set(
    Array.from(document.querySelectorAll(`[${STUDIO_PREVIEW_PARKED_SCENE_ATTR}]`), (el) =>
      el.getAttribute(SCENE_PART_ATTR),
    ),
  );
  let windowWork: Promise<void> | null = null;
  let windowNear = "";
  const nextTask = () => new Promise((resolve) => wallSetTimeout(resolve, 0));
  // A host and its stand-in trade style, a display:none the visibility pass wrote included; the way back goes along.
  const moveDisplayHide = (from: Element, to: Element) => {
    const hidden = displayBeforeHide.get(from as StylableElement);
    if (hidden) displayBeforeHide.set(to as StylableElement, hidden);
  };
  // In three tasks, so frames draw between them; the scene counts as parked, its last frame held, until it settles.
  const mountScene = async (name: string) => {
    const unparked = unpark(name);
    if (!unparked) return;
    const { host, placeholder, scripts } = unparked;
    moveDisplayHide(placeholder, host);
    recordAuthoredMedia(host);
    refreshSvgSelectorAliases();
    const captionHosts = host.querySelector(".caption-group") ? [host] : [];
    const captionOverrides = captionHosts.length > 0 ? await fetchCaptionOverrides() : [];
    await nextTask();
    await runSceneScripts(
      [host],
      scripts.map((el) => document.body.appendChild(el)),
    );
    await nextTask();
    parkedNames.delete(name);
    if (!state.tornDown) settleChangedScenes([host], captionHosts, captionOverrides, true);
  };
  // Unmounting stops a scene's timelines but would leave one it also published under another id registered there.
  const timelinePublishedElsewhere = (host: Element) => {
    const ids = compositionIdsIn(host);
    const own = new Set<unknown>(ids.flatMap((id) => window.__hfSceneAnimations?.[id] ?? []));
    return Object.entries(window.__timelines ?? {}).find(
      ([id, timeline]) => own.has(timeline) && !ids.includes(id),
    )?.[0];
  };
  const retireScene = (name: string) => {
    const host = sceneHostOf(name);
    if (!host || isParked(host) || host.hasAttribute(SCENE_NO_SWAP_ATTR)) return;
    const elsewhere = timelinePublishedElsewhere(host);
    if (elsewhere !== undefined) {
      host.setAttribute(SCENE_NO_SWAP_ATTR, `its script registers a timeline as ${elsewhere}`);
      return;
    }
    stopSceneAnimations([host]);
    const placeholder = parkScene(name);
    if (placeholder) moveDisplayHide(host, placeholder);
    for (const clip of clipsNeverStyledVisible)
      if (!clip.isConnected) clipsNeverStyledVisible.delete(clip);
    parkedNames.add(name);
    releaseDetachedMedia();
    webAudio.releaseDecodedExcept(webAudioMediaIn(document));
    childrenBound = false;
    bindRootTimelineIfAvailable();
    postTimeline();
  };
  // Scenes held mounted whatever the playhead does: Studio's for selecting or editing, the inspector's for a query.
  const holds = new Map<string, Set<string>>();
  let heldScenes = new Set<string>();
  const sceneOnScreenAt = (time: number, start: number, end: number): boolean =>
    time - end < 1 / state.canonicalFps &&
    isClipOnScreenAt(
      time,
      start,
      end,
      state.canonicalFps,
      getSafeTimelineDurationSeconds(state.capturedTimeline, 0),
    );
  moveSceneWindow = (time: number): boolean => {
    if (windowScenes.length === 0 || state.tornDown) return false;
    const parked = (name: string) => parkedNames.has(name);
    const landed = windowScenes.find(
      (scene) => isInScene(scene, time, sceneOnScreenAt) && parked(scene.name),
    );
    if (windowWork) {
      if (landed)
        registerSeekCompletion(
          windowWork.then(() => windowWork),
          "scene-window",
        );
      return landed !== undefined;
    }
    const near = scenesWanted(windowScenes, time, clock.isPlaying(), sceneOnScreenAt);
    for (const name of heldScenes) near.add(name);
    const key = [...near].join("\n");
    if (key === windowNear) return landed !== undefined;
    // One step at a time, planned again after each, so a later seek or scrub overtakes the rest.
    const neighbour = windowScenes
      .filter(({ name }) => near.has(name) && parked(name))
      .sort((a, b) => Math.abs(a.start - time) - Math.abs(b.start - time))[0];
    const toMount = landed ?? neighbour;
    const toRetire =
      toMount || previewSeek?.targetTime !== undefined
        ? []
        : windowScenes.filter(({ name }) => !near.has(name) && !parked(name));
    if (!toMount && toRetire.length === 0) {
      windowNear = key;
      return false;
    }
    const wantedNow = (name: string) =>
      heldScenes.has(name) ||
      scenesWanted(
        windowScenes,
        previewSeek?.targetTime ?? state.currentTime,
        clock.isPlaying(),
        sceneOnScreenAt,
      ).has(name);
    const parkedBeforeStep = parkedNames.size;
    windowWork = (async () => {
      if (landed) await mountScene(landed.name);
      else if (toMount) {
        // A neighbour waits a turn: a seek queued meanwhile may want another scene first.
        await nextTask();
        if (wantedNow(toMount.name)) await mountScene(toMount.name);
      } else for (const { name } of toRetire) retireScene(name);
    })().finally(() => {
      windowWork = null;
      const stuckStepKeepsItsPlan = parkedNames.size === parkedBeforeStep;
      windowNear = stuckStepKeepsItsPlan ? key : "";
      moveSceneWindow(previewSeek?.targetTime ?? state.currentTime);
    });
    // A seek is not done until the scene it lands in is mounted.
    if (landed) registerSeekCompletion(windowWork, "scene-window");
    return landed !== undefined;
  };
  // Mounts the named scenes and keeps them mounted until the same holder's next call names others.
  const holdScenes = async (names: string[], holder = "studio"): Promise<void> => {
    const scenes = new Set(names.filter((name) => windowScenes.some((s) => s.name === name)));
    if (scenes.size) holds.set(holder, scenes);
    else holds.delete(holder);
    heldScenes = new Set([...holds.values()].flatMap((held) => [...held]));
    windowNear = "";
    // Bounded: a scene that cannot mount must not keep this waiting.
    for (let turn = 0; turn <= windowScenes.length && !state.tornDown; turn++) {
      moveSceneWindow(state.currentTime);
      if (![...heldScenes].some((name) => parkedNames.has(name))) return;
      await (windowWork ?? Promise.resolve());
    }
  };
  if (scenesSwappable) {
    window.__hfSwapScenes = swapScenes;
    window.__hfHoldScenes = holdScenes;
    window.__hfParkedSceneMarkup = parkedSceneMarkup;
    registerRuntimeCleanup(() => {
      delete window.__hfSwapScenes;
      delete window.__hfHoldScenes;
      delete window.__hfParkedSceneMarkup;
    });
  }

  const picker = createPickerModule({
    postMessage: (payload) => postRuntimeMessage(payload),
  });
  picker.installPickerApi();

  syncTimedElementVisibility(
    state.currentTime,
    Array.from(document.querySelectorAll("video[data-start], img[data-start]")),
  );
  const colorGrading = createColorGradingRuntime({
    lease: leasePausedMedia,
    release: releasePausedMedia,
  });
  colorGradingRuntime = colorGrading;
  registerRuntimeCleanup(() => {
    colorGrading.destroy();
    colorGradingRuntime = null;
  });
  // Per-pixel effect chains: compile once here, repaint on every seek below.
  initVfx(document.body ?? document.documentElement, state.canonicalFps);
  initMotionBlur();
  registerRuntimeCleanup(
    watchSceneWebglContexts(() => {
      rebuildLostVfx(document.body ?? document.documentElement);
      // Effects paint on seeks only. A playing transport redraws the scene itself on its next tick.
      if (clock.isPlaying()) {
        paintVfx(state.currentTime);
        return;
      }
      // Seeking to the time a timeline is already at calls no onUpdate, so step off it first.
      const tl = state.capturedTimeline;
      const at = state.currentTime;
      if (tl && typeof tl.totalTime === "function")
        tl.totalTime(at > 1e-3 ? at - 1e-4 : at + 1e-4, false);
      applySeek(at);
    }),
  );

  const applyPlaybackRate = (nextRate: number) => {
    const parsed = Number(nextRate);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      state.playbackRate = 1;
    } else {
      state.playbackRate = Math.max(0.1, Math.min(5, parsed));
    }
    state.mediaForceSyncNextTick = true;
    if (state.capturedTimeline && typeof state.capturedTimeline.timeScale === "function") {
      state.capturedTimeline.timeScale(state.playbackRate);
    }
  };

  // A paused seek that would reveal undecoded images holds the previous picture until they decode.
  // Capped: a request that never settles must not freeze the preview; measured jumps settle in ~200 ms.
  const SEEK_HOLD_CAP_MS = 1000;
  let heldSeek: { time: number; apply: () => HeldSeek } | null = null;
  const flushHeldSeek = () => {
    const held = heldSeek;
    heldSeek = null;
    return held?.apply();
  };
  const pausedPictures = createPausedPictures();
  const keepPictures = () => {
    if (
      !playerFrame ||
      studioPreview ||
      !isIOS() ||
      !isWebKit() ||
      state.nativeMediaSyncDisabled ||
      isExportRenderDrivingFrames() ||
      window.__HF_EXPORT_RENDER_SEEK_CONFIG
    )
      return;
    pausedPictures.update(
      previewVideoClipsAt(state.currentTime)
        .map(({ el }) => el)
        .filter(isVideoElement),
    );
  };
  const backRevealedVideos = (videos: HTMLVideoElement[], left: ReleasePicture[]) => {
    if (
      !playerFrame ||
      studioPreview ||
      state.nativeMediaSyncDisabled ||
      isExportRenderDrivingFrames() ||
      window.__HF_EXPORT_RENDER_SEEK_CONFIG
    ) {
      for (const release of left) release();
      return;
    }
    revealBacking.back(videos, left);
  };
  runtimeCleanupCallbacks.push(pausedPictures.clear);

  const applySeek = (quantized: number, options?: { keepPlaying?: boolean }) => {
    webAudio.stopAll();
    clock.detachAudioSource();
    const wasPlaying = playingOrHeldForData();
    if (clock.isPlaying()) clock.pause();
    clock.seek(quantized);
    state.currentTime = clock.now();
    state.isPlaying = false;
    state.mediaForceSyncNextTick = true;
    const keepPlaying = options?.keepPlaying && wasPlaying;
    jumpLanding = !keepPlaying;
    timelineWait.refresh();
    // Decoding starts before the page renders, so the two overlap.
    if (!keepPlaying) syncMediaForCurrentState();
    const tl = state.capturedTimeline;
    pauseTimelineIfPossible(tl);
    pausedFrames.notify();
    const pageAnimations = seekTimelineAndAdapters(state.currentTime);
    if (!keepPlaying) decideClipsUnderScriptHidden(state.currentTime);
    runAdapters("pause", 0, pageAnimations);
    if (keepPlaying) {
      transport.play();
      return;
    }
    colorGrading.holdSeekUntilDrawn();
    colorGrading.redraw();
    paintVfx(state.currentTime);
    const blurred = paintCaptureMotionBlur(state.currentTime);
    if (blurred) registerSeekCompletion(blurred, "motion-blur");
    keepPictures();
    postState(true);
  };

  const stopAtEnd = (timingRevision?: number) => {
    webAudio.stopAll();
    clock.detachAudioSource();
    clock.pause();
    state.isPlaying = false;
    const stop = clock.getStopTime();
    if (Number.isFinite(stop)) {
      clock.seek(stop);
      state.currentTime = stop;
      seekTimelineAndAdapters(stop);
    }
    runAdapters("pause");
    syncMediaForCurrentState(timingRevision);
    keepPictures();
  };

  const haltPlayback = (starved = false) => {
    webAudio.stopAll();
    clock.detachAudioSource();
    clock.pause();
    state.isPlaying = false;
    state.currentTime = clock.now();
    state.mediaForceSyncNextTick = !starved;
    keepLateMedia = starved;
    hardSyncAllMedia(state.currentTime, starved ? MEDIA_HARD_SYNC_SECONDS : undefined);
    const tl = state.capturedTimeline;
    pauseTimelineIfPossible(tl);
    runAdapters("pause");
    syncMediaForCurrentState();
    keepLateMedia = false;
    colorGrading.redraw();
    // Paused: back to plain DOM so Studio can select inside the composition.
    void paintCaptureMotionBlur(state.currentTime);
    if (!starved) keepPictures();
    postState(true);
  };

  const previewVideoClipsAt = (time: number) =>
    withTimingResolver(() => {
      const revision = readCompositionTimingRevision();
      const duration = getSafeTimelineDurationSeconds(state.capturedTimeline, 0, revision);
      const visibleAt = timedVisibilityAt(revision);
      const root = resolveRootCompositionElement();
      const onScreen = (clip: RuntimeMediaClip) =>
        isClipOnScreenAt(time, clip.start, clip.end, state.canonicalFps, duration);
      const shown = (transportMovableClips(clipWindows(revision)) ?? []).filter(
        (clip) =>
          isVideoElement(clip.el) &&
          onScreen(clip) &&
          !(browserReadyState(clip.el) >= 1 && clip.el.videoWidth === 0) &&
          !isSilencedByHidden(clip.el) &&
          (clip.el.hasAttribute("src") ||
            clip.el.querySelector("source[src]") !== null ||
            comesBackWhenDue(clip.el)) &&
          clipChainVisibleAt(clip.el.parentElement, time, visibleAt, root),
      );
      return buildRuntimeMediaCache(shown.map(({ el }) => el)).mediaClips.filter(onScreen);
    });

  previewSeek = createPreviewSeek({
    frames: {
      available: pausedFrames.available,
      active: () => pausedFrames.active,
      skipped: pausedFrames.skipped,
      hold: (videos) => {
        if (pausedFrames.available()) return pausedFrames.holdNative(videos);
      },
      prepare: (clips, time, signal, settled, seekMode) => {
        moveSceneWindow(time);
        moveMediaWindow(time, clips);
        for (const { el } of clips) {
          if (!isVideoElement(el) || el.videoWidth > 0) continue;
          if (el.preload === "none") setRuntimePreload(el, "metadata");
          if (el.networkState !== 2) runtimeLoad(el);
        }
        const requests = clips.flatMap((clip) => {
          if (!isVideoElement(clip.el)) return [];
          const maxWidth = pausedFrameMaxWidth(clip.el);
          return [
            {
              video: clip.el,
              source: clip.el.src || clip.el.currentSrc,
              time: pictureTimeAt(clip, time, state.canonicalFps),
              settled,
              ...(seekMode ? { seekMode } : {}),
              ...(maxWidth !== undefined ? { maxWidth } : {}),
            },
          ];
        });
        return pausedFrames.prepare(requests, signal);
      },
      suspend: pausedFrames.suspendProvider,
      prepareNative: pausedFrames.prepareNative,
      clear: (keep) => {
        const corrected = new WeakSet<HTMLVideoElement>();
        const stillMatches = (video: HTMLVideoElement, presented: boolean) => {
          const playing = clock.isPlaying();
          if (playing && !presented) return false;
          const time = clock.now();
          const clip = previewVideoClipsAt(time).find(({ el }) => el === video);
          if (!clip) return true;
          const expected = pictureTimeAt(clip, time, state.canonicalFps);
          if (playing && corrected.has(video)) return true;
          if (Math.abs(video.currentTime - expected) < (playing ? 0.5 : 0.02)) return true;
          if (playing) corrected.add(video);
          seekMediaElement(video, expected);
          return false;
        };
        pausedFrames.clear(keep, stillMatches, (video) => revealBacking.back([video]));
      },
    },
    borrowPicture: pausedPictures.borrow,
    videosToHold: () => {
      pausedPictures.beginSeek();
      return withTimingResolver(() =>
        (transportMovableClips(clipWindows()) ?? []).map(({ el }) => el).filter(isVideoElement),
      );
    },
    scenesReadyAt: (time) =>
      !windowScenes.some(
        (scene) => isInScene(scene, time, sceneOnScreenAt) && parkedNames.has(scene.name),
      ) &&
      previewVideoClipsAt(time).every(
        ({ el }) => !isVideoElement(el) || el.videoWidth > 0 || isUnplayable(el),
      ),
    clipsAt: previewVideoClipsAt,
    pictureTimeAt: (clip, time) => pictureTimeAt(clip, time, state.canonicalFps),
    prepare: (clips, time) => {
      moveSceneWindow(time);
      moveMediaWindow(time, clips);
      for (const clip of clips) {
        const { el } = clip;
        if (el.preload !== "auto") setRuntimePreload(el, "auto");
        if (browserReadyState(el) === 1 && !el.seeking)
          seekMediaElement(el, pictureTimeAt(clip, time, state.canonicalFps));
      }
      syncRuntimeMedia({
        clips,
        timeSeconds: time,
        playing: false,
        playbackRate: state.playbackRate,
        forceSync: true,
        getCompositionDuration: () => getSafeTimelineDurationSeconds(state.capturedTimeline, 0),
        canonicalFps: state.canonicalFps,
      });
    },
    commit: (time) => {
      applySeek(time);
      wallClearTimeout(nativeWarmTimer);
      const refined = previewSeek?.refining;
      if (pausedFrames.active)
        nativeWarmTimer = wallSetTimeout(() => {
          if (state.tornDown || clock.isPlaying() || previewSeek?.time !== undefined) return;
          if (!refined) {
            const landed = previewSeek?.refine(time);
            if (landed) registerSeekCompletion(landed, "video-frame");
            return;
          }
          pausedFrames.prepareNative();
          state.mediaForceSyncNextTick = true;
          syncMediaForCurrentState();
        }, 120);
    },
    clearReveal: revealBacking.clear,
    onReveal: backRevealedVideos,
    coversCuts,
    copyLeaving: (leaving) =>
      previewVideoClipsAt(state.currentTime)
        .map(({ el }) => el)
        .filter((el): el is HTMLVideoElement => isVideoElement(el) && leaving(el))
        .map(copyLeavingPicture)
        .filter((release) => release !== null),
  });

  const returnsToShownVideo = (time: number) =>
    playerFrame &&
    previewVideoClipsAt(time).some(
      ({ el }) =>
        shownVideos.has(el) &&
        (visibilityDecided.get(el) === false || previewSeek?.time !== undefined),
    );

  const seekWhenReady = (
    time: number,
    options?: { keepPlaying?: boolean; settled?: boolean; seekMode?: "drag" | "commit" },
  ) => {
    if (nativePlayTime !== undefined && Math.abs(time - nativePlayTime) < 1e-5) return;
    startPicturesOver();
    nativePlayGeneration++;
    nativePlayTime = undefined;
    wallClearTimeout(nativeWarmTimer);
    if (
      state.nativeMediaSyncDisabled ||
      isExportRenderDrivingFrames() ||
      window.__HF_EXPORT_RENDER_SEEK_CONFIG ||
      (options?.keepPlaying && playingOrHeldForData()) ||
      !(studioPreview || (playerFrame && isWebKit()) || returnsToShownVideo(time))
    ) {
      pausedPictures.clear();
      previewSeek?.cancel();
      revealBacking.clear();
      pausedFrames.clear();
      applySeek(time, options);
      return;
    }
    webAudio.stopAll();
    clock.detachAudioSource();
    clock.pause();
    state.isPlaying = false;
    bufferingFor = [];
    pauseTimelineIfPossible(state.capturedTimeline);
    runAdapters("pause");
    const clips = withTimingResolver(() => clipWindows());
    for (const { el } of transportMovableClips(clips) ?? []) {
      if (!el.paused) el.pause();
    }
    const seekMode: "drag" | "commit" =
      options?.seekMode ?? (options?.settled === false ? "drag" : "commit");
    const landed = options?.settled
      ? previewSeek?.refine(time)
      : previewSeek?.seek(time, false, false, seekMode);
    if (landed) registerSeekCompletion(landed, "video-frame");
    postState(true);
    return landed;
  };

  const transport: RuntimePlayerTransport = {
    play: () => {
      flushHeldSeek();
      if (
        (pausedFrames.active ||
          (previewSeek?.time !== undefined &&
            (pausedFrames.available() ||
              studioPreview ||
              returnsToShownVideo(previewSeek.time)))) &&
        !clock.isPlaying()
      ) {
        wallClearTimeout(nativeWarmTimer);
        const generation = ++nativePlayGeneration;
        const duration = getSafeTimelineDurationSeconds(state.capturedTimeline, 0);
        if (duration > 0) clock.setDuration(duration);
        nativePlayTime =
          previewSeek?.targetTime ??
          (clock.reachedEnd() ? clock.getPlayStart() : state.currentTime);
        const landed = previewSeek?.handoff(nativePlayTime);
        if (landed) {
          bufferingFor = withTimingResolver(() =>
            (transportMovableClips(clipWindows()) ?? []).map(({ el }) => el),
          );
          postState(true);
          void landed.then(() => {
            if (state.tornDown || generation !== nativePlayGeneration) return;
            bufferingFor = [];
            nativePlayTime = undefined;
            transport.play();
          });
          return;
        }
        nativePlayTime = undefined;
      }
      const destination = previewSeek?.time;
      previewSeek?.cancel();
      if (destination !== undefined) applySeek(destination);
      pausedPictures.clear();
      const resumingStarved = bufferingFor.length > 0;
      bufferingFor = [];
      const tl = state.capturedTimeline;
      if (clock.isPlaying()) return;
      if (!resumingStarved) waitForEveryClipAgain();
      const dur = getSafeTimelineDurationSeconds(tl, 0);
      if (dur > 0) {
        clock.setDuration(dur);
        if (clock.reachedEnd()) {
          const start = clock.getPlayStart();
          clock.seek(start);
          state.currentTime = start;
          seekTimelineAndAdapters(start);
        }
      }
      pauseTimelineIfPossible(tl);
      if (!clock.play()) return;
      state.isPlaying = true;
      state.mediaForceSyncNextTick = !resumingStarved;
      keepLateMedia = resumingStarved;
      hardSyncAllMedia(clock.now(), resumingStarved ? MEDIA_HARD_SYNC_SECONDS : undefined);
      // Schedule audio through WebAudio for sample-accurate timing.
      // Falls back to HTMLMediaElement playback if WebAudio isn't ready
      // or decoding fails (the syncRuntimeMedia path handles that).
      if (
        !state.nativeMediaSyncDisabled &&
        !state.webAudioMediaDisabled &&
        webAudioMediaIn(document).length > 0 &&
        openWebAudio()
      ) {
        scheduleWebAudioForActiveClips();
      }
      runAdapters("play");
      syncMediaForCurrentState();
      keepLateMedia = false;
      primeMediaForLaterStarts(resolveMediaClipIndex().clips.map((clip) => clip.el));
      colorGrading.redraw();
      postState(true);
    },
    pause: () => {
      deferredGpuSeekTime = null;
      const destination = previewSeek?.targetTime ?? nativePlayTime;
      nativePlayGeneration++;
      nativePlayTime = undefined;
      previewSeek?.cancel(true);
      const wasBuffering = bufferingFor.length > 0;
      bufferingFor = [];
      if (clock.isPlaying()) {
        if (
          mediaDeferred &&
          pausedFrames.available() &&
          !state.nativeMediaSyncDisabled &&
          !isExportRenderDrivingFrames()
        )
          void seekWhenReady(clock.now());
        else haltPlayback();
      } else if (destination !== undefined) void seekWhenReady(destination);
      else if (wasBuffering) postState(true);
    },
    seek: (timeSeconds, options) => {
      deferredGpuSeekTime = null;
      waitForEveryClipAgain();
      const quantized = quantizeTimeToFrame(
        Math.max(0, Number(timeSeconds) || 0),
        state.canonicalFps,
      );
      if (nativePlayTime !== undefined && Math.abs(quantized - nativePlayTime) < 1e-5) return;
      nativePlayGeneration++;
      nativePlayTime = undefined;
      wallClearTimeout(nativeWarmTimer);
      heldSeek = null;
      const undecoded = clock.isPlaying() ? [] : undecodedImagesShownAt(quantized);
      if (undecoded.length === 0) {
        return seekWhenReady(quantized, options);
      }
      const held = { time: quantized, apply: () => seekWhenReady(quantized, options) };
      heldSeek = held;
      for (const img of undecoded) {
        loadPreviewImagesIn(img);
        for (let clip = img.closest(SKIPPED_CLIP); clip; clip = img.closest(SKIPPED_CLIP))
          clip.setAttribute(STUDIO_PREVIEW_UPCOMING_ATTR, "");
      }
      let capTimer: ReturnType<typeof wallSetTimeout> | undefined;
      const capped = new Promise<void>((resolve) => {
        capTimer = wallSetTimeout(() => {
          if (heldSeek === held) swallow("runtime.init.seekHoldCap", undecoded);
          resolve();
        }, SEEK_HOLD_CAP_MS);
      });
      const decoded = Promise.all(
        undecoded.map((img) => (img.decode ? img.decode().catch(() => {}) : undefined)),
      );
      const landed = Promise.race([decoded, capped]).then(() => {
        wallClearTimeout(capTimer);
        if (heldSeek === held) return flushHeldSeek();
      });
      registerSeekCompletion(landed, "image-decode");
      return landed;
    },
    renderSeek: (timeSeconds, options) => {
      playedOnWithout.clear();
      pausedPictures.clear();
      revealBacking.clear();
      nativePlayGeneration++;
      nativePlayTime = undefined;
      wallClearTimeout(nativeWarmTimer);
      pausedFrames.clear();
      heldSeek = null;
      previewSeek?.cancel();
      renderCaptureSeekStarted = true;
      const seekTime = resolveRenderSeekTime(
        Math.max(0, Number(timeSeconds) || 0),
        state.canonicalFps,
        options,
      );
      webAudio.stopAll();
      clock.detachAudioSource();
      if (clock.isPlaying()) clock.pause();
      clock.seek(seekTime);
      state.currentTime = clock.now();
      state.isPlaying = false;
      state.mediaForceSyncNextTick = true;
      const deferGpuSeek =
        isExportRenderDrivingFrames() && document.querySelector("video") !== null;
      deferredGpuSeekTime = deferGpuSeek ? state.currentTime : null;
      const pageAnimations = seekTimelineAndAdapters(state.currentTime, {
        suppressEvents: options?.suppressEvents,
        deferGpuSeekEvent: deferGpuSeek,
      });
      runAdapters("pause", 0, pageAnimations);
      syncMediaForCurrentState();
      colorGrading.redraw({ skipVideos: isExportRenderDrivingFrames() });
      paintVfx(state.currentTime, { engineMode: true });
      const blurred = paintCaptureMotionBlur(state.currentTime, { engineMode: true });
      if (blurred) registerSeekCompletion(blurred, "motion-blur");
      postState(true);
    },
    getTime: () =>
      previewSeek?.committing ? clock.now() : (heldSeek?.time ?? previewSeek?.time ?? clock.now()),
    getDuration: () => {
      const dur = clock.getDuration();
      return Number.isFinite(dur) ? dur : 0;
    },
    isPlaying: () => clock.isPlaying(),
    setPlaybackRate: (rate) => {
      applyPlaybackRate(rate);
      clock.setRate(state.playbackRate);
      applyWebAudioRate();
      wakeTransport();
    },
    getPlaybackRate: () => state.playbackRate,
  };

  const initialDuration = getSafeTimelineDurationSeconds(state.capturedTimeline, 0);
  if (initialDuration > 0) clock.setDuration(initialDuration);

  const player = createRuntimePlayer({
    getTimeline: () => state.capturedTimeline,
    setTimeline: (timeline) => {
      state.capturedTimeline = timeline;
    },
    getTimelineRegistry: () =>
      (window.__timelines ?? {}) as Record<string, RuntimeTimelineLike | undefined>,
    getIsPlaying: () => state.isPlaying,
    setIsPlaying: (playing) => {
      if (state.isPlaying !== playing) state.mediaForceSyncNextTick = true;
      state.isPlaying = playing;
    },
    getPlaybackRate: () => state.playbackRate,
    setPlaybackRate: applyPlaybackRate,
    getCanonicalFps: () => state.canonicalFps,
    onSyncMedia: (timeSeconds, playing) => {
      state.currentTime = Math.max(0, Number(timeSeconds) || 0);
      if (state.isPlaying !== playing) state.mediaForceSyncNextTick = true;
      state.isPlaying = playing;
      syncMediaForCurrentState();
    },
    onStatePost: postState,
    onDeterministicSeek: (timeSeconds, options) => {
      for (const adapter of state.deterministicAdapters) {
        if (adapter.name === "gsap" && state.capturedTimeline) continue;
        try {
          adapter.seek({
            time: Number(timeSeconds) || 0,
            suppressEvents: options?.suppressEvents,
          });
        } catch (err) {
          // ignore adapter failure
          swallow("runtime.init.site11", err);
        }
      }
    },
    onDeterministicPause: () => runAdapters("pause"),
    onDeterministicPlay: () => runAdapters("play"),
    onRenderFrameSeek: () => {
      colorGrading.redraw();
    },
    onShowNativeVideos: () => {},
    getSafeDuration: () => getSafeTimelineDurationSeconds(state.capturedTimeline, 0),
    transport,
  });

  window.__player = createPlayerApiCompat(player);
  window.__playerReady = true;

  emitAnalyticsEvent("composition_loaded", {
    duration: player.getDuration(),
    compositionId: findRootCompositionElement()?.getAttribute("data-composition-id") ?? null,
  });

  state.deterministicAdapters = [
    createFrameSourceAdapter({
      start: (element) => resolveStartForElement(element, 0),
      duration: (element) => resolveDurationForElement(element),
      compositionDuration: () => getSafeTimelineDurationSeconds(state.capturedTimeline, 0),
      canonicalFps: () => state.canonicalFps,
    }),
    createWaapiAdapter(),
    createCssAdapter({
      resolveStartSeconds: (element) => resolveStartForElement(element, 0),
    }),
    createAnimeJsAdapter(),
    createLottieAdapter({
      resolveStartSeconds: (element) => resolveStartForElement(element, 0),
    }),
    createThreeAdapter(),
    createMapboxAdapter(),
    createLeafletAdapter(),
    createGoogleMapsAdapter(),
    createMaplibreAdapter(),
    createD3Adapter(),
    createTypegpuAdapter(),
    createGsapAdapter({ getTimeline: () => state.capturedTimeline }),
  ] as RuntimeDeterministicAdapter[];
  patchVideoTextureCompat();
  patchWebGLVideoTextureCompat();
  patchCanvasVideoFrameCompat();
  patchExternalVideoTextureCompat();
  // Lets the engine re-render GPU compositions after it injects decoded video
  // frames, so video-textured WebGL/WebGPU scenes sample the correct frame.
  window.__hfReseekGpu = (time: number) => {
    deferredGpuSeekTime = null;
    const t = Math.max(0, Number(time) || 0);
    window.__hfThreeTime = t;
    window.__hfTypegpuTime = t;
    forceDispatchSeekEvent(t);
  };
  // Engine and CLI capture wait here once the page is final (the engine's injected video frames
  // land after renderSeek), so a blurred engine frame is captured now, not at the seek.
  const waitForFinalFrame: NonNullable<Window["__hfWaitForSeekCompletion"]> = (options) => {
    colorGrading.flushDeferredVideos();
    if (deferredGpuSeekTime !== null) {
      const t = deferredGpuSeekTime;
      deferredGpuSeekTime = null;
      window.__hfThreeTime = t;
      window.__hfTypegpuTime = t;
      forceDispatchSeekEvent(t);
    }
    releaseCaptureMotionBlurFrame();
    const offScreen = options?.offScreenCopies;
    return waitForSeekCompletion(
      options,
      offScreen === "due" ? needsCopySoon : offScreen === false ? needsCopy : undefined,
    );
  };
  if ((window as Window & { __HF_RENDER_CAPTURE_MODE?: boolean }).__HF_RENDER_CAPTURE_MODE) {
    const measureAudio = (time: number) => {
      seekRootChildrenAndAdapters(state.capturedTimeline, time, {
        suppressEvents: true,
        measuringDomPosesOnly: true,
      });
    };
    window.__hfSeekAudioProbe = measureAudio;
    runtimeCleanupCallbacks.push(() => {
      if (window.__hfSeekAudioProbe === measureAudio) delete window.__hfSeekAudioProbe;
    });
  }
  window.__hfWaitForSeekCompletion = waitForFinalFrame;
  window.__hfPendingSeekHolds = pendingSeekHolds;
  runtimeCleanupCallbacks.push(() => {
    deferredGpuSeekTime = null;
    if (window.__hfWaitForSeekCompletion === waitForFinalFrame) {
      delete window.__hfWaitForSeekCompletion;
      delete window.__hfPendingSeekHolds;
    }
  });
  installRuntimeErrorDiagnostics();
  bindMediaMetadataListeners();
  runAdapters("discover");
  let awaitingInlineTimelines = externalCompositionsReady;
  const publishRenderReadyAfterTimelineBinding = (drawn: RuntimeTimelineLike | null) => {
    // A binding that is not settled may nest new children into the same root without drawing them.
    const gsapDrawn = rootBindingSettled() ? drawn : null;
    bindRootTimelineIfAvailable();
    const boundDuration = getSafeTimelineDurationSeconds(state.capturedTimeline, 0);
    if (boundDuration > 0) {
      clock.setDuration(boundDuration);
    }
    runAdapters("discover", state.currentTime, undefined, gsapDrawn);
    // A window DOMContentLoaded handler may still register a timeline after the document's
    // handler. Let that first draw reset inline styles before applying a saved move.
    if (
      awaitingInlineTimelines &&
      window.gsap &&
      !state.capturedTimeline &&
      document.querySelector(`[${EDIT_BASE_X_ATTR}], [${EDIT_BASE_Y_ATTR}]`)
    ) {
      window.__renderReady = false;
      return;
    }
    applyPositionEdits(document);
    // Loud, specific diagnostic for the #1 "looks fine, ships broken" trap:
    // a root timeline never bound even though timelines ARE registered. Without
    // this the render silently proceeds on the static build-time DOM (frozen at
    // t=0). Only warn when GSAP timelines exist (CSS/WAAPI/Lottie-only
    // compositions legitimately bind no GSAP timeline and use adapters).
    if (!state.capturedTimeline) {
      const registry = (window.__timelines ?? {}) as Record<string, unknown>;
      const registeredKeys = Object.keys(registry).filter((k) => registry[k]);
      if (registeredKeys.length > 0) {
        const rootEl = resolveRootCompositionElement();
        const rootCompositionId = rootEl?.getAttribute("data-composition-id") ?? null;
        postRuntimeDiagnosticOnce(
          "root_timeline_unbound_registry_present",
          {
            reason: rootCompositionId
              ? "root data-composition-id has no matching key in window.__timelines"
              : "root composition element has no data-composition-id attribute",
            rootCompositionId,
            registeredTimelineKeys: registeredKeys,
          },
          "root_timeline_unbound_registry_present",
        );
        // eslint-disable-next-line no-console -- loud author-facing warning; this render would otherwise freeze at t=0
        console.warn(
          `[hyperframes] Root timeline not bound, so render will freeze at t=0. ` +
            (rootCompositionId
              ? `Root data-composition-id is "${rootCompositionId}" but window.__timelines has no such key. `
              : `Root composition element has no data-composition-id. `) +
            `Registered timeline keys: [${registeredKeys.join(", ")}]. ` +
            `Register the root timeline under its data-composition-id (window.__timelines["${rootCompositionId ?? "<root-id>"}"] = tl).`,
        );
      }
    }
    // Nothing else hides out-of-window clips on a paused page until someone seeks, so readiness does.
    // Media is left to init's media pass and to seeks: they own color grading and audio scheduling.
    syncTimedElementVisibility(
      state.currentTime,
      Array.from(document.querySelectorAll("[data-start]:not(video, audio, img)")),
    );
    // __renderReady = timeline binding attempted, safe for deterministic seeking.
    // Set after any GSAP batching has completed. renderSeek works with or
    // without a GSAP timeline (CSS/WAAPI/Lottie compositions use adapters only).
    window.__renderReady = true;
    try {
      postTimeline();
    } catch (err) {
      window.__renderReady = false;
      recordStartupFailure(err);
      throw err;
    }
    postState(true);
  };

  let timelinesBuiltListener: (() => void) | null = null;
  const waitForTimelinesBuilt = () => {
    if (timelinesBuiltListener) return;
    const onTimelinesBuilt = () => {
      window.removeEventListener("hf-timelines-built", onTimelinesBuilt);
      timelinesBuiltListener = null;
      maybePublishRenderReady();
    };
    timelinesBuiltListener = onTimelinesBuilt;
    window.addEventListener("hf-timelines-built", onTimelinesBuilt);
  };
  registerRuntimeCleanup(() => {
    if (!timelinesBuiltListener) return;
    window.removeEventListener("hf-timelines-built", timelinesBuiltListener);
    timelinesBuiltListener = null;
  });

  maybePublishRenderReady = () => {
    if (state.tornDown) return;
    if (!externalCompositionsReady) {
      window.__renderReady = false;
      return;
    }
    if (window.__hfTimelinesBuilding) {
      window.__renderReady = false;
      waitForTimelinesBuilt();
      return;
    }
    // Re-run discover so adapters can refresh their state from the current
    // DOM — e.g. the Three.js adapter only hooks `DefaultLoadingManager` once
    // it sees `window.THREE`, which may have loaded AFTER the initial
    // bootstrap discover. Discover is idempotent in every adapter, so a
    // second call here is cheap.
    const gsapDrawn = runAdapters("discover", state.currentTime);
    if (!isAdapterReadinessSettled()) {
      window.__renderReady = false;
      return;
    }
    if (!isBuildReadinessSettled()) {
      window.__renderReady = false;
      return;
    }
    publishRenderReadyAfterTimelineBinding(gsapDrawn);
  };

  // When the GSAP tween-batching interceptor (HF_EARLY_STUB, fileServer.ts) is
  // active, composition scripts queue tl.to() calls instead of executing them
  // synchronously. Wait for the "hf-timelines-built" event before the first
  // binding attempt so the transport clock receives the finished timeline
  // duration instead of permanently publishing duration=0.
  maybePublishRenderReady();

  // Inline child scripts can register timelines after the first binding attempt.
  if (externalCompositionsReady) {
    wallSetTimeout(() => {
      awaitingInlineTimelines = false;
      maybePublishRenderReady();
    }, 0);
  }
  let transportTickCount = 0;
  let inTransportTick = false;
  // Reuse a completed seek only for the exact requested time and captured timeline.
  // Paused players and host ticks can share the frame without suppressing a newer time.
  let lastTransportSeekTime = Number.NaN;
  const renderedThrough = new WeakMap<object, { revision: number; time: number }>();
  let lastTransportSeekTimeline: RuntimeTimelineLike | null = null;
  let pausedSeekDeferredByManualGesture = false;
  // Set while the transport is parked (see scheduleNextTransportFrame).
  let transportParkTimerId: ReturnType<typeof wallSetTimeout> | null = null;
  let slowIdleHeartbeat = false;
  let parkedBeats = 0;
  let transportWakeRequested = false;
  let parkedPollWitness = "";
  let lastSeenTimingRevision = -1;
  let jumpFollowedRevision = -1;
  /** A composition change has been seen and not yet carried to consumers. */
  let compositionChangePending = false;
  let lastChangeDrivenServiceAtMs = Number.NEGATIVE_INFINITY;
  let lastPlayingPollAtMs = Number.NEGATIVE_INFINITY;
  let playingPollWitness = "";
  let lastTickPlaying = false;

  const gsapStructureOf = (timeline: RuntimeTimelineLike): GsapStructureKey | undefined =>
    renderCaptureSeekStarted
      ? undefined
      : {
          owner: timeline,
          version: `${compositionTimingRevision}:${timeline.getChildren?.(false, true, true).length ?? 0}`,
        };

  const reportedSceneErrors = new Set<string>();
  const seekSceneTimeline = (
    compositionId: string,
    timeline: RuntimeTimelineLike,
    timeSeconds: number,
    options?: RuntimeSeekOptions,
    redrawDue = false,
  ) => {
    try {
      const suppressEvents = options?.suppressEvents === true;
      // Guarded: a partial timeline without pause() must still get its seek.
      pauseTimelineIfPossible(timeline);
      const structure = gsapStructureOf(timeline);
      const redrawn = seekGsapTimeline(timeline, timeSeconds, suppressEvents, structure, renderFps);
      if (redrawDue && !redrawn) redrawGsapTimelineAt(timeline, timeSeconds, structure);
    } catch (err) {
      // The scene's own callback threw. A warning, not a script error: it must not turn a
      // timed-out timeline wait into a script failure.
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      const key = `${compositionId}\n${detail}`;
      if (reportedSceneErrors.has(key)) return;
      reportedSceneErrors.add(key);
      console.warn(`${SCENE_CALLBACK_ERROR_PREFIX} "${compositionId}" ${detail}`);
    }
  };

  // Weak: a scene the preview unmounted must not stay alive, whole, in this cache.
  const standaloneHosts = new Map<string, WeakRef<Element> | { missingAt: number }>();
  const standaloneHostOf = (compositionId: string): Element | null => {
    const known = standaloneHosts.get(compositionId);
    if (!renderCaptureSeekStarted && known) {
      if (!(known instanceof WeakRef)) {
        if (known.missingAt === compositionTimingRevision) return null;
      } else {
        const host = known.deref();
        if (host?.isConnected && host.getAttribute("data-composition-id") === compositionId)
          return host;
      }
    }
    const node = document.querySelector(`[data-composition-id="${CSS.escape(compositionId)}"]`);
    standaloneHosts.set(
      compositionId,
      node ? new WeakRef(node) : { missingAt: compositionTimingRevision },
    );
    return node;
  };
  type SceneClock = {
    start: number;
    hiddenFrom: number;
    playbackStart: number;
    rate: ReturnType<typeof readElementRateSpec>;
    timelineDuration: number | null;
  };
  let sceneClocks = new WeakMap<object, SceneClock | null>();
  let sceneClocksRevision = -1;
  const sceneClockOf = (compositionId: string, timeline: RuntimeTimelineLike) => {
    if (sceneClocks.has(timeline)) return sceneClocks.get(timeline)!;
    const node = standaloneHostOf(compositionId);
    const start = node ? resolveStartForElement(node, 0) : Number.NaN;
    const clock: SceneClock | null =
      node && Number.isFinite(start)
        ? {
            start,
            // Rest only where the visibility pass hides the host.
            hiddenFrom:
              node.hasAttribute("data-start") && !isDiscoveryStamped(node)
                ? start + (resolveDurationForElement(node) ?? Infinity)
                : Infinity,
            playbackStart: readElementPlaybackStart(node),
            rate: readElementRateSpec(node),
            timelineDuration: getTimelineDurationSeconds(timeline),
          }
        : null;
    sceneClocks.set(timeline, clock);
    return clock;
  };
  const restsAt = (timeline: RuntimeTimelineLike, time: number): boolean => {
    if (sceneRestingAt(timeline) !== time) return false;
    try {
      return (
        (timeline.paused as () => unknown)() === true && Number(timeline.totalTime?.()) === time
      );
    } catch {
      return false;
    }
  };
  const sceneTimelines = () => {
    const timelines = (window.__timelines ?? {}) as Record<string, RuntimeTimelineLike | undefined>;
    const rootCompositionId =
      resolveRootCompositionElement()?.getAttribute("data-composition-id") ?? null;
    return Object.entries(timelines).filter(
      (entry): entry is [string, RuntimeTimelineLike] =>
        !!entry[1] && typeof entry[1] === "object" && entry[0] !== rootCompositionId,
    );
  };
  const sceneTimeAt = (scene: SceneClock, timeSeconds: number): number => {
    const sourceTime =
      scene.playbackStart +
      sourceTimeAt(scene.rate, Math.max(0, Math.min(timeSeconds, scene.hiddenFrom) - scene.start));
    const { timelineDuration } = scene;
    const ends = timelineDuration != null && timelineDuration > 0 ? timelineDuration : Infinity;
    return Math.max(0, Math.min(ends, sourceTime));
  };
  // A replaced or remounted timeline starts with no draws, whatever time the film has reached.
  const firstDrawsAt = (root: RuntimeTimelineLike | null, time: number, revision: number) => {
    const scenes = new Map<RuntimeTimelineLike, SceneClock>();
    for (const [compositionId, timeline] of sceneTimelines()) {
      const scene = sceneClockOf(compositionId, timeline);
      if (scene) scenes.set(timeline, scene);
    }
    const hasOwnClock = (nested: object) => scenes.has(nested as RuntimeTimelineLike);
    const targets = new Set<Element>();
    let clips: Set<Element> | null = new Set();
    const collect = (timeline: RuntimeTimelineLike, seconds: number) => {
      const previous = renderedThrough.get(timeline);
      const from = previous?.revision === revision ? previous.time : Number.NEGATIVE_INFINITY;
      const to = roundGsapTime(seconds);
      if (to <= from) return;
      renderedThrough.set(timeline, { revision, time: to });
      const found = clipsFirstRenderedIn(timeline, from, to, hasOwnClock, targets);
      if (!found) clips = null;
      else for (const clip of found) clips?.add(clip);
    };
    if (root) collect(root, time);
    for (const [timeline, scene] of scenes) collect(timeline, sceneTimeAt(scene, time));
    return { clips, targets };
  };
  const seekStandaloneRegisteredTimelines = (
    timeSeconds: number,
    revision: number,
    options?: RuntimeSeekOptions,
  ) => {
    for (const [compositionId, timeline] of sceneTimelines()) {
      const scene = sceneClockOf(compositionId, timeline);
      if (!scene) continue;
      const localTime = sceneTimeAt(scene, timeSeconds);
      // A scene before or after its clip rests where the last frame left it: no redraw.
      const redrawDue = takeSceneRedrawDue(timeline);
      if (!redrawDue && !renderCaptureSeekStarted && restsAt(timeline, localTime)) continue;
      seekSceneTimeline(compositionId, timeline, localTime, options, redrawDue);
      restSceneAt(timeline, localTime);
    }
  };

  const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null;

  const GSAP_CALLBACK_NAMES = [
    "onStart",
    "onUpdate",
    "onComplete",
    "onReverseComplete",
    "onRepeat",
  ];

  const readGsapDuration = (child: Record<string, unknown>, property: string): number | null => {
    const getter = child[property];
    if (typeof getter !== "function") return null;
    try {
      const value = Number(getter.call(child));
      return Number.isFinite(value) ? value : null;
    } catch (err) {
      swallow("runtime.init.gsapCallbackDuration", err);
      return null;
    }
  };

  const zeroDurationCallbackCache = new WeakMap<object, { version: string; value: boolean }>();
  const hasZeroDurationCallbackTween = (
    timeline: RuntimeTimelineLike,
    structure?: GsapStructureKey,
  ): boolean => {
    if (!structure) return findZeroDurationCallbackTween(timeline);
    const cached = zeroDurationCallbackCache.get(structure.owner);
    if (cached?.version === structure.version) return cached.value;
    const value = findZeroDurationCallbackTween(timeline);
    zeroDurationCallbackCache.set(structure.owner, { version: structure.version, value });
    return value;
  };
  const findZeroDurationCallbackTween = (timeline: RuntimeTimelineLike): boolean => {
    if (!("getChildren" in timeline) || typeof timeline.getChildren !== "function") {
      return false;
    }

    let children: unknown;
    try {
      children = timeline.getChildren(true, true, true);
    } catch (err) {
      swallow("runtime.init.gsapCallbackChildren", err);
      return false;
    }
    if (!Array.isArray(children)) return false;

    for (const child of children) {
      if (!isObjectRecord(child)) continue;
      const vars = child.vars;
      if (!isObjectRecord(vars)) continue;
      const hasCallback = GSAP_CALLBACK_NAMES.some((name) => typeof vars[name] === "function");
      if (!hasCallback) continue;

      const totalDuration = readGsapDuration(child, "totalDuration");
      const duration = totalDuration ?? readGsapDuration(child, "duration");
      if (duration != null && duration <= 0.000001) return true;
    }
    return false;
  };

  /**
   * Scenes stay paused in the root's pass, in render as in preview: seekStandaloneRegisteredTimelines
   * seeks each on its own clock, so a scene whose callback throws cannot stop the root's later tweens.
   */
  function seekTimelineAndAdapters(
    t: number,
    opts?: { suppressEvents?: boolean; revision?: number; deferGpuSeekEvent?: boolean },
  ): () => Animation[] {
    const tl = state.capturedTimeline;
    const animations = seekRootChildrenAndAdapters(tl, t, opts);
    lastTransportSeekTime = t;
    lastTransportSeekTimeline = tl;
    revealBacking.sync();
    return animations;
  }

  function seekRootChildrenAndAdapters(
    tl: RuntimeTimelineLike | null,
    t: number,
    opts?: {
      suppressEvents?: boolean;
      revision?: number;
      measuringDomPosesOnly?: boolean;
      deferGpuSeekEvent?: boolean;
    },
  ): () => Animation[] {
    const suppressEvents = opts?.suppressEvents === true;
    const revision = opts?.revision ?? readCompositionTimingRevision();
    styleClipsDueVisibleOnce(t, revision);
    if (sceneClocksRevision !== revision || renderCaptureSeekStarted) {
      sceneClocks = new WeakMap();
      sceneClocksRevision = revision;
    }
    const { clips, targets } = firstDrawsAt(tl, t, revision);
    // Scaled or repeating nested timelines have no simple start range. Include all marked moves then.
    const moves = clips ? targets : document.querySelectorAll(`[${EDIT_ORIGINAL_TRANSLATE_ATTR}]`);
    const restoreMoves = suspendPositionEdits(moves);
    const hideClipsAgain =
      clips?.size === 0 ? null : showHiddenClips(clips ? (el) => clips.has(el) : undefined);
    // Scenes first, each paused on its own clock, so the root's pass skips them and its later
    // tweens on a shared property land last.
    seekStandaloneRegisteredTimelines(t, revision, opts);
    if (tl) {
      // #10: when data-duration exceeds the timeline's intrinsic length the
      // engine requests frames past the last tween. Seeking a paused GSAP
      // timeline past its end can revert from()-tweens to their empty initial
      // state, blanking the final poster. Clamp the MASTER seek to the
      // timeline's full extent so it holds the final computed frame instead.
      // Adapters still receive the raw `t` (their media may run longer).
      // totalDuration() includes repeats; Infinity (infinite repeat) → no clamp.
      let tlSeekTime = t;
      if (typeof tl.totalDuration === "function") {
        try {
          const total = Number(tl.totalDuration());
          if (Number.isFinite(total) && total > 0 && t > total) {
            tlSeekTime = total;
          }
        } catch (err) {
          swallow("runtime.init.transport.clampDuration", err);
        }
      }
      try {
        if (typeof tl.totalTime === "function") {
          const structure = gsapStructureOf(tl);
          const redrawn = seekGsapTimeline(tl, tlSeekTime, suppressEvents, structure, renderFps);
          if (!redrawn && !suppressEvents && !hasZeroDurationCallbackTween(tl, structure)) {
            // The first seek is the only eventful one; the re-render only refreshes styles.
            redrawGsapTimelineAt(tl, tlSeekTime, structure);
          }
        } else {
          tl.seek(tlSeekTime, suppressEvents);
        }
      } catch (err) {
        swallow("runtime.init.transport.seek", err);
      }
    }
    restoreMoves();
    hideClipsAgain?.();
    const pageAnimations = pageAnimationsForOnePass();
    for (const adapter of state.deterministicAdapters) {
      if (adapter.name === "gsap" && tl) continue;
      if (opts?.measuringDomPosesOnly && ADAPTERS_PAINTING_CANVAS_ON_HF_SEEK.has(adapter.name))
        continue;
      try {
        adapter.seek({
          time: t,
          suppressEvents,
          deferSeekEvent: opts?.deferGpuSeekEvent,
          pageAnimations,
        });
      } catch (err) {
        swallow("runtime.init.transport.adapter", err);
      }
    }
    window.__hf = window.__hf || {};
    window.__hf.redraws = (window.__hf.redraws ?? 0) + 1;
    return pageAnimations;
  }

  // True while the Studio is mid-drag on an element (the gesture marker is
  // stamped on the gestured element for the duration of the drag). During a
  // paused gesture the draft writer owns the element's transform, so the
  // per-frame transport re-seek must yield to it (see transportTick).
  //
  // The watch is document-global for the single-composition Studio. Scope it
  // to one root if a multi-composition editor needs independent gestures.
  const manualEditGestureWatch = createManualEditGestureWatch(document, () => {
    wakeTransport();
  });
  runtimeCleanupCallbacks.push(() => manualEditGestureWatch.disconnect());
  const hasActiveStudioManualEditGesture = (): boolean => {
    try {
      return manualEditGestureWatch.isActive();
    } catch {
      return false;
    }
  };

  /**
   * Nothing a tick would discover can change without one of the wake signals
   * firing, so the loop may stand down until one does.
   */
  const canParkTransport = (): boolean =>
    !clock.isPlaying() &&
    bufferingFor.length === 0 &&
    !isExportRenderDrivingFrames() &&
    // Without MutationObserver nothing can PUSH a DOM change: neither the
    // composition-timing watcher nor the gesture watch attaches, and both fall
    // back to answering from the document only when asked. Looking every frame
    // is then the only correct behaviour, so such a host keeps the loop it had.
    //
    // Unreachable today, and the reason is worth recording rather than
    // trusting: `createColorGradingRuntime` constructs a MutationObserver
    // unconditionally earlier in this same init (colorGrading.ts, the
    // `document.body` branch), so a host without one never gets as far as a
    // running transport. This stays as the explicit statement of the
    // invariant, one boolean, for the day that guard is added there.
    manualEditGestureWatch.observing &&
    // A drop/cancel owes one reconciling seek; the gesture watch wakes the loop when it clears.
    (!pausedSeekDeferredByManualGesture || hasActiveStudioManualEditGesture()) &&
    // A composition change is owed a manifest post that the rate limit has
    // deferred. Parking here would strand it until the next unrelated change,
    // so the loop stays awake — for at most one cadence interval — until the
    // post goes out.
    !compositionChangePending &&
    // The playhead and the bound timeline are both where the last seek left
    // them, so re-seeking on the next frame would render the same frame again.
    state.currentTime === lastTransportSeekTime &&
    state.capturedTimeline === lastTransportSeekTimeline;

  /**
   * The parked loop has two jobs:
   *
   * 1. Keep the control bridge's paused heartbeat on its documented interval
   *    (`state.bridgeMaxPostIntervalMs`; a second after `STILL_AFTER_MS`, or
   *    with `set-idle-heartbeat` once the whole timeline is bound).
   * 2. Re-read everything nothing can push (`readParkedPollWitness`) on that
   *    same beat: a timer, not a frame loop, is what keeps a paused runtime
   *    cheap.
   */
  /**
   * Everything a parked transport still has to LOOK at, because no observer
   * and no event can tell it.
   *
   * Two inputs qualify, and both are documented at their source:
   *   - the timeline registry, a plain object a composition script writes into
   *     (see `readCompositionTimingRevision`); and
   *   - the adapter duration floor, which adapters infer from live animation
   *     objects — CSS, WAAPI, Lottie — that can lengthen with no DOM mutation
   *     and no media event (see the comment on `resolveAdapterDurationFloorSeconds`
   *     in `getSafeTimelineDurationSeconds`).
   *
   * Calling `readCompositionTimingRevision` here is also what DRAINS the
   * mutation observer, so a record that arrived without its callback running
   * is caught on this path too.
   */
  const readParkedPollWitness = (): string =>
    `${readCompositionTimingRevision()}|${resolveAdapterDurationFloorSeconds() ?? ""}`;

  const armParkTimer = () => {
    transportParkTimerId = wallSetTimeout(
      parkedTransportHeartbeat,
      (slowIdleHeartbeat && state.capturedTimeline && childrenBound) ||
        parkedBeats * state.bridgeMaxPostIntervalMs >= STILL_AFTER_MS
        ? SLOW_IDLE_HEARTBEAT_MS
        : state.bridgeMaxPostIntervalMs,
    );
  };

  const parkedTransportHeartbeat = () => {
    transportParkTimerId = null;
    if (state.tornDown) return;
    // The page can go away with the timer still armed — an embedder discarding
    // the frame, or a test environment torn down around an abandoned runtime.
    // Stop rather than re-arm: there is nothing left to report a state change
    // to, and every read below would throw on a missing global.
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (readParkedPollWitness() !== parkedPollWitness) {
      // Through wakeTransport, not straight to rAF: reading the witness can
      // itself wake us (the registry compare bumps the revision, and that
      // invalidation hook calls wakeTransport).
      wakeTransport();
      return;
    }
    parkedBeats += 1;
    postState(false);
    armParkTimer();
  };

  // Hidden documents run no animation frames but their media plays on, so tick on a timer.
  // Chromium clamps it to ~1 s unless audio is audible: a clip may end up to 1 s late.
  let transportTickTimerId: ReturnType<typeof wallSetTimeout> | null = null;
  const transportTickPending = () => state.transportRafId != null || transportTickTimerId != null;
  const requestTransportTick = () => {
    if (document.visibilityState === "hidden") {
      transportTickTimerId = wallSetTimeout(() => {
        transportTickTimerId = null;
        transportTick();
      }, HIDDEN_TRANSPORT_TICK_MS);
      return;
    }
    state.transportRafId = window.requestAnimationFrame(transportTick);
  };
  const cancelTransportTick = () => {
    if (state.transportRafId != null) {
      window.cancelAnimationFrame(state.transportRafId);
      state.transportRafId = null;
    }
    if (transportTickTimerId != null) {
      wallClearTimeout(transportTickTimerId);
      transportTickTimerId = null;
    }
  };
  // A frame requested just before the tab hid never fires: move a pending tick across.
  const onTransportVisibilityChange = () => {
    if (state.tornDown || !transportTickPending()) return;
    cancelTransportTick();
    requestTransportTick();
  };
  document.addEventListener("visibilitychange", onTransportVisibilityChange);

  const scheduleNextTransportFrame = () => {
    state.transportRafId = null;
    if (state.tornDown) return;
    const woken = transportWakeRequested;
    transportWakeRequested = false;
    if (woken || !canParkTransport()) {
      requestTransportTick();
      return;
    }
    // Read fresh rather than reusing the tick's own `timingRevision`: the tick
    // may have run postTimeline, which stamps authored-timing attributes the
    // observer watches. Parking on the pre-postTimeline revision would make
    // the very first heartbeat see a change and wake for the loop's own writes.
    parkedPollWitness = readParkedPollWitness();
    parkedBeats = 0;
    armParkTimer();
  };

  wakeTransport = () => {
    if (state.tornDown) return;
    // Inside a tick the tail is the only scheduler; setting the flag there is
    // what stops it parking on work it has just been told about.
    transportWakeRequested = true;
    if (inTransportTick || transportTickPending()) return;
    if (transportParkTimerId != null) {
      wallClearTimeout(transportParkTimerId);
      transportParkTimerId = null;
    }
    transportWakeRequested = false;
    requestTransportTick();
  };

  // A held film plays nothing, yet a clip that has played keeps its response open once it has buffered
  // enough, and its unread bytes count against the connection every file shares: the waited clip gets none.
  // Each such clip but a video (a reload drops its picture) reloads at preload metadata, which the browser
  // ends once the clip can play, and the hold waits for it too. WebKit keeps its own hold-back.
  const reloadPlayedClipsForHold = (
    time: number,
    waitingFor: HTMLMediaElement[],
  ): HTMLMediaElement[] =>
    mediaClipsInWindow
      .filter(
        ({ el, start, end }) =>
          !isWebKit() &&
          !waitingFor.includes(el) &&
          isInClipWindow(time, start, end) &&
          isPlayableTrack(el) &&
          el.played.length > 0 &&
          !isVideoElement(el) &&
          !isPlayedWithout(el) &&
          !webAudio.ownsElement(el),
      )
      .map((clip) => {
        const { el } = clip;
        setRuntimePreload(el, "metadata");
        withoutOwnTimingRecords(el, () => releaseMedia(el));
        if (browserReadyState(el) === 0)
          el.addEventListener(
            "loadedmetadata",
            () => {
              const sameHold =
                bufferingFor.includes(el) && Math.abs(state.currentTime - time) < 1e-3;
              if (sameHold) seekMediaElement(el, mediaSourceTimeAt(clip, time));
            },
            { once: true },
          );
        return el;
      });

  const isPlayableTrack = (el: HTMLMediaElement): boolean =>
    el.isConnected &&
    !isSilencedByHidden(el) &&
    !isUnplayable(el) &&
    !(el.ended && !el.loop) &&
    (el.hasAttribute("src") || el.querySelector("source[src]") !== null);

  const followedOrLongestRunningAudio = (
    followed: HTMLMediaElement | null,
  ): { el: HTMLMediaElement; start: number } | null => {
    const audioEls = queryForTransport("audio[data-start]");
    let longest: { el: HTMLMediaElement; start: number; runsUntil: number } | null = null;
    for (const el of followed ? [followed, ...audioEls] : audioEls) {
      if (!isMediaElement(el) || !isPlayableTrack(el)) continue;
      const start = resolveAbsoluteMediaStartSeconds(el);
      const kept = playedMediaWindow(el, start);
      if (!Number.isFinite(start) || !isInClipWindow(state.currentTime, kept.start, kept.end))
        continue;
      if (el === followed) return { el, start };
      const runsUntil = start + (resolveMediaElementDurationSeconds(el) ?? Infinity);
      if (!longest || runsUntil > longest.runsUntil) longest = { el, start, runsUntil };
    }
    return longest;
  };

  const STARVED_AUDIO_HOLD_MS = 3000;
  let starvedAudio: { el: HTMLMediaElement; sinceMs: number } | null = null;

  const audioMayDrivePlayhead = (el: HTMLMediaElement): boolean => {
    if (pageReadyState(el) >= HTMLMediaElement.HAVE_FUTURE_DATA) {
      starvedAudio = null;
      return true;
    }
    if (starvedAudio?.el !== el) starvedAudio = { el, sinceMs: performance.now() };
    return performance.now() - starvedAudio.sinceMs < STARVED_AUDIO_HOLD_MS;
  };

  function refreshTransportClockSource(): void {
    // Audio-master clock: three tiers of timing precision.
    // 1. WebAudio (AudioContext.currentTime) while it plays a decoded buffer: ~21µs, sample-accurate
    // 2. HTMLMediaElement (audio.currentTime): ~33ms, frame-accurate
    // 3. Monotonic (performance.now()): ~1ms, no audio coupling
    const parentClock = state.parentAudioClock;
    if (clock.isPlaying() && parentClock) {
      const elapsed = (performance.timeOrigin + performance.now() - parentClock.at) / 1000;
      clock.attachAudioSource({
        currentTimeSeconds: parentClock.time + elapsed * parentClock.rate,
        webAudio: true,
      });
      return;
    }
    if (clock.isPlaying() && !state.mediaOutputMuted) {
      if (
        !state.nativeMediaSyncDisabled &&
        !state.webAudioMediaDisabled &&
        webAudio.ownsClock() &&
        webAudio.context
      ) {
        const webAudioTime = webAudio.getTime();
        if (webAudioTime >= 0) {
          clock.attachAudioSource({ currentTimeSeconds: webAudioTime, webAudio: true });
        }
      } else {
        const source = followedOrLongestRunningAudio(clock.audioElement());
        if (source && !audioMayDrivePlayhead(source.el)) {
          if (clock.hasAudioSource()) clock.detachAudioSource();
        } else if (source && !source.el.paused) {
          clock.attachAudioSource({
            el: source.el,
            compositionStart: source.start,
            mediaStart: readElementPlaybackStart(source.el),
            rate: readElementRateSpec(source.el),
          });
        } else if (source && pageReadyState(source.el) < HTMLMediaElement.HAVE_FUTURE_DATA) {
          // Audio is buffering — freeze visuals at last known position
          // instead of falling through to monotonic (which runs ahead).
          clock.attachAudioSource({ currentTimeSeconds: state.currentTime });
        } else if (clock.hasAudioSource()) {
          clock.detachAudioSource();
        }
      }
    } else {
      starvedAudio = null;
      if (clock.hasAudioSource()) clock.detachAudioSource();
    }
  }

  const READY_AHEAD_SECONDS = 1;
  // WebKit reports a paused element as HAVE_CURRENT_DATA however much it has buffered, so its ranges count too.
  const hasDataAhead = (el: HTMLMediaElement): boolean =>
    pageReadyState(el) >= HTMLMediaElement.HAVE_FUTURE_DATA || (isWebKit() && canResumeFrom(el));
  // HAVE_FUTURE_DATA can mean one frame, so a held film resumes only on the stricter reading.
  const canResumeFrom = (el: HTMLMediaElement): boolean => {
    if (pageReadyState(el) >= HTMLMediaElement.HAVE_ENOUGH_DATA) return true;
    const least = isWebKit()
      ? HTMLMediaElement.HAVE_CURRENT_DATA
      : HTMLMediaElement.HAVE_FUTURE_DATA;
    return pageReadyState(el) >= least && buffersAhead(el);
  };
  const buffersAhead = (el: HTMLMediaElement, from = el.currentTime): boolean => {
    const until = Math.min(from + READY_AHEAD_SECONDS, el.duration) - 0.01;
    for (let i = 0; i < el.buffered.length; i++) {
      if (el.buffered.start(i) <= from && el.buffered.end(i) >= until) return true;
    }
    return false;
  };
  const bufferedAtPlayhead = (el: HTMLMediaElement): number => {
    const t = el.currentTime;
    let end = -1;
    for (let i = 0; i < el.buffered.length; i++) {
      if (el.buffered.start(i) <= t && el.buffered.end(i) >= t)
        end = Math.max(end, el.buffered.end(i));
    }
    return end;
  };

  const WAKE_A_CLIP_SUSPENDED_WITH_DATA_AHEAD_AFTER_MS = 500;
  const A_SEEK_HANGS_AFTER_MS = 4000;
  type HoldWithoutData = {
    src: string;
    buffered: number;
    sinceMs: number;
    checkedTick: number;
    gaveUp?: boolean;
    askedToLoad?: boolean;
    idleSinceMs?: number;
  };
  const holdsWithoutData = new WeakMap<HTMLMediaElement, HoldWithoutData>();
  const stoppedReceivingData = (el: HTMLMediaElement): boolean => {
    const now = performance.now();
    const buffered = bufferedAtPlayhead(el);
    const hold = holdsWithoutData.get(el);
    const heldLastTick =
      hold !== undefined &&
      hold.src === el.currentSrc &&
      buffered <= hold.buffered &&
      (hold.gaveUp === true || hold.checkedTick >= transportTickCount - 1);
    if (!heldLastTick) {
      holdsWithoutData.set(el, {
        src: el.currentSrc,
        buffered,
        sinceMs: now,
        checkedTick: transportTickCount,
      });
      return false;
    }
    hold.checkedTick = transportTickCount;
    hold.gaveUp ||= now - hold.sinceMs > STOP_HOLDING_FOR_A_CLIP_WITHOUT_NEW_DATA_MS;
    return hold.gaveUp;
  };

  const loadIfLetGo = (el: HTMLMediaElement): void => {
    const hold = holdsWithoutData.get(el);
    if (!hold || hold.askedToLoad || browserReadyState(el) > 0) return;
    if (el.networkState !== HTMLMediaElement.NETWORK_IDLE) {
      hold.idleSinceMs = undefined;
      return;
    }
    // Also idle for a moment: a file that has just arrived whole and is not opened yet.
    hold.idleSinceMs ??= performance.now();
    if (performance.now() - hold.idleSinceMs <= WAKE_A_CLIP_SUSPENDED_WITH_DATA_AHEAD_AFTER_MS)
      return;
    hold.askedToLoad = true;
    runtimeLoad(el);
    setRuntimePreload(el, "auto");
  };

  const staysInPlaceIfSought = ({ seekable, currentTime }: HTMLMediaElement): boolean =>
    seekable.length > 0 && seekable.end(seekable.length - 1) >= currentTime;
  type DataAhead = { src: string; sinceMs: number; checkedTick: number; wokenAtMs?: number };
  const dataAhead = new WeakMap<HTMLMediaElement, DataAhead>();
  const wakeIfSuspended = (el: HTMLMediaElement): void => {
    if (freezesIfSoughtBeforeFirstPicture(el) || !buffersAhead(el) || !staysInPlaceIfSought(el))
      return;
    const now = performance.now();
    let ahead = dataAhead.get(el);
    if (ahead?.src !== el.currentSrc || ahead.checkedTick < transportTickCount - 1) {
      ahead = { src: el.currentSrc, sinceMs: now, checkedTick: transportTickCount };
      dataAhead.set(el, ahead);
    }
    ahead.checkedTick = transportTickCount;
    const patience = el.seeking
      ? A_SEEK_HANGS_AFTER_MS
      : WAKE_A_CLIP_SUSPENDED_WITH_DATA_AHEAD_AFTER_MS;
    // A wake counts for a lull only if the data had been quiet: one made while it came may not have helped.
    const quietSinceMs = holdsWithoutData.get(el)?.sinceMs ?? now;
    const { wokenAtMs } = ahead;
    if (
      wokenAtMs !== undefined &&
      wokenAtMs - quietSinceMs > WAKE_A_CLIP_SUSPENDED_WITH_DATA_AHEAD_AFTER_MS
    )
      return;
    const waitsSinceMs =
      wokenAtMs === undefined ? ahead.sinceMs : Math.max(quietSinceMs, wokenAtMs);
    if (now - waitsSinceMs <= patience) return;
    ahead.wokenAtMs = now;
    seekMediaElement(el, el.currentTime);
  };

  const LONGEST_WAIT_WHILE_DATA_DRIPS_IN_MS = 20_000;
  const LONGEST_TICK_THAT_COUNTS_AS_WAITING_MS = 2000;
  let waitedMs = 0;
  let waitCheckedAtMs: number | null = null;
  const startWaiting = () => {
    waitedMs = 0;
    waitCheckedAtMs = null;
  };
  const waitForEveryClipAgain = () => {
    startWaiting();
    playedOnWithout.clear();
  };
  const IN_STEP_SECONDS = 0.1;
  // Sought to the film's place once so its data comes from there, and again only to play: never without end.
  const waitAgainForClipsThatCanPlay = () => {
    if (state.nativeMediaSyncDisabled) return;
    for (const clip of mediaClipsInWindow) {
      const { el } = clip;
      const gaveUp = playedOnWithout.get(el);
      const now = performance.now();
      const seekHangs = now - (gaveUp?.soughtAtMs ?? now) > A_SEEK_HANGS_AFTER_MS;
      if (!gaveUp || (el.seeking && !seekHangs)) continue;
      const filmIsAt = mediaSourceTimeAt(clip, state.currentTime);
      const canPlay =
        buffersAhead(el, filmIsAt) || pageReadyState(el) >= HTMLMediaElement.HAVE_ENOUGH_DATA;
      if (canPlay) playedOnWithout.delete(el);
      else if (gaveUp.soughtAtMs !== undefined || !canResumeFrom(el)) continue;
      gaveUp.soughtAtMs = now;
      if (Math.abs(el.currentTime - filmIsAt) > IN_STEP_SECONDS) seekMediaElement(el, filmIsAt);
    }
  };
  const waitIsOver = (): boolean => {
    const late = mediaNotReadyAt(state.currentTime, canResumeFrom).filter((el) =>
      bufferingFor.includes(el),
    );
    const now = performance.now();
    waitedMs += Math.min(now - (waitCheckedAtMs ?? now), LONGEST_TICK_THAT_COUNTS_AS_WAITING_MS);
    waitCheckedAtMs = now;
    if (late.length > 0 && waitedMs <= LONGEST_WAIT_WHILE_DATA_DRIPS_IN_MS) return false;
    const gaveUp = (el: HTMLMediaElement) =>
      late.includes(el) || (holdsWithoutData.get(el)?.gaveUp === true && !canResumeFrom(el));
    for (const el of bufferingFor) {
      if (!gaveUp(el)) continue;
      playedOnWithout.set(el, { src: el.currentSrc });
      el.pause();
    }
    return true;
  };

  const mediaNotReadyAt = (t: number, ready = hasDataAhead): HTMLMediaElement[] =>
    state.nativeMediaSyncDisabled
      ? []
      : mediaClipsInWindow
          .filter(
            ({ el, start, end }) =>
              isInClipWindow(t, start, end) &&
              !ready(el) &&
              !stoppedByRefusal(el) &&
              !stoppedReceivingData(el) &&
              !isPlayedWithout(el) &&
              isPlayableTrack(el) &&
              !stillStandsIn(el) &&
              !(el.defaultMuted && playsItsFileUntilCopy(el)) &&
              !pausedFrames.retained(el) &&
              (isVideoElement(el) || !webAudio.ownsElement(el)),
          )
          .map(({ el }) => el);

  const transportTick = () => {
    if (state.tornDown || inTransportTick) return;
    inTransportTick = true;
    try {
      if (previewSeek?.targetTime !== undefined) {
        const revision = readCompositionTimingRevision();
        if (revision !== jumpFollowedRevision) {
          jumpFollowedRevision = revision;
          previewSeek.followClips();
        }
      }
      if (previewSeek?.time !== undefined) {
        postState(false);
        return;
      }
      transportTickCount += 1;

      // The jobs below run when the composition revision moves (rate-limited). What no
      // observer sees is polled: on the frame counter paused, on a timer playing.
      const timingRevision = readCompositionTimingRevision();
      if (timingRevision !== lastSeenTimingRevision) {
        lastSeenTimingRevision = timingRevision;
        compositionChangePending = true;
      }
      const nowMs = Date.now();
      const playing = clock.isPlaying();
      const playingPollDue = playing && nowMs - lastPlayingPollAtMs >= PLAYING_POLL_INTERVAL_MS;
      const stoppedPlaying = lastTickPlaying && !playing;
      lastTickPlaying = playing;
      if (playingPollDue) {
        lastPlayingPollAtMs = nowMs;
        const witness = readParkedPollWitness();
        if (witness !== playingPollWitness) {
          playingPollWitness = witness;
          compositionChangePending = true;
        }
      }
      const changeDrivenService =
        compositionChangePending &&
        nowMs - lastChangeDrivenServiceAtMs >= CHANGE_DRIVEN_SERVICE_MIN_INTERVAL_MS;
      if (changeDrivenService) lastChangeDrivenServiceAtMs = nowMs;
      const pausedCounterDue = (interval: number) =>
        !playing && transportTickCount % interval === 0;

      // Slower operations: timeline binding (~every 60 frames / ~1s at 60fps).
      // `compositionChanged` goes IN to the policy, never around it: the policy
      // owns the hold that keeps an async rebind off the first two seconds of
      // playback, and ORing past it removed that hold.
      if (
        shouldAttemptPeriodicTimelineBind({
          tick: transportTickCount,
          isPlaying: playing,
          hasCapturedTimeline: state.capturedTimeline != null,
          currentTimeSeconds: clock.now(),
          compositionChanged: changeDrivenService,
          playingPollDue,
        })
      ) {
        const prevTimeline = state.capturedTimeline;
        if (bindRootTimelineIfAvailable()) {
          if (state.capturedTimeline && state.capturedTimeline !== prevTimeline) {
            pauseTimelineIfPossible(state.capturedTimeline);
          }
          const dur = getSafeTimelineDurationSeconds(state.capturedTimeline, 0, timingRevision);
          if (dur > 0) clock.setDuration(dur);
          postTimeline();
        }
      }
      if (changeDrivenService || pausedCounterDue(TIMELINE_POST_INTERVAL_FRAMES)) {
        // The manifest is what carries a composition change to its consumers,
        // so posting it is what discharges the pending flag — whichever path
        // got here. Clearing it when the change is merely SEEN would drop it
        // whenever the rate limit deferred the post.
        //
        // And clearing it AFTER the post, not before: postTimeline walks author
        // DOM and can throw. The tail scheduler runs in this tick's `finally`
        // either way, so clearing first would let it see nothing owed and park
        // with the change undelivered — permanently, until some unrelated
        // change happens to wake the loop again.
        postTimeline();
        compositionChangePending = false;
      } else if (stoppedPlaying) {
        postTimelineIfManifestChanged();
      }
      if (changeDrivenService || pausedCounterDue(MEDIA_BIND_INTERVAL_FRAMES)) {
        bindMediaMetadataListeners();
      }

      // Sync clock duration with the resolved timeline each tick (catches async
      // rebinds, live data-duration edits). Never shrink while playing — transient
      // short reads cause reachedEnd() → playhead jumps to end (#1636).
      if (state.capturedTimeline) {
        const dur = getSafeTimelineDurationSeconds(state.capturedTimeline, 0, timingRevision);
        if (dur > 0 && (!clock.isPlaying() || dur >= clock.getDuration())) {
          clock.setDuration(dur);
        }
      }

      refreshTransportClockSource();

      const t = clock.now();
      state.currentTime = t;
      if (!window.__HF_EXPORT_RENDER_SEEK_CONFIG) {
        const nowMs = performance.now();
        const playingOrWaiting = playingOrHeldForData();
        const holder =
          bufferingFor[0] ??
          mediaClipsInWindow.find(
            ({ el }) => el.tagName === "VIDEO" && !el.paused && pageReadyState(el) < 3,
          )?.el;
        const audioEl = mediaClipsInWindow.find(
          ({ el }) => el.tagName === "AUDIO" && !el.paused && !el.muted && el.volume > 0,
        )?.el;
        notePlaybackFrame({
          nowMs,
          filmTime: t,
          fps: state.canonicalFps,
          rate: state.playbackRate,
          playing: playingOrWaiting,
          hidden: document.visibilityState === "hidden",
          waiting: holder !== undefined,
          heldBy: holder ? heldByMedia(holder, nowMs) : null,
          frozen: hasFrozenPicture(mediaClipsInWindow, t),
          clock: clock.followedClock(),
          layoutKey: `${window.innerWidth}x${window.innerHeight}@${window.devicePixelRatio}`,
          audio: audioEl ? { el: audioEl, time: audioEl.currentTime } : null,
          readMotionBlur: readMotionBlurSummary,
        });
        noteTroubleTick({
          nowMs,
          filmTime: t,
          playing: playingOrWaiting,
          clips: mediaClipsInWindow,
          waitingOn: bufferingFor[0],
          heldReason,
          soundElsewhere: (el) => webAudio.ownsElement(el) || claimedByParent(el),
          audioGraph: (el) => webAudio.graphFor(el),
          localSound: (el) => audibleHere(state, claimedByParent(el)),
        });
        noteTimingTick({
          nowMs,
          filmTime: t,
          playing: playingOrWaiting,
          hidden: document.visibilityState === "hidden",
          timelineReady: state.capturedTimeline !== null && state.capturedTimeline !== undefined,
          picturesShown: mediaClipsInWindow.every(
            ({ el }) =>
              el.tagName !== "VIDEO" || browserReadyState(el) >= HTMLMediaElement.HAVE_CURRENT_DATA,
          ),
          sceneStart: playingOrWaiting
            ? sceneStartAt(window.__clipManifest?.scenes ?? [], t)
            : null,
          shape: previewShape,
        });
      }
      // During a paused Studio manual-edit drag, the draft writer owns the
      // gestured element's transform (e.g. gsap.set for x/y). Re-seeking the
      // timeline every frame re-applies the animated value and clobbers the
      // draft, freezing the element while only the selection box tracks the
      // cursor. The playhead does not advance during a paused gesture, so
      // skipping the re-seek is a no-op for every other element; it resumes
      // the frame the gesture marker clears (drop/cancel). Playback is never
      // affected — the seek runs whenever the clock is playing.
      const isPlaying = clock.isPlaying();
      const manualEditOwnsPausedFrame = !isPlaying && hasActiveStudioManualEditGesture();
      // Both captures of a blurred frame must see the same page: the next tick catches up.
      const blurHoldsFrame = isPlaying && captureMotionBlurBusy();
      if (manualEditOwnsPausedFrame) {
        // Force one reconciliation after drop/cancel even though the playhead did not move.
        pausedSeekDeferredByManualGesture = true;
      } else if (
        !blurHoldsFrame &&
        (isPlaying ||
          pausedSeekDeferredByManualGesture ||
          t !== lastTransportSeekTime ||
          state.capturedTimeline !== lastTransportSeekTimeline)
      ) {
        seekTimelineAndAdapters(t, { revision: timingRevision });
        // Playback: draw and move on; nothing waits on this frame's blur. Paused, it unwraps.
        void paintCaptureMotionBlur(t, { playing: isPlaying });
        if (!isPlaying) pausedSeekDeferredByManualGesture = false;
      }
      if (isPlaying) {
        colorGrading.redrawAnimated();
      }

      // The clock stops at its end (GSAP's repeat:-1 is bypassed: we drive
      // tl.totalTime(t) directly); the parent loops by seeking to its range
      // start, or 0, and playing again.
      if (clock.isPlaying() && clock.reachedEnd()) {
        stopAtEnd(timingRevision);
        void paintCaptureMotionBlur(state.currentTime);
        postState(true);
        return;
      }

      if (clock.isPlaying()) {
        scheduleDueWebAudio();
        syncMediaForCurrentState(timingRevision);
      } else if (hasRunningTimedMedia()) {
        // The seek-window index can skip media that started outside the current
        // window, so clear the cursor to stop anything that left it.
        lastSyncedMediaTimeSeconds = null;
        syncMediaForCurrentState(timingRevision);
      }
      // After media sync, so a clip that just fell due was asked to play, and fetch, before it holds.
      waitAgainForClipsThatCanPlay();
      const notReady = mediaNotReadyAt(state.currentTime);
      for (const el of notReady) wakeIfSuspended(el);
      if (clock.isPlaying() && notReady.length > 0) {
        bufferingFor = notReady;
        haltPlayback(true);
        startWaiting();
        bufferingFor = [...notReady, ...reloadPlayedClipsForHold(state.currentTime, notReady)];
      } else if (bufferingFor.length > 0 && waitIsOver()) {
        transport.play();
      }
      // Last: right after load() a clip reads as refused, and the film would go on for one frame.
      for (const el of notReady) loadIfLetGo(el);
      if (clock.isPlaying()) revealBacking.filmRunsOn();
      postState(false);
    } finally {
      inTransportTick = false;
      // Re-arm here, not at the top: the reached-end branch returns early and
      // must still schedule, and the decision to park can only be made once
      // the tick has settled the playhead.
      scheduleNextTransportFrame();
    }
  };

  const hardSyncAllMedia = (timeSeconds: number, tolerance = 0.001) => {
    // Same clips and source time as the media sync that follows, so it has nothing left to seek.
    const clips = withTimingResolver(() => buildRuntimeMediaCache().mediaClips);
    for (const clip of transportMovableClips(clips) ?? []) {
      if (!clip.el.isConnected || !isInClipWindow(timeSeconds, clip.start, clip.end)) continue;
      const target = mediaSourceTimeAt(clip, timeSeconds);
      // A seek flushes the decoder even when it lands where the video already is.
      if (Math.abs(clip.el.currentTime - target) <= tolerance) continue;
      try {
        seekMediaElement(clip.el, target);
      } catch {
        // ignore seek restrictions
      }
    }
  };

  // Player methods route through the TransportClock.
  // Schedule WebAudio playback for every in-window audio clip, bounding each
  // buffer to its clip window (own data-duration AND the remaining host
  // composition window) so trimmed / sub-composition-nested clips stop at the
  // same edge as the HTMLMedia path. Reused by play() and by the rate-change
  // handler (a rate change can't rescale a bounded source in place).
  const scheduleWebAudioForActiveClips = () => {
    if (state.nativeMediaSyncDisabled || state.webAudioMediaDisabled) return;
    const gen = webAudio.startGeneration();
    const clips = webAudioMediaIn(document);
    webAudio.releaseDecodedExcept(clips);
    scheduleWebAudioFor(clips, gen);
  };
  // Clips of the playing generation that start beyond the horizon: the tick schedules each as it comes near.
  const WEB_AUDIO_AHEAD_SECONDS = 10;
  let laterWebAudio: { gen: number; clips: Array<{ el: HTMLMediaElement; start: number }> } = {
    gen: -1,
    clips: [],
  };
  const webAudioHorizon = () =>
    clock.now() + WEB_AUDIO_AHEAD_SECONDS * Math.max(1, state.playbackRate);
  const scheduleDueWebAudio = () => {
    const later = laterWebAudio;
    if (later.gen !== webAudio.currentGeneration() || later.clips.length === 0) return;
    if (state.nativeMediaSyncDisabled || state.webAudioMediaDisabled) return;
    const horizon = webAudioHorizon();
    const due = later.clips.filter((clip) => clip.start <= horizon);
    if (due.length === 0) return;
    later.clips = later.clips.filter((clip) => clip.start > horizon);
    scheduleWebAudioFor(
      due.flatMap(({ el }) => (el.isConnected ? [el] : [])),
      later.gen,
    );
  };
  const joinDeferredSplit = (target: HTMLMediaElement) => {
    const parent = target.parentElement;
    if (
      !parent?.isConnected ||
      !clock.isPlaying() ||
      state.playbackRate !== 1 ||
      state.nativeMediaSyncDisabled ||
      state.webAudioMediaDisabled
    )
      return;
    const siblings = timedMediaIn(parent).filter((el) => el.parentElement === parent);
    const splits = adjacentVideoSplits(siblings, webAudio);
    if (!splits.has(target)) return;
    const clips: HTMLMediaElement[] = [];
    const gen = webAudio.currentGeneration();
    for (const [el, source] of splits) {
      if (!deferredSplits.delete(el)) continue;
      splitVideos.set(el, source);
      if (laterWebAudio.gen === gen && laterWebAudio.clips.some((clip) => clip.el === el)) continue;
      clips.push(el);
    }
    if (clips.length && openWebAudio()) scheduleWebAudioFor(clips, gen);
  };
  // Gain or effects can capture a clip even before normal speed makes a split eligible.
  const videoCaptures = new WeakMap<
    HTMLMediaElement,
    {
      gen: number;
      capture: Promise<boolean>;
    }
  >();
  // Within one play generation, so a clip added mid-play joins the mix without restarting it.
  const scheduleWebAudioFor = (clips: HTMLMediaElement[], gen: number) => {
    if (laterWebAudio.gen !== gen) laterWebAudio = { gen, clips: [] };
    const now = clock.now();
    const horizon = webAudioHorizon();
    for (const rawEl of clips) {
      if (isSilencedByHidden(rawEl) || claimedByParent(rawEl)) continue;
      const compStart = resolveAbsoluteMediaStartSeconds(rawEl);
      if (!Number.isFinite(compStart)) continue;
      const mediaStart = readElementPlaybackStart(rawEl);
      const volumeAttr = Number.parseFloat(rawEl.dataset.volume ?? "");
      const vol = Number.isFinite(volumeAttr) ? volumeAttr : 1;
      const durationAttr = parseStrictFiniteTimingNumber(rawEl.dataset.duration);
      let clipDuration =
        durationAttr != null && durationAttr > 0 ? durationAttr : Number.POSITIVE_INFINITY;
      const { inheritedStart, inheritedDuration } = resolveMediaCompositionContext(rawEl);
      if (inheritedStart != null && inheritedDuration != null && inheritedDuration > 0) {
        clipDuration = Math.min(
          clipDuration,
          Math.max(0, inheritedStart + inheritedDuration - compStart),
        );
      }
      const slots = resolveMediaHostSlots(rawEl);
      const kept = cutToHostSlots({ start: compStart, end: compStart + clipDuration }, slots);
      if (slots.length > 0) {
        if (kept.end <= kept.start) continue;
        clipDuration = kept.end - compStart;
      }
      if (kept.end <= now) continue;
      if (kept.start > horizon) {
        laterWebAudio.clips.push({ el: rawEl, start: kept.start });
        continue;
      }
      // Decided BEFORE the transport is asked, because the two verdicts want
      // two different fallback chains — and only one of them is the chain
      // that existed before (#3458).
      const route = classifyWebAudioMediaRoute(rawEl);
      reportWebAudioMediaRoute(rawEl, route);
      // The cross-origin verdict's BEST outcome is decode, since a CDN that
      // sends `Access-Control-Allow-Origin` (the author just never wrote the
      // `crossorigin` attribute) decodes fine and keeps the whole FX graph.
      const splitSource = splitVideos.get(rawEl);
      const existing = videoCaptures.get(rawEl);
      const capture =
        existing?.gen === gen
          ? existing.capture
          : route.kind === "web-audio"
            ? webAudio.scheduleMediaElementPlayback(
                rawEl,
                compStart,
                mediaStart,
                clock.now(),
                vol,
                gen,
                state.playbackRate,
                clipDuration,
              )
            : Promise.resolve(null);
      if (isVideoElement(rawEl) && !splitSource)
        videoCaptures.set(rawEl, { gen, capture: capture.then(Boolean) });
      else videoCaptures.delete(rawEl);
      void capture.then((scheduled) => {
        const replacedByNewerPass = gen !== webAudio.currentGeneration();
        if (scheduled && state.playbackRate === 1 && decodesFirst(rawEl, webAudio, splitSource)) {
          void webAudio.decodeAudioElement(splitSource ?? rawEl).then(async (buffer) => {
            if (
              !buffer ||
              !clock.isPlaying() ||
              state.playbackRate !== 1 ||
              gen !== webAudio.currentGeneration()
            )
              return;
            const played = await webAudio.schedulePlayback(
              rawEl,
              buffer,
              compStart,
              mediaStart,
              () => clock.now(),
              vol,
              gen,
              state.playbackRate,
              clipDuration,
              kept.start,
            );
            if (played) webAudio.releaseRouted(rawEl);
          });
          return;
        }
        // A video's picture must keep playing from the element, so it has no decode fallback.
        if (scheduled || !isAudioElement(rawEl) || !clock.isPlaying() || replacedByNewerPass)
          return;
        // Decoded buffers cannot follow a rate curve without shifting pitch; the media element can.
        if (typeof readElementRateSpec(rawEl) !== "number") return;
        const effectiveRate = state.playbackRate * readElementPlaybackRate(rawEl);
        // Deliberately the FX/automation pair and NOT
        // `nativeUnexpressibleProcessing()`, which this route's diagnostic uses.
        // The two answer different questions: the diagnostic lists everything
        // native output cannot carry (group bus and above-unity gain included),
        // while this decides whether losing the graph is worse than silence.
        // Widening it here would newly mute tracks that play today — a grouped
        // clip at a non-unit rate among them — which is a behaviour change
        // #3458 does not call for.
        const hasProcessing =
          rawEl.hasAttribute("data-fx-chain") || rawEl.hasAttribute("data-automation");
        // A decoded AudioBufferSourceNode changes pitch whenever its playback
        // rate is non-unit. Bare tracks may safely stay on native output; a
        // processed track must fail closed rather than silently lose its graph.
        if (Math.abs(effectiveRate - 1) > 1e-9) {
          // ...but only when the transport TRIED and failed. On the
          // cross-origin route capture was withheld on purpose, and native
          // output is the fix — muting here would hand back the exact
          // silence #3458 is about, now with the runtime's own blessing. The
          // dropped processing is reported instead (`reportWebAudioMediaRoute`).
          if (route.kind === "web-audio" && hasProcessing) rawEl.muted = true;
          return;
        }
        void webAudio.decodeAudioElement(rawEl).then((buffer) => {
          if (!buffer || !clock.isPlaying()) return;
          void webAudio.schedulePlayback(
            rawEl,
            buffer,
            compStart,
            mediaStart,
            () => clock.now(),
            vol,
            gen,
            state.playbackRate,
            clipDuration,
            kept.start,
          );
        });
      });
    }
  };

  // Apply a new playback rate to the WebAudio transport. Unbounded sources are
  // rescaled in place; but a bounded source's window was baked into start()'s
  // duration at its prior rate and can't be rescaled, so when one is active we
  // stopAll()+reschedule at the new rate to keep trimmed clips ending on time.
  const resumingVideoSplits = () =>
    state.playbackRate === 1 && webAudioMediaIn(document).some((el) => splitVideos.has(el));
  function applyWebAudioRate() {
    const changed = webAudio.setRate(state.playbackRate);
    if (
      changed &&
      !state.nativeMediaSyncDisabled &&
      !state.webAudioMediaDisabled &&
      clock.isPlaying() &&
      (webAudio.hasBoundedActiveSources() ||
        webAudio.hasHandedOverSources() ||
        resumingVideoSplits()) &&
      openWebAudio()
    ) {
      webAudio.stopAll();
      scheduleWebAudioForActiveClips();
    }
  }

  // Sync clock duration from any captured timeline
  if (state.capturedTimeline) {
    const dur = getSafeTimelineDurationSeconds(state.capturedTimeline, 0);
    if (dur > 0) clock.setDuration(dur);
    pauseTimelineIfPossible(state.capturedTimeline);
  }

  installPositionEditsSeekReapply(window as Window & typeof globalThis);

  // Start the tick loop
  requestTransportTick();
  postTimeline();
  postState(true);

  // Wire the control bridge LAST — after every transport helper its handlers
  // dispatch to (seekTimelineAndAdapters, applyWebAudioRate, ...) is declared.
  // The runtime's external control surface only goes live once all of its
  // dependencies exist, so a load-time seek / set-playback-rate can never reach
  // a not-yet-initialized helper (the 'before initialization' TDZ this fixes).
  const scrubAudio = createScrubAudio({ lease: leasePausedMedia, release: releasePausedMedia });
  registerRuntimeCleanup(scrubAudio.stop);
  setProxyPlayingReader(playingOrHeldForData);
  registerRuntimeCleanup(() => setProxyPlayingReader(() => false));
  state.controlBridgeHandler = installRuntimeControlBridge({
    onPlay: (playSeq) => {
      if (playSeq !== undefined) lastHandledPlaySeq = playSeq;
      player.play();
      if (lastPostedPlaySeq !== lastHandledPlaySeq) postState(true);
      emitAnalyticsEvent("composition_played", { time: player.getTime() });
    },
    onPause: () => {
      player.pause();
      emitAnalyticsEvent("composition_paused", { time: player.getTime() });
    },
    onStopMedia: () => {
      nativePlayGeneration++;
      nativePlayTime = undefined;
      wallClearTimeout(nativeWarmTimer);
      if (previewSeek?.targetTime !== undefined) pausedPictures.clear();
      else pausedPictures.stopPending();
      previewSeek?.cancel();
      revealBacking.clear();
      bufferingFor = [];
      webAudio.stopAll();
      const mediaEls = document.querySelectorAll("video, audio");
      for (const el of mediaEls) {
        if (isMediaElement(el) && !el.paused) el.pause();
      }
    },
    onSeek: (timeSeconds, seekMode, keepPlaying) => {
      // The parent's clock was anchored before the seek; it re-posts one once its buffers start again.
      state.parentAudioClock = null;
      const landing = quantizeTimeToFrame(timeSeconds, state.canonicalFps);
      player.seek(timeSeconds, {
        seekMode,
        keepPlaying: keepPlaying && Math.max(timeSeconds, landing) < clock.getStopTime(),
      });
      emitAnalyticsEvent("composition_seeked", { time: timeSeconds });
    },
    onSetMuted: (muted) => {
      state.bridgeMuted = muted;
      const effective = muted || state.mediaOutputMuted;
      webAudio.setMuted(effective);
      const mediaEls = document.querySelectorAll("video, audio");
      for (const el of mediaEls) {
        if (!isMediaElement(el)) continue;
        el.muted = effective || el.defaultMuted || isMutedForVolume(el);
      }
      wakeTransport();
    },
    onSetVolume: (volume) => {
      state.bridgeVolume = volume;
      webAudio.setVolume(volume);
      const mediaEls = document.querySelectorAll("video, audio");
      for (const el of mediaEls) {
        if (!isMediaElement(el)) continue;
        const parsed = parseFloat(el.dataset.volume ?? "");
        const clipVolume = Number.isFinite(parsed) ? parsed : 1;
        // `data-volume` carries authored gain, which goes above unity now that
        // the ceiling is 12 dB — and `el.volume` is spec-pinned to [0,1], so
        // assigning the product raw THROWS IndexSizeError and takes the rest of
        // the loop with it. The element carries the legal part; the boost above
        // unity belongs to Web Audio, which already has it from `setVolume`.
        //
        // Through `clampNativeMediaVolume` rather than an inline clamp: that
        // helper exists in `audioGain.ts` for exactly this bound and is what
        // `withUnclampedVolume` uses, so the two cannot drift.
        setRuntimeVolume(el, clampNativeMediaVolume(clipVolume * volume));
      }
    },
    onSetMediaOutputMuted: (muted) => {
      state.mediaOutputMuted = muted;
      const effective = muted || state.bridgeMuted;
      webAudio.setMuted(effective);
      const mediaEls = document.querySelectorAll("video, audio");
      for (const el of mediaEls) {
        if (!isMediaElement(el)) continue;
        el.muted = effective || el.defaultMuted || isMutedForVolume(el);
      }
    },
    onSetNativeMediaSyncDisabled: (disabled) => {
      if (disabled) {
        nativePlayGeneration++;
        nativePlayTime = undefined;
        wallClearTimeout(nativeWarmTimer);
        previewSeek?.cancel();
        revealBacking.clear();
        pausedPictures.clear();
        pausedFrames.clear();
        bufferingFor = [];
      }
      if (state.nativeMediaSyncDisabled === disabled) return;
      state.nativeMediaSyncDisabled = disabled;
      state.mediaForceSyncNextTick = true;
      if (disabled) {
        webAudio.stopAll();
        clock.detachAudioSource();
      } else {
        syncMediaForCurrentState();
      }
    },
    onSetParentAudio: (clips) => {
      state.parentAudioClips = new Set(clips);
      for (const el of parentMuted) {
        if (claimedByParent(el)) continue;
        parentMuted.delete(el);
        el.muted = isMutedForVolume(el);
      }
      if (!state.parentCopiesPosted) {
        state.parentCopiesPosted = true;
        postParentCopiesWhileTheyChange("parent-copies");
      }
      if (clock.isPlaying()) {
        webAudio.stopAll();
        scheduleWebAudioForActiveClips();
      }
      state.mediaForceSyncNextTick = true;
      syncMediaForCurrentState();
    },
    onAudioClock: (sample) => {
      state.parentAudioClock = sample;
      if (!sample && clock.hasAudioSource()) clock.detachAudioSource();
    },
    onSetWebAudioMediaDisabled: (disabled) => {
      if (state.webAudioMediaDisabled === disabled) return;
      state.webAudioMediaDisabled = disabled;
      state.mediaForceSyncNextTick = true;
      if (disabled) {
        webAudio.stopAll();
        clock.detachAudioSource();
        syncMediaForCurrentState();
      } else {
        syncMediaForCurrentState();
      }
    },
    onSetPlaybackRate: (rate) => transport.setPlaybackRate(rate),
    onSetDisplayScale: (scale) => {
      setProxyDisplayScale(scale);
      setPreviewRasterScale(scale);
      noteDisplayScale(scale);
    },
    onScrubAudio: scrubAudio.scrub,
    onAnnounceTimeline: () => {
      if (lastTimeline) postRuntimeMessage(timelineMessage(lastTimeline));
    },
    onRequestPreviewFacts: () => {
      const shape = previewShape();
      postRuntimeMessage({
        source: "hf-preview",
        type: "preview-facts",
        facts: {
          sceneCount: shape.scenes,
          mountedElementCount: shape.elements,
          durationSeconds: shape.durationSeconds,
          videos: describeVideoSources(),
          lighterAt: lighterLevels(),
          copiesReady: copiesReady(),
          frameShape: readPreviewFrameShape(),
        },
      });
    },
    onSetPreviewQuality: (level) => {
      setPreviewQuality(level);
      setMotionBlurPreviewQuality(level);
    },
    onSetCopiesAhead: (on) => setCopiesAhead(on, () => clock.isPlaying()),
    onRetryPreviewCopies: retryPreviewCopies,
    onSetIdleHeartbeat: (slow) => {
      slowIdleHeartbeat = slow;
      wakeTransport();
    },
    onSetRootDuration: growRootDurationLive,
    onSetPlayRange: (startSeconds, endSeconds) => {
      clock.setPlayRange(startSeconds, endSeconds, state.canonicalFps);
      const start = clock.getPlayStart();
      if (clock.isPlaying() && (clock.now() < start || clock.reachedEnd())) {
        transport.seek(start, { keepPlaying: true });
        return;
      }
      postState(true);
    },
    onSetColorGrading: (target, grading) => {
      colorGrading.setGrading(target, grading);
    },
    onSetColorGradingCompare: (target, compare) => {
      colorGrading.setCompare(target, compare);
    },
    onTick: () => {
      if (state.tornDown || !clock.isPlaying()) return;
      refreshTransportClockSource();
      const t = clock.now();
      state.currentTime = t;
      if (t !== lastTransportSeekTime || state.capturedTimeline !== lastTransportSeekTimeline) {
        seekTimelineAndAdapters(t);
      }
      if (clock.reachedEnd()) {
        stopAtEnd();
        postState(true);
      }
    },
    onEnablePickMode: () => picker.enablePickMode(),
    onDisablePickMode: () => picker.disablePickMode(),
    onSetRuntimeData: setRuntimeData,
    onClearRuntimeData: clearRuntimeData,
    getCanonicalFps: () => state.canonicalFps,
  });
  runtimeCleanupCallbacks.push(installEditingAgent().dispose);

  const teardown = () => {
    if (state.tornDown) return;
    state.tornDown = true;
    measuredRootObserver?.disconnect();
    measuredRootObserver = null;
    previewSeek?.cancel();
    cancelTransportTick();
    document.removeEventListener("visibilitychange", onTransportVisibilityChange);
    if (transportParkTimerId != null) {
      wallClearTimeout(transportParkTimerId);
      transportParkTimerId = null;
    }
    state.transportClock = null;
    webAudio.destroy();
    if (metadataRebindDebounceTimerId != null) {
      wallClearTimeout(metadataRebindDebounceTimerId);
      metadataRebindDebounceTimerId = null;
    }
    if (rootStageDiagnosticRafId != null) {
      window.cancelAnimationFrame(rootStageDiagnosticRafId);
      rootStageDiagnosticRafId = null;
    }
    unbindMediaMetadataListeners();
    if (state.controlBridgeHandler) {
      window.removeEventListener("message", state.controlBridgeHandler);
      state.controlBridgeHandler = null;
    }
    if (runtimeErrorListener) {
      window.removeEventListener("error", runtimeErrorListener);
      runtimeErrorListener = null;
    }
    if (runtimeUnhandledRejectionListener) {
      window.removeEventListener("unhandledrejection", runtimeUnhandledRejectionListener);
      runtimeUnhandledRejectionListener = null;
    }
    if (state.beforeUnloadHandler) {
      window.removeEventListener("beforeunload", state.beforeUnloadHandler);
      state.beforeUnloadHandler = null;
    }
    picker.disablePickMode();
    try {
      teardownCaptureMotionBlur();
    } catch (err) {
      swallow("runtime.init.site17", err);
    }
    for (const adapter of state.deterministicAdapters) {
      if (!adapter || typeof adapter.revert !== "function") continue;
      try {
        adapter.revert();
      } catch (err) {
        // keep runtime resilient against adapter cleanup failures
        swallow("runtime.init.site12", err);
      }
    }
    state.deterministicAdapters = [];
    // A stale, never-resolved buildReady promise or seek wait from the torn-down composition would
    // otherwise permanently block render-ready, or the timeline post, for whatever loads next into
    // this window, since window.__hf and the seek barrier outlive the runtime.
    if (window.__hf?.buildReady) window.__hf.buildReady = {};
    dropPendingSeeks();
    // Likewise its rejected build must not fail the next composition's readiness waits.
    if (
      buildReadyRejectionMessage !== null &&
      window.__hfStartupError === buildReadyRejectionMessage
    ) {
      delete window.__hfStartupError;
    }
    delete window.__hfBuildReadyRejection;
    buildReadyRejectionMessage = null;
    unsettledBuildReadyKeys.clear();
    for (const cleanup of runtimeCleanupCallbacks.splice(0)) {
      try {
        cleanup();
      } catch (err) {
        // ignore cleanup failures
        swallow("runtime.init.site13", err);
      }
    }
    for (const styleEl of state.injectedCompStyles) {
      try {
        styleEl.remove();
      } catch (err) {
        // ignore cleanup failures
        swallow("runtime.init.site14", err);
      }
    }
    state.injectedCompStyles = [];
    for (const linkEl of state.injectedCompLinks) {
      try {
        linkEl.remove();
      } catch (err) {
        // ignore cleanup failures
        swallow("runtime.init.site15", err);
      }
    }
    state.injectedCompLinks = [];
    for (const scriptEl of state.injectedCompScripts) {
      try {
        scriptEl.remove();
      } catch (err) {
        // ignore cleanup failures
        swallow("runtime.init.site16", err);
      }
    }
    state.injectedCompScripts = [];
    state.capturedTimeline = null;
    reconcileTimelineAfterRuntimeData = () => undefined;
    if (window.__hfRuntimeTeardown === teardown) {
      window.__hfRuntimeTeardown = null;
    }
  };
  window.__hfRuntimeTeardown = teardown;
  state.beforeUnloadHandler = teardown;
  window.addEventListener("beforeunload", state.beforeUnloadHandler);
}
