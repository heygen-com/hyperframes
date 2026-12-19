export const MEDIA_ELEMENT_LEAD_SECONDS = 1e-5;

export function mediaElementTime(sourceSeconds: number): number {
  return sourceSeconds + MEDIA_ELEMENT_LEAD_SECONDS;
}

/** iPhone and iPad, where every browser is WebKit; an iPad can call itself a Macintosh. */
export function isIOS(): boolean {
  const { userAgent, maxTouchPoints } = navigator;
  return /iP(hone|ad|od)/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

export const startsSoundOnlyInsideATap = isIOS;

export function isChromium(): boolean {
  return /Chrom(e|ium)\/\d/.test(navigator.userAgent);
}

export function isWebKit(): boolean {
  const { userAgent } = navigator;
  return /AppleWebKit/.test(userAgent) && !/Chrom(e|ium)\/|Edg\/|Android/.test(userAgent);
}
