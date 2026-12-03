// Where the person's hands and face are in the seconds an effect plays on, written into the effect's values so an effect
// that rides a hand rides this clip's hand and never the original film's. effect.json `follows` names the values that follow
// something: `of` is hand (the one that moves most), other, L / R (the person's own), face, palms (the gap between two
// hands) or a finger; `as` is the shape the template reads: path ([[t, x, y], ...] every 0.1 s), peak, frames, gap,
// picture, loop, fling, away or window (faceWindow.ts). Positions are frame fractions from the top left; times are seconds
// from the effect's start.
import {
  g,
  isNumber,
  isObject,
  type Json,
  type JsonObject,
  listOf,
  objectOf,
  round,
} from "./json.js";
import { faceWindow } from "./faceWindow.js";
import { Refused } from "./refused.js";

export type HandBox = number[];
export interface Hands {
  L: HandBox | null;
  R: HandBox | null;
}
type Side = keyof Hands;
/** One frame's skeleton: for L, R, head and body, its points' [x, y] in order then the first point's visibility. */
export type Pose = Record<string, number[]>;

export interface Tracked {
  seconds: number;
  fps: number;
  hands: Hands[] | null;
  /** [t, centre x, centre y, width] where a face was found; a fifth value marks the skeleton's head. */
  faces: number[][] | null;
  failed: Record<string, string>;
  pose: Pose[] | null;
}

/** One hand in one frame: MediaPipe's side label and its 21 landmarks as frame fractions. */
export interface HandSeen {
  side: string;
  points: [number, number][];
}

export const FPS = 15;
const STEP = 0.1;
const FRAME_FPS = 30;
const ENOUGH = 0.3;
const GESTURE_SECONDS = 0.5;
const LOOP_WIDE = 0.15;
const LOOP_ROUND = 0.4;
const LOOP_CLOSED = 0.35;
const LOOP_TURNS = 0.8;
const LOOP_HOLD = 1.6;
const LOOP_SECONDS = [1.0, 2.8] as const;
const RAISED = 0.4;
const MOVING = 0.45;
const PORTRAIT_ROOM = 1.9;
export const HAND_KINDS = new Set(["hand", "other", "L", "R", "palms"]);
const NEAR_WRIST = 0.15;
export const SEEN = 0.4;
const WRIST_SEEN = 0.25;
const SHORT_GAP = 0.4;
const FLING = 1.2;
const FLING_SLACK = 0.15;
const FLING_TAIL = 0.2;
const TOP_SLACK = 0.015;
const EARS = 0.01;
const AWAY_SECONDS = 0.2;
const SPIKE = 0.15;
const HALF_HAND = 0.045;
const GUESSED = 0;
const ON_BODY = 0.03;
const FACING = 0.03;
const FACE_STEP = 0.18;
const FACE_SIZE = 2.0;
const FACE_EDGE = 0.2;
const FACE_GAP = 0.3;
const PALM = [0, 5, 9, 13, 17];
const INDEX_TIP = 8;

type Point = number[] | null;
const dist = (a: number[], b: number[]) =>
  Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0));
const at0 = (list: number[], k: number) => list[k] ?? 0;
const lexical = (a: number[], b: number[]) => {
  for (let k = 0; k < Math.min(a.length, b.length); k += 1)
    if (a[k] !== b[k]) return at0(a, k) - at0(b, k);
  return a.length - b.length;
};
const sortedRows = (rows: number[][]) => [...rows].sort(lexical);
const median = (values: number[], fallback: number) => {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered.length ? (ordered[Math.floor(ordered.length / 2)] ?? fallback) : fallback;
};

