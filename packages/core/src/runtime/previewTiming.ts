import { postRuntimeMessage } from "./bridge";
import { previewTrouble } from "./previewTrouble";
import type { PreviewShape, PreviewTiming } from "./types";

/** Every number of the rule lives here. */
export const PREVIEW_TIMING = {
  longFrameMs: 50,
  /** The playhead standing still this long while playing is a hold, whatever it waits on. */
  holdAfterMs: 500,
  /** A gap longer than this is a page that slept or was hidden, not a long frame. */
  maxStepMs: 1000,
  reportEveryMs: 1000,
} as const;

export type TimingTick = {
  nowMs: number;
  filmTime: number;
  playing: boolean;
  hidden: boolean;
  timelineReady: boolean;
  /** Every video in its window has a picture to show. */
  picturesShown: boolean;
  /** Start of the scene on screen (the latest-starting one when scenes overlap); null outside every scene. */
  sceneStart: number | null;
  shape: () => PreviewShape;
};

type Marks = {
  setupStartMs?: number;
  timelineMs?: number;
  firstFrameMs?: number;
  firstPlayingMs?: number;
};

let marks: Marks = {};
let played = { filmS: 0, wallMs: 0, frames: 0, longFrames: 0, holds: 0, heldMs: 0 };
let holdSince: number | null = null;
let holdScene: number | null = null;
type SceneCount = { holds: number; heldMs: number; longFrames: number };
let sceneCounts = new Map<number, SceneCount>();
let last: { nowMs: number; filmTime: number; playing: boolean } | null = null;
let readShape: (() => PreviewShape) | null = null;
/** Read on each first and when playback stops; the once-a-second playback posts reuse it (it walks the page). */
let shape: PreviewShape | null = null;
let postedAtMs = -Infinity;

/** For tests: forget everything measured. */
export function resetPreviewTiming(): void {
  marks = {};
  played = { filmS: 0, wallMs: 0, frames: 0, longFrames: 0, holds: 0, heldMs: 0 };
  holdSince = null;
  holdScene = null;
  sceneCounts = new Map();
  last = null;
  readShape = null;
  shape = null;
  postedAtMs = -Infinity;
}

export function noteSetupStart(nowMs: number): void {
  marks.setupStartMs ??= nowMs;
}

const round = (ms: number | undefined) => (ms === undefined ? null : Math.round(ms));

function markFirsts(tick: TimingTick): boolean {
  const reached = {
    timelineMs: tick.timelineReady,
    firstFrameMs: tick.timelineReady && tick.picturesShown,
    firstPlayingMs: tick.playing && last !== null && tick.filmTime > last.filmTime,
  };
  let marked = false;
  for (const [key, now] of Object.entries(reached) as [keyof typeof reached, boolean][]) {
    if (!now || marks[key] !== undefined) continue;
    marks[key] = tick.nowMs;
    marked = true;
  }
  return marked;
}

function notePlayed(tick: TimingTick): boolean {
  if (!last || !last.playing || !tick.playing || tick.hidden) {
    if (last) endHold(last.nowMs);
    return false;
  }
  const step = tick.nowMs - last.nowMs;
  if (step <= 0 || step > PREVIEW_TIMING.maxStepMs) return false;
  noteFrame(tick, step, last.filmTime);
  noteHold(tick, last);
  return true;
}

function noteFrame(tick: TimingTick, step: number, filmTimeBefore: number): void {
  played.wallMs += step;
  played.frames += 1;
  played.filmS += Math.max(0, tick.filmTime - filmTimeBefore);
  if (step <= PREVIEW_TIMING.longFrameMs) return;
  played.longFrames += 1;
  if (tick.sceneStart !== null) sceneCount(tick.sceneStart).longFrames += 1;
}

function sceneCount(start: number): SceneCount {
  let count = sceneCounts.get(start);
  if (!count) sceneCounts.set(start, (count = { holds: 0, heldMs: 0, longFrames: 0 }));
  return count;
}

function noteHold(tick: TimingTick, before: { nowMs: number; filmTime: number }): void {
  if (tick.filmTime <= before.filmTime) {
    if (holdSince === null) holdScene = tick.sceneStart;
    holdSince ??= before.nowMs;
    return;
  }
  endHold(tick.nowMs);
}

