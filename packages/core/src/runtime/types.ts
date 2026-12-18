import type { HfColorGradingTarget } from "../colorGrading";
import type { PreviewTarget } from "../studioPreviewMark";
import type { RuntimeAnalyticsEvent } from "./analytics";
import type { TextLayerRead } from "./editingElement";
import type { AudioFades } from "../audioFade";
import type { ParentCopy } from "../audibleVideo";
import type { RateSpec } from "../speedRamp";
import type { VolumeKeyframe } from "./mediaVolumeEnvelope";

export type RuntimeJson =
  | string
  | number
  | boolean
  | null
  | RuntimeJson[]
  | { [key: string]: RuntimeJson };

import type { HyperframeControlAction } from "../inline-scripts/runtimeContract.js";
import type { HyperframePickerElementInfo } from "../inline-scripts/pickerApi.js";
import type { RuntimeProtocolV1 } from "./protocol.js";

type RuntimeBridgeControlActionBase =
  | HyperframeControlAction
  | "tick"
  | "set-volume"
  | "set-media-output-muted"
  | "set-native-media-sync-disabled"
  | "set-web-audio-media-disabled"
  | "set-idle-heartbeat"
  | "set-display-scale"
  | "set-preview-quality"
  | "set-copies-ahead"
  | "retry-preview-copies"
  | "request-preview-facts"
  | "set-root-duration"
  | "set-play-range"
  | "stop-media"
  | "flash-elements"
  | "scrub-audio"
  | "set-parent-audio"
  | "audio-clock";

type RuntimeBridgeControlMessageBase = {
  source: "hf-parent";
  type: "control";
  action: RuntimeBridgeControlAction;
  frame?: number;
  timeSeconds?: number;
  muted?: boolean;
  volume?: number;
  durationSeconds?: number;
  startSeconds?: number | null;
  endSeconds?: number | null;
  disabled?: boolean;
  slow?: boolean;
  scale?: number;
  level?: number;
  on?: boolean;
  playbackRate?: number;
  target?: HfColorGradingTarget | PreviewTarget | string | null;
  time?: number | null;
  grading?: RuntimeJson;
  compare?: RuntimeJson;
  seekMode?: "drag" | "commit";
  clips?: string[];
  rate?: number;
  at?: number;
  playSeq?: number;
};

export type RuntimeStateMessage = {
  source: "hf-preview";
  type: "state";
  frame: number;
  currentTime: number;
  ended: boolean;
  isPlaying: boolean;
  buffering: boolean;
  muted: boolean;
  playbackRate: number;
  playSeq?: number;
};

export type RuntimeTimelineClipIdentity = {
  id: string | null;
  domId?: string | null;
  hfId?: string | null;
  label: string;
  start: number;
  duration: number;
  track: number;
  kind: "video" | "audio" | "image" | "element" | "composition";
  tagName: string | null;
  compositionId: string | null;
  parentCompositionId: string | null;
  compositionSrc: string | null;
  assetUrl: string | null;
};

export type RuntimeTimelineClip = RuntimeTimelineClipIdentity & {
  zIndex: number;
  stackingContextId: string | null;
  compositionAncestors: string[];
  nodePath: string | null;
  playbackStart: number;
  playbackRate: number;
  timelineRole: string | null;
  timelineLabel: string | null;
  timelineGroup: string | null;
  timelinePriority: number | null;
  text: TextLayerRead | null;
  transitionLabel: string | null;
  timelineDuration: number | null;
};

export type RuntimeTimelineScene = {
  id: string;
  label: string;
  start: number;
  duration: number;
  thumbnailUrl: string | null;
  avatarName: string | null;
};

export type RuntimeTimelineMessage = RuntimeProtocolV1 & {
  source: "hf-preview";
  type: "timeline";
  compositionContractVersion: 1;
  durationSeconds: number;
  durationInFrames: number;
  clips: RuntimeTimelineClip[];
  scenes: RuntimeTimelineScene[];
  compositionWidth: number;
  compositionHeight: number;
  /** Present when this runtime will post `assets-ready`; the value is whether
   * the composition's assets have settled yet. Absent on older runtimes, whose
   * parents must not wait for a message that never comes. */
  assetsReady?: boolean;
  sceneSwap?: boolean;
};

