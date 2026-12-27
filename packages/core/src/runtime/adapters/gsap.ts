import type { RuntimeDeterministicAdapter, RuntimeTimelineLike } from "../types";
import { reportPageProgress } from "../../pageProgress";
import { authoredOrderOf } from "./gsapAuthoredOrder";

type GsapAdapterDeps = {
  getTimeline: () => RuntimeTimelineLike | null;
};

type Seekable = {
  totalTime?: (time: number, suppressEvents?: boolean) => unknown;
  seek?: (time: number, suppressEvents?: boolean) => unknown;
};

function seekStep(timeline: Seekable, t: number, suppressEvents: boolean): void {
  if (typeof timeline.totalTime === "function") timeline.totalTime(t, suppressEvents);
  else if (typeof timeline.seek === "function") timeline.seek(t, suppressEvents);
  else return;
  reportPageProgress();
}

function renderStep<A extends unknown[]>(
  animation: { render: (...args: A) => unknown },
  ...args: A
): void {
  animation.render(...args);
  reportPageProgress();
}

/**
 * Re-renders a timeline already at `t`, silently, from just below (above at 0) so same-time steps apply in authored
 * order. That step skips a keyframed tween at its start and undoes from-values of tweens starting within it: redo both.
 */
export function rerenderGsapTimelineAt(
  timeline: {
    totalTime: (time: number, suppressEvents?: boolean) => unknown;
    totalDuration?: () => number;
    getChildren?: RuntimeTimelineLike["getChildren"];
  },
  t: number,
  structure?: GsapStructureKey,
  descendants?: GsapPlaced[],
): void {
  timeline.totalDuration?.();
  const children = timeline.getChildren?.(false, true, true) ?? [];
  const marked = landingMarksOf(timeline, structure, t, descendants).map(
    (child) => [child, child.ratio, child._zTime, child._act] as const,
  );
  const skipped = childrenStartingAfter(children, t).map((child) => [child, child._ts] as const);
  const parents = new Set<GsapParent>();
  for (const [child] of skipped) {
    for (let parent = child.parent; parent && !parents.has(parent); parent = parent.parent)
      parents.add(parent);
  }
  const lengths = [...parents].map(
    (parent) => [parent, parent._dur, parent._tDur, parent._end, parent._dirty] as const,
  );
  for (const [child] of skipped) child._ts = 0;
  try {
    renderOntoInAuthoredOrder(timeline, children, t, structure);
  } finally {
    for (const [child, timeScale] of skipped) child._ts = timeScale;
    for (const [parent, dur, tDur, end, dirty] of lengths) {
      Object.assign(parent, { _dur: dur, _tDur: tDur, _end: end, _dirty: dirty });
    }
  }
  for (const [child, ratio, zTime, active] of marked) {
    child.ratio = ratio;
    child._zTime = zTime;
    child._act = active;
  }
}

function renderOntoInAuthoredOrder(
  timeline: Parameters<typeof rerenderGsapTimelineAt>[0],
  children: unknown[],
  t: number,
  structure: GsapStructureKey | undefined,
): void {
  const below = t >= REDRAW_STEP;
  seekStep(timeline, below ? t - REDRAW_STEP : t + REDRAW_STEP, true);
  primeTweensStartingAt(children, t, below ? REDRAW_STEP : 0);
  seekStep(timeline, t, true);
  const own = structure ?? ownStructureOf(children);
  if (!below) {
    reapplyStepsInAuthoredOrder(timeline, own, t);
  } else if (own) {
    const owner = own.owner as RuntimeTimelineLike;
    settleOverlapsEndedBetween(owner, t - REDRAW_STEP, t, own.version);
    if (startsNestedFromTo(seekTweens(owner), owner, t))
      reapplyStepsInAuthoredOrder(timeline, own, t, true);
  }
}

function ownStructureOf(children: unknown[]): GsapStructureKey | undefined {
  const owner = (children[0] as GsapPlaced | undefined)?.parent;
  return owner ? { owner, version: "" } : undefined;
}

