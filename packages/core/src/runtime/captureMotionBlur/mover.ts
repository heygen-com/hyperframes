import { isHtmlElement, isElementNode } from "../domRealm";

export type Mover = HTMLElement | SVGGraphicsElement;

export function isGraphic(el: unknown): el is SVGGraphicsElement {
  return (
    isElementNode(el) &&
    el.namespaceURI === "http://www.w3.org/2000/svg" &&
    "getScreenCTM" in el &&
    "getBBox" in el
  );
}

export const SVG_DRAWN_BY_REFERENCE = ["defs", "clipPath", "mask", "pattern", "marker", "symbol"];
const RESOURCE = SVG_DRAWN_BY_REFERENCE.join(",");

export function isMover(el: unknown): el is Mover {
  return isHtmlElement(el) || (isGraphic(el) && !el.closest(RESOURCE));
}
