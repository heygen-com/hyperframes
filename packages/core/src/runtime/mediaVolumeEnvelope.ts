import { setRuntimeVolume } from "./runtimeVolume";
import type { RuntimeTimelineChildLike, RuntimeTimelineLike } from "./types";
import { clampAudioGain, withUnclampedVolume } from "../audioGain.js";
import { parseStrictFiniteTimingNumber } from "./playbackRate";
import { createRuntimeStartTimeResolver } from "./startResolver";
import { isMediaElement } from "./domRealm";
import { showHiddenClips } from "./timedClipHide";

/**
 * Shared volume-automation utilities used by both the renderer (offline PCM
 * baking in audioVolumeEnvelope.ts) and the preview runtime (per-tick gain
 * applied in syncRuntimeMedia).
 *
 * Keeping the two concerns in one place ensures preview and render derive the
 * envelope from the same logic and the same probe samples.
 */

export interface VolumeKeyframe {
  time: number;
  volume: number;
}

/**
 * Normalise raw keyframes to track-relative seconds: subtract `trackStart`,
 * clamp to [0,1], sort, de-duplicate, and prepend a `baseVolume` anchor at
 * t=0 when the first keyframe starts after the clip's begin.
 *
 * Returns an empty array when all keyframes are invalid — the caller should
 * treat an empty envelope as "no automation, use static volume."
 */
export function normaliseEnvelope(
  keyframes: VolumeKeyframe[],
  trackStart: number,
  baseVolume: number,
): VolumeKeyframe[] {
  const points = keyframes
    .filter((k) => Number.isFinite(k.time) && Number.isFinite(k.volume))
    .map((k) => ({
      time: Math.max(0, k.time - trackStart),
      volume: clampAudioGain(k.volume),
    }))
    .sort((a, b) => a.time - b.time);

  const deduped: VolumeKeyframe[] = [];
  for (const point of points) {
    const previous = deduped.at(-1);
    if (previous && Math.abs(previous.time - point.time) < 1e-9) {
      previous.volume = point.volume;
    } else {
      deduped.push(point);
    }
  }

  if (deduped.length === 0) return deduped;
  if (deduped[0]!.time > 0) {
    deduped.unshift({ time: 0, volume: clampAudioGain(baseVolume) });
  }
  return deduped;
}

/**
 * Linearly interpolate the gain at time `t` (track-relative seconds) from a
 * normalised envelope produced by `normaliseEnvelope`. Returns 1 when the
 * envelope is empty.
 */
export function interpolateVolumeGain(envelope: VolumeKeyframe[], t: number): number {
  if (envelope.length === 0) return 1;

  let segment = 0;
  // The PCM baker intentionally inlines this lookup with a monotonic cursor
  // because calling this preview-oriented helper per sample would be O(N×M).
  // fallow-ignore-next-line code-duplication
  while (segment < envelope.length - 2 && t >= envelope[segment + 1]!.time) {
    segment += 1;
  }

  const a = envelope[segment]!;
  const b = envelope[segment + 1] ?? a;
  const span = b.time - a.time;
  const progress = span <= 0 ? 0 : Math.min(1, Math.max(0, (t - a.time) / span));
  return a.volume + (b.volume - a.volume) * progress;
}

function recordVolumeSample(
  keyframes: VolumeKeyframe[],
  previousSample: VolumeKeyframe | undefined,
  sample: VolumeKeyframe,
  isFinalSample: boolean,
): void {
  const last = keyframes.at(-1);
  if (!last || Math.abs(last.volume - sample.volume) > 0.0001) {
    // Change-only compression must retain the preceding real sample so a
    // flat run stays flat instead of being interpolated into the next value.
    // During a continuous ramp, that sample is already the last keyframe.
    if (last && previousSample && previousSample.time > last.time) {
      keyframes.push(previousSample);
    }
    keyframes.push(sample);
  } else if (isFinalSample && sample.time > last.time) {
    keyframes.push(sample);
  }
}

function parseVolumeNumber(value: string | undefined): number | undefined {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) ? parsed : undefined;
}

interface ProbeWindow {
  start: number;
  end: number;
  staticVolume: number;
}

