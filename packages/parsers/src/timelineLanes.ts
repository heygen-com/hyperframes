import { readClipTiming } from "./compositionContract.js";

/** The runtime's timeline clip set; an untracked clip's track is its index in this set, in document order. */
export const CLIP_NODES =
  "[data-start], [data-track-index], [data-composition-id], video, audio, img";

const NON_RENDERED_TAGS = new Set(["script", "style", "link", "meta", "template", "noscript"]);
const AUDIO_TIMELINE_TAGS = new Set(["audio", "music", "sfx", "sound", "narration"]);
const AUDIO_SOURCE_EXT_RE = /\.(aac|flac|m4a|mp3|ogg|opus|wav)(?:[?#].*)?$/i;
const MEDIA_TAGS = new Set(["video", "audio", "img"]);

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

/** One clip as the timeline packs it into lanes (core's `packLanes` takes this shape). */
export interface TimelineLaneClip {
  key: string;
  start: number;
  duration: number;
  track: number;
  audio: boolean;
}

/** Whether a composition other than `root` holds `node`: the timeline shows such a clip inside its host's row. */
function nested(node: Element, root: Element): boolean {
  for (let at = node.parentElement; at && at !== root; at = at.parentElement)
    if (at.hasAttribute("data-composition-id")) return true;
  return false;
}

/** The clips `root`'s timeline draws as rows, with the runtime's tracks; a nested composition is one row. Media and a
 * nested composition with no authored duration run to the end (only the file or its timeline knows), never short. */
export function laneClipsOf(root: Element): TimelineLaneClip[] {
  const nodes = Array.from(root.ownerDocument.querySelectorAll(CLIP_NODES));
  return nodes.flatMap((node, index) => {
    if (node === root || NON_RENDERED_TAGS.has(node.tagName.toLowerCase())) return [];
    const clip = nested(node, root) ? null : laneClipOf(node, index);
    return clip ? [clip] : [];
  });
}

/** One root-level clip as a row, or null when it has no duration; `index` is its place in CLIP_NODES. */
function laneClipOf(node: Element, index: number): TimelineLaneClip | null {
  const tag = node.tagName.toLowerCase();
  const timing = readClipTiming({ getAttribute: (name) => node.getAttribute(name) });
  const open = MEDIA_TAGS.has(tag) || node.hasAttribute("data-composition-id");
  const duration = timing.duration ?? (open ? Number.POSITIVE_INFINITY : 0);
  if (!(duration > 0)) return null;
  const raw = node.getAttribute("data-track-index") ?? node.getAttribute("data-track");
  return {
    key: node.id || `clip-${index}`,
    start: timing.start ?? 0,
    duration,
    track: authoredTrack(raw, index),
    audio: isAudioClip(tag, node.getAttribute("src")),
  };
}
