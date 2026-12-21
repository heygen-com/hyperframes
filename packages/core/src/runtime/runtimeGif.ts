import { isSafeMediaUrl } from "@hyperframes/parsers/composition";
import { parseAnimatedGifMetadata } from "../media/gif";
import { unproxiedSrc } from "./proxySrc";

/** Set on a `<video>` the compiler made from an animated GIF: the GIF it came from, and the video made of it. */
const GIF_SOURCE_ATTR = "data-hf-gif-src";
export const GIF_VIDEO_ATTR = "data-hf-gif-video";

export const RUNTIME_GIF_RENDER_MESSAGE =
  "An animated GIF set by a script or a variable cannot follow the timeline. Put the GIF in the src attribute of the <img> in the HTML, or use a still image there; hyperframes check shows which element it is.";

export const RUNTIME_GIF_STALLED_MESSAGE =
  "A GIF set by a script or a variable did not load within 15 seconds, so the render cannot tell whether it would follow the timeline. Put the GIF in the src attribute of the <img> in the HTML, or use a still image there; hyperframes check shows which element it is.";

export const runtimeGifCheckMessage = ({ selector, src, read }: RuntimeGifFinding) =>
  read === "animated"
    ? `${selector} shows ${src}, an animated GIF set by a script or a variable, so it cannot follow the timeline. Put ${src} in the src attribute of this <img> in the HTML, or use a still image.`
    : `${selector} shows ${src}, a GIF set by a script or a variable that this page cannot read, so check cannot tell whether it animates. If it does, it will not follow the timeline: put ${src} in the src attribute of this <img> in the HTML, or use a still image.`;

export const RUNTIME_GIF_UNREADABLE_PREFIX = "[hyperframes] unreadable GIF:";

const unreadableWarning = (src: string) =>
  `${RUNTIME_GIF_UNREADABLE_PREFIX} ${src}, a GIF set by a script or a variable that this page cannot read; if it animates it will not follow the timeline: put it in the src attribute of the <img> in the HTML.`;

export type RuntimeGif = { src: string; authored: boolean };
export type RuntimeGifElement = { selector: string; src: string };
type GifRead = "animated" | "still" | "unreadable" | "stalled";
export type RuntimeGifFinding = RuntimeGifElement & { read: Exclude<GifRead, "still"> };
const READ_DEADLINE_MS = 15_000;

const withoutQueryAndHash = (src: string) => src.trim().replace(/[?#][\s\S]*$/, "");
const isGifSrc = (src: string) => withoutQueryAndHash(src).toLowerCase().endsWith(".gif");
const sameUrl = (a: string, b: string, base: string) => {
  try {
    return new URL(a, base).href === new URL(b, base).href;
  } catch {
    return a === b;
  }
};

/**
 * The GIF an element shows once the page's scripts and variables have set its src, and whether it is
 * the one its HTML names. Null when the element shows no GIF.
 */
export function runtimeGif(el: Element): RuntimeGif | null {
  const src = unproxiedSrc(el) ?? "";
  const authoredSrc = el.getAttribute(GIF_SOURCE_ATTR);
  if (authoredSrc !== null) {
    const base = el.ownerDocument.baseURI;
    if (src === el.getAttribute(GIF_VIDEO_ATTR) || sameUrl(src, authoredSrc, base)) {
      return { src: authoredSrc, authored: true };
    }
  }
  return isGifSrc(src) ? { src, authored: false } : null;
}

/**
 * Records the src the HTML gives each GIF image, so a src a script or variable sets later is told
 * apart. True when it marked one.
 */
export function markAuthoredGifs(doc: ParentNode): boolean {
  let marked = false;
  for (const img of doc.querySelectorAll("img[src]")) {
    const src = img.getAttribute("src")!;
    if (!isGifSrc(src.trim()) || img.hasAttribute(GIF_SOURCE_ATTR)) continue;
    img.setAttribute(GIF_SOURCE_ATTR, src);
    marked = true;
  }
  return marked;
}

/** A prepared GIF the page set to the same GIF again gets the video made of it back. */
export function keepPreparedGifs(doc: Document): void {
  for (const el of doc.querySelectorAll(`video[${GIF_SOURCE_ATTR}]`)) {
    const video = el.getAttribute(GIF_VIDEO_ATTR);
    if (video && isSafeMediaUrl(video) && runtimeGif(el)?.authored && unproxiedSrc(el) !== video) {
      el.setAttribute("src", video);
    }
  }
}

async function readGif(src: string, base: string): Promise<GifRead> {
  try {
    const signal = AbortSignal.timeout(READ_DEADLINE_MS);
    const response = await fetch(new URL(src, base).href, { signal });
    if (!response.ok) return "unreadable";
    const bytes = new Uint8Array(await response.arrayBuffer());
    return parseAnimatedGifMetadata(bytes)?.animated ? "animated" : "still";
  } catch (error) {
    return error instanceof DOMException && error.name === "TimeoutError"
      ? "stalled"
      : "unreadable";
  }
}

/** Every image or video showing a GIF its HTML doesn't name that is animated, or can't be read to tell. */
export async function scriptSetGifs(doc: Document): Promise<RuntimeGifFinding[]> {
  const found: RuntimeGifElement[] = [];
  for (const el of doc.querySelectorAll("img, video")) {
    const gif = runtimeGif(el);
    if (!gif || gif.authored) continue;
    found.push({ selector: el.id ? `#${el.id}` : `<${el.tagName.toLowerCase()}>`, src: gif.src });
  }
  const reads = await Promise.all(found.map(({ src }) => readGif(src, doc.baseURI)));
  return found.flatMap((gif, index) => {
    const read = reads[index]!;
    return read === "still" ? [] : [{ ...gif, read }];
  });
}

/** The startup error a render fails with, or null: an unreadable GIF is left to the browser, as before. */
export function runtimeGifRenderError(findings: readonly RuntimeGifFinding[]): string | null {
  if (findings.some((gif) => gif.read === "animated")) return RUNTIME_GIF_RENDER_MESSAGE;
  if (findings.some((gif) => gif.read === "stalled")) return RUNTIME_GIF_STALLED_MESSAGE;
  return null;
}

/**
 * A render waits for ready until it knows no animated GIF was set after compile: one would play on the
 * browser's clock, so every capture path fails on the startup error instead of giving different frames.
 */
export function holdRenderUntilRuntimeGifsAreRead(list: () => Promise<RuntimeGifFinding[]>): void {
  const win = window as Window & {
    __HF_RENDER_CAPTURE_MODE?: boolean;
    __hfStartupError?: string;
    __hf?: { buildReady?: Record<string, PromiseLike<unknown>> };
  };
  if (!win.__HF_RENDER_CAPTURE_MODE) return;
  const hf = (win.__hf ??= {});
  (hf.buildReady ??= {})["hf-runtime-gif"] = list().then((gifs) => {
    const error = runtimeGifRenderError(gifs);
    if (error) win.__hfStartupError = error;
    for (const gif of gifs) if (gif.read === "unreadable") console.warn(unreadableWarning(gif.src));
  });
}
