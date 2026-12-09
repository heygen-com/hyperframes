import { readClipTiming, type ClipTiming } from "./compositionContract.js";

/** The runtime's timeline clip set; an untracked clip's track is its index in this set, in document order. */
export const CLIP_NODES =
  "[data-start], [data-track-index], [data-composition-id], video, audio, img";

export const NON_RENDERED_TAGS = new Set([
  "script",
  "style",
  "link",
  "meta",
  "template",
  "noscript",
]);
export const MEDIA_TAGS = new Set(["video", "audio", "img"]);
const AUDIO_TIMELINE_TAGS = new Set(["audio", "music", "sfx", "sound", "narration"]);
const AUDIO_SOURCE_EXT_RE = /\.(?:aac|flac|m4a|mp3|ogg|opus|wav)(?:[?#]|$)/i;

/** A clip's authored track (`data-track-index`, else legacy `data-track`), 0 included; `fallback` when none parses. */
export function authoredTrack(raw: string | null | undefined, fallback: number): number {
  if (raw == null) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Whether the timeline draws a clip in its audio zone: by its tag, else by its source file's extension. */
export function isAudioClip(tag: string, src?: string | null): boolean {
  if (AUDIO_TIMELINE_TAGS.has(tag.trim().toLowerCase())) return true;
  return Boolean(src && AUDIO_SOURCE_EXT_RE.test(src));
}

export interface TimelineLaneClip {
  key: string;
  start: number;
  duration: number;
  track: number;
  audio: boolean;
}

function insideNestedComposition(node: Element, root: Element): boolean {
  for (let at = node.parentElement; at && at !== root; at = at.parentElement)
    if (at.hasAttribute("data-composition-id")) return true;
  return false;
}

/** The clips `root`'s timeline draws as rows, with the runtime's tracks; a nested composition is one row. A clip
 * with no duration runs to the end of `root`'s window, as the runtime draws it; one with an unknown start covers it. */
export function laneClipsOf(root: Element): TimelineLaneClip[] {
  const windowEnd = readClipTiming(attributesOf(root)).duration ?? Number.POSITIVE_INFINITY;
  const ends = new Map<string, number>();
  const nodes = Array.from(root.ownerDocument.querySelectorAll(CLIP_NODES));
  return nodes.flatMap((node, index) => {
    if (node === root || NON_RENDERED_TAGS.has(node.tagName.toLowerCase())) return [];
    const clip = insideNestedComposition(node, root)
      ? null
      : laneClipOf(node, index, windowEnd, ends);
    if (clip && node.id) ends.set(node.id, clip.start + clip.duration);
    return clip ? [clip] : [];
  });
}

const attributesOf = (node: Element) => ({
  getAttribute: (name: string) => node.getAttribute(name),
});

function spanOf(node: Element, timing: ClipTiming, windowEnd: number) {
  if (timing.start === null) return { start: 0, duration: Number.POSITIVE_INFINITY };
  const open =
    MEDIA_TAGS.has(node.tagName.toLowerCase()) || node.hasAttribute("data-composition-id");
  const toEnd = open ? Number.POSITIVE_INFINITY : windowEnd - timing.start;
  return { start: timing.start, duration: timing.duration ?? toEnd };
}

function laneClipOf(
  node: Element,
  index: number,
  windowEnd: number,
  ends: ReadonlyMap<string, number>,
): TimelineLaneClip | null {
  const timing = readClipTiming(attributesOf(node), { resolveReferenceEnd: (id) => ends.get(id) });
  const { start, duration } = spanOf(node, timing, windowEnd);
  if (!(duration > 0)) return null;
  const raw = node.getAttribute("data-track-index") ?? node.getAttribute("data-track");
  return {
    key: node.id || `clip-${index}`,
    start,
    duration,
    track: authoredTrack(raw, index),
    audio: isAudioClip(node.tagName, node.getAttribute("src")),
  };
}
