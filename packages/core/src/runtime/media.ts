import { isChoosingItsSource } from "./proxySrc";
import { durationToFrameCount } from "../fps";
import { isVolumeLocked, setRuntimeVolume, volumeChangedOutsideRuntime } from "./runtimeVolume";
import { sourceLengthOf } from "./sourceLength";
import { wallClearTimeout, wallSetTimeout } from "./wallClock";
import { runtimeLoad } from "./runtimeLoad";
import { swallow } from "./diagnostics";
import { isClipOnScreenAt, isInClipWindow } from "./clipWindow";
import {
  playInPage,
  hasKeptSeek,
  isMutedForVolume,
  isWebKit,
  markMutedForVolume,
  mediaElementTime,
  seekMediaElement,
  startsSoundOnlyInsideATap,
  browserReadyState,
} from "./mediaClock";
import { sameInstant } from "../clipFacts";
import { exportClipWindow } from "../inline-scripts/parityContract.js";
import { interpolateVolumeGain } from "./mediaVolumeEnvelope.js";
import { elementVolumeLaneGain } from "./audioAutomationVolume.js";
import { fadeGain, NO_FADES, readElementFades } from "../audioFade.js";
import {
  parseStrictFiniteTimingNumber,
  readElementPlaybackRate,
  readElementRateSpec,
  readMediaStart,
} from "./playbackRate.js";
import { rateAt, sourceTimeAt, timeAtSourceTime } from "../speedRamp.js";
import type { RuntimeMediaClip } from "./types.js";
import { clampAudioGain, clipGain, gainTimesLane } from "../audioGain.js";
import { isSilencedByHidden } from "../audioGroups.js";
import { findInjectedRenderFrame } from "./renderFrameSibling.js";
import { ownsPausedVideoTime } from "./pausedVideoFrames";
import { isRenderFrameVideo, waitsForHidingToPaint } from "./preloadMedia.js";
import { onSeekDrop, registerSeekCompletion } from "./adapters/seek-dispatch.js";
import { cutToHostSlots, type HostSlot, wrapLoopedSourceTime } from "../mediaTiming.js";
import {
  forgetSteering,
  markMediaRestarted,
  isSteering,
  MEDIA_HARD_SYNC_SECONDS,
  MEDIA_SYNC_TOLERANCE_SECONDS,
  steerMedia,
} from "./mediaSteer.js";
import { setRuntimePreload } from "./runtimeAttributes";
export { MEDIA_HARD_SYNC_SECONDS, MEDIA_SYNC_TOLERANCE_SECONDS } from "./mediaSteer.js";
export type { RuntimeMediaClip } from "./types.js";
export {
  readElementPlaybackRate,
  readElementRateSpec,
  resolveNaturalMediaTimelineDuration,
} from "./playbackRate.js";

export function readElementPlaybackStart(el: Element): number {
  return readMediaStart(el);
}

const HOLD_END_EVENTS = ["seeked", "loadeddata", "error", "emptied", "abort"] as const;
export const HOLD_CAP_MS = 5000;
const VIDEO_SEEK_LIMIT_MS = 30_000;
const WEBKIT_STUCK_AUDIO_SECONDS = 1;
// A playing WebKit audio element that has not moved for this long is frozen, not starting (it starts ~150 ms late).
const WEBKIT_FROZEN_AUDIO_SECONDS = 0.4;
const lastMoved = new WeakMap<HTMLMediaElement, { ct: number; at: number }>();
function frozenAudioFor(el: HTMLMediaElement, ct: number, now: number): number {
  const m = lastMoved.get(el);
  if (!m || m.ct !== ct || el.paused || el.seeking || browserReadyState(el) < 3) {
    lastMoved.set(el, { ct, at: now });
    return 0;
  }
  return now - m.at;
}
// Where a video held on its tail was last sent, and where the browser put it: a browser lands a seek to the end
// short of it, so asking again for the same time each tick would seek every frame.
const heldTailSeekedTo = new WeakMap<HTMLMediaElement, { target: number; landed: number }>();
const HELD_TAIL_MOVED_SECONDS = 0.05;
const heldVideo = new WeakMap<HTMLMediaElement, { target: number; release: () => void }>();

// A seeking video still paints its previous frame, and one still fetching its first data paints none (its seek
// waits for metadata without setting `seeking`). A slow decoder can renew the idle timer, but a trickling
// source must release even when the caller has no deadline. Capture phase catches <source> errors.
function holdSeekBarrierUntilVideoLands(el: HTMLMediaElement, target: number): void {
  const loading =
    browserReadyState(el) < el.HAVE_CURRENT_DATA &&
    el.networkState === el.NETWORK_LOADING &&
    !(window as { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown }).__HF_EXPORT_RENDER_SEEK_CONFIG;
  if (el.tagName !== "VIDEO" || !(el.seeking || loading) || findInjectedRenderFrame(el)) return;
  const prior = heldVideo.get(el);
  if (prior?.target === target) return;
  prior?.release();
  registerSeekCompletion(
    new Promise<void>((resolve) => {
      const done = (event?: Event) => {
        if (event?.type === "loadeddata" && el.seeking) return;
        unsubscribe();
        wallClearTimeout(idle);
        wallClearTimeout(limit);
        for (const type of HOLD_END_EVENTS) el.removeEventListener(type, done, true);
        if (heldVideo.get(el)?.release === done) heldVideo.delete(el);
        resolve();
      };
      const frames = () =>
        (el as HTMLVideoElement).getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
      let previous = frames();
      const check = (window as { __hfCheckVideoWait?: { timedOut: boolean } }).__hfCheckVideoWait;
      const timedOut = () => {
        done();
        if (el.seeking || browserReadyState(el) < el.HAVE_CURRENT_DATA) {
          const name = el.id ? " #" + el.id : "";
          console.warn(
            `[hyperframes] video_frame_unread: Missing frame for video${name} at ${target} s.`,
          );
        }
      };
      const checkProgress = () => {
        const current = frames();
        if (check?.timedOut || !el.seeking || current <= previous) return timedOut();
        previous = current;
        idle = wallSetTimeout(checkProgress, HOLD_CAP_MS);
      };
      const unsubscribe = onSeekDrop(done);
      const limit = wallSetTimeout(() => {
        if (check) check.timedOut = true;
        timedOut();
      }, VIDEO_SEEK_LIMIT_MS);
      let idle = wallSetTimeout(checkProgress, HOLD_CAP_MS);
      for (const type of HOLD_END_EVENTS) el.addEventListener(type, done, true);
      heldVideo.set(el, { target, release: done });
    }),
    "video-frame",
  );
}

/**
 * Resolve a media element's timeline window without conflating a video's
 * authored display slot with the amount of source left to decode.
 *
 * An explicit video slot may outlive its source and hold the final frame; a loop fills its slot.
 * Other audio remains source-bounded because it has no visual hold state.
 */
