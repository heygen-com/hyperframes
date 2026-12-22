import { CLIP_HIDDEN_ATTR } from "../studioPreviewMark";

export { CLIP_HIDDEN_ATTR };

type ShaderWindow = Window & {
  HyperShader?: unknown;
  __hf?: { transitions?: unknown };
  __hfClipRevealAware?: boolean;
};

/** Shows a clip the visibility pass hid, contents included; returns a function that puts the mark back. */
export function revealClip(el: Element & ElementCSSInlineStyle, priority = ""): () => void {
  el.style.setProperty("visibility", "visible", priority);
  if (!el.hasAttribute(CLIP_HIDDEN_ATTR)) return () => {};
  const mark = el.getAttribute(CLIP_HIDDEN_ATTR) ?? "";
  el.removeAttribute(CLIP_HIDDEN_ATTR);
  return function putClipHiddenMarkBack() {
    el.setAttribute(CLIP_HIDDEN_ATTR, mark);
  };
}

const DISPLAY_MARK = "display:";

/** Notes on a clip's mark the inline display that the visibility pass replaced with none, for copies of the clip. */
export function markHiddenByDisplay(el: Element, display: string, priority: string): void {
  const mark = `${DISPLAY_MARK}${display}${priority && ` !${priority}`}`;
  if (el.getAttribute(CLIP_HIDDEN_ATTR) !== mark) el.setAttribute(CLIP_HIDDEN_ATTR, mark);
}

/** revealClip for a copy of a clip: also undoes the display:none that the visibility pass put on the original. */
export function revealClipCopy(copy: Element & ElementCSSInlineStyle, priority = ""): void {
  const mark = copy.getAttribute(CLIP_HIDDEN_ATTR);
  revealClip(copy, priority);
  if (!mark?.startsWith(DISPLAY_MARK) || copy.hasAttribute("data-hidden")) return;
  const [display = "", displayPriority] = mark.slice(DISPLAY_MARK.length).split(" !");
  copy.style.removeProperty("display");
  if (display) copy.style.setProperty("display", display, displayPriority);
}

/** Called by shader-transitions builds on load: their revealers go through revealClip. */
export function declareClipRevealAware(): void {
  if (typeof window !== "undefined") (window as ShaderWindow).__hfClipRevealAware = true;
}

/** A shader-transitions build is on the page whose revealers predate revealClip. */
export function olderShaderBuildOnPage(): boolean {
  const win = window as ShaderWindow;
  const shaderOnPage = win.HyperShader !== undefined || win.__hf?.transitions !== undefined;
  return shaderOnPage && win.__hfClipRevealAware !== true;
}
