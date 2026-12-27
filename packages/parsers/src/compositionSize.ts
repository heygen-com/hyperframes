import { parseHTML } from "./linkedom.js";

const sides = ["width", "height"] as const;

export function clearInlineSizeMarks(root: Element): void {
  for (const side of sides) root.removeAttribute(`data-hf-inline-${side}`);
}

/** The page is sized after file mounts, before inline templates supply their layout size. */
export function inheritHostDimensions(host: Element, scene: Element, inlinePage = false): void {
  for (const side of sides) {
    const name = `data-${side}`;
    const value = scene.getAttribute(name);
    if (!value || host.getAttribute(name)) continue;
    host.setAttribute(name, value);
    if (inlinePage) host.setAttribute(`data-hf-inline-${side}`, "");
  }
}

export function compositionRootSize(root: Element | null): { width: number; height: number } {
  return {
    width: parseInt(root?.getAttribute("data-width") || "1080", 10),
    height: parseInt(root?.getAttribute("data-height") || "1920", 10),
  };
}

export function renderedCompositionRoot(html: string): Element | null {
  const root = parseHTML(html).document.querySelector("[data-composition-id]");
  for (const side of sides) {
    if (root?.hasAttribute(`data-hf-inline-${side}`)) root.removeAttribute(`data-${side}`);
  }
  return root;
}

export const renderedCompositionSize = (html: string) =>
  compositionRootSize(renderedCompositionRoot(html));