export function handArea(hand: HandSeen): number {
  const xs = hand.points.map((p) => p[0]);
  const ys = hand.points.map((p) => p[1]);
  return (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
}

function palmOf(hand: HandSeen): number[] {
  const mean = (axis: 0 | 1) =>
    PALM.reduce((sum, i) => sum + (hand.points[i]?.[axis] ?? 0), 0) / PALM.length;
  return [round(mean(0), 4), round(mean(1), 4)];
}

function sides(tracked: Tracked, tip = false): Record<Side, Point[]> {
  const pick = (box: HandBox | null): Point => {
    const part = (box ?? []).slice(tip ? 4 : 0, tip ? 6 : 2);
    return part.length ? part : null;
  };
  return {
    L: (tracked.hands ?? []).map((row) => pick(row.L)),
    R: (tracked.hands ?? []).map((row) => pick(row.R)),
  };
}

const hasTips = (tracked: Tracked): boolean =>
  (tracked.hands ?? []).some((row) => [row.L, row.R].some((box) => box && box.length >= 6));

function travel(points: Point[]): number {
  const found = points.filter((p): p is number[] => p !== null);
  return found.slice(1).reduce((sum, p, k) => sum + dist(found[k] ?? p, p), 0);
}

/** The hand that moves most from start to end, R when they move the same. */
function moving(tracked: Tracked, start = 0, end: number | null = null): Side {
  const both = sides(tracked);
  const first = Math.max(0, Math.round(start * tracked.fps));
  const last = end === null ? (tracked.hands ?? []).length : Math.round(end * tracked.fps) + 1;
  return travel(both.L.slice(first, last)) > travel(both.R.slice(first, last)) ? "L" : "R";
}

const otherSide = (side: Side): Side => (side === "R" ? "L" : "R");

function handOf(
  tracked: Tracked,
  key: string,
  tip = false,
  start = 0,
  end: number | null = null,
): Point[] {
  const both = sides(tracked, tip);
  if (key === "L" || key === "R") return both[key];
  const mine = moving(tracked, start, end);
  return both[key === "hand" ? mine : otherSide(mine)];
}

function pointAt(points: Point[], fps: number, t: number): Point {
  const index = Math.round(t * fps);
  const near = points
    .slice(Math.max(0, index - 1), index + 2)
    .filter((p): p is number[] => p !== null);
  if (!near.length || !(index >= 0 && index < points.length)) return null;
  return [0, 1].map((k) => round(near.reduce((sum, p) => sum + at0(p, k), 0) / near.length, 3));
}

function between(faces: number[][], t: number): [number, number] | null {
  if (!faces.length) return null;
  const before = faces.filter((f) => at0(f, 0) <= t);
  const after = faces.filter((f) => at0(f, 0) >= t);
  if (!before.length || !after.length) {
    const nearest = after.length ? after[0]! : before.at(-1)!;
    if (
      Math.abs(t - at0(nearest, 0)) > FACE_GAP &&
      Math.min(at0(nearest, 1), 1 - at0(nearest, 1)) < FACE_EDGE
    )
      return null;
    return [at0(nearest, 1), at0(nearest, 2)];
  }
  const a = before.at(-1)!;
  const b = after[0]!;
  const share = at0(b, 0) === at0(a, 0) ? 0 : (t - at0(a, 0)) / (at0(b, 0) - at0(a, 0));
  return [at0(a, 1) + (at0(b, 1) - at0(a, 1)) * share, at0(a, 2) + (at0(b, 2) - at0(a, 2)) * share];
}

const steps = (start: number, end: number) => {
  const out: number[] = [];
  for (let step = Math.round(start / STEP); step <= Math.floor(end / STEP + 1e-6); step += 1)
    out.push(round(step * STEP, 2));
  return out;
};

/** [[t, x, y], ...] every STEP from start to end, without the moments nothing was found. */
function path(
  tracked: Tracked,
  key: string,
  start = 0,
  end: number | null = null,
  tip = false,
): number[][] {
  const last = end === null ? tracked.seconds : Math.min(end, tracked.seconds);
  const out: number[][] = [];
  if (key === "face") {
    const faces = sortedRows(tracked.faces ?? []);
    for (const t of steps(start, last)) {
      const near = between(faces, t);
      if (near) out.push([t, round(near[0], 3), round(near[1], 3)]);
    }
    return out;
  }
  const points = handOf(tracked, key, tip, start, last);
  for (const t of steps(start, last)) {
    const point = pointAt(points, tracked.fps, t);
    if (point) out.push([t, ...point]);
  }
  return bridged(out);
}

/** The moment the fingertip is highest, when it is raised above the head then: [t, x, y]; null when it never is. */
// fallow-ignore-next-line complexity
function peakAt(tracked: Tracked, key: string): [number, number, number] | null {
  const made = path(tracked, key, 0, null, hasTips(tracked));
  if (made.length < 2) return null;
  const top = Math.min(...made.map((p) => at0(p, 2)));
  const hit = made.find((p) => at0(p, 2) <= top + TOP_SLACK)!;
  const [t, x, y] = [at0(hit, 0), at0(hit, 1), at0(hit, 2)];
  const face = between(sortedRows(tracked.faces ?? []), t);
  const k = Math.round(t * tracked.fps);
  const poses = tracked.pose ?? [];
  const nose = k >= 0 && k < poses.length ? poses[k]?.head : undefined;
  const head = face
    ? face[1]
    : nose && nose.length >= 7 && at0(nose, 6) >= SEEN
      ? at0(nose, 1)
      : 1 / 3;
  return y < head ? [round(t, 2), round(x, 3), round(y, 3)] : null;
}

/** The stretches the person has their back to the camera: facing it, their left ear shows on the picture's right. */
function away(tracked: Tracked): number[][] {
  const out: number[][] = [];
  let start: number | null = null;
  const rows: Pose[] = [...(tracked.pose ?? []), {}];
  rows.forEach((pose, k) => {
    const head = pose.head ?? [];
    const t = round(k / tracked.fps, 2);
    const turned = head.length >= 6 && at0(head, 2) < at0(head, 4) - EARS;
    if (turned && start === null) start = t;
    else if (!turned && start !== null) {
      if (t - start >= AWAY_SECONDS) out.push([start, t]);
      start = null;
    }
  });
  return out;
}

function insideOutline(x: number, y: number, outline: [number, number][], margin: number): boolean {
  let inside = false;
  const pairs = outline.map((p, k) => [p, outline[(k + 1) % outline.length]!] as const);
  for (const [[x1, y1], [x2, y2]] of pairs)
    if (y1 > y !== y2 > y && x < x1 + ((y - y1) * (x2 - x1)) / (y2 - y1 || 1e-9)) inside = !inside;
  if (inside) return true;
  for (const [[x1, y1], [x2, y2]] of pairs) {
    const [dx, dy] = [x2 - x1, y2 - y1];
    const k = Math.max(
      0,
      Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy || 1e-9)),
    );
    if (Math.hypot(x - (x1 + k * dx), y - (y1 + k * dy)) <= margin) return true;
  }
  return false;
}

