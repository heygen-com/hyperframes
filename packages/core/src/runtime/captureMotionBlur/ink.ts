/** How far a mover's own paint reaches past its box: shadows, glows, outlines and filters. */

import { type Affine, graphicScreenMatrix, invert, multiply } from "./pose";
import type { Mover } from "./mover";
import { isHtmlElement, isSvgGraphicsElement } from "../domRealm";

const MAX_PAD = 256;
const NODE_LIMIT = 64;

const COLOR = /(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^)]*\)/g;

/** The px lengths of one shadow value, colour and `inset` removed. */
function lengths(value: string): number[] {
  return [...value.replace(COLOR, " ").matchAll(/-?\d*\.?\d+(?=px|\s|$)/g)].map((m) =>
    Number(m[0]),
  );
}

/** Split on commas that are not inside parentheses. */
function topLevel(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(value.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(value.slice(from));
  return parts;
}

/** Reach of a box- or text-shadow list: offset, blur and spread, outer shadows only. */
export function shadowReach(value: string): number {
  if (!value || value === "none") return 0;
  return Math.max(
    0,
    ...topLevel(value)
      .filter((s) => !/\binset\b/.test(s))
      .map((s) => {
        const [dx = 0, dy = 0, blur = 0, spread = 0] = lengths(s);
        return Math.max(Math.abs(dx), Math.abs(dy)) + blur + Math.max(0, spread);
      }),
  );
}

/** Reach of a `filter` value: drop-shadow() like a shadow, blur() three sigmas. */
export function filterReach(value: string): number {
  if (!value || value === "none") return 0;
  let reach = 0;
  for (const m of value.matchAll(/drop-shadow\(((?:[^()]|\([^)]*\))*)\)/g)) {
    const [dx = 0, dy = 0, blur = 0] = lengths(m[1] ?? "");
    reach = Math.max(reach, Math.max(Math.abs(dx), Math.abs(dy)) + blur * 1.5);
  }
  for (const m of value.matchAll(/(?<!-)blur\(\s*([\d.]+)px\s*\)/g))
    reach = Math.max(reach, Number(m[1]) * 3);
  return reach;
}

function reference(el: Element, css: string): Element | null {
  if (!css.includes("url(")) return null;
  const id = /url\(["']?[^#)]*#([^"')]+)["']?\)/.exec(css)?.[1];
  return id ? el.ownerDocument.getElementById(id) : null;
}

function markerReach(el: Element, css: string, stroke: number): number {
  const marker = reference(el, css);
  if (!marker || marker.localName !== "marker") return 0;
  const unit = marker.getAttribute("markerUnits") === "userSpaceOnUse" ? 1 : stroke;
  const width = parseFloat(marker.getAttribute("markerWidth") ?? "3");
  const height = parseFloat(marker.getAttribute("markerHeight") ?? "3");
  return Math.hypot(width, height) * unit || 0;
}

function isFilter(el: Element | null): el is SVGFilterElement {
  return el?.localName === "filter" && "filterUnits" in el;
}

export function svgBorderBox(el: SVGGraphicsElement, cs: CSSStyleDeclaration) {
  return {
    x: 0,
    y: 0,
    width: el.clientWidth + el.clientLeft + parseFloat(cs.borderRightWidth),
    height: el.clientHeight + el.clientTop + parseFloat(cs.borderBottomWidth),
  };
}

function filterRegion(el: SVGGraphicsElement, css: string): number {
  const filter = reference(el, css);
  if (!isFilter(filter) || /^hf-mb-\d+$/.test(filter.id)) return 0;
  const { x, y, width, height } = filter;
  const box = el.ownerSVGElement ? el.getBBox() : svgBorderBox(el, getComputedStyle(el));
  const relative = filter.getAttribute("filterUnits") !== "userSpaceOnUse";
  const extent = ({ baseVal }: SVGAnimatedLength, size: number) => {
    if (!relative) return baseVal.value;
    return (
      (size * baseVal.valueInSpecifiedUnits) /
      (baseVal.unitType === baseVal.SVG_LENGTHTYPE_PERCENTAGE ? 100 : 1)
    );
  };
  const left = extent(x, box.width) - (relative ? 0 : box.x);
  const top = extent(y, box.height) - (relative ? 0 : box.y);
  return Math.max(
    0,
    -left,
    -top,
    left + extent(width, box.width) - box.width,
    top + extent(height, box.height) - box.height,
  );
}

function graphicReach(el: SVGGraphicsElement, cs: CSSStyleDeclaration): number {
  // The instance tree of <use> is closed. Its paint can differ from the source symbol.
  if (el.localName === "use") return Infinity;
  const stroke = parseFloat(cs.strokeWidth) || 0;
  const join = cs.strokeLinejoin === "miter" ? Math.max(1, parseFloat(cs.strokeMiterlimit) / 2) : 1;
  return Math.max(
    cs.stroke === "none" ? 0 : stroke * join,
    markerReach(el, cs.markerStart, stroke),
    markerReach(el, cs.markerMid, stroke),
    markerReach(el, cs.markerEnd, stroke),
    filterRegion(el, cs.filter),
  );
}

function nodeReach(el: Element): number {
  const cs = getComputedStyle(el);
  const outline =
    cs.outlineStyle !== "none" ? parseFloat(cs.outlineWidth) + parseFloat(cs.outlineOffset) : 0;
  return Math.max(
    isSvgGraphicsElement(el) ? graphicReach(el, cs) : 0,
    shadowReach(cs.boxShadow),
    shadowReach(cs.textShadow),
    filterReach(cs.filter),
    Number.isFinite(outline) ? Math.max(0, outline) : 0,
  );
}

/** Apply the composition-pixel limit at frame time, when the SVG scale is known. */
export function svgInkMetrics(pad: number, pose: Affine, frameW = Infinity, frameH = Infinity) {
  const sx = Math.hypot(pose.a, pose.b) || 1;
  const sy = Math.hypot(pose.c, pose.d) || 1;
  const px = Math.min(pad, Math.min(MAX_PAD, frameW / 2) / sx);
  const py = Math.min(pad, Math.min(MAX_PAD, frameH / 2) / sy);
  return { sx, sy, px, py };
}

/** Local ink reach. A closed SVG instance requests the full per-frame allowance. */
export function inkPad(el: Mover): number {
  const svg = isSvgGraphicsElement(el);
  const limit = svg ? Infinity : MAX_PAD;
  const screen = svg && graphicScreenMatrix(el);
  const local = screen && invert(screen);
  let reach = nodeReach(el);
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT);
  for (let n = 0; reach < limit && n < NODE_LIMIT && walker.nextNode(); n++) {
    const node = walker.currentNode;
    if (isHtmlElement(node)) reach = Math.max(reach, nodeReach(node));
    if (local && isSvgGraphicsElement(node)) {
      const paint = nodeReach(node);
      const child = paint && node.getScreenCTM();
      if (!child) continue;
      // Map the child's square of ink padding into the mover's local coordinates.
      const { a, b, c, d } = multiply(local, child);
      reach = Math.max(
        reach,
        paint * Math.max(1, Math.abs(a) + Math.abs(c), Math.abs(b) + Math.abs(d)),
      );
    }
  }
  return Math.min(limit, Math.ceil(reach));
}