function endHold(atMs: number): void {
  const heldMs = holdSince === null ? 0 : atMs - holdSince;
  holdSince = null;
  if (heldMs < PREVIEW_TIMING.holdAfterMs) return;
  played.holds += 1;
  played.heldMs += heldMs;
  if (holdScene === null) return;
  const count = sceneCount(holdScene);
  count.holds += 1;
  count.heldMs += heldMs;
}

function worstScene(): PreviewTiming["playback"]["worstScene"] {
  let worst: [number, SceneCount] | undefined;
  for (const entry of sceneCounts) {
    const [, count] = entry;
    const [, top] = worst ?? [0, { heldMs: -1, longFrames: -1, holds: 0 }];
    if (
      count.heldMs > top.heldMs ||
      (count.heldMs === top.heldMs && count.longFrames > top.longFrames)
    )
      worst = entry;
  }
  if (!worst || (worst[1].heldMs === 0 && worst[1].longFrames === 0)) return null;
  const [start, { holds, heldMs, longFrames }] = worst;
  return {
    startS: Math.round(start * 1000) / 1000,
    holds,
    heldS: Math.round(heldMs / 100) / 10,
    longFrames,
  };
}

/** The scene on screen at `time` among the timeline's scenes: the latest-starting one that covers it. */
export function sceneStartAt(
  scenes: ReadonlyArray<{ start: number; duration: number }>,
  time: number,
): number | null {
  let start: number | null = null;
  for (const scene of scenes)
    if (
      scene.start <= time &&
      time < scene.start + scene.duration &&
      (start === null || scene.start > start)
    )
      start = scene.start;
  return start;
}

/** Called once per transport tick, after the trouble tick. Posts with no timer of its own, so a paused preview's
 * transport can park: a first at once, playback at most once a second, and once more when playback stops. */
export function noteTimingTick(tick: TimingTick): void {
  readShape = tick.shape;
  const marked = markFirsts(tick);
  const advanced = notePlayed(tick);
  const stopped = last?.playing === true && !tick.playing;
  last = { nowMs: tick.nowMs, filmTime: tick.filmTime, playing: tick.playing };
  const due = advanced && tick.nowMs - postedAtMs >= PREVIEW_TIMING.reportEveryMs;
  if (!marked && !stopped && !due) return;
  if (marked || stopped || shape === null) shape = readShape();
  postedAtMs = tick.nowMs;
  postRuntimeMessage({ source: "hf-preview", type: "preview-timing", timing: previewTiming() });
}

/** Requests and bytes the page fetched, and the time requests waited before they were sent. A media element's stream
 * is not listed while it plays (Chromium), so media bytes come from whoever serves them, not from here. */
function fetched(): PreviewTiming["load"]["fetch"] {
  const entries = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  let bytes = 0;
  let queuedMs = 0;
  for (const entry of entries) {
    bytes += entry.transferSize;
    // Before the request went out and outside DNS and connecting: the browser's per-host limit, mostly.
    const setup = entry.connectEnd - entry.domainLookupStart;
    if (entry.requestStart > 0)
      queuedMs += Math.max(0, entry.requestStart - entry.startTime - setup);
  }
  return { requests: entries.length, bytes, queuedMs: Math.round(queuedMs) };
}

function pageParseMs(): number | null {
  const [page] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return page && page.domContentLoadedEventEnd > 0
    ? Math.round(page.domContentLoadedEventEnd - page.responseEnd)
    : null;
}

const machine = (): PreviewTiming["machine"] => ({
  cores: navigator.hardwareConcurrency ?? null,
  memoryGb: (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null,
});

/** The preview's load and playback timing so far. Numbers only; times in ms from the page's start. */
export function previewTiming(): PreviewTiming {
  const { setupStartMs, timelineMs, firstFrameMs, firstPlayingMs } = marks;
  return {
    load: {
      fetch: fetched(),
      pageParseMs: pageParseMs(),
      setupStartMs: round(setupStartMs),
      timelineMs: round(timelineMs),
      firstFrameMs: round(firstFrameMs),
      firstPlayingMs: round(firstPlayingMs),
    },
    playback: {
      playedS: Math.round(played.filmS * 10) / 10,
      wallS: Math.round(played.wallMs / 100) / 10,
      frames: played.frames,
      longFrames: played.longFrames,
      holds: played.holds,
      heldS: Math.round(played.heldMs / 100) / 10,
      worstScene: worstScene(),
    },
    shape: shape ?? readShape?.() ?? null,
    machine: machine(),
    trouble: previewTrouble(),
  };
}
