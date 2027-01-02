import { browserReadyState } from "./mediaClock";
import { readAudioGroupVolume, resolveMemberGroupElement } from "../audioGroups";
import { postRuntimeMessage } from "./bridge";
import { isInClipWindow } from "./clipWindow";
import { isVideoElement } from "./domRealm";
import { mediaSourceTimeAt, mediaTimeOffset } from "./media";
import { sourceFactsOfSrc } from "./mediaSourceLookup";
import { unproxiedSrc } from "./proxySrc";
import { wallSetTimeout } from "./wallClock";
import type {
  PreviewSizeBuckets,
  PreviewStuckCause,
  PreviewTrouble,
  PreviewUnheardCause,
  RuntimeMediaClip,
} from "./types";

/** Every number of the rule lives here. */
export const PREVIEW_TROUBLE = {
  stuckAfterMs: 2000,
  driftSeconds: 0.25,
  /** One tick never speaks for more than this, so a page that slept adds no time. */
  maxStepMs: 250,
  reportEveryMs: 1000,
  unheardAfterMs: 500,
  stalledAfterMs: 250,
} as const;

/** Why a clip has no file while it is due: held for its lighter copy. */
export type HeldReason = "copy" | null;

export type TroubleTick = {
  nowMs: number;
  filmTime: number;
  playing: boolean;
  clips: readonly RuntimeMediaClip[];
  /** The first clip playback is holding for, if any. */
  waitingOn: HTMLMediaElement | undefined;
  heldReason: (el: HTMLMediaElement) => HeldReason;
  /** WebAudio or a parent composition plays this element's sound, so a paused element is not silence. */
  soundElsewhere: (el: HTMLMediaElement) => boolean;
  /** The audio graph this element's sound depends on, null when the element sounds on its own. */
  audioGraph: (el: HTMLMediaElement) => AudioGraphOf | null;
  /** The runtime means this element to be heard here: preview not muted or at volume 0, no parent plays it. */
  localSound: (el: HTMLMediaElement) => boolean;
};

export type AudioGraphOf = { context: BaseAudioContext; routed: boolean; buffered: boolean };

const HAVE_CURRENT_DATA = 2;
const MB = 1024 * 1024;
const ERROR_CODES = ["aborted", "network", "decode", "unsupported"] as const;

const buckets = (): PreviewSizeBuckets => ({
  under_100mb: 0,
  to_1gb: 0,
  to_4gb: 0,
  over_4gb: 0,
  unknown: 0,
});

type Unheard = Record<PreviewUnheardCause, number>;
const noUnheard = (): Unheard => ({
  suspended: 0,
  interrupted: 0,
  closed: 0,
  stalled: 0,
  unrouted: 0,
});

type Counted = PreviewTrouble & { unheardOn: Unheard };

const fresh = (): Counted => ({
  blankMs: 0,
  blankClips: 0,
  silentMs: 0,
  silentClips: 0,
  stuckEpisodes: 0,
  stuckMs: 0,
  stuckOn: { copy: 0, buffering: 0, seeking: 0, no_src: 0, other: 0 },
  driftEpisodes: 0,
  driftMaxMs: 0,
  mediaErrors: { aborted: 0, network: 0, decode: 0, unsupported: 0 },
  copiesFailed: buckets(),
  copiesAbandoned: buckets(),
  copiesLate: buckets(),
  unheardOn: noUnheard(),
});

let trouble = fresh();
let last: { nowMs: number; filmTime: number } | null = null;
let stuckSince: number | null = null;
let stuckCounted = false;
let blank = new WeakSet<HTMLMediaElement>();
let silent = new WeakSet<HTMLMediaElement>();
let drifting = new WeakSet<HTMLMediaElement>();
let copyMaking = new WeakSet<HTMLMediaElement>();
let copyEnded = new WeakSet<HTMLMediaElement>();
let clipEnds = new WeakMap<HTMLMediaElement, number>();
type Gap = { tick: number; at: number; held: Unheard | null };
let unheard = new WeakMap<HTMLMediaElement, Gap>();
let ticks = 0;
type GraphClock = { context: BaseAudioContext; time: number; movedAt: number; at: number };
let graphClock: GraphClock | null = null;
let dirty = false;
let timer: ReturnType<typeof setTimeout> | undefined;

/** For tests: forget everything counted. */
export function resetPreviewTrouble(): void {
  trouble = fresh();
  last = null;
  stuckSince = null;
  stuckCounted = false;
  blank = new WeakSet();
  silent = new WeakSet();
  drifting = new WeakSet();
  copyMaking = new WeakSet();
  copyEnded = new WeakSet();
  clipEnds = new WeakMap();
  unheard = new WeakMap();
  ticks = 0;
  graphClock = null;
  dirty = false;
  timer = undefined;
}