function reapplyStepsInAuthoredOrder(
  timeline: { getChildren?: RuntimeTimelineLike["getChildren"] },
  structure: GsapStructureKey | undefined,
  t: number,
  forward = false,
): void {
  if (!structure) return;
  for (const step of stepsAt(timeline, structure, t, forward)) {
    const { ratio, _zTime, _act } = step;
    renderStep(step, 0, true, true);
    Object.assign(step, { ratio, _zTime, _act });
  }
}

type GsapRenderState = { _initted?: number };

function gsapNeverRendered(timeline: RuntimeTimelineLike): boolean {
  const own = timeline as { _first?: { parent?: unknown } | null };
  const [child] =
    "_first" in own
      ? own._first
        ? [own._first]
        : []
      : ((timeline.getChildren?.(false, true, true) ?? []) as { parent?: unknown }[]);
  const rendered = child?.parent as GsapRenderState | undefined;
  return rendered !== undefined && !rendered._initted;
}

const lastRenderSeek = new WeakMap<object, number>();
type OverlapSpan = {
  laterStart: number;
  sharedEnd: number;
  earlierEnd: number;
  laterIsSet: boolean;
};
const sharedPropertySpans = new WeakMap<object, { version: string; spans: OverlapSpan[] }>();
const NOT_PROPERTIES = new Set([
  "duration",
  "ease",
  "delay",
  "repeat",
  "repeatDelay",
  "yoyo",
  "yoyoEase",
  "repeatRefresh",
  "stagger",
  "overwrite",
  "immediateRender",
  "lazy",
  "id",
  "paused",
  "reversed",
  "callbackScope",
  "runBackwards",
  "data",
  "inherit",
  "defaults",
  "parent",
]);
const EVERY_PROPERTY = new Set(["keyframes", "startAt", "transform"]);
const SAME_PROPERTY: Record<string, string> = {
  scaleX: "scale",
  scaleY: "scale",
  autoAlpha: "opacity",
  rotate: "rotation",
};

type PlacedTween = GsapPlaced & {
  vars?: Record<string, unknown>;
  targets?: () => object[];
};
type PropertyWrite = {
  start: number;
  end: number;
  properties: Set<string> | null;
  order: number | undefined;
};

function propertiesWritten({ startAt, ...vars }: Record<string, unknown>): Set<string> | null {
  const to = ownPropertiesWritten(vars);
  if (startAt === undefined) return to;
  const from =
    startAt && typeof startAt === "object"
      ? ownPropertiesWritten(startAt as Record<string, unknown>)
      : null;
  return to && from && new Set([...to, ...from]);
}

function ownPropertiesWritten(vars: Record<string, unknown>): Set<string> | null {
  const properties = new Set<string>();
  for (const key of Object.keys(vars)) {
    if (EVERY_PROPERTY.has(key)) return null;
    if (!key.startsWith("on") && !NOT_PROPERTIES.has(key))
      properties.add(SAME_PROPERTY[key] ?? key);
  }
  return properties;
}

function spanOnParent(
  [start, length]: [number, number],
  parent: GsapPlaced,
): [number, number] | null {
  const speed = Number(parent._ts);
  if (!speed) return null;
  const [from, span] =
    parent._repeat || speed < 0
      ? [0, Number(parent.totalDuration?.() ?? Infinity)]
      : [start, length];
  return [Number(parent._start) + from / Math.abs(speed), span / Math.abs(speed)];
}

export function gsapTimelineOf(timeline: object): object {
  return (timeline as { __hfReal?: object }).__hfReal ?? timeline;
}

function writeOf(tween: PlacedTween, timeline: RuntimeTimelineLike): PropertyWrite | null {
  const owner = gsapTimelineOf(timeline);
  let span: [number, number] | null = [Number(tween._start), Number(tween.totalDuration?.() ?? 0)];
  for (let parent = tween.parent; span && parent && parent !== owner; parent = parent.parent) {
    span = spanOnParent(span, parent);
  }
  return (
    span && {
      start: span[0],
      end: span[0] + span[1],
      properties: propertiesWritten(tween.vars ?? {}),
      order: authoredOrderOf(tween, owner),
    }
  );
}

