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
const AUDIO_SOURCE_EXT_RE = /^[^?#]*\.(?:aac|flac|m4a|mp3|ogg|opus|wav)(?:[?#]|$)/i;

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