export type RuntimeDiagnosticMessage = {
  source: "hf-preview";
  type: "diagnostic";
  code: string;
  details: Record<string, RuntimeJson>;
};

export type RuntimePickerElementInfo = HyperframePickerElementInfo;

export type RuntimePickerHoveredMessage = {
  source: "hf-preview";
  type: "element-hovered";
  elementInfo: RuntimePickerElementInfo;
};

export type RuntimePickerCandidatesMessage = {
  source: "hf-preview";
  type: "element-pick-candidates";
  candidates: RuntimePickerElementInfo[];
  selectedIndex: number;
  point: { x: number; y: number };
};

export type RuntimePickerPickedMessage = {
  source: "hf-preview";
  type: "element-picked";
  elementInfo: RuntimePickerElementInfo;
};

export type RuntimePickerPickedManyMessage = {
  source: "hf-preview";
  type: "element-picked-many";
  elementInfos: RuntimePickerElementInfo[];
};

export type RuntimePickerCancelledMessage = {
  source: "hf-preview";
  type: "pick-mode-cancelled";
};

/** The document's own length and size, posted before the runtime boots (`compositionLength.readStaticComposition`). */
export type RuntimeStaticCompositionMessage = {
  source: "hf-preview";
  type: "static-composition";
  durationSeconds: number;
  width: number | null;
  height: number | null;
};

export type RuntimeStageSizeMessage =
  | { source: "hf-preview"; type: "stage-size"; width: number; height: number }
  | { source: "hf-preview"; type: "stage-size"; measuredSize: { width: number; height: number } };

/**
 * Fired once per session when the runtime's attempt to play a timed media
 * element is rejected with `NotAllowedError`. The parent (web component / host
 * app) uses this as the signal to promote to parent-frame audio proxies —
 * iframes lose autoplay privileges when the user gesture originated in the
 * parent frame, so the host has to take over audible playback there.
 */
export type RuntimeMediaAutoplayBlockedMessage = {
  source: "hf-preview";
  type: "media-autoplay-blocked";
  media: ParentCopy[];
};

/** The same list, asked for by a parent that plays the film's audio from decoded buffers (`set-parent-audio`). */
export type RuntimeParentCopiesMessage = {
  source: "hf-preview";
  type: "parent-copies";
  media: ParentCopy[];
};

/**
 * Posted by the runtime when `installRuntimeControlBridge` finishes registering
 * its message listener — signals that subsequent control messages
 * (`set-muted`, `set-volume`, `set-playback-rate`, etc.) will now be received
 * and processed. The parent (web component / host app) listens for this and
 * replays current playback state to repair any race where bridge messages
 * were posted before the listener was installed. Emitted again on every iframe
 * reload because the new runtime instance starts with no state.
 */
export type RuntimeReadyMessage = {
  source: "hf-preview";
  type: "ready";
};

/** How far start-up got, for a parent that cannot read the page's window flags. */
export type RuntimePageStepMessage = {
  source: "hf-preview";
  type: "page-step";
  step: "scripts-waiting" | "no-player" | "startup-error";
};

/** Posted once per runtime instance, after the first timeline message, when
 * the composition's media, images and fonts have settled (or timed out). It
 * lets a parent that cannot read the iframe (opaque origin) gate playback. */
export type RuntimeAssetsReadyMessage = {
  source: "hf-preview";
  type: "assets-ready";
  timedOut: boolean;
};

export type RuntimeDataErrorMessage = {
  source: "hf-preview";
  type: "runtime-data-error";
  channel: string;
  requestId: number;
  message: string;
};

export type RuntimeDataAppliedMessage = {
  source: "hf-preview";
  type: "runtime-data-applied";
  channel: string;
  requestId: number;
};

/**
 * Analytics events emitted by the runtime.
 *
 * The host app receives these via postMessage and forwards to its analytics
 * provider (PostHog, Mixpanel, Amplitude, custom logging, etc.).
 * No analytics SDK runs inside this iframe.
 */
export type RuntimeAnalyticsMessage = {
  source: "hf-preview";
  type: "analytics";
  event: RuntimeAnalyticsEvent;
  properties: Record<string, string | number | boolean | null>;
};

/**
 * Numeric performance metrics emitted by the runtime — scrub latency, sustained
 * fps, dropped frames, decoder count, composition load time, media sync drift.
 * The host aggregates per-session values (p50/p95) and forwards to its
 * observability pipeline. Distinct from `analytics` events because perf data
 * is continuous and numeric, not discrete.
 */