function spansWhereTweensShareAProperty(timeline: RuntimeTimelineLike): OverlapSpan[] {
  const writes = new Map<object, PropertyWrite[]>();
  for (const child of timeline.getChildren?.(true, true, false) ?? []) {
    const tween = child as PlacedTween;
    const write = writeOf(tween, timeline);
    if (!write) continue;
    for (const target of tween.targets?.() ?? [])
      writes.set(target, [...(writes.get(target) ?? []), write]);
  }
  return [...writes.values()].flatMap(overlapsOnOneTarget);
}

function sharesAProperty(a: PropertyWrite, b: PropertyWrite): boolean {
  return !a.properties || !b.properties || [...a.properties].some((p) => b.properties!.has(p));
}

function writtenBefore(a: PropertyWrite, b: PropertyWrite): boolean {
  return a.order !== undefined && b.order !== undefined && a.order < b.order;
}

function overlapsOnOneTarget(writes: PropertyWrite[]): OverlapSpan[] {
  const spans: OverlapSpan[] = [];
  writes.sort((x, y) => x.start - y.start);
  writes.forEach((first, i) => {
    for (const second of writes.slice(i + 1)) {
      if (second.start >= first.end) break;
      if (sharesAProperty(first, second))
        spans.push({
          laterStart: second.start,
          sharedEnd: Math.min(first.end, second.end),
          earlierEnd: first.end,
          laterIsSet: second.end === second.start && !writtenBefore(second, first),
        });
    }
  });
  return spans;
}

function overlapSpansOf(timeline: RuntimeTimelineLike, version: string): OverlapSpan[] {
  let cached = sharedPropertySpans.get(timeline);
  if (cached?.version !== version) {
    cached = { version, spans: spansWhereTweensShareAProperty(timeline) };
    sharedPropertySpans.set(timeline, cached);
  }
  return cached.spans;
}

const OVERLAP_RESTART = 1e-4;

function settleOverlapsEndedBetween(
  timeline: RuntimeTimelineLike,
  from: number,
  to: number,
  version: string,
): void {
  if (!(to > from)) return;
  const restart = Math.min(
    ...overlapSpansOf(timeline, version)
      .filter(({ earlierEnd, laterIsSet }) => laterIsSet && earlierEnd > from && earlierEnd <= to)
      .map(({ laterStart }) => laterStart),
  );
  if (!(restart < from)) return;
  seekStep(timeline, Math.max(0, restart - OVERLAP_RESTART), true);
  seekStep(timeline, to, true);
}

function framesSkippedSinceLastSeek(
  timeline: RuntimeTimelineLike,
  t: number,
  fps: number,
  version = "",
): number[] {
  const last = lastRenderSeek.get(timeline);
  lastRenderSeek.set(timeline, t);
  const skipped =
    last === undefined ? Math.floor(t * fps + 1e-6) : Math.ceil((t - last) * fps - 1e-6) - 1;
  if (skipped < 1) return [];
  const replay = new Set<number>();
  for (const { laterStart: from, sharedEnd: to } of overlapSpansOf(timeline, version)) {
    const nearest = Math.max(1, Math.ceil((t - to) * fps - 1e-6) - 1);
    const farthest = Math.min(skipped, Math.floor((t - from) * fps + 1e-6) + 1);
    for (let back = nearest; back <= farthest; back++) replay.add(back);
  }
  return [...replay].sort((x, y) => y - x).map((back) => t - back / fps);
}

type SeekTween = GsapPlaced & GsapAnimation;

function rewoundStartsCrossed(
  timeline: RuntimeTimelineLike,
  to: number,
  tweens: SeekTween[],
): number[] {
  const rewound = tweens.filter((tween) => tween._startAt && tween.vars?.immediateRender === false);
  if (rewound.length === 0) return [];
  const from = Number(timeline.totalTime?.());
  const starts = rewound
    .map((tween) => startOnOwner(tween, timeline) ?? Number.NaN)
    .filter((start) => start > from && start <= to);
  return [...new Set(starts)].sort((a, b) => a - b);
}