/** The stretches a followed hand path is behind the person's body. */
// fallow-ignore-next-line complexity
function behindBody(tracked: Tracked, followed: number[][]): number[][] {
  const rows = tracked.hands ?? [];
  const poses = tracked.pose ?? [];
  const hidden: number[] = [];
  for (const [t = 0, x = 0, y = 0] of followed) {
    const k = Math.round(t * tracked.fps);
    if (!(k >= 0 && k < rows.length && k < poses.length)) continue;
    const boxes = [rows[k]!.L, rows[k]!.R].filter((b): b is HandBox => b !== null);
    const body = poses[k]!.body ?? [];
    const head = poses[k]!.head ?? [];
    if (!boxes.length) continue;
    const box = boxes.reduce((a, b) => (dist(b, [x, y]) < dist(a, [x, y]) ? b : a));
    if (box.length <= 6 || box[6] !== GUESSED) continue;
    const outline = [0, 2, 4, 6].map((i) => [at0(body, i), at0(body, i + 1)] as [number, number]);
    const onBody = body.length >= 8 && insideOutline(at0(box, 0), at0(box, 1), outline, ON_BODY);
    const facing = head.length >= 6 && at0(head, 2) - at0(head, 4) >= FACING;
    if (onBody || (head.length >= 6 && !facing)) hidden.push(round(t, 2));
  }
  const out: number[][] = [];
  const step = 1 / tracked.fps;
  for (const t of hidden) {
    const last = out.at(-1);
    if (last && t - at0(last, 1) <= 2 * step + 1e-6) last[1] = round(t + step, 2);
    else out.push([t, round(t + step, 2)]);
  }
  return out.filter((s) => at0(s, 1) - at0(s, 0) >= 2 * step - 1e-6);
}

function merged(stretches: number[][]): number[][] {
  const out: number[][] = [];
  for (const [start = 0, end = 0] of sortedRows(stretches)) {
    const last = out.at(-1);
    if (last && start <= at0(last, 1)) last[1] = Math.max(at0(last, 1), end);
    else out.push([start, end]);
  }
  return out;
}

interface Fling {
  at: number;
  side: Side;
  way: string;
}

/** The fastest move of either hand after `after`: the throw, when it is fast enough to be one. */
// fallow-ignore-next-line complexity
function fling(tracked: Tracked, after = 0): Fling | null {
  let best: [number, number, Side, number, number] | null = null;
  for (const side of ["L", "R"] as const) {
    const points = path(tracked, side, after, tracked.seconds);
    for (let k = 1; k < points.length; k += 1) {
      const a = points[k - 1]!;
      const b = points[k]!;
      if (at0(b, 0) - at0(a, 0) > STEP * 1.5) continue;
      const speed = dist(a.slice(1, 3), b.slice(1, 3)) / (at0(b, 0) - at0(a, 0));
      if (best === null || speed > best[0])
        best = [
          speed,
          (at0(a, 0) + at0(b, 0)) / 2,
          side,
          at0(b, 1) - at0(a, 1),
          at0(b, 2) - at0(a, 2),
        ];
    }
  }
  if (best === null || best[0] < FLING) return null;
  const [, at, side, dx, dy] = best;
  const way = -dy > Math.abs(dx) ? "up" : dx < 0 ? "left" : "right";
  return { at: round(at, 2), side, way };
}

/** A rule's moment: a number, a value's name, or names added up; 0 for anything not set. */
function beat(params: JsonObject, said: Json | undefined): number {
  let total = 0;
  for (const name of Array.isArray(said) ? said : [said ?? null]) {
    const value = isNumber(name) ? name : params[String(name)];
    total += isNumber(value) ? value : 0;
  }
  return total;
}

/** A path with each short loss (SHORT_GAP or less) filled every STEP along the line across it. */
function bridged(points: number[][]): number[][] {
  const out: number[][] = [];
  for (const point of points) {
    const last = out.at(-1);
    if (
      last &&
      STEP * 1.5 < at0(point, 0) - at0(last, 0) &&
      at0(point, 0) - at0(last, 0) <= SHORT_GAP + 1e-6
    ) {
      const count = Math.round((at0(point, 0) - at0(last, 0)) / STEP);
      for (let k = 1; k < count; k += 1)
        out.push([
          round(at0(last, 0) + k * STEP, 2),
          ...last.slice(1).map((a, i) => round(a + ((at0(point, i + 1) - a) * k) / count, 3)),
        ]);
    }
    out.push(point);
  }
  return out;
}

function breaks(points: number[][], start: number, end: number): number | null {
  const inside = points.filter((p) => start - 1e-6 <= at0(p, 0) && at0(p, 0) <= end + 1e-6);
  if (!inside.length || at0(inside[0]!, 0) - start > SHORT_GAP) return round(start, 2);
  for (let k = 1; k < inside.length; k += 1)
    if (at0(inside[k]!, 0) - at0(inside[k - 1]!, 0) > SHORT_GAP + 1e-6)
      return at0(inside[k - 1]!, 0);
  return end - at0(inside.at(-1)!, 0) > SHORT_GAP ? at0(inside.at(-1)!, 0) : null;
}

function filled(values: (number | null)[]): number[] {
  const known = values.flatMap((v, i) => (v === null ? [] : [i]));
  return values.map((value, i) => {
    if (value !== null) return value;
    const before = known.filter((k) => k < i).at(-1);
    const after = known.find((k) => k > i);
    if (before === undefined || after === undefined) return values[after ?? before ?? 0] ?? 0;
    const [a, b] = [values[before] ?? 0, values[after] ?? 0];
    return a + ((b - a) * (i - before)) / (after - before);
  });
}

function resampled(values: number[], fps: number, seconds: number): number[] {
  const out: number[] = [];
  for (let n = 0; n < Math.max(1, Math.round(seconds * FRAME_FPS)); n += 1) {
    const at = Math.min(values.length - 1, (n / FRAME_FPS) * fps);
    const low = Math.trunc(at);
    const high = Math.min(values.length - 1, low + 1);
    out.push(round(at0(values, low) + (at0(values, high) - at0(values, low)) * (at - low), 4));
  }
  return out;
}