export const previewTrouble = (): PreviewTrouble => structuredClone(trouble);

function changed(): void {
  dirty = true;
  if (timer !== undefined) return;
  timer = wallSetTimeout(() => {
    timer = undefined;
    if (!dirty) return;
    dirty = false;
    postRuntimeMessage({
      source: "hf-preview",
      type: "preview-trouble",
      trouble: previewTrouble(),
    });
  }, PREVIEW_TROUBLE.reportEveryMs);
}

const factsOf = (el: HTMLMediaElement) => {
  const src = unproxiedSrc(el);
  return src === null ? null : sourceFactsOfSrc(src);
};

function sizeOf(el: HTMLMediaElement): keyof PreviewSizeBuckets {
  const bytes = factsOf(el)?.bytes;
  if (bytes === undefined) return "unknown";
  if (bytes < 100 * MB) return "under_100mb";
  if (bytes < 1024 * MB) return "to_1gb";
  return bytes < 4096 * MB ? "to_4gb" : "over_4gb";
}

const hasSound = (el: HTMLMediaElement) =>
  !el.defaultMuted && (!isVideoElement(el) || factsOf(el)?.hasAudio === true);

export const audibleHere = (
  preview: { bridgeMuted: boolean; mediaOutputMuted: boolean; bridgeVolume: number },
  parentPlays: boolean,
) => !preview.bridgeMuted && !preview.mediaOutputMuted && preview.bridgeVolume > 0 && !parentPlays;

/** The film means it to be heard: not at volume 0, not on a hidden track, not in a muted or zeroed group. */
function meantToSound(el: HTMLMediaElement): boolean {
  if (!hasSound(el) || parseFloat(el.dataset.volume ?? "1") === 0) return false;
  if (el.closest("[data-hidden]") !== null) return false;
  const group = resolveMemberGroupElement(el.ownerDocument, el);
  return !group || (!group.hasAttribute("data-hidden") && readAudioGroupVolume(group) !== 0);
}

function stuckCause(tick: TroubleTick): PreviewStuckCause {
  const el = tick.waitingOn;
  if (!el) return "other";
  const held = tick.heldReason(el);
  if (held) return held;
  if (el.getAttribute("src") === null && !el.currentSrc) return "no_src";
  return el.seeking ? "seeking" : "buffering";
}

function noteStuck(tick: TroubleTick, step: number): void {
  if (!last || tick.filmTime !== last.filmTime) {
    stuckSince = null;
    stuckCounted = false;
    return;
  }
  stuckSince ??= last.nowMs;
  if (stuckCounted) trouble.stuckMs += step;
  else if (tick.nowMs - stuckSince >= PREVIEW_TROUBLE.stuckAfterMs) {
    stuckCounted = true;
    trouble.stuckEpisodes += 1;
    trouble.stuckOn[stuckCause(tick)] += 1;
    trouble.stuckMs += Math.round(tick.nowMs - stuckSince);
  }
}

function noteClip(tick: TroubleTick, clip: RuntimeMediaClip, step: number): void {
  const held = tick.heldReason(clip.el);
  const { el } = clip;
  if (isVideoElement(el) && held) noteBlank(el, step);
  if ((held || el.paused) && hasSound(el) && !tick.soundElsewhere(el)) noteSilent(el, step);
  noteUnheard(tick, el, held || !tick.localSound(el) ? null : tick.audioGraph(el), step);
  noteDrift(tick, clip, held);
}

/** The running graph's clock as seen across samples; a hole in the samples starts it over. */
function sampleGraphClock(context: BaseAudioContext, nowMs: number): GraphClock {
  const was = graphClock;
  const goesOn =
    was?.context === context &&
    context.currentTime === was.time &&
    nowMs - was.at <= PREVIEW_TROUBLE.maxStepMs;
  return goesOn
    ? { ...was, at: nowMs }
    : { context, time: context.currentTime, movedAt: nowMs, at: nowMs };
}

function unheardCause(graph: AudioGraphOf, nowMs: number): PreviewUnheardCause | null {
  if (!graph.routed) return "unrouted";
  const { context } = graph;
  const state: string = context.state;
  if (state !== "running") graphClock = null;
  if (state === "interrupted" || state === "closed") return state;
  if (state !== "running") return "suspended";
  graphClock = sampleGraphClock(context, nowMs);
  return nowMs - graphClock.movedAt >= PREVIEW_TROUBLE.stalledAfterMs ? "stalled" : null;
}

function noteUnheard(
  tick: TroubleTick,
  el: HTMLMediaElement,
  graph: AudioGraphOf | null,
  step: number,
): void {
  const playing = graph !== null && (!el.paused || graph.buffered) && meantToSound(el);
  if (playing && graph.routed) trouble.audioRate = graph.context.sampleRate;
  const cause = playing ? unheardCause(graph, tick.nowMs) : null;
  if (cause) countUnheard(el, cause, tick.nowMs, step);
  else unheard.delete(el);
}

