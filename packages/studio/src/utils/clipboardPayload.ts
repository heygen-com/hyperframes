import {
  tagsOutsideCommentsAndRawText,
  type SourceTag,
} from "@hyperframes/core/compiler/html-document";
import { findTagByTarget, readTagAttribute, type PatchTarget } from "./sourcePatcher";

const CLIPBOARD_MARKER = "hyperframes-clipboard:v1";

/** One clip's copied markup plus the original placement needed to preserve
 *  relative offsets and tracks across a group paste. */
export interface TimelineClipboardClip {
  html: string;
  readFrom?: string | null;
  start: number;
  duration: number;
  track: number;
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

function siblingEnd(source: string, tags: SourceTag[], original: PatchTarget): number {
  const anchor = findTagByTarget(source, original);
  const at = anchor ? tags.findIndex((tag) => tag.start === anchor.start) : -1;
  return at < 0 ? -1 : elementEnd(source, tags, at);
}

/**
 * Insert `newHtml` right after the element whose `data-hf-id` is `anchorHfId`, else just inside the composition
 * root, else at the end. Only real tags count: text inside a script, style or comment never anchors it.
 */
export function insertAsSibling(source: string, newHtml: string, anchorHfId?: string): string {
  const tags = [...tagsOutsideCommentsAndRawText(source)];
  if (anchorHfId) {
    const end = siblingEnd(source, tags, { hfId: anchorHfId });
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
  const text = tagText(source, tag);
  const track = readTagAttribute(text, "data-track-index");
  if (track !== undefined) return Number(track);
  if (tag.lowercaseName === "video" || readTagAttribute(text, "data-start") !== undefined) return 0;
  return undefined;
}

// A cut or a paste from another file has no sibling to anchor to. Only direct
// children set the stack here, never the tracks inside a nested composition.
function trackInsertion(source: string, tags: SourceTag[], track: number): number {
  const root = tags.findIndex(
    (tag) =>
      !tag.closing &&
      tag.lowercaseName !== "template" &&
      readTagAttribute(tagText(source, tag), "data-composition-id") !== undefined,
  );
  if (root < 0) throw new Error("No composition root found in target source");
  let insertAt = tags[root]!.endAfterBracket;
  let skipTo = insertAt;
  for (let i = root + 1; i < tags.length; i++) {
    const tag = tags[i]!;
    if (tag.start < skipTo) continue;
    if (tag.closing) break;
    skipTo = elementEnd(source, tags, i);
    if (skipTo < 0) break;
    if (tag.lowercaseName === "audio") continue;
    const lane = childTrack(source, tag);
    if (lane === undefined) continue;
    if (lane > track) break;
    insertAt = skipTo;
  }
  return insertAt;
}

export function insertTimelineClip(
  source: string,
  html: string,
  track: number,
  original?: PatchTarget,
): string {
  const tags = [...tagsOutsideCommentsAndRawText(source)];
  const end = original ? siblingEnd(source, tags, original) : -1;
  const insertAt = end < 0 ? trackInsertion(source, tags, track) : end;
  return source.slice(0, insertAt) + "\n" + html + source.slice(insertAt);
}
