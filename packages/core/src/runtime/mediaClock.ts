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

const RATE_THAT_KEEPS_IOS_FROM_JUMPING_TO_A_KEY_PICTURE = 1.0001;
export const neverExactlyOne = (el: HTMLMediaElement, rate: number): number =>
  Math.fround(rate) === 1 && el.tagName === "VIDEO" && isIOS()
    ? RATE_THAT_KEEPS_IOS_FROM_JUMPING_TO_A_KEY_PICTURE
    : rate;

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

export function freezesIfSoughtBeforeFirstPicture(el: HTMLMediaElement): boolean {
  return el.tagName === "VIDEO" && el.readyState < 2 && startsSoundOnlyInsideATap();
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
