import { decodeAuthoredAttribute, scanHtmlOpeningTags } from "@hyperframes/parsers";
import { templateContent } from "@hyperframes/parsers/sub-composition-validity";
import { parseStrictFiniteTimingNumber } from "../runtime/playbackRate";
import { parseHTMLContent } from "./htmlDocument";

// One frame at 60 fps: a shorter pause is a rounding, not something anyone cut.
const SHORTEST_PAUSE_SECONDS = 1 / 60 - 1e-6;
const SAME_TIME_SECONDS = 1e-6;
const MARK = "data-hf-cut-mark";
const PICTURES = "video, img";

/**
 * Times saved in milliseconds can leave a gap no one cut: 1.433 + 1.433 ends at 2.866, the next clip starts at 2.867,
 * and the frame at 2.86667 is black. The earlier clip then lasts until the next one, on any track, or its scene's end.
 */
export function closeRoundedCuts(html: string): string {
  const timed = scanHtmlOpeningTags(html).flatMap((span) => {
    const read = (name: string) => {
      const attr = span.attributes.find((attr) => attr.name === name);
      return attr?.kind === "value"
        ? parseStrictFiniteTimingNumber(decodeAuthoredAttribute(attr.value))
        : null;
    };
    const [start, duration] = [read("data-start"), read("data-duration")];
    if (!span.closed || start === null || duration === null || duration <= 0) return [];
    return [{ span, start, duration, end: start + duration }];
  });
  if (!hasShortGap(timed)) return html;

  let marked = html;
  for (let i = timed.length - 1; i >= 0; i--) {
    const at = timed[i]!.span.start + 1 + timed[i]!.span.name.length;
    marked = `${marked.slice(0, at)} ${MARK}="${i}"${marked.slice(at)}`;
  }
  const lengths = heldLengths(marked, timed);
  let result = html;
  for (const [i, duration] of [...lengths].sort(([a], [b]) => b - a)) {
    const { span, start } = timed[i]!;
    for (const attr of [...span.attributes].reverse()) {
      if (attr.name !== "data-duration" && attr.name !== "data-end") continue;
      const value = attr.name === "data-end" ? start + duration : duration;
      const written = `${attr.name}="${Number(value.toFixed(6))}"`;
      result = result.slice(0, attr.start) + written + result.slice(attr.end);
    }
  }
  return result;
}

const isShortGap = (gap: number) => gap > SAME_TIME_SECONDS && gap < SHORTEST_PAUSE_SECONDS;

/** Cheap look first: most pages have no such gap anywhere and are never parsed. */
function hasShortGap(timed: readonly Timed[]): boolean {
  const edges = timed.flatMap(({ start, duration }) => [start, duration]).sort((a, b) => a - b);
  return timed.some(({ end }) => {
    const next = edges.find((edge) => edge > end + SAME_TIME_SECONDS);
    return next !== undefined && isShortGap(next - end);
  });
}

interface Timed {
  start: number;
  duration: number;
  end: number;
}

/** The marks of the clips that show a picture, by the element they sit in. */
function picturesByScene(marked: string): Map<Element, number[]> {
  const document = parseHTMLContent(marked);
  const templates = [...document.querySelectorAll("template")].map(templateContent);
  const elements = [document, ...templates].flatMap((scope) => [
    ...(scope?.querySelectorAll(`[${MARK}]`) ?? []),
  ]);
  const scenes = new Map<Element, number[]>();
  for (const element of new Set(elements)) {
    const showsPicture =
      element.matches(`${PICTURES}, [data-composition-id]`) || element.querySelector(PICTURES);
    if (!element.parentElement || !showsPicture) continue;
    const clips = scenes.get(element.parentElement) ?? [];
    scenes.set(element.parentElement, [...clips, Number(element.getAttribute(MARK))]);
  }
  return scenes;
}

/** Where the clip's gap ends, if it is a short one and no other clip is up in it. */
function endOfShortGap({ end }: Timed, clips: readonly Timed[], sceneEnd: number): number | null {
  const after = end + SAME_TIME_SECONDS;
  if (clips.some((other) => other.start <= after && other.end > after)) return null;
  const next = Math.min(...[...clips.map(({ start }) => start), sceneEnd].filter((t) => t > after));
  return isShortGap(next - end) ? next : null;
}

function heldLengths(marked: string, timed: readonly Timed[]): Map<number, number> {
  const lengths = new Map<number, number>();
  for (const [scene, marks] of picturesByScene(marked)) {
    const own = scene.hasAttribute("data-composition-id") ? scene.getAttribute(MARK) : null;
    const sceneEnd = own === null ? Number.POSITIVE_INFINITY : timed[Number(own)]!.duration;
    const clips = marks.map((mark) => timed[mark]!);
    for (const mark of marks) {
      const next = endOfShortGap(timed[mark]!, clips, sceneEnd);
      if (next !== null) lengths.set(mark, next - timed[mark]!.start);
    }
  }
  return lengths;
}