export type RuntimePerformanceMessage = {
  source: "hf-preview";
  type: "perf";
  name: string;
  value: number;
  tags: Record<string, string | number | boolean | null>;
};

/** One audio group's live meter reading, polled from the transport each tick
 *  while playing. A group id absent from `levels` is idle/unknown (no active
 *  member) — the studio side treats that as "no reading", not zero. */
export type RuntimeGroupLevelsMessage = {
  source: "hf-preview";
  type: "group-levels";
  levels: Array<{ groupId: string; level: number; clipped: boolean }>;
};

export type RuntimePreviewCopiesMessage = {
  source: "hf-preview";
  type: "preview-copies";
  /** The lighter copies wanted at the current quality; null when none are. */
  copies: {
    total: number;
    ready: number;
    failed: number;
    progress: number;
    /** A failed copy's reason in one word (`disk_full`), or "failed" when none was given. */
    error: string | null;
  } | null;
};

export type FetchNotSeenToStart = null;

export type PlaybackHeldBy = {
  kind: "audio" | "video";
  readyState: number;
  networkState: number;
  fetchMs: number | FetchNotSeenToStart;
};

export type PlaybackMotionBlurReport = {
  attr: string | null;
  shutter: string | null;
  state: "on" | "off";
  tier: "filter" | "capture" | null;
  movers: number | null;
};

export type PreviewFrameShape = {
  canvas: number;
  svg: number;
  filter: number;
  tweens: number | null;
};

/** How playback went over the last few seconds of play. */
export type PlaybackHealthReport = {
  droppedShare: number;
  seconds: number;
  choppy: boolean;
  fps: number;
  worstFrameMs: number;
  skippedShare: number;
  waitingShare: number;
  frozenShare: number;
  gapP50Ms: number;
  gapP95Ms: number;
  clockSource: "audio" | "webaudio" | "monotonic";
  heldBy: PlaybackHeldBy | null;
  mediaStepP90Ms?: number | null;
  over16?: number;
  over33?: number;
  motionBlur?: PlaybackMotionBlurReport | null;
  mode: "play";
};

export type RuntimePreviewHealthMessage = {
  source: "hf-preview";
  type: "preview-health";
  /** Null while paused, seeking or warming up. */
  health: PlaybackHealthReport | null;
};

export type PreviewSizeBuckets = {
  under_100mb: number;
  to_1gb: number;
  to_4gb: number;
  over_4gb: number;
  unknown: number;
};

export type PreviewStuckCause = "copy" | "buffering" | "seeking" | "no_src" | "other";

export type PreviewUnheardCause = "suspended" | "interrupted" | "closed" | "stalled" | "unrouted";

/** What went wrong in the preview while it played, counted since the page loaded. Numbers only. */
export type PreviewTrouble = {
  blankMs: number;
  blankClips: number;
  /** A clip whose file has sound, in its window while playing, with no file or paused. */
  silentMs: number;
  silentClips: number;
  stuckEpisodes: number;
  stuckMs: number;
  stuckOn: Record<PreviewStuckCause, number>;
  driftEpisodes: number;
  driftMaxMs: number;
  mediaErrors: { aborted: number; network: number; decode: number; unsupported: number };
  copiesFailed: PreviewSizeBuckets;
  /** A lighter copy given up: no longer wanted when it ended, or its clip's file changed while it was made. */
  copiesAbandoned: PreviewSizeBuckets;
  /** A lighter copy that was ready only after the playhead passed its clip. */
  copiesLate: PreviewSizeBuckets;
  unheardOn?: Record<PreviewUnheardCause, number>;
  audioRate?: number;
};

export type RuntimePreviewTroubleMessage = {
  source: "hf-preview";
  type: "preview-trouble";
  trouble: PreviewTrouble;
};

/** The project's size, beside its timing so a slow preview can be read against its shape. */
export type PreviewShape = {
  durationSeconds: number;
  scenes: number;
  elements: number;
  media: number;
  scripts: number;
  /** Bytes on disk of its media files the host's facts know the size of. */
  mediaBytes: number;
};