function frames(tracked: Tracked, key: string, margin = 0): number[][] | null {
  const points = handOf(tracked, key);
  if (!points.length || points.filter(Boolean).length < Math.max(2, ENOUGH * points.length))
    return null;
  const xs = resampled(
    filled(points.map((p) => (p ? at0(p, 0) : null))),
    tracked.fps,
    tracked.seconds,
  );
  const ys = resampled(
    filled(points.map((p) => (p ? at0(p, 1) : null))),
    tracked.fps,
    tracked.seconds,
  );
  return xs.map((x, k) => [round(Math.min(Math.max(x, margin), 1 - margin), 4), at0(ys, k)]);
}

function gap(tracked: Tracked): JsonObject | null {
  const lefts: (number | null)[] = [];
  const rights: (number | null)[] = [];
  for (const row of tracked.hands ?? []) {
    const ordered = [row.L, row.R]
      .filter((b): b is HandBox => b !== null)
      .sort((a, b) => at0(a, 0) - at0(b, 0));
    const two = ordered.length === 2;
    lefts.push(two ? at0(ordered[0]!, 3) : null);
    rights.push(two ? at0(ordered[1]!, 2) : null);
  }
  if (
    !lefts.length ||
    lefts.filter((v) => v !== null).length <
      Math.max(2, Math.min(ENOUGH * lefts.length, GESTURE_SECONDS * tracked.fps))
  )
    return null;
  return {
    fps: FRAME_FPS,
    l: resampled(filled(lefts), tracked.fps, tracked.seconds),
    r: resampled(filled(rights), tracked.fps, tracked.seconds),
  };
}

function gapRange(made: JsonObject): Record<string, number> {
  const l = listOf(made.l).filter(isNumber);
  const r = listOf(made.r).filter(isNumber);
  const gaps = l.map((left, k) => at0(r, k) - left).sort((a, b) => a - b);
  if (gaps.length < 2) return {};
  const closed = at0(gaps, Math.floor(gaps.length / 10)) + 0.02;
  const opened = Math.max(at0(gaps, gaps.length - 1 - Math.floor(gaps.length / 10)), closed + 0.1);
  return { gap_closed: round(closed, 3), gap_open: round(opened, 3) };
}

const REF = /^@track:(L|R|hand|other|face)(?::(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?))?$/;

class TrackError extends Error {}

function refOf(value: Json): RegExpExecArray | null {
  if (typeof value !== "string" || !value.startsWith("@track:")) return null;
  const found = REF.exec(value);
  if (!found)
    throw new TrackError(
      `'${value}' is not a track reference: "@track:" then L, R, hand, other or face, and optionally seconds as ":1.2-3.4".`,
    );
  return found;
}

function refs(value: Json): string[] {
  if (Array.isArray(value)) return value.flatMap(refs);
  if (isObject(value)) return Object.values(value).flatMap(refs);
  const found = refOf(value);
  return found ? [found[1] ?? ""] : [];
}

/** The moment to take the person's picture at and the square to cut, `x,y,w,h` in the video's pixels. */
export function portrait(tracked: Tracked, width: number, height: number): [number, string] | null {
  const faces = (tracked.faces ?? []).filter((f) => f.length === 4);
  if (!faces.length) return null;
  const best = faces.reduce((a, b) =>
    Math.abs(at0(b, 0) - tracked.seconds / 2) < Math.abs(at0(a, 0) - tracked.seconds / 2) ? b : a,
  );
  const [t = 0, cx = 0, cy = 0, w = 0] = best;
  const side = Math.trunc(Math.min(width, height, Math.max(64, w * width * PORTRAIT_ROOM)));
  const x = Math.trunc(Math.min(Math.max(0, cx * width - side / 2), width - side));
  const y = Math.trunc(Math.min(Math.max(0, cy * height - side / 2), height - side));
  return [t, `${x},${y},${side},${side}`];
}

function setAt(params: JsonObject, dotted: string): boolean {
  let here: Json = params;
  for (const part of dotted.split(".")) {
    if (!isObject(here) || !(part in here)) return false;
    here = here[part] ?? null;
  }
  return true;
}

function put(params: JsonObject, dotted: string, value: Json): void {
  const parts = dotted.split(".");
  const last = parts.pop() ?? "";
  let here = params;
  for (const part of parts) {
    const inner = here[part];
    const next: JsonObject = isObject(inner) ? { ...inner } : {};
    here[part] = next;
    here = next;
  }
  here[last] = value;
}

export interface Rule extends JsonObject {}

/** The effect's values that follow something, each with its of, as and else. */
export function declared(
  meta: JsonObject,
  kinds: Set<string> = new Set([...HAND_KINDS, "face"]),
): Map<string, Rule> {
  const out = new Map<string, Rule>();
  for (const [name, given] of Object.entries(objectOf(meta.follows))) {
    const rule: JsonObject = isObject(given) ? given : { of: given };
    if (kinds.has(String(rule.of)))
      out.set(name, { ...rule, as: rule.as || "path", else: rule.else ?? null });
  }
  return out;
}

/** Whether all the effect still wants of the person is their picture, which the run's head sample can cut. */
export function pictureOnly(meta: JsonObject, params: JsonObject): boolean {
  if (refs(params).length) return false;
  const left = [...declared(meta)].filter(([name, rule]) => !setAt(params, name) || rule.overrides);
  return left.length > 0 && left.every(([, rule]) => rule.of === "face" && rule.as === "picture");
}