function gapGoesOn(was: Gap | undefined, nowMs: number): was is Gap {
  return was?.tick === ticks - 1 && nowMs - was.at <= PREVIEW_TROUBLE.maxStepMs;
}

function publishedOnceLong(held: Unheard): Unheard | null {
  const heldMs = Object.values(held).reduce((sum, ms) => sum + ms, 0);
  if (heldMs < PREVIEW_TROUBLE.unheardAfterMs) return held;
  for (const key of Object.keys(held) as PreviewUnheardCause[]) trouble.unheardOn[key] += held[key];
  return null;
}

function countUnheard(
  el: HTMLMediaElement,
  cause: PreviewUnheardCause,
  nowMs: number,
  step: number,
): void {
  const was = unheard.get(el);
  const goesOn = gapGoesOn(was, nowMs);
  const held = goesOn ? was.held : noUnheard();
  if (goesOn) (held ?? trouble.unheardOn)[cause] += step;
  unheard.set(el, { tick: ticks, at: nowMs, held: held && publishedOnceLong(held) });
}

function noteBlank(el: HTMLMediaElement, step: number): void {
  trouble.blankMs += step;
  if (!blank.has(el)) trouble.blankClips += 1;
  blank.add(el);
}

function noteSilent(el: HTMLMediaElement, step: number): void {
  trouble.silentMs += step;
  if (!silent.has(el)) trouble.silentClips += 1;
  silent.add(el);
}

function noteDrift(tick: TroubleTick, clip: RuntimeMediaClip, held: HeldReason): void {
  const { el } = clip;
  const drawing = isVideoElement(el) && !held && !el.paused && !el.seeking;
  const offset = mediaSourceTimeAt(clip, tick.filmTime) - el.currentTime;
  const off = Math.abs(mediaTimeOffset(clip, offset, tick.playing));
  if (
    !drawing ||
    browserReadyState(el) < HAVE_CURRENT_DATA ||
    off <= PREVIEW_TROUBLE.driftSeconds
  ) {
    drifting.delete(el);
    return;
  }
  if (!drifting.has(el)) trouble.driftEpisodes += 1;
  drifting.add(el);
  trouble.driftMaxMs = Math.max(trouble.driftMaxMs, Math.round(off * 1000));
}

/** One transport tick: what the clips in their window show and sound like while the film plays. */
export function noteTroubleTick(tick: TroubleTick): void {
  for (const clip of tick.clips) clipEnds.set(clip.el, clip.end);
  ticks += 1;
  if (!tick.playing) {
    last = stuckSince = null;
    stuckCounted = false;
    return;
  }
  const gap = last ? tick.nowMs - last.nowMs : 0;
  const step = Math.round(Math.max(0, Math.min(gap, PREVIEW_TROUBLE.maxStepMs)));
  const before = JSON.stringify(trouble);
  noteStuck(tick, step);
  for (const clip of tick.clips)
    if (isInClipWindow(tick.filmTime, clip.start, clip.end)) noteClip(tick, clip, step);
  last = { nowMs: tick.nowMs, filmTime: tick.filmTime };
  if (JSON.stringify(trouble) !== before) changed();
}

/** A lighter copy's end, once per clip: failed, dropped before it was ready, or ready after its clip had passed. */
export function noteCopyEnd(el: HTMLMediaElement, end: "ready" | "failed" | "dropped"): void {
  if (copyEnded.has(el) || (end === "dropped" && !copyMaking.has(el))) return;
  copyEnded.add(el);
  copyMaking.delete(el);
  const clipEnd = clipEnds.get(el);
  const late = end === "ready" && clipEnd !== undefined && last !== null && last.filmTime > clipEnd;
  if (end === "ready" && !late) return;
  const counts = { failed: trouble.copiesFailed, dropped: trouble.copiesAbandoned }[
    end as "failed"
  ];
  (late ? trouble.copiesLate : counts)[sizeOf(el)] += 1;
  changed();
}

/** A copy being made, a new one after an earlier end included. */
export function noteCopyStarted(el: HTMLMediaElement): void {
  copyMaking.add(el);
  copyEnded.delete(el);
}

/** Counts each media element's error by its code; returns the stop. */
export function watchMediaErrors(doc: Document): () => void {
  const onError = (event: Event) => {
    const code = (event.target as HTMLMediaElement | null)?.error?.code;
    const name = code === undefined ? undefined : ERROR_CODES[code - 1];
    if (!name) return;
    trouble.mediaErrors[name] += 1;
    changed();
  };
  doc.addEventListener("error", onError, true);
  return () => doc.removeEventListener("error", onError, true);
}
