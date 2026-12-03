// Where the person is: the head across the whole clip, read about once a second before the plan, for the box every text
// keeps clear of; the hands and raised fingers only in the seconds of an effect chosen to follow them.
import { faceBoxes, faceSummary } from "../measure/face.js";
import { probeVideo } from "../measure/media.js";
import type { Body, BodyReader } from "./body.js";
import { HEAD_FPS, type Scanned } from "./clip.js";
import { longestRead } from "./body.js";
import { g, isObject, type Json, type JsonObject, listOf, objectOf, round } from "./json.js";
import {
  boxes,
  declared,
  FPS as TRACK_FPS,
  type HandSeen,
  handArea,
  handMoves,
  HAND_KINDS,
  type Move,
  oneFace,
  SEEN,
  type Tracked,
  withHeads,
} from "./track.js";

// Enough frames a second to see that a hand is up or moving; the seconds an effect plays on are measured closely later.
const FPS = 5;
const GAP_SECONDS = 0.5;
const MOVES = 40;

export interface Motion extends JsonObject {
  said: string;
  hands: boolean;
  /** [t, x, y, width] of the head where the skeleton saw it. */
  heads: number[][];
  moves: Move[];
  /** [t, how many fingers are held up] where any are. */
  fingers: number[][];
}

export const isMotion = (value: Json): value is Motion =>
  isObject(value) &&
  typeof value.said === "string" &&
  typeof value.hands === "boolean" &&
  Array.isArray(value.heads) &&
  Array.isArray(value.moves) &&
  Array.isArray(value.fingers);

// Each finger's tip, middle joint and knuckle among the hand's 21 landmarks.
const FINGERS: Record<string, [number, number, number]> = {
  index: [8, 6, 5],
  middle: [12, 10, 9],
  ring: [16, 14, 13],
  pinky: [20, 18, 17],
};
export const FINGER_NAMES = new Set(Object.keys(FINGERS));
const UP_SECONDS = 0.3;
const LOST_SECONDS = 0.25;

/** The fingers of one hand held up straight to count; `shape` is the frame's height over its width. */
function raised(hand: HandSeen, shape: number): Map<string, [number, number]> {
  const at = (k: number): [number, number] => {
    const p = hand.points[k] ?? [0, 0];
    return [p[0], p[1] * shape];
  };
  const wrist = at(0);
  const far = (p: [number, number]) => Math.hypot(p[0] - wrist[0], p[1] - wrist[1]);
  const out = new Map<string, [number, number]>();
  for (const [name, [tip, joint, knuckle]] of Object.entries(FINGERS)) {
    const [a, b, c] = [at(tip), at(joint), at(knuckle)];
    if (far(a) <= 1.1 * far(b)) continue;
    if (
      !(
        a[1] < b[1] &&
        b[1] < c[1] &&
        c[1] < wrist[1] &&
        Math.abs(a[0] - c[0]) < 0.8 * (c[1] - a[1])
      )
    )
      return new Map();
    out.set(name, hand.points[tip] ?? [0, 0]);
  }
  return out.has("pinky") ? new Map() : out;
}

function stretches(tracked: Tracked, at: number, before: number[][]): number[][] {
  const out = before.map((each) => [...each]);
  (tracked.hands ?? []).forEach((row, k) => {
    if (![row.L, row.R].some((box) => box && box.length < 7)) return;
    const t = round(at + k / tracked.fps, 2);
    const last = out.at(-1);
    if (last && t - (last[1] ?? 0) <= GAP_SECONDS) last[1] = t;
    else out.push([t, t]);
  });
  return out;
}

const NOT_READ =
  "The hands are not read before the plan: see in the stills where a hand is up, moving or counting on its fingers. An effect that follows a hand or labels raised fingers is checked against the hands in its own seconds once it is chosen.";

function said(hands: number[][], moves: Move[]): string {
  const shown = hands.map(([a = 0, b = 0]) => `${g(a)}-${g(b)}`).join(", ") || "none";
  const fast =
    moves
      .map((m) => `${m.hand === "L" ? "left" : "right"} ${g(m.from_s)}-${g(m.to_s)}`)
      .join("; ") || "none";
  return `Hands seen, in seconds of the clip: ${shown}. Fast hand moves: ${fast}.`;
}

const lerp = (a: number[], b: number[], w: number): number[] =>
  a.map((v, i) => v + ((b[i] ?? v) - v) * w);

/** The read frames between `lo` and `hi`, `w` of the way: each hand of the nearer frame moved in a straight line toward
 * the same side's hand in the other, and the same for each body part; one seen in only one frame stays where it is. */