function replayRewoundStarts(
  timeline: RuntimeTimelineLike,
  t: number,
  suppressEvents: boolean,
): SeekTween[] {
  const tweens = seekTweens(timeline);
  for (const start of rewoundStartsCrossed(timeline, t, tweens)) {
    seekStep(timeline, start, suppressEvents);
    primeTweensStartingAt(timeline.getChildren?.(false, true, true) ?? [], start, REDRAW_STEP);
  }
  return tweens;
}

function seekTweens(timeline: RuntimeTimelineLike): SeekTween[] {
  return (timeline.getChildren?.(true, true, false) ?? []) as SeekTween[];
}

function startsNestedFromTo(
  tweens: SeekTween[],
  timeline: RuntimeTimelineLike,
  t: number,
): boolean {
  const owner = gsapTimelineOf(timeline);
  return tweens.some((tween) => {
    if (tween._start !== 0 || !tween.vars?.startAt || tween.parent === owner) return false;
    const at = startOnOwner(tween, owner);
    return at !== null && Math.abs(at - t) <= PLAYHEAD_FLOAT_NOISE && playsForward(tween);
  });
}

function landOn(
  timeline: RuntimeTimelineLike,
  t: number,
  suppressEvents: boolean,
  version: string,
) {
  const from = Number(timeline.totalTime?.());
  const tweens = replayRewoundStarts(timeline, t, suppressEvents);
  seekStep(timeline, t, suppressEvents);
  settleOverlapsEndedBetween(timeline, from, t, version);
  return { from, tweens };
}

export function seekGsapTimeline(
  timeline: RuntimeTimelineLike,
  t: number,
  suppressEvents: boolean,
  structure?: GsapStructureKey,
  renderFps?: number,
): boolean {
  if (typeof timeline.totalTime !== "function") {
    seekStep(timeline, t, suppressEvents);
    return false;
  }
  const version = structure?.version ?? "";
  if (renderFps) {
    for (const time of framesSkippedSinceLastSeek(timeline, t, renderFps, version)) {
      landOn(timeline, time, suppressEvents, version);
    }
  }
  const { from, tweens } = landOn(timeline, t, suppressEvents, version);
  if (t < from || (t > from && startsNestedFromTo(tweens, timeline, t))) {
    const own = structure ?? ownStructureOf(timeline.getChildren?.(false, true, true) ?? []);
    reapplyStepsInAuthoredOrder(timeline, own, t, t > from);
  }
  if (from !== t || !gsapNeverRendered(timeline)) return false;
  redrawGsapTimelineAt(timeline, t, structure);
  return true;
}

export function redrawGsapTimelineAt(
  timeline: RuntimeTimelineLike,
  t: number,
  structure?: GsapStructureKey,
  descendants?: GsapPlaced[],
): void {
  if (typeof timeline.totalTime !== "function") return;
  rerenderGsapTimelineAt(
    {
      totalTime: timeline.totalTime.bind(timeline),
      totalDuration: timeline.totalDuration?.bind(timeline),
      getChildren: timeline.getChildren?.bind(timeline),
    },
    t,
    structure,
    descendants,
  );
}

type GsapParent = {
  _dur: number;
  _tDur: number;
  _end: number;
  _dirty: number;
  parent?: GsapParent | null;
};

type GsapChild = Pick<GsapAnimation, "startTime" | "getChildren"> & {
  _ts: number;
  parent?: GsapParent | null;
  endTime: () => number;
  time: () => number;
};

const PLAYHEAD_FLOAT_NOISE = 1e-6;

function childrenStartingAfter(
  children: unknown[],
  time: number,
  found: GsapChild[] = [],
): GsapChild[] {
  for (const child of children as GsapChild[]) {
    if (child.startTime() > time + PLAYHEAD_FLOAT_NOISE) found.push(child);
    else if (child.getChildren && child.endTime() >= time)
      childrenStartingAfter(child.getChildren(false, true, true), child.time(), found);
  }
  return found;
}

type GsapLandingMarks = { ratio: number; _zTime?: number; _act?: number };

type GsapStep = GsapLandingMarks & {
  vars?: { onUpdate?: () => void };
  render: (totalTime: number, suppressEvents: boolean, force: boolean) => unknown;
};

