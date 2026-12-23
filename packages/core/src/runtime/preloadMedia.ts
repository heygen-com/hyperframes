import { parseStrictFiniteTimingNumber, readMediaStart } from "./playbackRate";
import {
  authoredSrcOf,
  holdsWhenIdle,
  inPointOf,
  isHeldUntilDue,
  recordOpenedAtInPoint,
  unproxiedSrc,
  heldForCopy,
  swappedElements,
} from "./proxySrc";
import { isVideoElement } from "./domRealm";
import { createRuntimeStartTimeResolver } from "./startResolver";
import { readMediaRenderId } from "./renderFrameSibling";
import { defersMedia } from "./timedClipHide";
import { capturePageIn, inPlayerFrame, servedToStudio } from "../studioPreviewMark";
import { swallow } from "./diagnostics";
import { runtimeLoad } from "./runtimeLoad";
import { isChromium, isWebKit, seekMediaElement } from "./mediaClock";
import { setRuntimePreload } from "./runtimeAttributes";

const MEDIA_EDGE_SECONDS = 0.1;

type PreloadableMedia = Pick<
  HTMLMediaElement,
  | "id"
  | "tagName"
  | "getAttribute"
  | "querySelectorAll"
  | "preload"
  | "readyState"
  | "networkState"
  | "error"
  | "load"
>;

type Loaded = { list: string; preload: "auto" | "metadata" };
const loadedFor = new WeakMap<object, Loaded>();
const sourceList = (media: PreloadableMedia) =>
  [
    media.getAttribute("src"),
    ...[...media.querySelectorAll("source")].map((el) => el.getAttribute("src")),
  ].join(" ");

function loadOncePerList(media: PreloadableMedia, preload: Loaded["preload"]): void {
  const list = sourceList(media);
  const last = loadedFor.get(media);
  const ended = media.error !== null || media.networkState === 3;
  const covered = last?.list === list && (last.preload === "auto" || preload === "metadata");
  if (covered && !ended) return;
  loadedFor.set(media, { list, preload });
  runtimeLoad(media);
}

export function isRenderFrameVideo(
  media: Pick<Element, "getAttribute" | "id" | "tagName">,
): boolean {
  const ids = (window as Window & { __HF_RENDER_FRAME_VIDEO_IDS?: readonly string[] })
    .__HF_RENDER_FRAME_VIDEO_IDS;
  return media.tagName === "VIDEO" && ids?.includes(readMediaRenderId(media) ?? "") === true;
}

export function preloadMedia(media: PreloadableMedia): void {
  if (isRenderFrameVideo(media)) return;
  if (media.preload !== "auto") setRuntimePreload(media, "auto");
  // load() resets an in-flight video fetch, discarding its selected resource and buffered data.
  const videoAlreadyLoading = media.tagName === "VIDEO" && media.networkState === 2;
  if (media.readyState < 3 && !videoAlreadyLoading) loadOncePerList(media, "auto");
}

export function prefetchMedia(media: PreloadableMedia): void {
  if (!isChromium()) return preloadMedia(media);
  if (isRenderFrameVideo(media)) return;
  if (media.preload !== "metadata") setRuntimePreload(media, "metadata");
  if (media.readyState === 0 && media.networkState !== 2) loadOncePerList(media, "metadata");
}

const pendingPlaybackStart = new WeakMap<HTMLMediaElement, () => void>();

function cancelPlaybackStart(media: HTMLMediaElement): void {
  pendingPlaybackStart.get(media)?.();
}

export function prepareUpcomingMedia(media: HTMLMediaElement, isUpcoming: () => boolean): void {
  cancelPlaybackStart(media);
  if (isRenderFrameVideo(media)) return;
  const prepare = () => {
    if (!media.isConnected || !media.paused || media.seeking || !isUpcoming()) return;
    const start = readMediaStart(media);
    if (Math.abs(media.currentTime - start) <= 0.02) return;
    try {
      seekMediaElement(media, start);
    } catch (error) {
      swallow("runtime.preload.playbackStart", error);
    }
  };
  if (media.readyState > 0) {
    prepare();
    return;
  }
  const cancel = () => {
    media.removeEventListener("loadedmetadata", loaded);
    media.removeEventListener("error", cancel);
    media.removeEventListener("abort", cancel);
    pendingPlaybackStart.delete(media);
  };
  const loaded = () => {
    cancel();
    prepare();
  };
  pendingPlaybackStart.set(media, cancel);
  media.addEventListener("loadedmetadata", loaded);
  media.addEventListener("error", cancel);
  media.addEventListener("abort", cancel);
}