export function resolveRuntimeMediaClipDuration(params: {
  isVideo: boolean;
  loops: boolean;
  sourceDuration: number | null;
  hostRemaining: number | null;
  explicitDuration: number | null;
}): number | null {
  const fillsSlot = params.isVideo || params.loops;
  const mediaDuration = fillsSlot
    ? (params.explicitDuration ?? params.sourceDuration)
    : params.sourceDuration;
  const candidates = (
    fillsSlot
      ? [mediaDuration, params.hostRemaining]
      : [mediaDuration, params.hostRemaining, params.explicitDuration]
  ).filter((value): value is number => value != null && Number.isFinite(value) && value >= 0);
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

export function refreshRuntimeMediaCache(params?: {
  resolveStartSeconds?: (element: Element) => number;
  resolveDurationSeconds?: (element: HTMLVideoElement | HTMLAudioElement) => number | null;
  resolveHostSlots?: (element: HTMLVideoElement | HTMLAudioElement) => HostSlot[];
  shouldIncludeElement?: (element: HTMLVideoElement | HTMLAudioElement) => boolean;
  /**
   * Build clips for exactly these elements instead of scanning the document for
   * them. For a caller that already knows which media it needs this pass — the
   * per-seek sync only touches the clips whose active state can change — and so
   * should not pay to re-derive the window of every clip in the composition.
   *
   * Every field is still read FRESH from the element. This narrows which
   * elements are visited, never how current the answer is: `el.duration` can be
   * reset under the caller by an `el.load()` it did not make.
   */
  elements?: Array<HTMLVideoElement | HTMLAudioElement>;
}): {
  timedMediaEls: Array<HTMLVideoElement | HTMLAudioElement>;
  mediaClips: RuntimeMediaClip[];
  videoClips: RuntimeMediaClip[];
  maxMediaEnd: number;
} {
  const mediaEls =
    params?.elements ??
    (Array.from(document.querySelectorAll("video, audio")) as Array<
      HTMLVideoElement | HTMLAudioElement
    >);
  const timedMediaEls = params?.shouldIncludeElement
    ? mediaEls.filter((el) => params.shouldIncludeElement?.(el))
    : mediaEls.filter((el) => el.hasAttribute("data-start"));
  const mediaClips: RuntimeMediaClip[] = [];
  const videoClips: RuntimeMediaClip[] = [];
  let maxMediaEnd = 0;
  for (const el of timedMediaEls) {
    let start = params?.resolveStartSeconds
      ? params.resolveStartSeconds(el)
      : Number.parseFloat(el.dataset.start ?? "0");
    if (!Number.isFinite(start)) continue;
    const mediaStart = readElementPlaybackStart(el);
    const playbackRate = readElementPlaybackRate(el);
    const rate = readElementRateSpec(el);
    const loop = el.loop;
    const length = sourceLengthOf(el);
    const sourceDuration = Number.isFinite(length) && length > 0 ? length : null;
    let duration =
      params?.resolveDurationSeconds?.(el) ?? Number.parseFloat(el.dataset.duration ?? "");
    if ((!Number.isFinite(duration) || duration < 0) && sourceDuration != null) {
      // Effective duration accounts for playback rate:
      // at 0.5x, a 10s source plays for 20s on the timeline
      duration = Math.max(0, timeAtSourceTime(rate, sourceDuration - mediaStart));
    }
    const hasKnownDuration = Number.isFinite(duration) && duration >= 0;
    let end = hasKnownDuration ? start + duration : Number.POSITIVE_INFINITY;
    const origin = start;
    const kept = cutToHostSlots({ start, end }, params?.resolveHostSlots?.(el) ?? []);
    if (kept.start !== start || kept.end !== end) {
      ({ start, end } = kept);
      duration = end - start;
    }
    const volumeRaw = Number.parseFloat(el.dataset.volume ?? "");
    const clip: RuntimeMediaClip = {
      el,
      start,
      origin,
      mediaStart,
      duration: Number.isFinite(end) ? duration : Number.POSITIVE_INFINITY,
      end,
      volume: Number.isFinite(volumeRaw) ? volumeRaw : null,
      playbackRate,
      rate,
      loop,
      sourceDuration,
      fades: readElementFades(el),
    };
    mediaClips.push(clip);
    if (el.tagName === "VIDEO") videoClips.push(clip);
    if (Number.isFinite(end)) maxMediaEnd = Math.max(maxMediaEnd, end);
  }
  return { timedMediaEls, mediaClips, videoClips, maxMediaEnd };
}

// Per-element timeline→media offset from the previous tick. Used to tell a
// gradual drift (initial buffer catch-up, where offset grows ~16ms/tick) from
// a scrub (where offset jumps in one tick). Cleared when a clip becomes
// inactive so the next activation gets a hard resync on its first tick.
const lastOffset = new WeakMap<HTMLMediaElement, number>();
// Desired source time from the previous active tick. Unlike `forceSync`, which
// also covers play/pause and rate changes, a decrease here identifies an actual
// backward transport seek within an audio clip.
const lastRelativeTime = new WeakMap<HTMLMediaElement, number>();
let lastPlayheadSeconds = 0;
const lastClipWindow = new WeakMap<HTMLMediaElement, { start: number; end: number }>();

const strictDriftSamples = new WeakMap<HTMLMediaElement, number>();

// Elements that had a seek past their buffered range (common with streaming
// MP3 where preload="metadata" only fetches the first few seconds). After
// setting preload="auto" and calling load(), we mark the element so subsequent
// ticks don't restart the fetch in a loop while the browser downloads data.
// Cleared when the clip leaves its active window.
const seekLoadRetried = new WeakSet<HTMLMediaElement>();

// Elements whose play() is in flight. The sync runs on a 50 ms poll and with
// a 1–2 s buffer that would fire 20–40 spurious play() calls per element —
// noise in devtools and, worse, each `.catch(() => {})` would swallow a real
// AbortError / NotAllowedError that should surface. Cleared on the `playing`
// event (actual playback started) or on `pause`/`error` (state ended).
const playRequested = new WeakSet<HTMLMediaElement>();
const startedEarly = new WeakSet<HTMLMediaElement>();
function markPlayRequested(el: HTMLMediaElement): void {
  noteFirstPlayAsk(el);
  if (playRequested.has(el)) return;
  playRequested.add(el);
  const clear = () => playRequested.delete(el);
  el.addEventListener("playing", clear, { once: true });
  el.addEventListener("pause", clear, { once: true });
  el.addEventListener("error", clear, { once: true });
}

// iOS refuses an unmuted start ~5 s after the tap unless that element played inside a tap: play-then-pause
// each idle unmuted one from the tap's own call stack. Authored-muted clips start freely and stay deferred.
export function primeMediaForLaterStarts(els: Iterable<HTMLMediaElement>): void {
  if (!startsSoundOnlyInsideATap()) return;
  for (const el of els) {
    if (el.defaultMuted || !el.paused || playRequested.has(el) || isUnplayable(el)) continue;
    playInPage(el).catch(() => {});
    el.pause();
  }
}

// HTMLMediaElement.NETWORK_NO_SOURCE — no usable source (404 / unsupported).
const MEDIA_NETWORK_NO_SOURCE = 3;
const MEDIA_NETWORK_IDLE = 1;
const MEDIA_NETWORK_LOADING = 2;
const MEDIA_HAVE_NOTHING = 0;
const MEDIA_HAVE_METADATA = 1;
const STOPPED_AT_METADATA_MS = 5000;
const firstPlayAskedAt = new WeakMap<HTMLMediaElement, number | null>();
const watchedForFirstFrame = new WeakSet<HTMLMediaElement>();
const warnedSkipped = new WeakSet<HTMLMediaElement>();
const receivedBytes = new WeakSet<HTMLMediaElement>();

const sourceOf = (el: HTMLMediaElement): string => el.currentSrc || el.src;

function noteFirstPlayAsk(el: HTMLMediaElement): void {
  if (!watchedForFirstFrame.has(el)) {
    watchedForFirstFrame.add(el);
    el.addEventListener("loadeddata", () => firstPlayAskedAt.set(el, null));
    el.addEventListener("emptied", () => (firstPlayAskedAt.delete(el), receivedBytes.delete(el)));
    el.addEventListener("progress", () => receivedBytes.add(el));
  }
  if (!firstPlayAskedAt.has(el)) {
    firstPlayAskedAt.set(
      el,
      browserReadyState(el) > MEDIA_HAVE_METADATA ? null : performance.now(),
    );
  }
}

const fileOf = (el: HTMLMediaElement): string => el.src || el.currentSrc;
const refusals = new WeakMap<HTMLMediaElement, { file: string; stopped: boolean }>();

function noteRefusal(el: HTMLMediaElement): void {
  firstPlayAskedAt.delete(el);
  if (!startsSoundOnlyInsideATap() || refusals.get(el)?.file === fileOf(el)) return;
  if (!refusals.has(el)) el.addEventListener("playing", () => refusals.delete(el), { once: true });
  refusals.set(el, { file: fileOf(el), stopped: false });
}

// iOS loads no more of a clip it refused to start, so a film held for its data waits for nothing. Once true it
// stays true until the clip plays: holding again as it loads would pause the player's copy, and iOS refuses again.
export function stoppedByRefusal(el: HTMLMediaElement): boolean {
  const refusal = refusals.get(el);
  if (!refusal || refusal.file !== fileOf(el)) return false;
  refusal.stopped ||= el.networkState === MEDIA_NETWORK_IDLE;
  return refusal.stopped;
}

type Stall = "after its header" | "never started";

// Safari can leave a video "loading" with no request ever sent; a slow fetch still delivers bytes (progress).
function stallSinceFirstAsk(el: HTMLMediaElement): Stall | null {
  const askedAt = firstPlayAskedAt.get(el);
  if (askedAt == null || performance.now() - askedAt < STOPPED_AT_METADATA_MS) return null;
  if (browserReadyState(el) === MEDIA_HAVE_METADATA && el.networkState === MEDIA_NETWORK_IDLE)
    return "after its header";
  if (
    browserReadyState(el) === MEDIA_HAVE_NOTHING &&
    el.networkState === MEDIA_NETWORK_LOADING &&
    !receivedBytes.has(el)
  )
    return "never started";
  return null;
}

const SKIP_REASON: Record<Stall, string> = {
  "after its header": "the browser stopped loading it after its header",
  "never started": "the browser never started loading it",
};

export const failedToLoad = (el: HTMLMediaElement): boolean =>
  el.error != null || (el.networkState === MEDIA_NETWORK_NO_SOURCE && !isChoosingItsSource(el));

// Errored, sourceless, or stalled since first asked to play: it can't play, and re-issuing play()
// every tick just floods rejections. Skip it until its state changes (src reload).
export function isUnplayable(el: HTMLMediaElement): boolean {
  if (failedToLoad(el)) return true;
  const stall = stallSinceFirstAsk(el);
  if (!stall) return false;
  if (!warnedSkipped.has(el)) {
    warnedSkipped.add(el);
    console.warn(`[hyperframes] skipping "${sourceOf(el)}": ${SKIP_REASON[stall]}; the rest plays`);
  }
  return true;
}

const lastRuntimeAppliedVolume = new WeakMap<HTMLMediaElement, number>();

let tapIsActive = false;
let taps = 0;
function countTaps(playing: boolean): void {
  const active = navigator.userActivation?.isActive === true;
  if (active && !tapIsActive) taps++;
  // Nothing looks while the film is paused, so the next tap must count without this one seen to end.
  tapIsActive = active && playing;
}

/** Clips the browser stopped for sounding without a tap, with the last tap that did not help. */
const stoppedForSounding = new WeakMap<HTMLMediaElement, number>();
const unmutedHere = new WeakSet<HTMLMediaElement>();

/** Once for each tap: asking on every tick would stop the clip on every tick. */
const maySoundAgain = (el: HTMLMediaElement): boolean =>
  !stoppedForSounding.has(el) || (tapIsActive && stoppedForSounding.get(el) !== taps);

function silenceUntilTap(el: HTMLMediaElement): void {
  stoppedForSounding.set(el, tapIsActive ? taps : 0);
  markMutedForVolume(el, true);
  el.muted = true;
}

/** An iPhone stops a clip that starts to sound without a tap, at once. Then it plays on without its sound. */
function soundsAgain(el: HTMLMediaElement): boolean {
  const played = !el.paused;
  markMutedForVolume(el, false);
  el.muted = false;
  if (played && el.paused) {
    silenceUntilTap(el);
    playInPage(el).catch(() => {});
    return false;
  }
  stoppedForSounding.delete(el);
  unmutedHere.add(el);
  return true;
}

const warnedScriptVolume = new WeakSet<HTMLMediaElement>();
function warnScriptVolume(el: HTMLMediaElement): void {
  if (warnedScriptVolume.has(el)) return;
  warnedScriptVolume.add(el);
  const name = el.id ? `#${el.id}` : `<${el.tagName.toLowerCase()}>`;
  console.warn(
    `[hyperframes] a script changed the volume of ${name}; preview plays it through Web Audio and ignores that`,
  );
}

function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 1;
  return Math.max(0, Math.min(1, volume));
}

