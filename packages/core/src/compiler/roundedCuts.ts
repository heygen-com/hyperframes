import { decodeAuthoredAttribute, scanHtmlOpeningTags } from "@hyperframes/parsers";
import { parseStartExpression } from "@hyperframes/parsers/composition-contract";
import { templateContent } from "@hyperframes/parsers/sub-composition-validity";
import { parseStrictFiniteTimingNumber } from "../runtime/playbackRate";
import { parseHTMLContent } from "./htmlDocument";

// Times rounded to hundredths end up to 0.01 s apart. A pause of one frame at 60 fps, 0.0167 s, stays.
const LONGEST_ROUNDING_SECONDS = 0.0105;
const SAME_TIME_SECONDS = 1e-6;
const MARK = "data-hf-cut-mark";
const PICTURES = "video, img";

type OpeningTag = ReturnType<typeof scanHtmlOpeningTags>[number];
interface Timed {
  span: OpeningTag;
  start: number;
  duration: number;
}

/**
 * Rounded times can leave a gap no one cut: 1.433 + 1.433 ends at 2.866, the next clip starts at 2.867, and the frame
 * at 2.86667 is black. The earlier clip then lasts until the next one in its scene, on any track, or the scene's end.
 */
export function closeRoundedCuts(html: string): string {
  const spans = scanHtmlOpeningTags(html).filter((span) => span.closed);
  const timed = spans.flatMap((span): Timed[] => {
    const start = parseStrictFiniteTimingNumber(read(span, "data-start"));
    const duration = parseStrictFiniteTimingNumber(read(span, "data-duration"));
    return start === null || duration === null || duration <= 0 ? [] : [{ span, start, duration }];
  });
  const anyEdge = timed.flatMap(({ start, duration }) => [start, duration]);
  if (gapsAfter(timed, anyEdge).size === 0) return html;

  const followed = referredNames(spans);
  const edits = picturesByScene(html, timed).flatMap(({ clips, end: sceneEnd }) => {
    const gaps = gapsAfter(clips, [...clips.map(({ start }) => start), sceneEnd]);
    // A clip that starts relative to this one would move along with its end.
    return [...gaps].flatMap(([clip, next]) =>
      namesOf(clip.span).some((name) => followed.has(name)) ? [] : lastingUntil(clip, next),
    );
  });
  return spliced(html, edits);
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

/** The clips that end a rounding short of the next edge, each with that edge. */
function gapsAfter(clips: readonly Timed[], edges: readonly number[]): Map<Timed, number> {
  const gaps = new Map<Timed, number>();
  const sorted = [...edges].sort((a, b) => a - b);
  const endOf = ({ start, duration }: Timed) => start + duration;
  let i = 0;
  for (const clip of [...clips].sort((a, b) => endOf(a) - endOf(b))) {
    const end = endOf(clip);
    while (i < sorted.length && sorted[i]! < end - SAME_TIME_SECONDS) i++;
    const gap = (sorted[i] ?? Number.POSITIVE_INFINITY) - end;
    if (gap > SAME_TIME_SECONDS && gap < LONGEST_ROUNDING_SECONDS) gaps.set(clip, sorted[i]!);
  }
  return gaps;
}

/** The page's timed elements that show a picture, each with its clip. */
function pictureClips(html: string, timed: readonly Timed[]): Map<Element, Timed> {
  const marks = timed.map(({ span }, i) => {
    const at = span.start + 1 + span.name.length;
    return { at, end: at, text: ` ${MARK}="${i}"` };
  });
  const document = parseHTMLContent(spliced(html, marks));
  const templates = [...document.querySelectorAll("template")].map(templateContent);
  const elements = [document, ...templates].flatMap((scope) => [
    ...(scope?.querySelectorAll(`[${MARK}]`) ?? []),
  ]);
  const showsPicture = (element: Element) =>
    element.matches(`${PICTURES}, [data-composition-id]`) || element.querySelector(PICTURES);
  return new Map(
    elements.flatMap((element) => {
      const clip = timed[Number(element.getAttribute(MARK))];
      return clip && showsPicture(element) ? [[element, clip] as const] : [];
    }),
  );
}

/** Those clips by composition: every start in one counts from the same moment. */
function picturesByScene(html: string, timed: readonly Timed[]): { clips: Timed[]; end: number }[] {
  const pictures = pictureClips(html, timed);
  const scenes = new Map<Element | null, { clips: Timed[]; end: number }>();
  for (const [element, clip] of pictures) {
    const root = element.parentElement?.closest("[data-composition-id]") ?? null;
    const end = (root && pictures.get(root)?.duration) ?? Number.POSITIVE_INFINITY;
    const scene = scenes.get(root) ?? { clips: [], end };
    scene.clips.push(clip);
    scenes.set(root, scene);
  }
  return [...scenes.values()];
}