/** The face in `start` to `end` s from the run's head sample ([t, nose x, nose y, ear to ear]), for `portrait`. */
export function headsTracked(heads: number[][], start: number, end: number): Tracked {
  const faces = heads
    .filter(([t = 0]) => t >= start - 0.5 && t <= end + 0.5)
    .map(([t = 0, x = 0, y = 0, w = 0]) => [
      round(Math.max(0, t - start), 3),
      x,
      y,
      round(w * 1.2, 4),
    ]);
  return { seconds: round(end - start, 3), fps: 1, hands: null, faces, failed: {}, pose: null };
}

/** Which of "hands" and "face" this effect needs measured, for the values left to it and the references written. */
export function wanted(meta: JsonObject, params: JsonObject): Set<string> {
  const kinds = new Set(refs(params));
  for (const [name, rule] of declared(meta))
    if (!setAt(params, name) || rule.overrides) kinds.add(String(rule.of));
  const want = new Set<string>();
  if ([...kinds].some((k) => HAND_KINDS.has(k))) want.add("hands");
  if (kinds.has("face")) want.add("face");
  return want;
}

function why(tracked: Tracked, of: string): string {
  const kind = of === "face" ? "face" : "hands";
  if (kind in tracked.failed)
    return `${kind === "face" ? "face" : "hand"} tracking could not run (${tracked.failed[kind]})`;
  return kind === "face"
    ? "no face was found in these seconds"
    : "no hand was found often enough in these seconds";
}

function foundText(tracked: Tracked, key: string): string {
  if (key === "face") return `the face (${(tracked.faces ?? []).length} moments)`;
  const points = handOf(tracked, key);
  let side = key;
  if (key === "hand" || key === "other") {
    const mine = moving(tracked);
    side = key === "hand" ? mine : otherSide(mine);
  }
  return `the person's ${side === "L" ? "left" : "right"} hand (${points.filter(Boolean).length} of ${points.length} frames)`;
}

/** A path's x and y (y in x's units) and their means. */
function centred(
  points: number[][],
  aspect: number,
): { xs: number[]; ys: number[]; mx: number; my: number } {
  const xs = points.map((p) => at0(p, 1));
  const ys = points.map((p) => at0(p, 2) * aspect);
  return {
    xs,
    ys,
    mx: xs.reduce((a, b) => a + b, 0) / xs.length,
    my: ys.reduce((a, b) => a + b, 0) / ys.length,
  };
}

function spans(points: number[][], aspect: number): [number, number, number] {
  const { xs, ys, mx, my } = centred(points, aspect);
  const sxx = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  const syy = ys.reduce((s, y) => s + (y - my) ** 2, 0);
  const sxy = xs.reduce((s, x, k) => s + (x - mx) * (at0(ys, k) - my), 0);
  const turn = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const along = xs.map((x, k) => (x - mx) * Math.cos(turn) + (at0(ys, k) - my) * Math.sin(turn));
  const across = xs.map((x, k) => -(x - mx) * Math.sin(turn) + (at0(ys, k) - my) * Math.cos(turn));
  const span = (v: number[]) => Math.max(...v) - Math.min(...v);
  return [
    span(along),
    span(across),
    Math.hypot(at0(xs, 0) - at0(xs, xs.length - 1), at0(ys, 0) - at0(ys, ys.length - 1)),
  ];
}

function isLoop(points: number[][], aspect: number): boolean {
  if (points.length < 8) return false;
  const [long, short, ends] = spans(points, aspect);
  return long >= LOOP_WIDE && short >= LOOP_ROUND * long && ends <= LOOP_CLOSED * long;
}

const remainder = (x: number, y: number) => x - y * Math.round(x / y);

function turns(points: number[][], aspect: number): number {
  const { xs, ys, mx, my } = centred(points, aspect);
  const angles = xs.map((x, k) => Math.atan2(at0(ys, k) - my, x - mx));
  const swept = angles
    .slice(1)
    .reduce((s, b, k) => s + remainder(b - at0(angles, k), 2 * Math.PI), 0);
  return Math.abs(swept) / (2 * Math.PI);
}

function findLoop(points: number[][], aspect: number): [number, number] | null {
  let best: [number, number, number, number] | null = null;
  const times = points.map((p) => at0(p, 0));
  const [low, high] = LOOP_SECONDS;
  times.forEach((start, i) => {
    for (let j = i + 1; j < points.length; j += 1) {
      const length = at0(times, j) - start;
      if (length < low) continue;
      if (length > high) break;
      const stretch = points.slice(i, j + 1);
      if (!isLoop(stretch, aspect)) continue;
      const turned = turns(stretch, aspect);
      if (turned < LOOP_TURNS) continue;
      const key = [-round(Math.abs(turned - 1), 1), -length];
      if (best === null || lexical(key, [best[0], best[1]]) > 0)
        best = [key[0]!, key[1]!, start, at0(times, j)];
    }
  });
  return best ? [best[2], best[3]] : null;
}

function ring(points: number[][], shape: JsonObject, aspect: number): JsonObject {
  const rx = Number(shape.rx || 0.26);
  const ry = Number(shape.ry || 0.16);
  const raised = [...points]
    .sort((a, b) => at0(a, 2) - at0(b, 2))
    .slice(0, Math.max(1, Math.ceil(points.length * RAISED)));
  const xs = raised.map((p) => at0(p, 1));
  const ys = raised.map((p) => at0(p, 2));
  const cx = Math.min(Math.max((Math.min(...xs) + Math.max(...xs)) / 2, rx + 0.02), 1 - rx - 0.02);
  const cy = Math.min(
    Math.max((Math.min(...ys) + Math.max(...ys)) / 2, ry / aspect + 0.02),
    1 - ry / aspect - 0.02,
  );
  return { ...shape, cx: round(cx, 3), cy: round(cy, 3) };
}

