import {
  tagsOutsideCommentsAndRawText,
  type SourceTag,
} from "@hyperframes/core/compiler/html-document";
import { clipSiblings } from "./clipboardMarkup";
import { laneIsAbove } from "../player/components/timelineStackingSync";
import { timeRangesOverlap } from "../player/components/timelineCollision";
import { findTagByTarget, readTagAttribute, type PatchTarget } from "./sourcePatcher";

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
const tagText = (source: string, tag: SourceTag) => source.slice(tag.start, tag.endAfterBracket);
const selfClosing = (source: string, tag: SourceTag) =>
  source.charAt(tag.endAfterBracket - 2) === "/";

/** Just past the end of the element whose start tag is `tags[at]`, or -1 when it never closes. */
function elementEnd(source: string, tags: SourceTag[], at: number): number {
  const open = tags[at]!;
  if (VOID_TAGS.has(open.lowercaseName) || selfClosing(source, open)) return open.endAfterBracket;
  let depth = 0;
  for (let i = at; i < tags.length; i++) {
    const tag = tags[i]!;
    if (tag.lowercaseName !== open.lowercaseName || (!tag.closing && selfClosing(source, tag)))
      continue;
    depth += tag.closing ? -1 : 1;
    if (depth === 0) return tag.endAfterBracket;
  }
  return -1;
}

function originalIndex(source: string, tags: SourceTag[], original: PatchTarget): number {
  const anchor = findTagByTarget(source, original);
  return anchor ? tags.findIndex((tag) => tag.start === anchor.start) : -1;
}

/**
 * Insert `newHtml` right after the element whose `data-hf-id` is `anchorHfId`, else just inside the composition
 * root, else at the end. Only real tags count: text inside a script, style or comment never anchors it.
 */
export function insertAsSibling(source: string, newHtml: string, anchorHfId?: string): string {
  const tags = [...tagsOutsideCommentsAndRawText(source)];
  if (anchorHfId) {
    const at = originalIndex(source, tags, { hfId: anchorHfId });
    const end = at < 0 ? -1 : elementEnd(source, tags, at);
    if (end > 0) return source.slice(0, end) + "\n" + newHtml + source.slice(end);
  }
  const root = tags.find(
    (tag) => !tag.closing && /\sdata-composition-id\s*=/i.test(tagText(source, tag)),
  );
  return root
    ? source.slice(0, root.endAfterBracket) + newHtml + source.slice(root.endAfterBracket)
    : source + newHtml;
}

function childTrack(source: string, tag: SourceTag): number | undefined {
  if (tag.lowercaseName === "audio") return undefined;
  const text = tagText(source, tag);
  const track = readTagAttribute(text, "data-track-index");
  if (track !== undefined) return Number(track);
  if (tag.lowercaseName === "video" || readTagAttribute(text, "data-start") !== undefined) return 0;
  return undefined;
}

function overlapsPlacement(text: string, clip: PlacedClip): boolean {
  const start = Number(readTagAttribute(text, "data-start") ?? 0);
  const duration = Number(readTagAttribute(text, "data-duration"));
  const end = duration > 0 ? start + duration : Infinity;
  return (
    !Number.isFinite(start) || timeRangesOverlap(start, end, clip.start, clip.start + clip.duration)
  );
}

function compositionIndex(source: string, tags: SourceTag[]): number {
  return tags.findIndex(
    (tag) =>
      !tag.closing &&
      tag.lowercaseName !== "template" &&
      readTagAttribute(tagText(source, tag), "data-composition-id") !== undefined,
  );
}

// An inline copy before a heading would still be inside a paragraph whose
// closing tag was omitted. Keep the paragraph and its contents together.
function beforeLane(tags: SourceTag[], children: number[], index: number): number {
  let boundary = index;
  for (let i = children.indexOf(index) - 1; i >= 0; i--) {
    const previous = children[i]!;
    if (tags[previous]!.lowercaseName !== "p") break;
    const between = tags.slice(previous + 1, boundary);
    if (between.some((tag) => tag.closing && tag.lowercaseName === "p")) break;
    boundary = previous;
  }
  return tags[boundary]!.start;
}

function trackInsertion(source: string, tags: SourceTag[], clip: PlacedClip, at: number): number {
  const root = compositionIndex(source, tags);
  if (at < 0 && root < 0) throw new Error("No composition root found in target source");
  const children = clipSiblings(source, tags, at, root);
  const fallback = at >= 0 ? tags[at]!.start : tags[root]!.endAfterBracket;
  return placementBoundary(source, tags, clip, children) ?? fallback;
}

function placementBoundary(
  source: string,
  tags: SourceTag[],
  clip: PlacedClip,
  children: number[],
) {
  let insertAt: number | undefined;
  for (const index of children) {
    const tag = tags[index]!;
    const track = childTrack(source, tag);
    if (track === undefined) continue;
    insertAt ??= beforeLane(tags, children, index);
    if (laneIsAbove({ track }, clip)) {
      if (overlapsPlacement(tagText(source, tag), clip)) break;
    } else {
      const end = elementEnd(source, tags, index);
      if (end >= 0) insertAt = end;
    }
  }
  return insertAt;
}

export function insertTimelineClip(
  source: string,
  html: string,
  clip: PlacedClip,
  original?: PatchTarget & { track: number },
): string {
  const tags = [...tagsOutsideCommentsAndRawText(source)];
  const at = original ? originalIndex(source, tags, original) : -1;
  const end = at >= 0 && original?.track === clip.track ? elementEnd(source, tags, at) : -1;
  const insertAt = end < 0 ? trackInsertion(source, tags, clip, at) : end;
  return source.slice(0, insertAt) + "\n" + html + source.slice(insertAt);
}
