import { decodeAuthoredAttribute, scanHtmlOpeningTags } from "@hyperframes/parsers";
import { parseStartExpression } from "@hyperframes/parsers/composition-contract";
import { templateContent } from "@hyperframes/parsers/sub-composition-validity";
import { parseStrictFiniteTimingNumber } from "../runtime/playbackRate";
import { MEDIA_START_BASIS_ATTR } from "../mediaTiming";
import { parseHTMLContent } from "./htmlDocument";

// Times rounded to hundredths end up to 0.01 s apart. A pause of one frame at 60 fps, 0.0167 s, stays.
const LONGEST_ROUNDING_SECONDS = 0.0105;
const SAME_TIME_SECONDS = 1e-6;
const MARK = "data-hf-cut-mark";
const PICTURES = "video, img";
const SCENE = "[data-composition-id]";

type OpeningTag = ReturnType<typeof scanHtmlOpeningTags>[number];
interface Timed {
  span: OpeningTag;
  start: number;
  duration: number;
}

/**
 * Rounded times can leave a gap no one cut: 1.433 + 1.433 ends at 2.866, the next clip starts at 2.867, and the frame
 * at 2.86667 is black. The earlier clip then lasts until the next one in its scene, on any track, or the scene's end.
 * Not a scene over a video that plays on: past its end it can be empty, and would cover it. A scene from its own file
 * waits until that file is in the page, and what it shows is held with it.
 */
export function closeRoundedCuts(html: string): string {
  const spans = scanHtmlOpeningTags(html).filter((span) => span.closed);
  const timed = spans.flatMap((span): Timed[] => {
    const start = parseStrictFiniteTimingNumber(read(span, "data-start"));
    const duration = parseStrictFiniteTimingNumber(read(span, "data-duration"));
    // Counted from the film's start, not its scene's, so it can't be compared with the others.
    if (read(span, MEDIA_START_BASIS_ATTR) === "global") return [];
    return start === null || duration === null || duration <= 0 ? [] : [{ span, start, duration }];
  });
  // Any time on the page a rounding past a clip's end; most pages have none and are never parsed.
  const times = spans.flatMap((span) => [read(span, "data-start"), read(span, "data-duration")]);
  const edges = times.map(parseStrictFiniteTimingNumber).filter((time) => time !== null);
  if (gapsAfter(timed, edges, SAME_TIME_SECONDS).size === 0) return html;

  const followed = referredNames(spans);
  // Outer scenes come first, so a clip that ends with its scene follows the scene's new end.
  const heldUntil = new Map<Timed, number>();
  const edits = clipsByScene(html, timed).flatMap((scene) => {
    const until = scene.root && heldUntil.get(scene.root);
    const sceneEnd = scene.root && until ? until - scene.root.start : scene.end;
    // A clip that starts relative to this one would move along with its end.
    return [...heldInScene(scene, sceneEnd)].flatMap(([clip, next]) => {
      if (namesOf(clip.span).some((name) => followed.has(name))) return [];
      heldUntil.set(clip, next);
      return lastingUntil(clip, next);
    });
  });
  return spliced(html, edits);
}

function heldInScene(scene: Scene, sceneEnd: number): Map<Timed, number> {
  const { clips, others, end } = scene;
  const cuts = gapsAfter(clips, [...clips.map(({ start }) => start), end]);
  const held = new Map([...cuts].filter(([clip, until]) => mayBeHeld(clip, until, scene)));
  for (const [other, until] of gapsAfter(others, [end])) held.set(other, until);
  if (sceneEnd === end) return held;
  for (const clip of [...clips, ...others]) {
    const until = held.get(clip) ?? endOf(clip);
    if (Math.abs(until - end) < SAME_TIME_SECONDS) held.set(clip, sceneEnd);
  }
  return held;
}

function mayBeHeld(clip: Timed, until: number, { clips, withScene }: Scene): boolean {
  return !withScene.has(clip) || (!isNotInPageYet(clip) && !isOverVideo(clip, until, clips));
}

const endOf = ({ start, duration }: Timed) => start + duration;

const isNotInPageYet = ({ span }: Timed) => read(span, "data-composition-src") !== null;

const layerOf = ({ span }: Timed) =>
  Number(/(?:^|;)\s*z-index\s*:\s*(-?\d+)/i.exec(read(span, "style") ?? "")?.[1] ?? 0);

function isOverVideo(clip: Timed, until: number, clips: readonly Timed[]): boolean {
  const paintOrder = (other: Timed) =>
    layerOf(other) - layerOf(clip) || other.span.start - clip.span.start;
  const playsThrough = (other: Timed) =>
    other.start < endOf(clip) + SAME_TIME_SECONDS && endOf(other) > until - SAME_TIME_SECONDS;
  return clips.some(
    (other) => other.span.name === "video" && paintOrder(other) < 0 && playsThrough(other),
  );
}