/** The values with every reference replaced by its path, and every value the effect says follows something set from this
 * clip; and what to tell the fit: what each value follows, and which ones nothing was found for. */
// fallow-ignore-next-line complexity
export function fill(
  meta: JsonObject,
  params: JsonObject,
  tracked: Tracked,
  aspect = 16 / 9,
): [JsonObject, string[]] {
  const lost: string[] = [];
  const rules = declared(meta);
  const broke = new Map<string, number>();
  const pens = hasTips(tracked)
    ? new Set([...rules].filter(([, rule]) => rule.as === "loop").map(([name]) => name))
    : new Set<string>();
  const followed: string[] = [];
  const thrown = new Map<string, Fling>();
  for (const [name, rule] of rules)
    if (rule.as === "fling") {
      const found = fling(tracked, beat(params, rule.after));
      if (found) thrown.set(name, found);
    }
  const metaParams = objectOf(meta.params);

  // fallow-ignore-next-line complexity
  const expand = (value: Json, name: string): Json => {
    if (isObject(value))
      return Object.fromEntries(
        Object.entries(value).map(([key, inner]) => [
          key,
          expand(inner, name ? `${name}.${key}` : key),
        ]),
      );
    if (Array.isArray(value)) return value.map((inner) => expand(inner, name));
    const found = refOf(value);
    if (!found) return value;
    let key = found[1] ?? "";
    const first = Number(found[2] ?? 0);
    let last = found[3] ? Number(found[3]) : tracked.seconds;
    const throw1 = thrown.get(String(rules.get(name)?.until ?? ""));
    if (throw1) {
      last = Math.max(last, throw1.at + FLING_TAIL);
      key = key === "hand" || key === "other" ? throw1.side : key;
    }
    const made = path(tracked, key, first, last, pens.has(name));
    if (made.length < 2) {
      lost.push(`${name} (${why(tracked, key)})`);
      return null;
    }
    if (rules.get(name)?.ends) {
      const gapAt = breaks(made, first, Math.min(last, tracked.seconds));
      if (gapAt !== null) broke.set(name, gapAt);
    }
    return made;
  };

  const out: JsonObject = Object.fromEntries(
    Object.entries(params).map(([key, inner]) => [key, expand(inner, key)]),
  );
  for (const name of listOf(meta.clear)) if (!(String(name) in out)) out[String(name)] = null;
  for (const [name, throw1] of thrown) {
    const rule = rules.get(name)!;
    const guessed = out[name];
    if (isNumber(guessed) && Math.abs(guessed - throw1.at) <= FLING_SLACK) continue;
    if (isNumber(guessed) && !rule.overrides) continue;
    out[name] = throw1.at;
    if (rule.way && String(rule.way) in metaParams) out[String(rule.way)] = throw1.way;
    const said = isNumber(guessed) ? `was ${g(guessed)}, ` : "";
    followed.push(
      `${name} follows the throw in this clip: the ${throw1.side === "L" ? "left" : "right"} hand's fastest move (${said}now ${g(throw1.at)} s, ${throw1.way})`,
    );
  }
  if (pens.size)
    for (const name of ["penMap", "penOffset"]) if (name in metaParams) out[name] = null;
  const told: string[] = [];
  for (const [name, rule] of rules) {
    if (setAt(params, name) || rule.as === "fling") continue;
    const of = String(rule.of);
    const shape = String(rule.as);
    let made: Json = null;
    if (shape === "picture") made = null;
    else if (shape === "gap") made = gap(tracked);
    else if (shape === "frames") made = frames(tracked, of, Number(rule.margin || 0));
    else if (shape === "away") made = tracked.pose ? away(tracked) : null;
    else if (shape === "window") {
      made = faceWindow(tracked.faces, rule, aspect);
      if (!made) throw new Refused(`${name} frames the face in a window, and ${why(tracked, of)}`);
    } else if (shape === "peak") {
      const tapped = peakAt(tracked, of);
      made = tapped ? tapped[0] : null;
      const point = objectOf(rule.point);
      (["x", "y"] as const).forEach((axis, k) => {
        const target = point[axis];
        if (tapped && typeof target === "string" && target && !setAt(params, target))
          put(out, target, tapped[k + 1] ?? 0);
      });
    } else {
      const walked = path(tracked, of, 0, null, pens.has(name));
      made = walked.length >= Math.max(2, (ENOUGH * tracked.seconds) / STEP) ? walked : null;
    }
    if (shape === "loop" && Array.isArray(made)) {
      let walked = made.map((p) => listOf(p).filter(isNumber));
      const start = params.drawAt;
      const length = params.drawDur;
      let drawn = walked;
      if (isNumber(start) && isNumber(length))
        drawn = walked.filter((p) => start - 0.3 <= at0(p, 0) && at0(p, 0) <= start + length + 0.3);
      else {
        const loop = findLoop(walked, aspect);
        if (loop) {
          const [first, last] = loop;
          drawn = walked.filter((p) => first <= at0(p, 0) && at0(p, 0) <= last);
          walked = path(tracked, of, Math.max(0, first - 0.2), last + 0.2, pens.has(name));
          made = walked;
          const leave = Math.min(last + LOOP_HOLD, Math.max(last, tracked.seconds - 0.4));
          const beats: JsonObject = {
            drawAt: round(first, 2),
            drawDur: round(last - first, 2),
            textAt: round(first + 0.22, 2),
            outAt: round(leave, 2),
          };
          for (const [key, value] of Object.entries(beats))
            if (key in metaParams && !(key in out)) out[key] = value;
        }
      }
      for (const [key, value] of Object.entries(objectOf(rule.set)))
        if (!(key in out)) out[key] = value;
      if (!isLoop(drawn, aspect)) {
        put(out, name, rule.else ?? null);
        if (isObject(rule.ring) && !("ring" in params))
          out.ring = ring(drawn.length ? drawn : walked, rule.ring, aspect);
        told.push(
          `${name}: ${foundText(tracked, of)} is in these seconds but does not draw a round, closed loop, so no ink is laid along it. The ring is the effect's own, drawn where the hand moves; say that this clip has no circling move`,
        );
        continue;
      }
    }
    if (made === null) {
      if (shape !== "peak" || rule.else !== null) put(out, name, rule.else ?? null);
      lost.push(`${name} (${why(tracked, of)})`);
    } else {
      if (rule.ends && Array.isArray(made) && made.length) {
        const rows = made.map((p) => listOf(p).filter(isNumber));
        const gapAt = breaks(rows, at0(rows[0]!, 0), tracked.seconds);
        if (gapAt !== null) broke.set(name, gapAt);
      }
      put(out, name, made);
      if (shape === "gap" && isObject(made)) {
        const parent = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : "";
        for (const [key, value] of Object.entries(gapRange(made))) {
          const dotted = parent ? `${parent}.${key}` : key;
          if (!setAt(params, dotted)) put(out, dotted, value);
        }
      }
      followed.push(
        `${name} follows ${of === "palms" ? "the gap between the two palms" : foundText(tracked, of)}`,
      );
    }
  }
  for (const [name, gapAt] of broke) {
    const beatName = String(rules.get(name)?.ends);
    const value = out[beatName];
    if (isNumber(value) && gapAt < value) {
      told.push(
        `${name}: the person is lost from ${g(gapAt)} s, so ${beatName} moves from ${g(value)} to ${g(gapAt)} and the effect finishes there`,
      );
      out[beatName] = round(gapAt, 2);
    }
  }
  for (const [name, rule] of rules) {
    const pathOf = out[String(rule.hidden ?? "")];
    if (rule.as === "away" && Array.isArray(pathOf) && pathOf.length && !setAt(params, name)) {
      const hid = behindBody(
        tracked,
        pathOf.map((p) => listOf(p).filter(isNumber)),
      );
      if (hid.length) {
        put(
          out,
          name,
          merged([...listOf(out[name]).map((p) => listOf(p).filter(isNumber)), ...hid]),
        );
        followed.push(
          `${name} also holds where the hand of ${String(rule.hidden)} is behind the body (${hid.map(([a = 0, b = 0]) => `${g(a)}-${g(b)} s`).join(", ")})`,
        );
      }
    }
  }
  const notes = followed.length ? [`tracked in this clip: ${followed.join("; ")}.`] : [];
  notes.push(...told.map((line) => `${line}.`));
  if (lost.length)
    notes.push(
      `NOT tracked: ${lost.join("; ")}. Nothing of the original film's motion is used: the effect plays on its own timing and place instead of following the person, so check the stills, set these values by eye from them or choose seconds where the hand or face shows, and tell the person it was not tracked.`,
    );
  return [out, notes];
}

