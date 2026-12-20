import { isHtmlElement, isSvgGraphicsElement } from "../domRealm";

export type Mover = HTMLElement | SVGGraphicsElement;

export const SVG_DRAWN_BY_REFERENCE = ["defs", "clipPath", "mask", "pattern", "marker", "symbol"];
const RESOURCE = SVG_DRAWN_BY_REFERENCE.join(",");

export function isMover(el: unknown): el is Mover {
  return isHtmlElement(el) || (isSvgGraphicsElement(el) && !el.closest(RESOURCE));
}