interface Edit {
  at: number;
  end: number;
  text: string;
}

function lastingUntil({ span, start }: Timed, next: number): Edit[] {
  const times: Record<string, number> = { "data-duration": next - start, "data-end": next };
  return span.attributes.flatMap(({ name, start: at, end }) => {
    const time = times[name];
    return time === undefined ? [] : [{ at, end, text: `${name}="${Number(time.toFixed(6))}"` }];
  });
}

const namesOf = (span: OpeningTag) =>
  [read(span, "id"), read(span, "data-composition-id")].filter((name) => name !== null);

function referredNames(spans: readonly OpeningTag[]): Set<string> {
  const starts = spans.map((span) => parseStartExpression(read(span, "data-start")));
  return new Set(starts.flatMap((start) => (start?.kind === "reference" ? [start.refId] : [])));
}

function read(span: OpeningTag, name: string): string | null {
  const attr = span.attributes.find((attr) => attr.name === name);
  return attr?.kind === "value" ? decodeAuthoredAttribute(attr.value) : null;
}

function spliced(html: string, edits: Edit[]): string {
  const parts: string[] = [];
  let from = 0;
  for (const { at, end, text } of edits.sort((a, b) => a.at - b.at)) {
    parts.push(html.slice(from, at), text);
    from = end;
  }
  return parts.join("") + html.slice(from);
}

/**
 * The clips that end a rounding short of the next edge, each with that edge. Edges count from `from` past the end: by
 * default one just before it does too, as the next clip is up by then and holding this one could cover it.
 */
function gapsAfter(
  clips: readonly Timed[],
  edges: readonly number[],
  from = -LONGEST_ROUNDING_SECONDS,
): Map<Timed, number> {
  const gaps = new Map<Timed, number>();
  const sorted = [...edges].sort((a, b) => a - b);
  let i = 0;
  for (const clip of [...clips].sort((a, b) => endOf(a) - endOf(b))) {
    const end = endOf(clip);
    while (i < sorted.length && sorted[i]! <= end + from) i++;
    const gap = (sorted[i] ?? Number.POSITIVE_INFINITY) - end;
    if (gap > SAME_TIME_SECONDS && gap < LONGEST_ROUNDING_SECONDS) gaps.set(clip, sorted[i]!);
  }
  return gaps;
}

/** The page's timed elements that show something, each with its clip. */
function shownClips(html: string, timed: readonly Timed[]): Map<Element, Timed> {
  const marks = timed.map(({ span }, i) => {
    const at = span.start + 1 + span.name.length;
    return { at, end: at, text: ` ${MARK}="${i}"` };
  });
  const document = parseHTMLContent(spliced(html, marks));
  const templates = [...document.querySelectorAll("template")].map(templateContent);
  const elements = [document, ...templates].flatMap((scope) => [
    ...(scope?.querySelectorAll(`[${MARK}]`) ?? []),
  ]);
  return new Map(
    elements.flatMap((element) => {
      const clip = timed[Number(element.getAttribute(MARK))];
      return clip && !element.matches("audio") ? [[element, clip] as const] : [];
    }),
  );
}

const showsPicture = (element: Element) =>
  element.matches(`${PICTURES}, ${SCENE}`) || element.querySelector(PICTURES) !== null;

interface Scene {
  root?: Timed | null;
  clips: Timed[];
  others: Timed[];
  withScene: Set<Timed>;
  end: number;
}

const emptyScene = (root: Element | null, shown: ReadonlyMap<Element, Timed>): Scene => ({
  root: root && shown.get(root),
  clips: [],
  others: [],
  withScene: new Set(),
  end:
    parseStrictFiniteTimingNumber(root?.getAttribute("data-duration")) ?? Number.POSITIVE_INFINITY,
});

/** Those clips by composition: every start in one counts from the same moment. */
function clipsByScene(html: string, timed: readonly Timed[]): Scene[] {
  const shown = shownClips(html, timed);
  const scenes = new Map<Element | null, Scene>();
  for (const [element, clip] of shown) {
    const root = element.parentElement?.closest(SCENE) ?? null;
    const scene = scenes.get(root) ?? emptyScene(root, shown);
    scenes.set(root, scene);
    (showsPicture(element) ? scene.clips : scene.others).push(clip);
    if (element.matches(SCENE) || element.querySelector(SCENE)) scene.withScene.add(clip);
  }
  return [...scenes.values()];
}