function resolveVolumeProbeWindow(
  el: HTMLAudioElement | HTMLVideoElement,
  compositionDuration: number,
): ProbeWindow {
  // Probe samples are stamped with ROOT-timeline seek times, and
  // `normaliseEnvelope` rebases them by this start — so it has to be the same
  // absolute start the transport plays the clip at. Reading `data-start`
  // directly gave a composition-local value, which put a nested clip's whole
  // envelope at the wrong origin.
  const start = createRuntimeStartTimeResolver({
    timelineRegistry: (window as Window & { __timelines?: Record<string, RuntimeTimelineLike> })
      .__timelines,
    includeAuthoredTimingAttrs: true,
  }).resolveMediaStartForElement(el);
  const endAttr = parseStrictFiniteTimingNumber(el.dataset.end) ?? undefined;
  const durAttr = parseStrictFiniteTimingNumber(el.dataset.duration) ?? undefined;
  let end = compositionDuration;
  if (durAttr !== undefined && durAttr > 0) {
    end = start + durAttr;
  } else if (endAttr !== undefined && endAttr > start) {
    end = endAttr;
  }
  const staticAttr = parseVolumeNumber(el.dataset.volume) ?? 1;
  return { start, end, staticVolume: clampAudioGain(staticAttr) };
}

/**
 * Probe a single media element's volume automation by seeking a GSAP timeline
 * through the element's active window.
 *
 * Runs synchronously in the browser. The timeline is left at its current
 * position after the probe (the next transport tick re-seeks it to `t`).
 *
 * Returns null when the element has no detectable automation (volume never
 * changes from its initial `data-volume` value).
 */
export function probeElementVolumeKeyframes(
  el: HTMLAudioElement | HTMLVideoElement,
  seekTimeline: (t: number) => void,
  compositionDuration: number,
  sampleFps: number,
): VolumeKeyframe[] | null {
  return probeKeyframesInWindow(
    el,
    seekTimeline,
    compositionDuration,
    sampleFps,
    resolveVolumeProbeWindow(el, compositionDuration),
  );
}

/** Sampling half of the probe, given an already-resolved window. Split out so
 *  `probeAndCacheElementVolume` resolves that window ONCE and reuses it for the
 *  envelope rebase, instead of deriving the same start twice per element. */
function probeKeyframesInWindow(
  el: HTMLAudioElement | HTMLVideoElement,
  seekTimeline: (t: number) => void,
  compositionDuration: number,
  sampleFps: number,
  { start, end, staticVolume }: ProbeWindow,
): VolumeKeyframe[] | null {
  const step = 1 / Math.min(60, Math.max(1, sampleFps));
  const sampleStart = Math.max(0, start);
  const sampleEnd = Math.min(compositionDuration, end);

  const keyframes: VolumeKeyframe[] = withUnclampedVolume(el, () => {
    // Reset to data-volume so GSAP captures the correct FROM value. Above
    // unity that only survives because the shadow accessor is installed.
    setRuntimeVolume(el, staticVolume);

    const samples: VolumeKeyframe[] = [];
    let previousSample: VolumeKeyframe | undefined;
    for (let t = sampleStart; t <= sampleEnd + 1e-6; t = Math.min(sampleEnd, t + step)) {
      seekTimeline(t);
      const raw = Number(el.volume);
      if (Number.isFinite(raw)) {
        const sample = {
          time: Number(t.toFixed(6)),
          volume: Number(clampAudioGain(raw).toFixed(6)),
        };
        recordVolumeSample(samples, previousSample, sample, t === sampleEnd);
        previousSample = sample;
      }
      if (t === sampleEnd) break;
    }
    return samples;
  });

  const hasAutomation = keyframes.some((kf) => Math.abs(kf.volume - staticVolume) > 0.0001);
  return hasAutomation ? keyframes : null;
}

export type RuntimeTimelineRef = Partial<
  Pick<RuntimeTimelineLike, "totalTime" | "seek" | "getChildren">
>;

export interface VolumeProbeOptions {
  /**
   * Render/probe pages must not sample the live visual timeline during runtime
   * initialization. The producer discovers audio automation in its own
   * isolated pass and bakes it before frame capture, so seeking here is both
   * redundant and capable of materializing future zero-duration GSAP state.
   *
   * Preview callers omit this option and retain live automation discovery.
   */
  allowLiveTimelineSeek?: boolean;
  movers?: () => VolumeMovers;
}

function namesKey(vars: unknown, matches: (key: string) => boolean, depth = 0): boolean {
  if (depth > 3 || vars === null || typeof vars !== "object") return false;
  if (Array.isArray(vars)) return vars.some((item) => namesKey(item, matches, depth + 1));
  if (Object.getPrototypeOf(vars) !== Object.prototype) return false;
  return Object.entries(vars).some(
    ([key, value]) => matches(key) || namesKey(value, matches, depth + 1),
  );
}