/**
 * Drop every per-source sync baseline tracked for `el` — offset drift
 * samples, the seek-past-buffered-range retry latch, and the last
 * runtime-applied volume — so the next `syncRuntimeMedia` tick treats it as
 * a first tick (hard resync, fresh drift baseline) instead of comparing
 * against state computed for a different file. Used both when a clip leaves
 * its active window (below) and by the runtime's proxy-swap helper
 * (mediaProxy.ts) right after an in-place `src` swap, which points the same
 * element at a different file without ever leaving its active window.
 */
export function evictMediaSyncState(el: HTMLMediaElement): void {
  heldTailSeekedTo.delete(el);
  lastMoved.delete(el);
  lastOffset.delete(el);
  lastRelativeTime.delete(el);
  strictDriftSamples.delete(el);
  seekLoadRetried.delete(el);
  lastRuntimeAppliedVolume.delete(el);
  forgetSteering(el);
  heldAhead.delete(el);
  forgetOutPoint(el);
  videoStarts.delete(el);
}

/** Whether the clip is inside its window at the playhead right now: the sync tick keeps its time while it is. */
export function isActiveAtPlayhead(el: HTMLMediaElement): boolean {
  return lastRelativeTime.has(el);
}

/** The source time the clip shows at the playhead, while it is inside its window. */
export function sourceTimeAtPlayhead(el: HTMLMediaElement): number | undefined {
  return lastRelativeTime.get(el);
}