function hasLandingMarks(child: GsapPlaced): boolean {
  return typeof child.getChildren === "function" || child.totalDuration?.() === 0;
}

function childrenWithLandingMarksIn(
  timeline: Pick<RuntimeTimelineLike, "getChildren">,
  children: GsapPlaced[] = timeline.getChildren?.(true, true, true) ?? [],
): GsapLandingMarks[] {
  return children.filter(hasLandingMarks) as unknown as GsapLandingMarks[];
}

export type GsapStructureKey = { owner: object; version: string };

type LandingStep = { at: number; order: number; mark: GsapStep };
type LandingStart = { at: number; order: number; tween: GsapAnimation };

type PlacedMarks = {
  version: string;
  always: GsapLandingMarks[];
  points: LandingStep[];
  replay: (LandingStep | LandingStart)[];
};

const landingMarksCache = new WeakMap<object, PlacedMarks>();

const LANDING_MARK_REACH = 0.05;

export type GsapPlaced = {
  _start?: number;
  _ts?: number;
  _repeat?: number;
  parent?: GsapPlaced | null;
  getChildren?: unknown;
  totalDuration?: () => number;
};

function startOnOwner(child: GsapPlaced, owner: object): number | null {
  const timeline = gsapTimelineOf(owner);
  let at = Number(child._start);
  for (let parent = child.parent; parent && parent !== timeline; parent = parent.parent) {
    if (parent._repeat || !parent._ts) return null;
    at = Number(parent._start) + at / parent._ts;
  }
  return Number.isFinite(at) ? at : null;
}

function indexLandingChild(
  placed: PlacedMarks,
  tween: GsapPlaced & GsapAnimation & GsapStep,
  order: number,
  owner: object,
): void {
  if (hasLandingMarks(tween)) {
    const at = typeof tween.getChildren === "function" ? null : startOnOwner(tween, owner);
    if (at === null) placed.always.push(tween);
    else placed.replay.push({ at, order, mark: tween });
  } else if (tween.vars?.startAt) {
    const at = startOnOwner(tween, owner);
    if (at !== null) placed.replay.push({ at, order, tween });
  }
}

function placeLandingMarks(
  timeline: { getChildren?: RuntimeTimelineLike["getChildren"] },
  structure: GsapStructureKey,
): PlacedMarks {
  const placed: PlacedMarks = { version: structure.version, always: [], points: [], replay: [] };
  const children = timeline.getChildren?.(true, true, true) ?? [];
  for (const [order, child] of children.entries()) {
    const tween = child as GsapPlaced & GsapAnimation & GsapStep;
    indexLandingChild(placed, tween, order, structure.owner);
  }
  placed.replay.sort((a, b) => a.at - b.at);
  placed.points = placed.replay.filter((point) => "mark" in point);
  return placed;
}

