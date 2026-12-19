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

const heldSeeks = new WeakMap<HTMLMediaElement, number>();

/** Moves `el` to a source time; false when the move waits for its data. iOS never lands a video seek asked for
 * before the video has a picture, and the picture stays frozen even once it plays. */
export function seekMediaElement(el: HTMLMediaElement, sourceSeconds: number): boolean {
  if (el.tagName !== "VIDEO" || el.readyState >= 2 || !startsSoundOnlyInsideATap()) {
    heldSeeks.delete(el);
    el.currentTime = mediaElementTime(sourceSeconds);
    return true;
  }
  if (!heldSeeks.has(el)) el.addEventListener("loadeddata", landHeldSeek, { once: true });
  heldSeeks.set(el, sourceSeconds);
  return false;
}

function landHeldSeek({ currentTarget }: Event): void {
  const el = currentTarget as HTMLMediaElement;
  const sourceSeconds = heldSeeks.get(el);
  heldSeeks.delete(el);
  if (sourceSeconds !== undefined) el.currentTime = mediaElementTime(sourceSeconds);
}
