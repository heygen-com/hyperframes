import { parse, type DefaultTreeAdapterMap } from "parse5";
import { laneIsAbove } from "../player/components/timelineStackingSync";
import { timeRangesOverlap } from "../player/components/timelineCollision";

const CLIPBOARD_MARKER = "hyperframes-clipboard:v1";

export interface PlacedClip {
  track: number;
  start: number;
  duration: number;
}

/** One clip's copied markup plus the original placement needed to preserve
 *  relative offsets and tracks across a group paste. */
export interface TimelineClipboardClip extends PlacedClip {
  html: string;
  readFrom?: string | null;
}

export type ClipboardPayload =
  | {
      kind: "timeline-clip";
      clips: TimelineClipboardClip[];
      sourceFile: string;
      projectId?: string;
      copiedInComposition?: string;
    }
  | {
      kind: "dom-element";
      html: string;
      readFrom?: string | null;
      sourceFile: string;
      projectId?: string;
    };

type SerializedPayload = { _marker: string } & ClipboardPayload;

export function serializeClipboardPayload(payload: ClipboardPayload): string {
  const data: SerializedPayload = { _marker: CLIPBOARD_MARKER, ...payload };
  return JSON.stringify(data);
}

// Each branch validates one wire shape at the trust boundary; splitting further
// would fragment one parse into partial validators with no independent reuse.
// fallow-ignore-next-line complexity
export function deserializeClipboardPayload(json: string): ClipboardPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (obj._marker !== CLIPBOARD_MARKER) return null;
  if (typeof obj.sourceFile !== "string") return null;
  if (obj.kind === "timeline-clip") {
    if (!Array.isArray(obj.clips)) return null;
    const clips = obj.clips
      .filter((c): c is TimelineClipboardClip => {
        const clip = c as Partial<TimelineClipboardClip> | null;
        return (
          !!clip &&
          typeof clip === "object" &&
          typeof clip.html === "string" &&
          typeof clip.start === "number" &&
          typeof clip.duration === "number" &&
          typeof clip.track === "number"
        );
      })
      .map(({ html, start, duration, track }) => ({ html, start, duration, track }));
    if (clips.length === 0) return null;
    const projectId = typeof obj.projectId === "string" ? obj.projectId : undefined;
    const copiedInComposition =
      typeof obj.copiedInComposition === "string" ? obj.copiedInComposition : undefined;
    return {
      kind: "timeline-clip",
      clips,
      sourceFile: obj.sourceFile,
      projectId,
      copiedInComposition,
    };
  }
  if (obj.kind === "dom-element") {
    if (typeof obj.html !== "string") return null;
    return {
      kind: "dom-element",
      html: obj.html,
      sourceFile: obj.sourceFile,
      projectId: typeof obj.projectId === "string" ? obj.projectId : undefined,
    };
  }
  return null;
}

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

type ElementNode = DefaultTreeAdapterMap["element"];
type Parent = DefaultTreeAdapterMap["parentNode"];
type Anchor = { id?: string; hfId?: string };

const attr = (el: ElementNode, name: string) => el.attrs.find((a) => a.name === name)?.value;

function* elements(parent: Parent): Generator<ElementNode> {
  for (const child of parent.childNodes) {
    if (!("tagName" in child)) continue;
    yield child;
    yield* elements("content" in child ? child.content : child);
  }
}

function placementContext(source: string, target?: Anchor) {
  const doc = parse(source, { sourceCodeLocationInfo: true, scriptingEnabled: false });
  const nodes = Array.from(elements(doc)).filter((el) => el.sourceCodeLocation?.startTag);
  const root = nodes.find(
    (el) => el.tagName !== "template" && attr(el, "data-composition-id") !== undefined,
  );
  const anchor =
    (target?.hfId && nodes.find((el) => attr(el, "data-hf-id") === target.hfId)) ||
    (target?.id && nodes.find((el) => attr(el, "id") === target.id)) ||
    undefined;
  return { root, anchor };
}

function hasBoundaryAfter(el: ElementNode): boolean {
  return (
    Boolean(el.sourceCodeLocation?.endTag) ||
    el.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
    VOID_TAGS.has(el.tagName)
  );
}

function insertAt(source: string, html: string, offset: number) {
  return source.slice(0, offset) + "\n" + html + source.slice(offset);
}

export function insertAsSibling(source: string, newHtml: string, anchorHfId?: string): string {
  const { root, anchor } = placementContext(source, { hfId: anchorHfId });
  if (anchor) return insertAt(source, newHtml, anchor.sourceCodeLocation!.endOffset);
  const start = root?.sourceCodeLocation?.startTag?.endOffset ?? source.length;
  return source.slice(0, start) + newHtml + source.slice(start);
}

function childTrack(el: ElementNode): number | undefined {
  if (el.tagName === "audio") return undefined;
  const track = attr(el, "data-track-index");
  if (track !== undefined) return Number(track);
  if (el.tagName === "video" || attr(el, "data-start") !== undefined) return 0;
  return undefined;
}

function overlapsPlacement(el: ElementNode, clip: PlacedClip): boolean {
  const start = Number(attr(el, "data-start") ?? 0);
  const duration = Number(attr(el, "data-duration"));
  const end = duration > 0 ? start + duration : Infinity;
  return (
    !Number.isFinite(start) || timeRangesOverlap(start, end, clip.start, clip.start + clip.duration)
  );
}

// An omitted end tag can make the next opening tag close the previous
// element. Insert before that whole run so the copy stays a sibling.
function* siblings(parent: Parent) {
  let before: number | undefined;
  for (const child of parent.childNodes) {
    if (!("tagName" in child) || !child.sourceCodeLocation?.startTag) continue;
    const location = child.sourceCodeLocation;
    before ??= location.startOffset;
    const after = hasBoundaryAfter(child) ? location.endOffset : undefined;
    const track = childTrack(child);
    if (track !== undefined) yield { child, track, before, after };
    if (after !== undefined) before = undefined;
  }
}

function placementBoundary(parent: Parent, clip: PlacedClip) {
  let boundary: number | undefined;
  for (const sibling of siblings(parent)) {
    boundary ??= sibling.before;
    if (!laneIsAbove(sibling, clip)) boundary = sibling.after ?? boundary;
    else if (overlapsPlacement(sibling.child, clip)) break;
  }
  return boundary;
}

export function insertTimelineClip(
  source: string,
  html: string,
  clip: PlacedClip,
  original?: Anchor & { track: number },
): string {
  const { root, anchor } = placementContext(source, original);
  if (anchor && original?.track === clip.track)
    return insertAt(source, html, anchor.sourceCodeLocation!.endOffset);
  const parent = anchor?.parentNode ?? root;
  if (!parent) throw new Error("No composition root found in target source");
  const fallback =
    anchor?.sourceCodeLocation?.startOffset ?? root!.sourceCodeLocation!.startTag!.endOffset;
  const position = placementBoundary(parent, clip) ?? fallback;
  return insertAt(source, html, position);
}