const isDomNode = (target: unknown): boolean =>
  typeof (target as { nodeType?: unknown } | null)?.nodeType === "number";

function descriptorOf(target: unknown, key: string): PropertyDescriptor | undefined {
  for (let o = Object(target); o; o = Object.getPrototypeOf(o)) {
    const descriptor = Object.getOwnPropertyDescriptor(o, key);
    if (descriptor) return descriptor;
  }
  return undefined;
}

const hasSetter = (target: unknown, key: string): boolean =>
  typeof descriptorOf(target, key)?.set === "function";

export interface VolumeMovers {
  elements: Set<unknown>;
  unknown: boolean;
}

type TimedChild = RuntimeTimelineChildLike & {
  endTime?: (includeRepeats?: boolean) => number;
  timeScale?: () => number;
  parent?: TimedChild;
};

// Points per setter tween. Times snap to the sweep's own 60 per second, so one pass never seeks more
// than today's sweep of a single element over the same span.
const SETTER_TWEEN_POINTS = 16;
const SAMPLE_RATE = 60;

type Span = { start: number; length: number };

/** A span in a timeline's own time, mapped into its parent's; null when the timeline's timing can't be read. */
function inParentTime(span: Span, timeline: TimedChild | undefined): Span | null {
  if (typeof timeline?.startTime !== "function" || typeof timeline.timeScale !== "function")
    return null;
  const scale = timeline.timeScale();
  if (!(scale > 0)) return null;
  return { start: timeline.startTime() + span.start / scale, length: span.length / scale };
}

/**
 * A tween's start and length in the root timeline's time, or null if its timing can't be read. A repeating parent
 * is mapped by its first pass, which is enough to see a setter write.
 */
function rootSpan(tween: TimedChild, root: unknown): Span | null {
  if (typeof tween.startTime !== "function" || typeof tween.endTime !== "function") return null;
  let span: Span | null = {
    start: tween.startTime(),
    length: tween.endTime(true) - tween.startTime(),
  };
  for (let parent = tween.parent; span && parent !== root; parent = parent?.parent) {
    span = inParentTime(span, parent);
  }
  return span && Number.isFinite(span.start) && Number.isFinite(span.length) ? span : null;
}

/** The root-timeline times to sample every setter tween at, ascending, or null if a tween's timing can't be read. */
function setterSampleTimes(tweens: Iterable<TimedChild>, root: unknown): number[] | null {
  const times = new Set<number>();
  for (const tween of tweens) {
    const span = rootSpan(tween, root);
    if (!span) return null;
    const { start, length } = span;
    for (let i = 0; i < SETTER_TWEEN_POINTS; i++) {
      const at = start + (length * i) / (SETTER_TWEEN_POINTS - 1);
      times.add(Math.max(0, Math.round(at * SAMPLE_RATE) / SAMPLE_RATE));
    }
  }
  return [...times].sort((a, b) => a - b);
}

/** Calls `onWrite` with each element whose volume is written until the returned function is called. */
function watchVolumeWrites(
  media: Iterable<HTMLMediaElement>,
  onWrite: (el: HTMLMediaElement) => void,
): () => void {
  const watched: HTMLMediaElement[] = [];
  const unwatch = () => {
    for (const el of watched) delete (el as { volume?: number }).volume;
  };
  try {
    for (const el of media) {
      const base = descriptorOf(el, "volume");
      if (Object.hasOwn(el, "volume") || !base?.get || !base.set) {
        throw new Error("volume is not the element's own setter");
      }
      Object.defineProperty(el, "volume", {
        configurable: true,
        get: () => base.get!.call(el),
        set: (value: number) => {
          onWrite(el);
          base.set!.call(el, value);
        },
      });
      watched.push(el);
    }
  } catch (error) {
    unwatch();
    throw error;
  }
  return unwatch;
}

const seekTimeline = (timeline: RuntimeTimelineRef, t: number) => {
  try {
    if (typeof timeline.totalTime === "function") {
      timeline.totalTime(t, true);
    } else if (typeof timeline.seek === "function") {
      timeline.seek(t, true);
    }
  } catch {
    // ignore seek failures during probe
  }
};

const playheadOf = (timeline: RuntimeTimelineRef): number =>
  typeof timeline.totalTime === "function"
    ? Number(timeline.totalTime())
    : typeof timeline.seek === "function"
      ? Number(timeline.seek())
      : 0;

function withHiddenClipsShown<T>(run: () => T): T {
  const restoreHiddenClips = showHiddenClips();
  try {
    return run();
  } finally {
    restoreHiddenClips();
  }
}