function firstPointFrom(points: { at: number }[], time: number): number {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.at < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function placedLandingMarks(
  timeline: { getChildren?: RuntimeTimelineLike["getChildren"] },
  structure: GsapStructureKey,
): PlacedMarks {
  if (!structure.version) return placeLandingMarks(timeline, structure);
  let placed = landingMarksCache.get(structure.owner);
  if (placed?.version !== structure.version) {
    placed = placeLandingMarks(timeline, structure);
    landingMarksCache.set(structure.owner, placed);
  }
  return placed;
}

function deferredStart(tween: GsapAnimation): GsapStep | undefined {
  const vars = tween.vars;
  const update = vars?.onUpdate;
  if (vars && update) vars.onUpdate = noOpInPlaceOfCallback;
  try {
    renderStep(tween, 0, true);
  } finally {
    if (vars && update) vars.onUpdate = update;
  }
  const step = tween._startAt || undefined;
  const notify = step?.vars?.onUpdate;
  if (notify) {
    const render = tween.render;
    tween.render = function (time, suppressed, force) {
      if (time > 0) {
        tween.render = render;
        if (!suppressed && tween._startAt === step) notify();
      }
      return render.call(this, time, suppressed, force);
    };
  }
  return step;
}

function stepsAt(
  timeline: { getChildren?: RuntimeTimelineLike["getChildren"] },
  structure: GsapStructureKey,
  t: number,
  forward: boolean,
): GsapStep[] {
  const { points, replay } = placedLandingMarks(timeline, structure);
  const first = points[firstPointFrom(points, t - PLAYHEAD_FLOAT_NOISE)];
  if (!first || first.at > t + PLAYHEAD_FLOAT_NOISE) return [];
  const start = firstPointFrom(replay, t - PLAYHEAD_FLOAT_NOISE);
  let end = start;
  while (end < replay.length && replay[end]!.at <= t + PLAYHEAD_FLOAT_NOISE) end++;
  return replay
    .slice(start, end)
    .sort((a, b) => a.order - b.order)
    .flatMap((point) => {
      if ("mark" in point) return point.mark;
      const { tween } = point;
      if (!playsForward(tween)) return [];
      if (forward && !tween._startAt && tween.startTime() === 0) return deferredStart(tween) ?? [];
      return tween._startAt || [];
    });
}

export function holdLandingMarks(
  timeline: { getChildren?: RuntimeTimelineLike["getChildren"] },
  structure?: GsapStructureKey,
): () => void {
  const placed = structure ? placedLandingMarks(timeline, structure) : null;
  const marks = placed
    ? [...placed.always, ...placed.points.map((point) => point.mark)]
    : childrenWithLandingMarksIn(timeline);
  const held = marks.map((mark) => [mark, mark.ratio, mark._zTime, mark._act] as const);
  return () => {
    for (const [mark, ratio, zTime, active] of held) {
      mark.ratio = ratio;
      mark._zTime = zTime;
      mark._act = active;
    }
  };
}

export function holdFrameMarks({
  scenes,
  root,
  structureOf,
}: {
  scenes: RuntimeTimelineLike[];
  root: RuntimeTimelineLike | null;
  structureOf: (timeline: RuntimeTimelineLike) => GsapStructureKey | undefined;
}): (landBack: () => void) => void {
  const rootLandsLast = root ? [...scenes, root] : scenes;
  const marks = rootLandsLast.map((timeline) => holdLandingMarks(timeline, structureOf(timeline)));
  return (landBack) => {
    landBack();
    for (const timeline of rootLandsLast) {
      if (timeline.totalTime && !structureOf(timeline)) {
        rerenderGsapTimelineAt(
          {
            totalTime: timeline.totalTime.bind(timeline),
            totalDuration: timeline.totalDuration?.bind(timeline),
            getChildren: timeline.getChildren?.bind(timeline),
          },
          Number(timeline.totalTime()),
        );
      }
    }
    for (const put of marks) put();
  };
}

type GsapCallbackHolder = {
  vars?: Record<string, unknown>;
  timeline?: { getChildren?: RuntimeTimelineLike["getChildren"] };
  getChildren?: RuntimeTimelineLike["getChildren"];
};

const DISCRETE_CALLBACKS = ["onStart", "onComplete", "onReverseComplete", "onRepeat"] as const;

const noOpInPlaceOfCallback = (): void => {};

function eachAnimationIn(
  animation: GsapCallbackHolder,
  visit: (a: GsapCallbackHolder) => void,
): void {
  visit(animation);
  for (const child of (animation.getChildren?.(false, true, true) ?? []) as GsapCallbackHolder[])
    eachAnimationIn(child, visit);
  if (animation.timeline) eachAnimationIn(animation.timeline as GsapCallbackHolder, visit);
}

export function muteDiscreteCallbacks(timelines: RuntimeTimelineLike[]): () => void {
  const held: Array<[Record<string, unknown>, string, unknown]> = [];
  for (const timeline of timelines) {
    eachAnimationIn(gsapTimelineOf(timeline) as GsapCallbackHolder, ({ vars }) => {
      if (!vars) return;
      for (const name of DISCRETE_CALLBACKS) {
        if (typeof vars[name] !== "function" || vars[name] === noOpInPlaceOfCallback) continue;
        held.push([vars, name, vars[name]]);
        vars[name] = noOpInPlaceOfCallback;
      }
    });
  }
  return () => {
    for (const [vars, name, callback] of held) vars[name] = callback;
  };
}

function landingMarksOf(
  timeline: { getChildren?: RuntimeTimelineLike["getChildren"] },
  structure: GsapStructureKey | undefined,
  t: number,
  descendants?: GsapPlaced[],
): GsapLandingMarks[] {
  if (!structure) return childrenWithLandingMarksIn(timeline, descendants);
  const placed = placedLandingMarks(timeline, structure);
  const { points } = placed;
  const near = [...placed.always];
  const last = t + LANDING_MARK_REACH;
  for (let i = firstPointFrom(points, t - LANDING_MARK_REACH); i < points.length; i++) {
    if (points[i]!.at > last) break;
    near.push(points[i]!.mark);
  }
  return near;
}

type GsapAnimation = {
  startTime: () => number;
  timeScale: () => number;
  totalDuration: () => number;
  paused: () => boolean;
  render: (totalTime: number, suppressEvents: boolean, force?: boolean) => unknown;
  vars?: { keyframes?: unknown; immediateRender?: unknown; startAt?: unknown; onUpdate?: unknown };
  _startAt?: 0 | GsapStep;
  getChildren?: (nested: boolean, tweens: boolean, timelines: boolean) => unknown[];
  timeline?: Pick<GsapAnimation, "getChildren">;
};

const BELOW_GSAP_TIME_RESOLUTION = 2e-8;

const REDRAW_STEP = 0.001;

const playsForward = (value: unknown): value is GsapAnimation => {
  const animation = value as GsapAnimation | null;
  return (
    typeof animation?.render === "function" &&
    typeof animation.startTime === "function" &&
    typeof animation.paused === "function" &&
    typeof animation.timeScale === "function" &&
    animation.timeScale() > 0 &&
    !animation.paused()
  );
};

function primedAtItsStart(tween: GsapAnimation): boolean {
  if (tween.vars?.keyframes) {
    renderStep(tween, BELOW_GSAP_TIME_RESOLUTION, true);
    renderStep(tween, -BELOW_GSAP_TIME_RESOLUTION, true);
  }
  if (tween._startAt) renderStep(tween._startAt, BELOW_GSAP_TIME_RESOLUTION, true, true);
  return Boolean(tween.vars?.keyframes || tween._startAt);
}

function primeTweensStartingAt(
  children: unknown[],
  time: number,
  stepBelowInTheirTime: number,
): void {
  for (const child of children.filter(playsForward)) {
    const local = (time - child.startTime()) * child.timeScale();
    if (Math.abs(local) < 1e-9 && primedAtItsStart(child)) continue;
    if (local > 0) primeStartedTween(child, local, stepBelowInTheirTime * child.timeScale());
  }
}

function primeStartedTween(child: GsapAnimation, local: number, stepBelow: number): void {
  if (local < stepBelow && child._startAt)
    renderStep(child._startAt, BELOW_GSAP_TIME_RESOLUTION, true, true);
  const nested = child.getChildren ? child : child.timeline;
  if (nested?.getChildren && local <= child.totalDuration()) {
    primeTweensStartingAt(nested.getChildren(false, true, true), local, stepBelow);
  }
}

export function createGsapAdapter(deps: GsapAdapterDeps): RuntimeDeterministicAdapter {
  return {
    name: "gsap",
    discover: () => {},
    seek: (ctx) => {
      const timeline = deps.getTimeline();
      if (!timeline) return;
      timeline.pause();
      const safeTime = Math.max(0, Number(ctx.time) || 0);
      const suppressEvents = ctx.suppressEvents === true;
      if (typeof timeline.totalTime === "function") {
        replayRewoundStarts(timeline, safeTime, suppressEvents);
        seekStep(timeline, safeTime, suppressEvents);
        rerenderGsapTimelineAt(
          {
            totalTime: timeline.totalTime.bind(timeline),
            totalDuration: timeline.totalDuration?.bind(timeline),
            getChildren: timeline.getChildren?.bind(timeline),
          },
          safeTime,
        );
      } else {
        seekStep(timeline, safeTime, suppressEvents);
      }
    },
    pause: () => {
      const timeline = deps.getTimeline();
      if (!timeline) return;
      timeline.pause();
    },
  };
}