/** Ends a fetch in flight for good, which preload none alone does not. */
export function stopMediaDownload(media: HTMLMediaElement): void {
  cancelPlaybackStart(media);
  loadedFor.delete(media);
  for (const source of media.querySelectorAll("source")) source.remove();
  media.removeAttribute("src");
  runtimeLoad(media);
}

function wholeFileBuffered(media: HTMLMediaElement): boolean {
  const { buffered, duration } = media;
  return (
    Number.isFinite(duration) &&
    duration > 0 &&
    buffered.length === 1 &&
    buffered.start(0) <= MEDIA_EDGE_SECONDS &&
    buffered.end(0) >= duration - MEDIA_EDGE_SECONDS
  );
}

export function releaseMedia(
  media: HTMLMediaElement,
  whenBuffered = false,
  mayStayWithoutFile = true,
): void {
  if (media.querySelector("source") || (!whenBuffered && wholeFileBuffered(media))) return;
  const src = media.getAttribute("src");
  if (mayStayWithoutFile && (holdsWhenIdle(media) || loadsAgainOnRelease(media, src)))
    return holdUntilDue(media);
  if (src === null || servedToStudio(document)) {
    stopMediaDownload(media);
    if (src !== null) media.setAttribute("src", src);
    return;
  }
  cancelPlaybackStart(media);
  loadedFor.delete(media);
  media.removeAttribute("src");
  media.setAttribute("src", src);
}

const COMPOSITION_HOST = "[data-composition-src], [data-composition-id], [data-composition-file]";

export function silentVideoSection(element: Element): Element | null {
  if (isWebKit()) return null;
  if (element.localName !== "video" || !element.hasAttribute("muted")) return null;
  if (!element.hasAttribute("data-hf-auto-start") || element.getAttribute("data-start") !== "0")
    return null;
  const section = element.parentElement?.closest(`[data-start], ${COMPOSITION_HOST}`);
  return section &&
    !section.matches(COMPOSITION_HOST) &&
    (parseStrictFiniteTimingNumber(section.getAttribute("data-duration")) ?? 0) > 0
    ? section
    : null;
}

export function lengthIsAuthored(media: Element): boolean {
  return parseStrictFiniteTimingNumber(media.getAttribute("data-duration")) != null;
}

const LONG_SOURCE_BYTES = 32 * 1024 * 1024;
const sourceBytes = new Map<string, Promise<number | null>>();

const knownBytes = new Map<string, number>();

export function isLongSource(el: Element): boolean {
  const src = unproxiedSrc(el);
  if (!src) return false;
  try {
    return (knownBytes.get(new URL(src, document.baseURI).href) ?? 0) >= LONG_SOURCE_BYTES;
  } catch {
    return false;
  }
}

export function bytesOfSource(src: string): Promise<number | null> {
  let url: string;
  try {
    url = new URL(src, document.baseURI).href;
  } catch {
    return Promise.resolve(null);
  }
  const known = sourceBytes.get(url);
  if (known) return known;
  const asked = (async () => {
    const abort = new AbortController();
    try {
      const response = await fetch(url, { headers: { Range: "bytes=0-0" }, signal: abort.signal });
      const total =
        /\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1] ??
        (response.status === 200 ? response.headers.get("content-length") : null);
      if (total === null) return null;
      knownBytes.set(url, Number(total));
      return Number(total);
    } catch {
      return null;
    } finally {
      abort.abort();
    }
  })();
  sourceBytes.set(url, asked);
  return asked;
}

function openAtInPoint(el: HTMLMediaElement): void {
  const src = el.getAttribute("src");
  const start = readMediaStart(el);
  // Only the player: Studio copies and saves what it reads from the page, and must never see the fragment.
  if (!inPlayerFrame(document) || !src || src.includes("#") || el.loop) return;
  if (el.querySelector("source")) return;
  if (!(start > 0)) return;
  const written = `${src}#t=${start}`;
  recordOpenedAtInPoint(el, src, written);
  el.setAttribute("src", written);
}

const playsItsOwnFile = (el: HTMLMediaElement, src: string) =>
  !swappedElements.has(el) && (!src.includes("#") || inPointOf(el)?.written === src);