/** The playhead time of the latest media sync tick, in seconds. */
export function playheadSeconds(): number {
  return lastPlayheadSeconds;
}

type MediaStartWindow = Window & {
  __hfResolveMediaStartSeconds?: (element: Element) => number;
};

/** Where `el` starts on the composition timeline, in seconds. */
export function clipStartSeconds(el: HTMLMediaElement): number {
  const synced = lastClipWindow.get(el);
  if (synced !== undefined) return synced.start;
  const resolved =
    typeof window !== "undefined"
      ? (window as MediaStartWindow).__hfResolveMediaStartSeconds?.(el)
      : undefined;
  if (resolved !== undefined && Number.isFinite(resolved)) return resolved;
  return parseStrictFiniteTimingNumber(el.getAttribute("data-start")) ?? 0;
}

/** Where `el` ends on the composition timeline from the latest sync tick, or undefined when unknown. */
export function clipEndSeconds(el: HTMLMediaElement): number | undefined {
  return lastClipWindow.get(el)?.end;
}

/** Test-only seam: whether any per-source sync state is still tracked for `el`. */
export function hasMediaSyncStateForTest(el: HTMLMediaElement): boolean {
  return (
    lastOffset.has(el) ||
    lastRelativeTime.has(el) ||
    strictDriftSamples.has(el) ||
    seekLoadRetried.has(el) ||
    lastRuntimeAppliedVolume.has(el) ||
    isSteering(el)
  );
}

export const MEDIA_PRESEEK_SECONDS = 1.5;

function isBufferedAt(el: HTMLMediaElement, time: number): boolean {
  const buffered = el.buffered;
  for (let i = 0; i < buffered.length; i++) {
    if (time >= buffered.start(i) && time <= buffered.end(i)) return true;
  }
  return false;
}

export function mediaSourceTimeAt(clip: RuntimeMediaClip, timeSeconds: number): number {
  const elapsed = Math.max(0, Math.min(timeSeconds, clip.end) - (clip.origin ?? clip.start));
  const target = clip.mediaStart + sourceTimeAt(clip.rate ?? clip.playbackRate, elapsed);
  if (clip.sourceDuration == null) return target;
  if (clip.loop) return wrapLoopedSourceTime(target, clip.mediaStart, clip.sourceDuration);
  // A non-loop video past its source holds the last frame.
  if (!clip.loop && clip.el.tagName === "VIDEO") return Math.min(target, clip.sourceDuration);
  return target;
}

const JUST_BEFORE_OUT_POINT_SECONDS = 0.001;

/** The source time whose picture a clip shows: a video at its end keeps the last frame the film showed of it. */
export function pictureTimeAt(clip: RuntimeMediaClip, timeSeconds: number, fps?: number): number {
  // An end written with six decimals is a hair off the frame grid; a seek stops on the grid, Play on the end.
  const end = fps ? Math.min(clip.end, exportClipWindow(clip.start, clip.end, fps).end) : clip.end;
  const atItsEnd = timeSeconds >= end || sameInstant(timeSeconds, end);
  if (!atItsEnd || clip.el.tagName !== "VIDEO") return mediaSourceTimeAt(clip, timeSeconds);
  const lastFrameAt = fps
    ? (durationToFrameCount(clip.end, fps) - 1) / fps
    : clip.end - JUST_BEFORE_OUT_POINT_SECONDS;
  return mediaSourceTimeAt(clip, Math.max(clip.start, lastFrameAt));
}

function prepareUpcomingMedia(
  clip: RuntimeMediaClip,
  time: number,
  playing: boolean,
  rate: number,
): void {
  const { el } = clip;
  const dueIn = clip.start - time;
  if (
    !playing ||
    dueIn <= 0 ||
    dueIn > MEDIA_PRESEEK_SECONDS * rate ||
    !el.paused ||
    el.seeking ||
    waitsForHidingToPaint(el) ||
    browserReadyState(el) < el.HAVE_METADATA ||
    findInjectedRenderFrame(el) ||
    ("__HF_EXPORT_RENDER_SEEK_CONFIG" in window && window.__HF_EXPORT_RENDER_SEEK_CONFIG)
  )
    return;
  const target = mediaSourceTimeAt(clip, clip.start);
  if (!Number.isFinite(target) || target < 0 || Math.abs(el.currentTime - target) <= 0.001) return;
  if (!isBufferedAt(el, mediaElementTime(target))) return;
  try {
    // A trimmed clip seeked as it opens shows no frame and plays late, then is seeked again while it sounds.
    // Hidden preparation must not hold the visible-frame seek barrier.
    seekMediaElement(el, target);
  } catch (err) {
    swallow("runtime.media.preseek", err);
  }
}

// Chromium refuses a slower playbackRate (NotSupportedError).
const MIN_NATIVE_PLAYBACK_RATE = 1 / 16;

// A video this far ahead of the playhead, or at its out-point, is held until the playhead reaches it:
// steering a lead of a few hundred ms takes seconds and shows frames past the cut.
const VIDEO_LEAD_HOLD_SECONDS = 0.1;
const heldAhead = new WeakSet<HTMLMediaElement>();

// Where a browser reports presented frames, a video is paused on the last one before its out-point, so a cut shows
// none past it. Told by the picture: iOS can leave currentTime seconds behind what it shows.
const OUT_POINT_WATCH_SECONDS = 0.5;
const outPointWatch = new WeakMap<HTMLMediaElement, { outPoint: number }>();
const heldAtOutPoint = new WeakMap<HTMLMediaElement, number>();
const lastFrameBefore = new WeakMap<HTMLMediaElement, { outPoint: number; at: number }>();
const reportsFrames = (el: HTMLMediaElement): el is HTMLVideoElement =>
  typeof (el as HTMLVideoElement).requestVideoFrameCallback === "function";

