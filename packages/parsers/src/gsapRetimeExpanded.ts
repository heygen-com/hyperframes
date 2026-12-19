import type { GsapAnimation } from "./gsapSerialize.js";
import { readExpandedTweens, type ExpandedRead, type TweenCallInfo } from "./gsapParserAcorn.js";
import { childNodes, readProvenance } from "./gsapInline.js";

// acorn ESTree nodes are structurally untyped; mirror gsapParserAcorn.ts.
type Node = any;

export interface TimeEdit {
  start: number;
  end: number;
  value: number;
}

/** An edit, the number it replaces, and how far it moves the tweens placed by it; null for a duration. */
interface ProposedEdit extends TimeEdit {
  was: number;
  by: number | null;
}

/** A clip's tween as the retime wants it. On a trim, a helper may keep its own spacing inside the trimmed clip. */
export interface WantedTiming {
  position: GsapAnimation["position"];
  duration: GsapAnimation["duration"];
  trimmedTo?: { start: number; end: number };
}

interface ExpandedTween {
  animation: GsapAnimation;
  call: TweenCallInfo;
  want: WantedTiming | null;
}

const round = (value: number) => Math.round(value * 1000) / 1000;
/** Written times are whole milliseconds, so two that differ by less are the same one. */
const same = (a: unknown, b: unknown) =>
  a === b || (typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 0.0006);

const isInside = (node: Node, outer: Node) => node.start >= outer.start && node.end <= outer.end;

/** The nodes expansion put in place of parameters: the ones written outside the node that now holds them. */
function writtenElsewhere(node: Node, holder: Node): Node[] {
  const inner = childNodes(node).flatMap((child) => writtenElsewhere(child, node));
  return inner.length > 0 || isInside(node, holder) ? inner : [node];
}

/** The one place in the source that sets `node`'s value for this call; null when several do, or a loop index does. */
function writtenTime(node: Node, call: Node): Node | null {
  const outside = writtenElsewhere(node, call);
  const source = outside.length === 0 ? node : outside[0];
  return outside.length <= 1 ? source : null;
}

function durationNode(varsArg: Node): Node | undefined {
  return varsArg?.properties?.findLast?.(
    (prop: Node) => !prop.computed && (prop.key?.name ?? prop.key?.value) === "duration",
  )?.value;
}

/** The two places a tween call reads its time from. */
const timingNodes = (call: TweenCallInfo): Node[] =>
  [call.positionArg, durationNode(call.varsArg)].filter(Boolean);

function countByStart(nodes: readonly Node[], counts = new Map<number, number>()) {
  for (const node of nodes) {
    counts.set(node.start, (counts.get(node.start) ?? 0) + 1);
    countByStart(childNodes(node), counts);
  }
  return counts;
}

/**
 * Says whether a written time may change: everything it feeds in the expanded script is the time of a wanted tween,
 * and it sits in the statement that was expanded, since a helper's own body may also run from a call left as written.
 */
function editableTimes(
  program: Node,
  tweens: readonly ExpandedTween[],
  isFixed: (node: Node) => boolean,
) {
  const uses = countByStart([program]);
  const timed = countByStart(
    tweens.filter(({ want }) => want).flatMap(({ call }) => timingNodes(call).filter(isFixed)),
  );
  return (source: Node, { __hfSiteStart: start, __hfSiteEnd: end }: Node) =>
    isInside(source, { start, end }) && uses.get(source.start) === timed.get(source.start);
}

function proposeEdits(
  { program, resolve }: ExpandedRead,
  tweens: readonly ExpandedTween[],
  isFixed: (node: Node) => boolean,
): Map<number, ProposedEdit> {
  const editable = editableTimes(program, tweens, isFixed);
  const exact = new Map<number, ProposedEdit>();
  const derived = new Map<number, ProposedEdit>();
  const propose = (
    node: Node,
    call: Node,
    by: number | null,
    next: (written: number) => number,
  ) => {
    const source = node && writtenTime(node, call);
    if (!source || !editable(source, call)) return;
    const written = resolve(source);
    const edits = source === node ? exact : derived;
    if (typeof written !== "number" || edits.has(source.start)) return;
    const { start, end } = source;
    const moved = next(written);
    const value = moved === written ? written : round(moved);
    edits.set(start, { start, end, value, was: written, by });
  };
  for (const { animation: was, call, want } of tweens) {
    if (!want) continue;
    if (typeof was.position === "number" && typeof want.position === "number") {
      const by = want.position - was.position;
      propose(call.positionArg, call.node, by, (written) => written + by);
    }
    if (was.duration && want.duration) {
      const ratio = want.duration / was.duration;
      propose(durationNode(call.varsArg), call.node, null, (written) => written * ratio);
    }
  }
  // A time passed straight through is exact, even when it stays, so it wins over one worked back from an offset.
  return new Map([...derived, ...exact]);
}