function between(body: Body, lo: number, hi: number, w: number): Body {
  const near = w < 0.5 ? lo : hi;
  const hands = (body.hands[near] ?? []).map((hand) => {
    const a = body.hands[lo]?.find((h) => h.side === hand.side);
    const b = body.hands[hi]?.find((h) => h.side === hand.side);
    if (!a || !b) return hand;
    const points = a.points.map((p, i) => lerp(p, b.points[i] ?? p, w) as [number, number]);
    return { side: hand.side, points };
  });
  const a = body.pose[lo] ?? {};
  const b = body.pose[hi] ?? {};
  const pose = Object.fromEntries(
    Object.entries(body.pose[near] ?? {}).map(([part, at]) => [
      part,
      a[part] && b[part] ? lerp(a[part], b[part], w) : at,
    ]),
  );
  return { hands: [hands], pose: [pose] };
}

/** A read at FPS filled out to the tracking rate for `seconds`, the frames between two read ones drawn between them. A
 * frame takes the body models the longest of anything here, and a hand does not turn in a fifth of a second. */
function filledOut(body: Body, seconds: number): Body {
  const last = body.hands.length - 1;
  if (last < 0) return body;
  const out: Body = { hands: [], pose: [] };
  for (let k = 0; k < Math.round(seconds * TRACK_FPS); k++) {
    const at = Math.min((k * FPS) / TRACK_FPS, last);
    const lo = Math.floor(at);
    const one = between(body, lo, Math.min(lo + 1, last), at - lo);
    out.hands.push(one.hands[0]!);
    out.pose.push(one.pose[0]!);
  }
  return out;
}

function windows(from: number, to: number, fps: number): [number, number][] {
  const span = longestRead(fps);
  const out: [number, number][] = [];
  for (let at = from; at === from || at < to - 0.2; at += span)
    out.push([at, Math.min(to, at + span)]);
  return out;
}

function headsOf(pose: Tracked["pose"], at: number, fps: number): number[][] {
  const out: number[][] = [];
  (pose ?? []).forEach((frame, k) => {
    const head = frame.head;
    if (head && head.length >= 7 && (head[6] ?? 0) >= SEEN)
      out.push([
        round(at + k / fps, 2),
        head[0] ?? 0,
        head[1] ?? 0,
        round(Math.abs((head[2] ?? 0) - (head[4] ?? 0)), 4),
      ]);
  });
  return out;
}

/** The heads in a frame a second from the start, read in batches the reader takes at once. */
export async function readHeads(reader: BodyReader, frames: Scanned["heads"]): Promise<Motion> {
  const batch = Math.round(longestRead(HEAD_FPS) * HEAD_FPS);
  const starts = Array.from(
    { length: Math.ceil(frames.names.length / batch) },
    (_, k) => k * batch,
  );
  const read = await Promise.all(
    starts.map((k) =>
      reader.readFrames(frames.dir, frames.names.slice(k, k + batch), HEAD_FPS, false),
    ),
  );
  const heads = starts.flatMap((k, n) => headsOf(read[n]!.pose, k / HEAD_FPS, HEAD_FPS));
  return { said: NOT_READ, hands: false, heads, moves: [], fingers: [] };
}

/** The hands, heads and raised fingers from `from` to `to` s of the clip, a few frames a second. */
export async function readMotion(
  reader: BodyReader,
  clip: string,
  from: number,
  to: number,
  width: number,
  height: number,
): Promise<Motion> {
  const spans = windows(from, to, FPS);
  const read = await Promise.all(spans.map(([a, b]) => reader.read(clip, a, b, FPS)));
  let hands: number[][] = [];
  let moves: Move[] = [];
  const heads: number[][] = [];
  const held: number[][] = [];
  spans.forEach(([at, end], n) => {
    const body = read[n]!;
    const tracked: Tracked = {
      seconds: end - at,
      fps: FPS,
      hands: boxes(body.hands, body.pose),
      faces: null,
      failed: {},
      pose: body.pose,
    };
    const shifted = handMoves(tracked).map((m) => ({
      ...m,
      from_s: round(m.from_s + at, 2),
      to_s: round(m.to_s + at, 2),
    }));
    body.hands.forEach((frame, k) => {
      const count = Math.max(0, ...frame.map((hand) => raised(hand, height / width).size));
      if (count) held.push([round(at + k / FPS, 2), count]);
    });
    heads.push(...headsOf(body.pose, at, FPS));
    hands = stretches(tracked, at, hands);
    moves = [...moves, ...shifted].slice(0, MOVES);
  });
  return { said: said(hands, moves), hands: true, heads, moves, fingers: held };
}

/** Whether the effect rides or answers a hand. */
export const wantsHands = (meta: JsonObject, needs: string[]): boolean =>
  needs.some((need) => need.includes("hand")) ||
  [...declared(meta).values()].some((rule) => HAND_KINDS.has(String(rule.of)));

