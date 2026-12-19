export const MEDIA_ELEMENT_LEAD_SECONDS = 1e-5;

export function mediaElementTime(sourceSeconds: number): number {
  return sourceSeconds + MEDIA_ELEMENT_LEAD_SECONDS;
}

export function startsSoundOnlyInsideATap(): boolean {
  const { userAgent, maxTouchPoints } = navigator;
  return /iP(hone|ad|od)/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

export function isChromium(): boolean {
  return /Chrom(e|ium)\/\d/.test(navigator.userAgent);
}

export function isWebKit(): boolean {
  const { userAgent } = navigator;
  return /AppleWebKit/.test(userAgent) && !/Chrom(e|ium)\/|Edg\/|Android/.test(userAgent);
}

const seeksKeptForFirstPicture = new WeakMap<HTMLMediaElement, number>();

function freezesIfSoughtBeforeFirstPicture(el: HTMLMediaElement): boolean {
  return el.tagName === "VIDEO" && el.readyState < 2 && startsSoundOnlyInsideATap();
}

export function seekMediaElement(el: HTMLMediaElement, sourceSeconds: number): boolean {
  if (freezesIfSoughtBeforeFirstPicture(el)) {
    if (!seeksKeptForFirstPicture.has(el))
      el.addEventListener("loadeddata", makeKeptSeek, { once: true });
    seeksKeptForFirstPicture.set(el, sourceSeconds);
    return false;
  }
  seeksKeptForFirstPicture.delete(el);
  el.currentTime = mediaElementTime(sourceSeconds);
  return true;
}

function makeKeptSeek({ currentTarget }: Event): void {
  const el = currentTarget as HTMLMediaElement;
  const sourceSeconds = seeksKeptForFirstPicture.get(el);
  seeksKeptForFirstPicture.delete(el);
  if (sourceSeconds !== undefined) el.currentTime = mediaElementTime(sourceSeconds);
}