function watchOutPoint(el: HTMLVideoElement, outPoint: number): void {
  if (outPointWatch.get(el)?.outPoint === outPoint) return;
  // An outstanding callback can arrive after seeking back into this same clip.
  const watch = { outPoint };
  outPointWatch.set(el, watch);
  let previous: number | null = null;
  let shortestStep = Number.POSITIVE_INFINITY;
  let longestStep = 0;
  const onFrame = (_now: number, frame: VideoFrameCallbackMetadata) => {
    if (outPointWatch.get(el) !== watch) return;
    if (el.paused) {
      outPointWatch.delete(el);
      return;
    }
    // Slow playback still needs several source frames to measure their spacing.
    const windowSeconds = OUT_POINT_WATCH_SECONDS * Math.max(1, el.playbackRate);
    if (el.seeking || outPoint - frame.mediaTime > windowSeconds) {
      if (previous !== null) {
        previous = null;
        shortestStep = Number.POSITIVE_INFINITY;
        longestStep = 0;
        lastFrameBefore.delete(el);
      }
      el.requestVideoFrameCallback(onFrame);
      return;
    }
    // A seek between two frames is not a frame step; a dropped frame or an uneven cadence is a longer one.
    const gap = previous === null ? Number.NaN : frame.mediaTime - previous;
    if (gap > 0 && gap < VIDEO_LEAD_HOLD_SECONDS) {
      shortestStep = Math.min(shortestStep, gap);
      longestStep = Math.max(longestStep, gap);
      const framesLeft = Math.floor(
        (outPoint - JUST_BEFORE_OUT_POINT_SECONDS - frame.mediaTime) / shortestStep,
      );
      lastFrameBefore.set(el, { outPoint, at: frame.mediaTime + framesLeft * shortestStep });
    }
    previous = frame.mediaTime;
    if (
      frame.mediaTime + (longestStep || MEDIA_SYNC_TOLERANCE_SECONDS) <
      outPoint - JUST_BEFORE_OUT_POINT_SECONDS
    ) {
      el.requestVideoFrameCallback(onFrame);
      return;
    }
    outPointWatch.delete(el);
    heldAtOutPoint.set(el, outPoint);
    heldAhead.add(el);
    el.pause();
  };
  el.requestVideoFrameCallback(onFrame);
}

function forgetOutPoint(el: HTMLMediaElement): void {
  outPointWatch.delete(el);
  heldAtOutPoint.delete(el);
  lastFrameBefore.delete(el);
}

/** Where a watched video is held: on the last frame before its out-point once its cadence is known. */
function outPointHoldTime(el: HTMLMediaElement, outPoint: number, watched: boolean): number {
  if (!watched) return outPoint - MEDIA_SYNC_TOLERANCE_SECONDS;
  const last = lastFrameBefore.get(el);
  return last?.outPoint === outPoint ? last.at : outPoint;
}

// A muted video runs on its audio track, which starts after play(): an upcoming one starts early by the learned delay.
let videoStartLatency: number | null = null;
const videoStarts = new WeakMap<
  HTMLMediaElement,
  { offset: number; lead: number; at: number; weight: number }
>();
let playheadWasRunning = false;

export function resetVideoStartLatency(): void {
  videoStartLatency = null;
  playheadWasRunning = false;
}

/** A quarter second in: its lag plus how early it started, capped at 0.1 s. */
function learnVideoStartLatency(el: HTMLMediaElement, time: number, offset: number, rate: number) {
  const start = videoStarts.get(el);
  if (!start || time < start.at) return;
  videoStarts.delete(el);
  const sample = ((offset - start.offset) / rate + start.lead) * start.weight;
  const averaged = videoStartLatency === null ? sample : (videoStartLatency + sample) / 2;
  videoStartLatency = Math.min(0.1, Math.max(0, averaged));
}

/** A muted video takes its clock from its audio track, whose late start stalls the picture after a cut. */
function dropSilentAudioTrack(el: HTMLMediaElement): void {
  if (el.tagName !== "VIDEO" || !el.defaultMuted) return;
  const tracks = (el as { audioTracks?: ArrayLike<{ enabled: boolean }> }).audioTracks;
  for (const track of Array.from(tracks ?? [])) track.enabled = false;
}