/** How long the preview took to load and how it played, since its page started. Numbers only. */
export type PreviewTiming = {
  load: {
    fetch: { requests: number; bytes: number; queuedMs: number };
    pageParseMs: number | null;
    setupStartMs: number | null;
    timelineMs: number | null;
    firstFrameMs: number | null;
    firstPlayingMs: number | null;
  };
  /** Holds: the playhead standing still 0.5 s or more while playing, whatever it waited on. */
  playback: {
    playedS: number;
    wallS: number;
    frames: number;
    longFrames: number;
    holds: number;
    heldS: number;
    worstScene?: { startS: number; holds: number; heldS: number; longFrames: number } | null;
  };
  shape: PreviewShape | null;
  machine: { cores: number | null; memoryGb: number | null };
  trouble: PreviewTrouble;
};

export type RuntimePreviewTimingMessage = {
  source: "hf-preview";
  type: "preview-timing";
  timing: PreviewTiming;
};

export type RuntimePreviewFactsMessage = {
  source: "hf-preview";
  type: "preview-facts";
  facts: {
    sceneCount: number;
    mountedElementCount: number;
    durationSeconds: number;
    videos: Array<{
      codec: string;
      width: number;
      height: number;
      bitDepth: number;
      count: number;
    }>;
    /** The lower levels at which at least one video gets a lighter copy. */
    lighterAt: number[];
    copiesReady: boolean;
    frameShape?: PreviewFrameShape;
  };
};

export type RuntimeOutboundMessage =
  | RuntimeStateMessage
  | RuntimePreviewCopiesMessage
  | RuntimePreviewHealthMessage
  | RuntimePreviewFactsMessage
  | RuntimePreviewTroubleMessage
  | RuntimePreviewTimingMessage
  | RuntimeTimelineMessage
  | RuntimeDiagnosticMessage
  | RuntimePickerHoveredMessage
  | RuntimePickerCandidatesMessage
  | RuntimePickerPickedMessage
  | RuntimePickerPickedManyMessage
  | RuntimePickerCancelledMessage
  | RuntimeStageSizeMessage
  | RuntimeStaticCompositionMessage
  | RuntimeMediaAutoplayBlockedMessage
  | RuntimeParentCopiesMessage
  | RuntimeReadyMessage
  | RuntimePageStepMessage
  | RuntimeAssetsReadyMessage
  | RuntimeDataErrorMessage
  | RuntimeDataAppliedMessage
  | RuntimeAnalyticsMessage
  | RuntimePerformanceMessage
  | RuntimeGroupLevelsMessage;

export type HeldSeek = Promise<void> | void;

export type RuntimePlayer = {
  _timeline: RuntimeTimelineLike | null;
  play: () => void;
  pause: () => void;
  seek: (
    timeSeconds: number,
    options?: { keepPlaying?: boolean; settled?: boolean; seekMode?: "drag" | "commit" },
  ) => HeldSeek;
  renderSeek: (timeSeconds: number, options?: RuntimeSeekOptions) => void;
  getTime: () => number;
  getDuration: () => number;
  isPlaying: () => boolean;
  setPlaybackRate: (rate: number) => void;
  getPlaybackRate: () => number;
};

export type RuntimeSeekOptions = {
  suppressEvents?: boolean;
  /**
   * Subdivide the output frame grid this render seek quantizes onto. Integer >= 1;
   * 1 (or absent) is the output frame grid. Motion-blur sub-frame sampling passes the
   * engine's sub-frame tick count so a fractional sample time survives quantization.
   */
  subFrameDivisions?: number;
  exact?: boolean;
};

export type RuntimeTimelineChildLike = {
  targets?: () => unknown[];
  vars?: unknown;
  startTime?: () => number;
  duration?: () => number;
  data?: unknown;
  parent?: RuntimeTimelineChildLike;
  getChildren?: RuntimeTimelineLike["getChildren"];
};

/** A timeline or tween a composition script started, as a scene swap stops it. */
export type SceneAnimation = {
  targets?: () => unknown[];
  duration?: () => number;
  getChildren?: (nested?: boolean, tweens?: boolean, timelines?: boolean) => SceneAnimation[];
  revert?: () => void;
  kill?: () => void;
  totalTime?: (timeSeconds?: number, suppressEvents?: boolean) => unknown;
};