function wrist(pose: Pose, side: Side): number[] | null {
  const points = pose[side];
  if (!points || points.length < 7 || at0(points, 6) < WRIST_SEEN) return null;
  const x = (at0(points, 0) + at0(points, 2) + at0(points, 4)) / 3;
  const y = (at0(points, 1) + at0(points, 3) + at0(points, 5)) / 3;
  if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return null;
  return [x, y, at0(points, 2), at0(points, 3)];
}

/** Each frame's hands as the person's own left and right, a lost one placed from the skeleton's wrist. */
export function boxes(found: HandSeen[][], posesGiven: Pose[] | null): Hands[] {
  const poses =
    posesGiven && posesGiven.length === found.length ? posesGiven : found.map((): Pose => ({}));
  // fallow-ignore-next-line complexity
  const out: Hands[] = found.map((hands, n) => {
    const pose = poses[n] ?? {};
    const row: Hands = { L: null, R: null };
    const wrists = { L: wrist(pose, "L"), R: wrist(pose, "R") };
    const kept = [...hands]
      .sort((a, b) => handArea(b) - handArea(a))
      .slice(0, 2)
      .map((hand) => {
        const centre = palmOf(hand);
        const xs = hand.points.map((p) => p[0]);
        const tip = hand.points[INDEX_TIP] ?? [0, 0];
        return {
          hand,
          box: [
            at0(centre, 0),
            at0(centre, 1),
            round(Math.min(...xs), 4),
            round(Math.max(...xs), 4),
            round(tip[0], 4),
            round(tip[1], 4),
          ],
        };
      });
    if (wrists.L || wrists.R) {
      const pairs: [number, number, Side][] = [];
      kept.forEach(({ box }, k) => {
        for (const side of ["L", "R"] as const) {
          const w = wrists[side];
          if (w) pairs.push([dist(box, w), k, side]);
        }
      });
      pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]));
      const used = new Set<number>();
      for (const [distance, k, side] of pairs)
        if (distance <= NEAR_WRIST && !used.has(k) && row[side] === null) {
          row[side] = kept[k]!.box;
          used.add(k);
        }
    } else
      for (const { hand, box } of kept) {
        let side: Side = hand.side === "Right" ? "R" : "L";
        if (row[side] !== null) side = otherSide(side);
        row[side] = box;
      }
    return row;
  });
  for (const side of ["L", "R"] as const) {
    const both = out
      .map((row, n) => [row[side], wrist(poses[n] ?? {}, side)] as const)
      .filter((pair): pair is readonly [HandBox, number[]] => pair[0] !== null && pair[1] !== null);
    const shift = (
      [
        [0, 0],
        [1, 1],
        [4, 2],
        [5, 3],
      ] as const
    ).map(([i, j]) =>
      median(
        both.map(([box, w]) => at0(box, i) - at0(w, j)),
        0,
      ),
    );
    const half = median(
      both.map(([box]) => (at0(box, 3) - at0(box, 2)) / 2),
      HALF_HAND,
    );
    out.forEach((row, n) => {
      const w = wrist(poses[n] ?? {}, side);
      if (row[side] === null && w) {
        const x = at0(w, 0) + at0(shift, 0);
        const y = at0(w, 1) + at0(shift, 1);
        row[side] = [
          round(x, 4),
          round(y, 4),
          round(x - half, 4),
          round(x + half, 4),
          round(at0(w, 2) + at0(shift, 2), 4),
          round(at0(w, 3) + at0(shift, 3), 4),
          GUESSED,
        ];
      }
    });
    unspiked(out, side);
  }
  return out;
}