/**
 * Adds every media element a setter tween writes the volume of to `into`, from one ordered pass of
 * whole-timeline seeks. False when the tweens' timing can't be read.
 */
function addSetterWriters(
  timeline: RuntimeTimelineRef,
  tweens: Iterable<TimedChild>,
  media: Iterable<HTMLMediaElement>,
  into: Set<unknown>,
): boolean {
  const times = setterSampleTimes(tweens, timeline);
  if (!times) return false;
  const playhead = playheadOf(timeline);
  const unwatch = watchVolumeWrites(media, (el) => into.add(el));
  try {
    withHiddenClipsShown(() => {
      try {
        for (const t of times) seekTimeline(timeline, t);
      } finally {
        if (Number.isFinite(playhead)) seekTimeline(timeline, playhead);
      }
    });
  } finally {
    unwatch();
  }
  return true;
}

/** Adds the elements a tween names volume on to `elements`, and a setter tween to `setterTweens`. */
function sortTween(tween: TimedChild, elements: Set<unknown>, setterTweens: Set<TimedChild>): void {
  for (const target of tween.targets?.() ?? []) {
    if (isDomNode(target)) {
      if (namesKey(tween.vars, (key) => key === "volume")) elements.add(target);
    } else if (namesKey(tween.vars, (key) => hasSetter(target, key))) {
      setterTweens.add(tween);
    }
  }
}

/**
 * The media elements the timeline can move the volume of. A setter tween on a plain object may write
 * an element's volume, so `media` is watched while those tweens are sampled.
 */
export function volumeMoversOf(
  timeline: RuntimeTimelineRef,
  media: Iterable<HTMLMediaElement> = [],
): VolumeMovers {
  const unknown: VolumeMovers = { elements: new Set(), unknown: true };
  if (typeof timeline.getChildren !== "function") return unknown;
  try {
    const movers: VolumeMovers = { elements: new Set(), unknown: false };
    const setterTweens = new Set<TimedChild>();
    for (const tween of timeline.getChildren(true, true, false)) {
      sortTween(tween, movers.elements, setterTweens);
    }
    if (
      setterTweens.size > 0 &&
      !addSetterWriters(timeline, setterTweens, media, movers.elements)
    ) {
      return unknown;
    }
    return movers;
  } catch {
    return unknown;
  }
}

const canMoveVolume = (movers: VolumeMovers, el: HTMLMediaElement): boolean =>
  movers.unknown || movers.elements.has(el);

/**
 * Probe a media element and, if volume automation is detected, store a
 * NORMALISED envelope in `cache`. Safe to call with a null timeline — returns
 * early.
 *
 * `probeElementVolumeKeyframes` stamps each keyframe with the timeline seek
 * time it was sampled at. Everything downstream of this cache — like the
 * renderer's PCM baker — indexes an envelope by track-relative seconds, so the
 * rebase belongs here, at the one point that fills the cache, rather than at
 * each read.
 */
export function probeAndCacheElementVolume(
  mediaEl: HTMLMediaElement,
  timeline: RuntimeTimelineRef | null | undefined,
  compositionDuration: number,
  cache: WeakMap<HTMLMediaElement, VolumeKeyframe[]>,
  options: VolumeProbeOptions = {},
): void {
  if (options.allowLiveTimelineSeek === false) return;
  if (!timeline) return;
  if (!isMediaElement(mediaEl)) return;
  if (compositionDuration <= 0) return;
  // Sampling is ~60 whole-timeline seeks per second of clip, paid again on every rebind.
  if (!canMoveVolume(options.movers?.() ?? volumeMoversOf(timeline, [mediaEl]), mediaEl)) return;

  const seekFn = (t: number) => seekTimeline(timeline, t);
  // Sampling seeks the live timeline through the entire composition. Preserve
  // its playhead so the probe cannot perturb the first rendered frame (or any
  // user scrub in the preview).
  const originalTime = playheadOf(timeline);
  const probeWindow = resolveVolumeProbeWindow(mediaEl, compositionDuration);
  const keyframes = withHiddenClipsShown(() => {
    try {
      return probeKeyframesInWindow(mediaEl, seekFn, compositionDuration, 60, probeWindow);
    } finally {
      if (Number.isFinite(originalTime)) seekFn(originalTime);
    }
  });
  if (keyframes) {
    const envelope = normaliseEnvelope(keyframes, probeWindow.start, probeWindow.staticVolume);
    if (envelope.length > 0) cache.set(mediaEl, envelope);
  }
}