export type RuntimeTimelineLike = {
  play: () => void;
  pause: () => void;
  seek: (timeSeconds?: number, suppressEvents?: boolean) => unknown;
  totalTime?: (timeSeconds?: number, suppressEvents?: boolean) => unknown;
  totalDuration?: () => number;
  shiftChildren?: (amount: number) => unknown;
  progress?: (value?: number, suppressEvents?: boolean) => unknown;
  time: () => number;
  duration: () => number;
  add: (timeline: RuntimeTimelineLike, startAtSeconds: number) => void;
  paused: (paused?: boolean) => void;
  timeScale?: (rate: number) => void;
  set: (target: RuntimeGsapSetTarget, vars: RuntimeGsapSetVars, atSeconds?: number) => void;
  getChildren?: (
    nested?: boolean,
    tweens?: boolean,
    timelines?: boolean,
    ignoreBeforeTime?: number,
  ) => RuntimeTimelineChildLike[];
};

export type RuntimeDeterministicAdapter = {
  name: string;
  discover: () => void;
  seek: (ctx: {
    time: number;
    suppressEvents?: boolean;
    deferSeekEvent?: boolean;
    pageAnimations?: () => Animation[];
  }) => void;
  pause: (ctx?: { pageAnimations?: () => Animation[] }) => void;
  play?: () => void;
  revert?: () => void;
  /**
   * Optional async readiness gate. If the adapter has outstanding async work
   * (e.g. Three.js's `DefaultLoadingManager` still loading models/textures),
   * return a promise that settles when the work is done. The runtime waits
   * for the returned promise to settle before publishing
   * `window.__renderReady = true`, so the engine doesn't capture empty
   * frames while assets are still loading.
   *
   * Return `null` (or omit the method) when nothing is pending. The runtime
   * calls this on every readiness-publish evaluation and tracks promise
   * identity, so returning the same promise on repeated calls is the
   * expected contract — return a fresh promise only when a new wait is
   * actually needed (e.g. a new batch of items has been queued).
   *
   * Throwing or rejecting is safe: the runtime swallows the error and
   * proceeds to publish (matching the existing failure-doesn't-block-render
   * convention).
   */
  getReadyPromise?: () => PromiseLike<unknown> | null;
  /**
   * Optional duration auto-inference. Non-GSAP runtimes (CSS, WAAPI, Lottie)
   * have no `window.__timelines` entry, so the runtime has no authored source
   * of truth for total composition length unless the author sets
   * `data-duration` on the root element. This hook lets an adapter report the
   * longest end time it can discover from its own animations, so the runtime
   * can fold it into the duration floor (see `resolveAdapterDurationFloorSeconds`
   * in `init.ts`) and treat `data-duration` as optional rather than required.
   *
   * Return the inferred duration in seconds, or `null` when nothing usable
   * was discovered (e.g. no animations yet, or an animation with unbounded /
   * infinite iteration count that can't be resolved to a finite end time —
   * those compositions must keep declaring `data-duration` explicitly).
   *
   * Called on every adapter-discovery cycle (same cadence as `discover`), so
   * it's safe — and expected — to return a growing value as async work
   * (Lottie JSON fetch, etc.) resolves.
   */
  getInferredDurationSeconds?: () => number | null;
  getAnimationCycleEndSeconds?: () => number | null;
};

export type RuntimeGsapSetTarget = string | Element | Element[] | null;

export type RuntimeGsapSetVars = Record<string, string | number | boolean | null | undefined>;

type RuntimeDataControlFields = {
  channel?: string;
  payload?: unknown;
  requestId?: number;
};

type RuntimeBridgeControlAction =
  | RuntimeBridgeControlActionBase
  | "set-runtime-data"
  | "clear-runtime-data";

export type RuntimeBridgeControlMessage = RuntimeBridgeControlMessageBase &
  RuntimeDataControlFields;

export type RuntimeMediaClip = {
  el: HTMLVideoElement | HTMLAudioElement;
  start: number;
  /** The clip's own t=0 when a host's in-point cut its head; source time, lanes and fades run from it. */
  origin?: number;
  mediaStart: number;
  duration: number;
  end: number;
  volume: number | null;
  playbackRate: number;
  /** The rate lane when the clip has one; otherwise `playbackRate`. */
  rate?: RateSpec;
  loop: boolean;
  sourceDuration: number | null;
  /** Probed from the GSAP timeline as the renderer does; when set they drive volume, not `data-volume`. */
  volumeKeyframes?: VolumeKeyframe[];
  fades?: AudioFades;
};