function unspiked(rows: Hands[], side: Side): void {
  for (let k = 1; k < rows.length - 1; k += 1) {
    const [before, now, after] = [rows[k - 1]![side], rows[k]![side], rows[k + 1]![side]];
    if (!(before && now && after) || dist(before, after) > SPIKE) continue;
    if (dist(now, before) > SPIKE && dist(now, after) > SPIKE)
      rows[k]![side] = before.map((a, i) => round((a + at0(after, i)) / 2, 4));
  }
}

function goneBy(faces: number[][], t: number, x: number): boolean {
  const before = faces.filter((f) => at0(f, 0) <= t);
  if (!before.length) return false;
  const last = at0(before.at(-1)!, 1);
  return (last < FACE_EDGE && x < FACE_EDGE) || (last > 1 - FACE_EDGE && x > 1 - FACE_EDGE);
}

/** The faces the detector found, and where it found none, the skeleton's head as one, marked by a fifth value. */
export function withHeads(faces: number[][], poses: Pose[] | null, fps: number): number[][] {
  if (!poses) return faces;
  const widths = faces.map((f) => at0(f, 3));
  let trail = sortedRows(faces);
  const out = [...faces];
  // fallow-ignore-next-line complexity
  poses.forEach((pose, k) => {
    const head = pose.head;
    const t = round(k / fps, 3);
    if (
      !head ||
      head.length < 7 ||
      at0(head, 6) < SEEN ||
      faces.some((f) => Math.abs(at0(f, 0) - t) <= SHORT_GAP / 2)
    )
      return;
    const x = at0(head, 0);
    const y = (at0(head, 1) + at0(head, 3) + at0(head, 5)) / 3;
    if (x >= 0 && x <= 1 && y >= 0 && y <= 1 && !goneBy(trail, t, x)) {
      const taken = [
        t,
        round(x, 4),
        round(y, 4),
        round(median(widths, Math.abs(at0(head, 2) - at0(head, 4)) * 1.2), 4),
        0,
      ];
      out.push(taken);
      trail = sortedRows([...trail, taken]);
    }
  });
  return sortedRows(out);
}

/** The faces of the one person the clip is about, not a poster's or a shadow's. */
export function oneFace(faces: number[][]): number[][] {
  const runs: number[][][] = [];
  for (const face of sortedRows(faces)) {
    const [, x = 0, y = 0, w = 0] = face;
    const near = runs.filter((run) => {
      const last = run.at(-1)!;
      return (
        dist(last.slice(1, 3), [x, y]) <= FACE_STEP + at0(last, 3) &&
        1 / FACE_SIZE <= w / Math.max(at0(last, 3), 1e-6) &&
        w / Math.max(at0(last, 3), 1e-6) <= FACE_SIZE
      );
    });
    if (near.length)
      near
        .reduce((a, b) =>
          dist(b.at(-1)!.slice(1, 3), [x, y]) < dist(a.at(-1)!.slice(1, 3), [x, y]) ? b : a,
        )
        .push(face);
    else runs.push([face]);
  }
  const weight = (run: number[][]) => run.reduce((s, f) => s + at0(f, 3), 0);
  return runs.length ? runs.reduce((a, b) => (weight(b) > weight(a) ? b : a)) : [];
}

export interface Move extends JsonObject {
  hand: string;
  from_s: number;
  to_s: number;
  from: number[];
  to: number[];
}

/** Each fast hand move: who, from when to when, from where to where. */
export function handMoves(tracked: Tracked): Move[] {
  const moves: Move[] = [];
  for (const [side, points] of Object.entries(sides(tracked))) {
    let run: Move | null = null;
    for (let index = 1; index < points.length; index += 1) {
      const before = points[index - 1] ?? null;
      const now = points[index] ?? null;
      const fast = Boolean(before && now && dist(before, now) * tracked.fps > MOVING);
      if (fast && before && now) {
        run ??= {
          hand: side,
          from_s: round((index - 1) / tracked.fps, 2),
          from: before.map((v) => round(v, 3)),
          to_s: 0,
          to: [],
        };
        run.to_s = round(index / tracked.fps, 2);
        run.to = now.map((v) => round(v, 3));
      } else if (run) {
        moves.push(run);
        run = null;
      }
    }
    if (run) moves.push(run);
  }
  return moves.sort((a, b) => a.from_s - b.from_s).slice(0, 12);
}
