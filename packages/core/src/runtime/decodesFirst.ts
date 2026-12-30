import { isAudibleVideoElement } from "../audibleMediaSelector";
import { isAudioElement, isVideoElement } from "./domRealm";
import { readElementPlaybackRate, readElementRateSpec } from "./media";
import { isWebKit } from "./mediaClock";
import { isLongSource } from "./preloadMedia";
import { parseStrictFiniteTimingNumber, readMediaStart } from "./playbackRate";
import { parseAuthoredTrack } from "./timeline";
import { classifyWebAudioMediaRoute } from "./webAudioRoute";
import { decodeKey, type WebAudioTransport } from "./webAudioTransport";

export { bytesOfSource } from "./preloadMedia";

/** A decoded buffer keeps WebKit audio starts and the two sides of a split on the context clock. */
export function decodesFirst(
  el: HTMLMediaElement,
  webAudio: WebAudioTransport,
  split = false,
): boolean {
  return (
    ((isWebKit() && isAudioElement(el)) || split) &&
    !isLongSource(el) &&
    webAudio.fitsDecodeBudget(el) &&
    typeof readElementRateSpec(el) === "number" &&
    readElementPlaybackRate(el) === 1
  );
}

function splitBoundary(el: HTMLVideoElement) {
  const start = parseStrictFiniteTimingNumber(el.dataset.start);
  const duration = parseStrictFiniteTimingNumber(el.dataset.duration);
  const src = decodeKey(el);
  if (!src || start == null || duration == null || duration <= 0) return null;
  const offset = readMediaStart(el);
  const track = parseAuthoredTrack(el, -1);
  const key = (dt: number) =>
    JSON.stringify([src, track, (start + dt).toFixed(6), (offset + dt).toFixed(6)]);
  return { start: key(0), end: key(duration) };
}

function splitCandidate(el: HTMLMediaElement): el is HTMLVideoElement {
  return (
    isVideoElement(el) && !el.loop && el.dataset.hasAudio === "true" && isAudibleVideoElement(el)
  );
}

function canRoute(el: HTMLVideoElement, webAudio: WebAudioTransport) {
  return decodesFirst(el, webAudio, true) && classifyWebAudioMediaRoute(el).kind === "web-audio";
}

export function adjacentVideoSplits(media: HTMLMediaElement[], webAudio: WebAudioTransport) {
  const ends = new Map<Element, Map<string, HTMLVideoElement>>();
  const starts = new Map<HTMLVideoElement, string>();
  for (const el of media) {
    if (!el.parentElement || !splitCandidate(el)) continue;
    const boundary = splitBoundary(el);
    if (!boundary) continue;
    const siblings = ends.get(el.parentElement) ?? new Map<string, HTMLVideoElement>();
    siblings.set(boundary.end, el);
    ends.set(el.parentElement, siblings);
    starts.set(el, boundary.start);
  }
  const splits = new Set<HTMLMediaElement>();
  for (const [el, start] of starts) {
    const before = ends.get(el.parentElement!)?.get(start);
    if (before && before !== el && canRoute(before, webAudio) && canRoute(el, webAudio)) {
      splits.add(before);
      splits.add(el);
    }
  }
  return splits;
}