// fallow-ignore-next-line complexity
export function syncRuntimeMedia(params: {
  clips: RuntimeMediaClip[];
  timeSeconds: number;
  playing: boolean;
  playbackRate: number;
  /** Force-mute every element (parent-frame proxy owns all audio). Asserted per
   *  tick so sub-composition media added mid-playback inherits the silence. */
  outputMuted?: boolean;
  /**
   * User's explicit mute preference (set via `onSetMuted`). Symmetric to
   * `outputMuted` — also asserted per tick — so a sub-composition that
   * activates after the user mutes doesn't briefly play at author volume
   * before the next bridge message lands.
   */
  userMuted?: boolean;
  /**
   * User's volume preference (0–1, set via `onSetVolume`). Multiplied with the
   * per-clip author volume so `data-volume="0.5"` at user volume 0.8 yields 0.4.
   */
  userVolume?: number;
  /**
   * Invoked at most once when a media element's `play()` promise rejects with
   * `NotAllowedError`. The caller is expected to latch and post a single
   * outbound message; further invocations are suppressed by the caller.
   */
  onAutoplayBlocked?: () => void;
  clockAhead?: (el: HTMLMediaElement) => number;
  /** `clipGain` is `data-volume` for a routed clip, played ahead of its FX; 1 otherwise. */
  onElementVolume?: (
    el: HTMLMediaElement,
    effectiveVolume: number,
    authorVolume: number,
    clipGain: number,
    unfadedVolume?: number,
  ) => void;
  /** Is THIS element owned by the Web Audio transport? Owned → mute it (transport
   *  plays it); not owned → leave audible (HTMLMedia fallback). Per-element, not a
   *  global flag, so a not-yet-claimed track isn't muted by other tracks. */
  isWebAudioOwned?: (el: HTMLMediaElement) => boolean;
  /** Native media routed through WebAudio keeps its upstream element volume at
   * unity; do not mistake that transport write for an authored volume edit. */
  isWebAudioRouted?: (el: HTMLMediaElement) => boolean;
  forceSync?: boolean;
  keepLateMedia?: boolean;
  /** False while the playhead is not moving (audio output has not started): a paused video waits for it. */
  clockAdvancing?: boolean;
  /** How far the next tick will move the playhead: an audio clip due within it starts now. */
  cueAheadSeconds?: number;
  /** Seeks a sounding element under a gain dip; false when it has no dip stage and the sync seeks it plainly. */
  seekUnderDip?: (el: HTMLMediaElement, target: number) => boolean;
  /** Lets a video clip that runs to the composition end hold its last frame at the terminal time.
   *  A thunk, because deriving the duration is only worth it for a clip past its own end. */
  getCompositionDuration: () => number;
  /** The film's frame grid, for the on-screen rule; 30 without it. */
  canonicalFps?: number;
}): void {
  const forceMuteAll = !!(params.outputMuted || params.userMuted);
  countTaps(params.playing);
  lastPlayheadSeconds = params.timeSeconds;
  const startWeight = playheadWasRunning ? 1 : 0.5;
  playheadWasRunning = params.playing && params.clockAdvancing !== false;
  for (const clip of params.clips) {
    const { el } = clip;
    lastClipWindow.set(el, { start: clip.start, end: clip.end });
    if (!el.isConnected) continue;
    dropSilentAudioTrack(el);
    const clipRate = clip.rate ?? clip.playbackRate;
    const origin = clip.origin ?? clip.start;
    const isNonLoopVideo = el.tagName === "VIDEO" && !clip.loop;
    const inWindow = isInClipWindow(params.timeSeconds, clip.start, clip.end);
    const dueIn = clip.start - params.timeSeconds;
    const cueAhead =
      el.tagName === "AUDIO"
        ? (params.cueAheadSeconds ?? 0)
        : params.playing && videoStartLatency !== null
          ? videoStartLatency * params.playbackRate + (params.cueAheadSeconds ?? 0) / 2
          : 0;
    const startsEarly =
      !inWindow &&
      dueIn > 0 &&
      dueIn * Math.max(1, rateAt(clipRate, clip.start - origin)) <=
        Math.max(cueAhead, startedEarly.has(el) ? MEDIA_SYNC_TOLERANCE_SECONDS : 0);
    if (startsEarly) startedEarly.add(el);
    else startedEarly.delete(el);
    // A video that runs to the composition end stays the visible frame at and past it, so it
    // is held on the frame it shows at its own end rather than left on a stale one.
    const isTerminalVideo =
      el.tagName === "VIDEO" &&
      !inWindow &&
      (params.timeSeconds >= clip.end || sameInstant(params.timeSeconds, clip.end)) &&
      isClipOnScreenAt(
        params.timeSeconds,
        clip.start,
        clip.end,
        params.canonicalFps ?? Number.NaN,
        params.getCompositionDuration(),
      );
    const relTime = pictureTimeAt(
      clip,
      params.timeSeconds - (params.clockAhead?.(el) ?? 0),
      params.canonicalFps,
    );
    const isHeldVideoTail =
      isTerminalVideo ||
      (isNonLoopVideo && clip.sourceDuration != null && relTime >= clip.sourceDuration && inWindow);
    const previousRelativeTime = lastRelativeTime.get(el);
    const audioReenteredAfterBackwardSeek =
      el.tagName === "AUDIO" &&
      (previousRelativeTime === undefined || relTime < previousRelativeTime - 0.04);
    const canSeekEndedMediaBackward =
      !clip.loop &&
      clip.sourceDuration != null &&
      relTime >= clip.mediaStart &&
      relTime < clip.sourceDuration &&
      (isNonLoopVideo || audioReenteredAfterBackwardSeek);
    // Ended media can re-enter playable source after a backward timeline seek
    // without depending on the browser having reset `ended` first. Audio needs
    // a fresh activation or a measured backward transport seek so ordinary EOF
    // and non-seek force-sync transitions cannot replay its tail. A non-loop
    // video additionally remains an active visual through
    // its authored window, with tail seeks clamped to the final frame.
    const isActive =
      (inWindow || isTerminalVideo || startsEarly) &&
      relTime >= 0 &&
      (!el.ended || clip.loop || isHeldVideoTail || canSeekEndedMediaBackward);
    if (isActive) {
      lastRelativeTime.set(el, relTime);
      if (hasKeptSeek(el)) seekMediaElement(el, relTime);
      const userVol = clampVolume(params.userVolume ?? 1);
      const fallbackAuthorVolume = clampAudioGain(clip.volume ?? 1);
      const previousRuntimeVolume = lastRuntimeAppliedVolume.get(el);
      const currentElementVolume = clampVolume(el.volume);

      let authorVolume: number;
      // An explicit volume lane, times `data-volume`, sets the level. Checked before the probed
      // keyframes because the two would otherwise fight, and it is the one the
      // author drew — `lint` warns when a track carries both.
      // Clip-local, NOT `relTime`. A lane's `t` is "seconds from the start of
      // the clip" (see HfAutomationPoint), and the render honours that: the wav
      // is already cut with `-ss mediaStart`, so its t=0 IS the clip's start.
      // `relTime` is MEDIA time — it carries mediaStart, scales by playbackRate
      // and wraps on a loop — so feeding it here played the envelope at a
      // different position than it renders, or ran it off the end entirely on a
      // trimmed clip. The FX lanes on this same feature use clip-local elapsed;
      // there is one time base, and this is it.
      const laneGain = elementVolumeLaneGain(el, params.timeSeconds - origin);
      const routed = params.isWebAudioRouted?.(el) === true;
      const tweened = laneGain === null && (clip.volumeKeyframes?.length ?? 0) > 0;
      const volumeLocked = !routed && isVolumeLocked(el);
      const preFxGain = routed ? clipGain(fallbackAuthorVolume, tweened) : 1;
      if (laneGain !== null) {
        authorVolume = routed ? 1 : gainTimesLane(fallbackAuthorVolume, laneGain);
      } else if (clip.volumeKeyframes && clip.volumeKeyframes.length > 0) {
        // Keyframes probed from the GSAP timeline — same source as the renderer.
        // Use the interpolated envelope value directly; no need to track GSAP changes.
        // Index by elapsed time on the TIMELINE since the clip began, which is what
        // a normalised envelope is keyed by (and what the renderer's PCM baker uses).
        // `relTime` is a position inside the media SOURCE — it carries `mediaStart`
        // and the playback rate — so it only coincides with the envelope's time base
        // for an untrimmed clip playing at 1x from t=0.
        const elapsedInClip = params.timeSeconds - origin;
        authorVolume = clampAudioGain(interpolateVolumeGain(clip.volumeKeyframes, elapsedInClip));
      } else if (routed) {
        if (volumeChangedOutsideRuntime(el)) warnScriptVolume(el);
        authorVolume = 1;
      } else if (volumeLocked) {
        // The element always reads 1, which says nothing about what the author or a script wants.
        authorVolume = fallbackAuthorVolume;
      } else if (previousRuntimeVolume === undefined) {
        // First tick this clip is active. The transport has already seeked GSAP
        // to the current time (seekTimelineAndAdapters runs before syncRuntimeMedia),
        // so el.volume reflects the animated value — trust it rather than falling
        // back to data-volume, which would clobber the GSAP-seeked position.
        //
        // Except above unity. `el.volume` is spec-bound to [0,1], so it cannot
        // represent an authored boost, and reading it back can only lose the
        // gain. Without this, a boosted clip opened at 0 dB for one tick and
        // then jumped once the unchanged-since-last-tick branch below took over
        // — audible, and invisible to any test that ticks more than once.
        authorVolume = fallbackAuthorVolume > 1 ? fallbackAuthorVolume : currentElementVolume;
      } else if (Math.abs(currentElementVolume - previousRuntimeVolume) > 0.0001) {
        // GSAP (or user code) changed el.volume between ticks — track it.
        //
        // Unity-capped on purpose, and it is not a hole in the ceiling: this
        // reads back through `el.volume`, which the spec pins to [0,1], so it
        // cannot observe an above-unity value however wide the clamp gets. A
        // clip whose volume is actually animated takes the probed-keyframes
        // branch above, which carries the authored gain unclamped; this branch
        // is the fallback for elements no probe ran on.
        authorVolume = currentElementVolume;
      } else {
        // Volume unchanged since last tick — use data-volume as the baseline.
        authorVolume = fallbackAuthorVolume;
      }

      // Clip-local fade on top of the resolved level, matching render's afade-after-volume.
      const unfadedVolume = authorVolume;
      const fades = clip.fades ?? NO_FADES;
      if (fades.fadeIn > 0 || fades.fadeOut > 0) {
        authorVolume *= fadeGain(
          params.timeSeconds - origin,
          clip.duration + clip.start - origin,
          fades,
        );
      }

      // A data-hidden ancestor is silent in the export (audioMixer.ts drops
      // it), so preview matches. Folded into the per-tick volume, not
      // el.muted (RULES trap: el.muted is the transport's ownership flag).
      const hidden = isSilencedByHidden(el);
      const effectiveVolume = hidden ? 0 : clampVolume(authorVolume * userVol);
      const preserveProbeVolume =
        unfadedVolume !== authorVolume &&
        typeof window !== "undefined" &&
        (window as { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown }).__HF_EXPORT_RENDER_SEEK_CONFIG !=
          null;
      if (!preserveProbeVolume) {
        if (!volumeLocked && Math.abs(el.volume - effectiveVolume) > 1e-6)
          setRuntimeVolume(el, effectiveVolume);
        lastRuntimeAppliedVolume.set(el, effectiveVolume);
      }
      if (unfadedVolume === authorVolume)
        params.onElementVolume?.(el, effectiveVolume, authorVolume, preFxGain);
      else params.onElementVolume?.(el, effectiveVolume, authorVolume, preFxGain, unfadedVolume);
      // Mute only when force-muted or the transport owns this element; an unclaimed
      // track stays audible via the HTMLMedia fallback.
      const mutedElsewhere = forceMuteAll || params.isWebAudioOwned?.(el) === true;
      if (mutedElsewhere && !el.muted) el.muted = true;
      // Only a level that stays 0: without a tap, a fade or an envelope that passes through 0 would stay silent.
      const staysSilent =
        volumeLocked && (hidden || userVol === 0 || (fallbackAuthorVolume === 0 && !tweened));
      if (staysSilent) {
        if (!el.muted || (forceMuteAll && !el.defaultMuted)) markMutedForVolume(el, true);
        el.muted = true;
      } else if (!mutedElsewhere && isMutedForVolume(el) && maySoundAgain(el)) {
        if (!soundsAgain(el)) params.onAutoplayBlocked?.();
      }
      // Ensure full preload for every active media element. Streaming
      // formats (MP3) may arrive with preload="metadata", which only
      // buffers the first few seconds and causes seeks to silently fail
      // past the buffered range. Setting this on every tick is cheap
      // (no-op when already "auto") and catches elements whose preload
      // was overridden after init.ts set it.
      if (el.preload !== "auto" && !isRenderFrameVideo(el)) setRuntimePreload(el, "auto");
      if (!params.playing && ownsPausedVideoTime(el)) {
        if (!el.paused) el.pause();
        continue;
      }
      // Per-element rate × global transport rate
      const baseRate = rateAt(clipRate, params.timeSeconds - origin) * params.playbackRate;
      // Too slow for the browser to play: kept paused and stepped onto the playhead by seeks.
      const playing = params.playing && baseRate >= MIN_NATIVE_PLAYBACK_RATE;
      // Drift correction — three tiers:
      //
      // 1. Hard sync (0.5s): first tick, timeline jumps (scrub), catastrophic
      //    drift (>3s). Unconditional seek — accepts brief rebuffer cost.
      //    Forcing el.currentTime every frame causes audible seek hiccups
      //    (readyState drops briefly), so we only hard-seek when necessary.
      //
      // 2. Strict sync (40ms, 2 consecutive samples): catches accumulated
      //    drift from pause/play toggling or browser media pipeline latency.
      //    Offset-stabilization guard (4ms/tick) prevents false corrections
      //    during initial buffering where offset grows naturally.
      //
      // 3. Force sync (20ms): on play/pause/seek/rate transitions, correct
      //    any drift >20ms immediately via the forceSync one-shot flag.
      //
      // The first tick a clip is active has no previous offset to compare —
      // treated as hard resync so sub-compositions with non-zero mediaStart
      // land on the right frame.
      const STRICT_REQUIRED_SAMPLES = 2;

      const currentElTime = el.currentTime || 0;
      const nativeLoopLap =
        clip.loop &&
        clip.mediaStart === 0 &&
        clip.sourceDuration != null &&
        params.playing &&
        !el.paused
          ? clip.sourceDuration
          : 0;
      const offsetWithLaps = relTime - currentElTime;
      const offset =
        nativeLoopLap > 0
          ? offsetWithLaps - Math.round(offsetWithLaps / nativeLoopLap) * nativeLoopLap
          : offsetWithLaps;
      const drift = Math.abs(offset);
      const prevOffset = lastOffset.get(el);
      lastOffset.set(el, offset);
      const firstTickOfClip = prevOffset === undefined;
      const offsetJumped = !firstTickOfClip && Math.abs(offset - prevOffset!) > 0.5;
      const webkitAudio = el.tagName === "AUDIO" && isWebKit();
      const frozenFor = webkitAudio ? frozenAudioFor(el, currentElTime, params.timeSeconds) : 0;
      const catastrophicDrift =
        drift > (webkitAudio ? WEBKIT_STUCK_AUDIO_SECONDS : 3) ||
        frozenFor >= WEBKIT_FROZEN_AUDIO_SECONDS;
      // A short audio clip can leave its native element paused just before EOF.
      // When the timeline re-enters the clip, rewind stale forward state at the
      // strict threshold; do not force cold audio forward while it buffers.
      const staleAudioOnFirstTick =
        el.tagName === "AUDIO" &&
        firstTickOfClip &&
        currentElTime - relTime > MEDIA_SYNC_TOLERANCE_SECONDS;
      const hardSync =
        (isHeldVideoTail && drift > 0.001) ||
        (el.ended && canSeekEndedMediaBackward && drift > 0.001) ||
        staleAudioOnFirstTick ||
        (drift > MEDIA_HARD_SYNC_SECONDS && (firstTickOfClip || offsetJumped || catastrophicDrift));
      // Seeking playing media resets a video's decoder (a ~150ms freeze that loops into a
      // seek→freeze→drift→seek stutter) and jumps sounding audio (a click). So playing media skips
      // strict and force sync and is steered by rate; hard sync (>0.5s) and audio past its steer
      // limit seek. A paused transport pauses it below, so a seek that pauses mid-playback lands it.
      if (el.tagName === "VIDEO" && !isHeldVideoTail) {
        const outPoint = mediaSourceTimeAt(clip, clip.end);
        const watched = reportsFrames(el);
        if (watched && playing && !clip.loop && !el.paused) watchOutPoint(el, outPoint);
        const atOutPoint = heldAtOutPoint.get(el) === outPoint;
        // A loop's playhead wraps before its element, so its offset jumps by a lap: steering owns loops.
        const ahead =
          !clip.loop &&
          (offset < -VIDEO_LEAD_HOLD_SECONDS ||
            atOutPoint ||
            currentElTime >= outPointHoldTime(el, outPoint, watched));
        if (!playing || (!ahead && offset >= -MEDIA_SYNC_TOLERANCE_SECONDS)) heldAhead.delete(el);
        else if (ahead && (!el.paused || atOutPoint)) {
          heldAhead.add(el);
          if (!el.paused) el.pause();
        }
      }
      const holdingAhead = heldAhead.has(el);
      const isPlayingMedia = !el.paused && playing;
      if (isPlayingMedia) learnVideoStartLatency(el, params.timeSeconds, offset, baseRate);
      // Only apply strict sync when offset has stabilized (not growing).
      // During initial buffering, offset grows ~16ms/tick as the timeline
      // advances while media stays at 0. Accumulated drift from pause/play
      // toggling shows up as a stable, non-zero offset (delta near 0).
      const heldBelowFloor = params.playing && !playing;
      const offsetStabilized =
        heldBelowFloor || (prevOffset !== undefined && Math.abs(offset - prevOffset) < 0.004);
      let strictSync = false;
      if (
        !isPlayingMedia &&
        !params.keepLateMedia &&
        !holdingAhead &&
        !hardSync &&
        !firstTickOfClip &&
        offsetStabilized &&
        drift > MEDIA_SYNC_TOLERANCE_SECONDS
      ) {
        const samples = (strictDriftSamples.get(el) ?? 0) + 1;
        strictDriftSamples.set(el, samples);
        if (samples >= STRICT_REQUIRED_SAMPLES) {
          strictSync = true;
          strictDriftSamples.set(el, 0);
        }
      } else if (drift <= MEDIA_SYNC_TOLERANCE_SECONDS) {
        strictDriftSamples.set(el, 0);
      }
      const forceSync = !isPlayingMedia && !holdingAhead && params.forceSync && drift > 0.02;
      const steered =
        isPlayingMedia && !hardSync ? steerMedia(el, offset, baseRate, offsetStabilized) : null;
      const steerSeeks = steered?.seek === true;
      const dipped = steerSeeks && params.seekUnderDip?.(el, relTime) === true;
      try {
        // A hard sync lands the element on the playhead, so its pre-seek offset says nothing.
        if (!steered) forgetSteering(el);
        const rate = Math.max(MIN_NATIVE_PLAYBACK_RATE, steered?.rate ?? baseRate);
        // Some engines read a rate back at lower precision; an equal-enough rate is not rewritten.
        if (Math.abs(el.playbackRate - rate) > 1e-6) el.playbackRate = rate;
      } catch (err) {
        // ignore unsupported playbackRate
        swallow("runtime.media.site1", err);
      }
      const heldTail = heldTailSeekedTo.get(el);
      // Only while playing: a paused pass (a seek, a render's prepare) always lands the frame it asks for.
      const tailSettled =
        isHeldVideoTail &&
        params.playing &&
        heldTail?.target === relTime &&
        Math.abs(el.currentTime - heldTail.landed) < HELD_TAIL_MOVED_SECONDS;
      if (!tailSettled && (hardSync || strictSync || forceSync || (steerSeeks && !dipped))) {
        // Skip the per-tick seek (and the `el.load()` drift-recovery retry
        // below) for `<video>` elements that have a sibling
        // `<img id="__render_frame_<id>__">`. The sibling is created only
        // by the producer's frame-injection pipeline during render — its
        // presence means the visual is painted from the `<img>` and the
        // `<video>` is `visibility: hidden`. Audio is mixed by ffmpeg from
        // source files in `runAudioStage`, never via Chrome's in-browser
        // audio path. So the `<video>`'s `currentTime` has no observable
        // effect during render, and the per-tick set just kicks Chrome's
        // media pipeline for nothing. Preview is unaffected (the sibling
        // only exists during render).
        const skipForInjectedVideo = el.tagName === "VIDEO" && !!findInjectedRenderFrame(el);
        if (!skipForInjectedVideo) {
          let moved = true;
          try {
            moved = seekMediaElement(el, relTime);
          } catch (err) {
            swallow("runtime.media.site2", err);
          }
          if (isHeldVideoTail)
            heldTailSeekedTo.set(el, { target: relTime, landed: el.currentTime });
          else heldTailSeekedTo.delete(el);
          if (moved && Math.abs(el.currentTime - relTime) > 0.5 && !seekLoadRetried.has(el)) {
            seekLoadRetried.add(el);
            runtimeLoad(el);
            try {
              seekMediaElement(el, relTime);
            } catch (err) {
              swallow("runtime.media.site3", err);
            }
          }
          holdSeekBarrierUntilVideoLands(el, relTime);
          markMediaRestarted(el);
        }
        playRequested.delete(el);
        heldAhead.delete(el);
        forgetOutPoint(el);
        videoStarts.delete(el);
      } else if (!playing) {
        holdSeekBarrierUntilVideoLands(el, relTime);
      }
      if (isHeldVideoTail) {
        if (!el.paused) el.pause();
      } else if (
        playing &&
        !heldAhead.has(el) &&
        params.clockAdvancing !== false &&
        el.paused &&
        !playRequested.has(el) &&
        !isUnplayable(el)
      ) {
        // `HTMLMediaElement.play()` is spec'd to queue playback and resolve
        // once enough data is buffered, so we can unconditionally call it —
        // no need to gate on `readyState` or defer to a `canplay` listener.
        //
        // The old `readyState < HAVE_FUTURE_DATA` branch called `el.load()`
        // inside the listener, which *aborts* the in-flight fetch that
        // `bindMediaMetadataListeners` already started at init time and
        // restarts from zero. On slow networks this delayed playback by
        // seconds. The canplay listener was also racey — the event could
        // fire between `load()` and `addEventListener` attachment, wedging
        // the element waiting for a callback that never came.
        markPlayRequested(el);
        markMediaRestarted(el);
        if (isNonLoopVideo)
          videoStarts.set(el, {
            weight: startWeight,
            offset: relTime - (el.currentTime || 0),
            lead: Math.max(0, clip.start - params.timeSeconds) / params.playbackRate,
            at: Math.max(params.timeSeconds, clip.start) + 0.25 * params.playbackRate,
          });
        void playInPage(el).catch((err: unknown) => {
          // If play() rejects — e.g. autoplay blocked, element removed
          // mid-flight — drop the in-flight flag so a future sync tick can
          // retry rather than getting stuck waiting for `playing`/`pause`.
          playRequested.delete(el);
          // `NotAllowedError` is the autoplay-gating browser response when
          // the iframe has no user activation. Signal the parent exactly
          // once so it can promote to parent-frame audio proxies. Retries
          // here would be pointless — nothing the runtime does fixes it.
          const name =
            err && typeof err === "object" && "name" in err
              ? String((err as { name?: unknown }).name ?? "")
              : "";
          if (name === "NotAllowedError") {
            // The picture can still play on, without the sound given back here.
            if (unmutedHere.delete(el) && !el.muted) silenceUntilTap(el);
            else noteRefusal(el);
            params.onAutoplayBlocked?.();
          }
        });
      } else if (!playing && !el.paused) {
        el.pause();
      }
      continue;
    }
    // Drop drift state when the element is not playable. If native audio EOF
    // arrived slightly before the authored boundary, preserve only its desired
    // source time while the transport remains inside that boundary. Otherwise
    // the next poll would mistake the cleared baseline for a fresh activation
    // and replay the tail. A real backward seek still decreases relTime, and a
    // true outside-window transition clears every baseline as before.
    const remainsInsideAuthoredWindow = isInClipWindow(params.timeSeconds, clip.start, clip.end);
    evictMediaSyncState(el);
    if (remainsInsideAuthoredWindow) lastRelativeTime.set(el, relTime);
    if (!el.paused) el.pause();
    prepareUpcomingMedia(clip, params.timeSeconds, params.playing, params.playbackRate);
  }
}
