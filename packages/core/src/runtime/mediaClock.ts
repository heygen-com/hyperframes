import { recordRuntimeAttribute } from "./runtimeAttributes";

export const MEDIA_ELEMENT_LEAD_SECONDS = 1e-5;

export function mediaElementTime(sourceSeconds: number): number {
  return sourceSeconds + MEDIA_ELEMENT_LEAD_SECONDS;
}

export function isIOS(): boolean {
  const { userAgent, maxTouchPoints } = navigator;
  return /iP(hone|ad|od)/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

export const startsSoundOnlyInsideATap = isIOS;

export function playInPage(el: HTMLMediaElement): Promise<void> {
  if (isIOS() && el.tagName === "VIDEO" && !el.hasAttribute("playsinline")) {
    recordRuntimeAttribute(el, "playsinline");
    el.setAttribute("playsinline", "");
  }
  return el.play();
}

export function isChromium(): boolean {
  return /Chrom(e|ium)\/\d/.test(navigator.userAgent);
}

export function isWebKit(): boolean {
  const { userAgent } = navigator;
  return /AppleWebKit/.test(userAgent) && !/Chrom(e|ium)\/|Edg\/|Android/.test(userAgent);
}

const seeksKeptForFirstPicture = new WeakMap<HTMLMediaElement, number>();

const readyStateBeforeThePageRedefinesIt =
  typeof HTMLMediaElement === "undefined"
    ? undefined
    : Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "readyState")?.get;

export const pageReadyState = (el: Pick<HTMLMediaElement, "readyState">): number => el.readyState;

export const browserReadyState = (el: Pick<HTMLMediaElement, "readyState">): number =>
  readyStateBeforeThePageRedefinesIt?.call(el) ?? el.readyState;

export function freezesIfSoughtBeforeFirstPicture(el: HTMLMediaElement): boolean {
  return el.tagName === "VIDEO" && startsSoundOnlyInsideATap() && browserReadyState(el) < 2;
}

export const hasKeptSeek = (el: HTMLMediaElement): boolean => seeksKeptForFirstPicture.has(el);

export function seekMediaElement(el: HTMLMediaElement, sourceSeconds: number): boolean {
  if (freezesIfSoughtBeforeFirstPicture(el)) {
    seeksKeptForFirstPicture.set(el, sourceSeconds);
    el.addEventListener("loadeddata", makeKeptSeek);
    return false;
  }
  seeksKeptForFirstPicture.delete(el);
  el.currentTime = mediaElementTime(sourceSeconds);
  return true;
}

export function placeWithoutSeeking(el: HTMLMediaElement, sourceSeconds: number): void {
  const wanted = mediaElementTime(sourceSeconds);
  const inFile = el.duration >= 0 ? Math.min(wanted, el.duration) : wanted;
  const asChromeStoresIt = Math.trunc(inFile * 1e6) / 1e6;
  Object.defineProperty(el, "currentTime", {
    configurable: true,
    get: () => asChromeStoresIt,
    set: (pagesOwnSeconds: number) => {
      Reflect.deleteProperty(el, "currentTime");
      el.currentTime = pagesOwnSeconds;
    },
  });
}

const soughtSinceItsLoad = new WeakSet<EventTarget>();
const forgetItsSeek = ({ target }: Event) => soughtSinceItsLoad.delete(target!);
const noteItsSeek = ({ target }: Event) => {
  soughtSinceItsLoad.add(target!);
  target!.addEventListener("emptied", forgetItsSeek, { once: true });
};

export const noteVideosSoughtAsTheyLoadUntil = (signal: AbortSignal, videos: EventTarget): void =>
  videos.addEventListener("seeking", noteItsSeek, { signal, capture: true });

export function seekOnceSoSafariKeepsThePicture({ target }: Pick<Event, "target">): void {
  const el = target as HTMLMediaElement;
  if (el.tagName !== "VIDEO" || !isWebKit() || el.seeking || soughtSinceItsLoad.has(el)) return;
  if (!hasKeptSeek(el) && !freezesIfSoughtBeforeFirstPicture(el))
    el.currentTime = mediaElementTime(el.currentTime);
}

function makeKeptSeek({ currentTarget }: Event): void {
  const el = currentTarget as HTMLMediaElement;
  if (freezesIfSoughtBeforeFirstPicture(el)) return;
  el.removeEventListener("loadeddata", makeKeptSeek);
  const sourceSeconds = seeksKeptForFirstPicture.get(el);
  if (sourceSeconds !== undefined) seekMediaElement(el, sourceSeconds);
}

const MUTED_FOR_VOLUME = Symbol.for("hyperframes.mutedForVolume");
type Marked = HTMLMediaElement & { [MUTED_FOR_VOLUME]?: boolean };

export const isMutedForVolume = (el: HTMLMediaElement): boolean =>
  (el as Marked)[MUTED_FOR_VOLUME] === true;

export function markMutedForVolume(el: HTMLMediaElement, muted: boolean): void {
  (el as Marked)[MUTED_FOR_VOLUME] = muted;
}
