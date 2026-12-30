import { isAudibleVideoElement } from "../audibleMediaSelector";
import { isAudioElement, isVideoElement } from "./domRealm";
import { readElementPlaybackRate, readElementRateSpec } from "./media";
import { isWebKit } from "./mediaClock";
import { isLongSource } from "./preloadMedia";
import { parseStrictFiniteTimingNumber, readMediaStart } from "./playbackRate";
import { sourceLengthOf } from "./sourceLength";
import { parseAuthoredTrack } from "./timeline";
import { classifyWebAudioMediaRoute } from "./webAudioRoute";
import { decodeKey, type WebAudioTransport } from "./webAudioTransport";

export { bytesOfSource } from "./preloadMedia";

/** A decoded buffer keeps WebKit audio starts and the two sides of a split on the context clock. */
export function decodesFirst(
  el: HTMLMediaElement,
  webAudio: WebAudioTransport,
  splitSource?: HTMLMediaElement,
): boolean {
  const eligible = splitSource
    ? decodeKey(splitSource) === decodeKey(el)
    : isWebKit() && isAudioElement(el);
  return (
    eligible &&
    !isLongSource(el) &&
    webAudio.fitsDecodeBudget(splitSource ?? el) &&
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
  return { src, start: key(0), end: key(duration) };
}

function splitCandidate(el: HTMLMediaElement): el is HTMLVideoElement {
  return (
    isVideoElement(el) && !el.loop && el.dataset.hasAudio === "true" && isAudibleVideoElement(el)
  );
}

function canRoute(el: HTMLVideoElement, webAudio: WebAudioTransport, source: HTMLVideoElement) {
  return decodesFirst(el, webAudio, source) && classifyWebAudioMediaRoute(el).kind === "web-audio";
}

export function adjacentVideoSplits(media: HTMLMediaElement[], webAudio: WebAudioTransport) {
  const ends = new Map<Element, Map<string, HTMLVideoElement>>();
  const starts = new Map<HTMLVideoElement, { start: string; src: string }>();
  const loaded = new Map<string, HTMLVideoElement>();
  for (const el of media) {
    if (!el.parentElement || !splitCandidate(el)) continue;
    const boundary = splitBoundary(el);
    if (!boundary) continue;
    const siblings = ends.get(el.parentElement) ?? new Map<string, HTMLVideoElement>();
    siblings.set(boundary.end, el);
    ends.set(el.parentElement, siblings);
    starts.set(el, boundary);
    if (sourceLengthOf(el) > 0) loaded.set(boundary.src, el);
  }
  const splits = new Map<HTMLMediaElement, HTMLVideoElement>();
  for (const [el, { start, src }] of starts) {
    // Studio can defer metadata for every piece after the first.
    const source = loaded.get(src) ?? el;
    const before = ends.get(el.parentElement!)?.get(start);
    if (
      before &&
      before !== el &&
      canRoute(before, webAudio, source) &&
      canRoute(el, webAudio, source)
    ) {
      splits.set(before, source);
      splits.set(el, source);
    }
  }
  return splits;
}
