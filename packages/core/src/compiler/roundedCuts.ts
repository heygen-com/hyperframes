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
const SCENE = "[data-composition-id], [data-composition-src], [data-composition-file]";
const TIMED =
  "[data-start], [data-duration], [data-end], [data-hf-authored-duration], [data-hf-authored-end]";

type OpeningTag = ReturnType<typeof scanHtmlOpeningTags>[number];
interface Timed {
  span: OpeningTag;
  start: number;
  duration: number;
}

/**
 * Rounded times can leave a gap no one cut: 1.433 + 1.433 ends at 2.866, the next clip starts at 2.867, and the frame
 * at 2.86667 is black. The earlier clip then lasts until the next one in its scene, on any track, or the scene's end.
 * A scene keeps its times: held past its end it can be empty, and would cover a video that plays on below it.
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
  // A clip that starts relative to this one would move along with its end.
  const isFollowed = ({ span }: Timed) => namesOf(span).some((name) => followed.has(name));
  const clipOf = clipsByElement(html, timed);
  const edits = picturesByScene(clipOf).flatMap((scene) =>
    [...heldInScene(scene, clipOf, isFollowed)].flatMap(([clip, next]) => lastingUntil(clip, next)),
  );
  return spliced(html, edits);
}

function heldInScene(
  { pictures, starts, end }: Scene,
  clipOf: ReadonlyMap<Element, Timed>,
  isFollowed: (clip: Timed) => boolean,
): Map<Timed, number> {
  const held = gapsAfter([...pictures.values()], [...starts, end]);
  // Inner ones first: a wrapper lasts longer only if what it shows does.
  for (const [element, clip] of [...pictures].reverse()) {
    const until = held.get(clip);
    if (until === undefined) continue;
    const windowOf = (inner: Element) => {
      const timed = clipOf.get(inner);
      return timed && { start: timed.start, end: held.get(timed) ?? endOf(timed) };
    };
    const isFull = element.matches(PICTURES) || staysFull(element, endOf(clip), until, windowOf);
    if (isFollowed(clip) || !isFull) held.delete(clip);
  }
  return held;
}

/** Nothing in it ends with it, or at a time that can't be told here, and a picture is still up. */
function staysFull(
  wrapper: Element,
  end: number,
  until: number,
  windowOf: (inner: Element) => { start: number; end: number } | undefined,
): boolean {
  if (wrapper.querySelector(SCENE)) return false;
  const timed = [...wrapper.querySelectorAll(TIMED)].filter((inner) => !inner.matches("audio"));
  const away: Element[] = [];
  for (const inner of timed) {
    const shown = windowOf(inner);
    if (!shown) return false;
    if (shown.start >= end || shown.end <= end - LONGEST_ROUNDING_SECONDS) away.push(inner);
    else if (shown.end < until - SAME_TIME_SECONDS) return false;
  }
  const pictures = [...wrapper.querySelectorAll(PICTURES)];
  return pictures.some((picture) => !away.some((inner) => inner.contains(picture)));
}

const endOf = ({ start, duration }: Timed) => start + duration;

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

function clipsByElement(html: string, timed: readonly Timed[]): Map<Element, Timed> {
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
      return clip ? [[element, clip] as const] : [];
    }),
  );
}

interface Scene {
  pictures: Map<Element, Timed>;
  starts: number[];
  end: number;
}

/** The clips that show a picture, by composition: every start in one counts from the same moment. */
function picturesByScene(clipOf: ReadonlyMap<Element, Timed>): Scene[] {
  const showsPicture = (element: Element) =>
    element.matches(`${PICTURES}, ${SCENE}`) || element.querySelector(`${PICTURES}, ${SCENE}`);
  const scenes = new Map<Element | null, Scene>();
  for (const [element, clip] of clipOf) {
    if (!showsPicture(element)) continue;
    const root = element.parentElement?.closest("[data-composition-id]") ?? null;
    const length = parseStrictFiniteTimingNumber(root?.getAttribute("data-duration"));
    const scene: Scene = scenes.get(root) ?? {
      pictures: new Map(),
      starts: [],
      end: length ?? Number.POSITIVE_INFINITY,
    };
    scene.starts.push(clip.start);
    if (!element.matches(SCENE)) scene.pictures.set(element, clip);
    scenes.set(root, scene);
  }
  return [...scenes.values()];
}