/** The fingers held up in an effect's seconds, in the order they rise: {name: [[t, x, y], ...]} for the seconds each is up. */
async function fingersIn(
  reader: BodyReader,
  clip: string,
  start: number,
  end: number,
  width: number,
  height: number,
): Promise<Map<string, number[][]>> {
  const fps = TRACK_FPS;
  const shape = height / width;
  const { hands } = filledOut(await reader.read(clip, start, end, FPS), end - start);
  let best = new Map<string, number[][]>();
  const size = (found: Map<string, number[][]>) =>
    [...found.values()].reduce((sum, points) => sum + points.length, 0);
  for (const side of ["Left", "Right"]) {
    const runs = new Map<string, number[][][]>(Object.keys(FINGERS).map((name) => [name, []]));
    hands.forEach((frame, k) => {
      const seen = frame
        .filter((h) => h.side === side)
        .reduce<HandSeen | null>((a, b) => (a && handArea(a) >= handArea(b) ? a : b), null);
      for (const [name, [x, y]] of seen
        ? raised(seen, shape)
        : new Map<string, [number, number]>()) {
        const t = round(k / fps, 3);
        const run = runs.get(name)!;
        const last = run.at(-1);
        if (last && t - (last.at(-1)?.[0] ?? 0) <= LOST_SECONDS)
          last.push([t, round(x, 4), round(y, 4)]);
        else run.push([[t, round(x, 4), round(y, 4)]]);
      }
    });
    const found = new Map<string, number[][]>();
    for (const [name, run] of runs) {
      const steady = run
        .filter((each) => (each.at(-1)?.[0] ?? 0) - (each[0]?.[0] ?? 0) >= UP_SECONDS)
        .flat();
      if (steady.length) found.set(name, steady);
    }
    if (size(found) > size(best)) best = found;
  }
  return new Map([...best].sort((a, b) => (a[1][0]?.[0] ?? 0) - (b[1][0]?.[0] ?? 0)));
}

/** The values an effect says follow a raised finger, filled from this clip, and what to tell the fit. */
export async function ride(
  reader: BodyReader,
  clip: string,
  p: { start: number; end: number },
  size: { width: number; height: number },
  meta: JsonObject,
  params: JsonObject,
): Promise<[JsonObject, string[]]> {
  const rules = new Map<string, string>();
  for (const [name, rule] of Object.entries(objectOf(meta.follows)))
    if (isObject(rule) && FINGER_NAMES.has(String(rule.of))) rules.set(name, String(rule.of));
  if (!rules.size || params.layout === "pile") return [params, []];
  const up = await fingersIn(reader, clip, p.start, p.end, size.width, size.height);
  const paths: JsonObject = Object.fromEntries(
    [...rules].map(([name, of]) => [name, up.get(of) ?? null]),
  );
  if (!up.size)
    return [
      { ...params, ...paths },
      [
        "NOT tracked: no finger is held up in these seconds, so there is nothing to label. Move the effect to seconds where fingers are raised, or use another.",
      ],
    ];
  const labels = listOf(params.labels).map((each) => ({ ...objectOf(each) }));
  const order = [...up.keys()];
  labels.forEach((label, k) => {
    const name = order[k];
    if (name !== undefined)
      Object.assign(label, { track: name, at: up.get(name)?.[0]?.[0] ?? 0, tip: [0, 0] });
  });
  const told = [...up].map(
    ([name, path]) =>
      `${name} finger is up ${g(path[0]?.[0] ?? 0)}-${g(path.at(-1)?.[0] ?? 0)} s, its label rides the fingertip`,
  );
  if (labels.length > order.length)
    told.push(
      `${labels.length} labels but ${order.length} raised fingers: the last ${labels.length - order.length} are left out, say only what the fingers count`,
    );
  return [{ ...params, ...paths, labels: labels.slice(0, order.length) }, told];
}

/** The hands, skeleton and face in an effect's seconds, measured closely for the values that follow them. */
export async function measured(
  reader: BodyReader,
  clip: string,
  start: number,
  end: number,
  want: Set<string>,
): Promise<Tracked> {
  const seconds = round(end - start, 3);
  const tracked: Tracked = {
    seconds,
    fps: TRACK_FPS,
    hands: null,
    faces: null,
    failed: {},
    pose: null,
  };
  if (want.has("hands") || want.has("face")) {
    try {
      const body = filledOut(await reader.read(clip, start, start + seconds, FPS), seconds);
      tracked.pose = body.pose;
      tracked.hands = boxes(body.hands, body.pose);
    } catch {
      tracked.failed.hands = "hands_unavailable";
    }
  }
  if (want.has("face")) {
    try {
      const samples = Math.max(8, Math.min(32, Math.round((end - start) * 4) + 1));
      const found = faceSummary(
        await faceBoxes(probeVideo(clip), start, start + seconds, samples),
      ).boxes;
      const faces = found.map(({ t, box }) => [
        round(t - start, 3),
        round((box[0] ?? 0) + (box[2] ?? 0) / 2, 4),
        round((box[1] ?? 0) + (box[3] ?? 0) / 2, 4),
        round(box[2] ?? 0, 4),
      ]);
      tracked.faces = withHeads(oneFace(faces), tracked.pose, tracked.fps);
    } catch {
      tracked.failed.face = "measure_failed";
      if (tracked.pose) tracked.faces = withHeads([], tracked.pose, tracked.fps);
    }
  }
  return tracked;
}