const sameTiming = (a: GsapAnimation, b: GsapAnimation) =>
  same(a.position, b.position) && same(a.duration, b.duration);

const editsReaching = (tween: ExpandedTween, edits: ReadonlyMap<number, ProposedEdit>) => {
  const read = countByStart(timingNodes(tween.call));
  return [...edits.values()].filter((edit) => read.has(edit.start));
};

/** On a trim, whether a tween moved by just what the time that places it moved, and still starts in the clip. */
function keepsSpacing(
  tween: ExpandedTween,
  { position }: GsapAnimation,
  edits: ReadonlyMap<number, ProposedEdit>,
) {
  const was = tween.animation.position;
  const clip = tween.want?.trimmedTo;
  if (!clip || typeof position !== "number" || typeof was !== "number") return false;
  const isInClip = position >= clip.start && position < clip.end;
  const moved = position - was;
  return isInClip && editsReaching(tween, edits).some(({ by }) => by !== null && same(by, moved));
}

/** A tween must stay as it was, start where the retime wants it, or keep its helper's spacing. */
function landed(tween: ExpandedTween, now: GsapAnimation, edits: Map<number, ProposedEdit>) {
  const { animation: was, want } = tween;
  if (sameTiming(was, now)) return true;
  if (!want || ![was.duration, want.duration].some((length) => same(length, now.duration)))
    return false;
  return same(want.position, now.position) || keepsSpacing(tween, now, edits);
}

function splice(script: string, edits: Iterable<TimeEdit>): string {
  return [...edits]
    .sort((a, b) => b.start - a.start)
    .reduce((text, e) => text.slice(0, e.start) + e.value + text.slice(e.end), script);
}

/** Drops the edits that put a tween elsewhere; returns the tweens the others moved, without a length that stays. */
function keepLandedEdits(
  script: string,
  tweens: readonly ExpandedTween[],
  edits: Map<number, ProposedEdit>,
): GsapAnimation[] {
  while (edits.size > 0) {
    const after = readExpandedTweens(splice(script, edits.values()))?.tweens;
    if (after?.length !== tweens.length) break;
    const strayed = tweens.filter((tween, i) => !landed(tween, after[i]!.animation, edits));
    if (strayed.length === 0)
      return tweens
        .filter((tween, i) => !sameTiming(tween.animation, after[i]!.animation))
        .map(({ animation, want }) =>
          want?.duration === animation.duration ? { ...animation, duration: undefined } : animation,
        );
    const causes = strayed.flatMap((tween) => editsReaching(tween, edits));
    if (causes.length === 0) break;
    for (const { start } of causes) edits.delete(start);
  }
  edits.clear();
  return [];
}

/**
 * Retimes the tweens a helper call or a bounded loop makes, by rewriting the argument or literal that times them.
 * One written time can place several tweens, so it changes only when every one of them is wanted and lands right.
 */
export function retimeExpandedTweens(
  script: string,
  want: (animation: GsapAnimation) => WantedTiming | null,
  isFixed: (node: Node) => boolean,
): { edits: TimeEdit[]; moved: GsapAnimation[] } {
  const read = /\bfunction\b|=>|\bfor\b/.test(script) ? readExpandedTweens(script) : null;
  if (!read) return { edits: [], moved: [] };
  const wantIfReadable = (animation: GsapAnimation, call: TweenCallInfo) => {
    const wanted = readProvenance(call.node) ? want(animation) : null;
    if (!wanted || (call.positionArg && !isFixed(call.positionArg))) return null;
    const length = durationNode(call.varsArg);
    return length && !isFixed(length) ? { ...wanted, duration: animation.duration } : wanted;
  };
  const tweens = read.tweens.map(({ animation, call }) => ({
    animation,
    call,
    want: wantIfReadable(animation, call),
  }));
  const edits = tweens.some((tween) => tween.want)
    ? proposeEdits(read, tweens, isFixed)
    : new Map();
  const moved = keepLandedEdits(script, tweens, edits);
  return { edits: [...edits.values()].filter((edit) => edit.value !== edit.was), moved };
}