// WebKit opens the file for any clip that has a src, whatever its preload.
const loadsAgainOnRelease = (el: HTMLMediaElement, src: string | null) =>
  isWebKit() &&
  inPlayerFrame(document) &&
  !servedToStudio(document) &&
  isVideoElement(el) &&
  !el.loop &&
  src !== null &&
  playsItsOwnFile(el, src);

function holdUntilDue(el: HTMLMediaElement): void {
  const authored = unproxiedSrc(el);
  if (authored === null) return;
  recordOpenedAtInPoint(el, authored, null, true);
  stopMediaDownload(el);
}

export function holdIfPlayLoadsIt(el: HTMLMediaElement): void {
  const parked = el.networkState === 1 && el.readyState === 0;
  if (!parked || el.querySelector("source")) return;
  if (!el.hasAttribute("data-start") || !lengthIsAuthored(el)) return;
  if (loadsAgainOnRelease(el, el.getAttribute("src"))) holdUntilDue(el);
}

export const comesBackWhenDue = (el: Element) => isHeldUntilDue(el) && !heldForCopy.has(el);

export function giveBackWhenDue(el: HTMLMediaElement): void {
  if (!comesBackWhenDue(el)) return;
  const authored = authoredSrcOf(el)!;
  const start = readMediaStart(el);
  const written = start > 0 ? `${authored}#t=${start}` : authored;
  recordOpenedAtInPoint(el, authored, written);
  el.setAttribute("src", written);
}

// One WebKit began reading at parse opens at its in-point instead: its metadata then costs little.
const holdable = (el: HTMLMediaElement, src: string) =>
  el.preload === "none" &&
  el.networkState !== 2 &&
  !src.includes("#") &&
  !el.loop &&
  !el.querySelector("source");

function openLongSourceAtInPoint(
  el: HTMLMediaElement,
  later: boolean,
  opened: () => void,
  notLong?: () => void,
): void {
  const src = el.getAttribute("src");
  if (!isWebKit() || !inPlayerFrame(document) || !src) return notLong?.();
  void bytesOfSource(src).then((bytes) => {
    if (bytes === null || bytes < LONG_SOURCE_BYTES) return notLong?.();
    if (el.getAttribute("src") !== src || !el.paused || el.seeking) return;
    if (later && holdable(el, src)) return holdUntilDue(el);
    openAtInPoint(el);
    opened();
  });
}

function waitsForSection(el: Element): boolean {
  return servedToStudio(document) && silentVideoSection(el) !== null;
}

function canDeferMedia(el: Element, section: boolean): boolean {
  return section || lengthIsAuthored(el) || capturePageIn(document);
}

type DeferralWindow = Window & { __hfMediaDeferral?: MutationObserver };

/** Preview only: later clips parse at preload none, as Chromium ignores a none set mid-fetch.
 * One watcher per page: a runtime evaluated again replaces the last one's. */
export function deferMediaUntilDue(): void {
  const win = window as DeferralWindow;
  win.__hfMediaDeferral?.disconnect();
  win.__hfMediaDeferral = undefined;
  if (!defersMedia()) return;
  const defer = (el: Element, startInFilm: (el: Element) => number, parsedEarly = false) => {
    const start = parseStrictFiniteTimingNumber(el.getAttribute("data-start"));
    const section = waitsForSection(el);
    if (start == null || !canDeferMedia(el, section)) return;
    const media = el as HTMLMediaElement;
    const authoredPreload = media.preload;
    const later = section || startInFilm(el) > 0;
    if (later) setRuntimePreload(media, "none");
    const restore = () => setRuntimePreload(media, authoredPreload);
    openLongSourceAtInPoint(media, later, restore, later && parsedEarly ? restore : undefined);
  };
  win.__hfMediaDeferral = new MutationObserver((records) => {
    const startInFilm = createRuntimeStartTimeResolver({}).resolveMediaStartForElement;
    for (const record of records)
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        const el = node as Element;
        if (el.matches("video, audio")) defer(el, startInFilm);
        for (const media of el.querySelectorAll("video, audio")) defer(media, startInFilm);
      }
  });
  win.__hfMediaDeferral.observe(document.documentElement, { childList: true, subtree: true });
  if (isWebKit()) {
    const startInFilm = createRuntimeStartTimeResolver({}).resolveMediaStartForElement;
    for (const media of document.querySelectorAll("video, audio")) defer(media, startInFilm, true);
  }
}
