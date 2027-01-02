/** Where each mover is across the shutter: its pose read at several times, then tapped. */

import { isSvgGraphicsElement } from "../domRealm";
import { svgInkMetrics, svgBorderBox } from "./ink";
import type { Mover } from "./mover";
import type { MoverFrame } from "./composite";
import {
  type Affine,
  type createPoseReader,
  IDENTITY,
  autoTaps,
  corners,
  invert,
  tapsFromReads,
  translate,
} from "./pose";

export const CONTENT_NODE_LIMIT = 256;

type Box = [number, number, number, number];
type PoseReader = ReturnType<typeof createPoseReader>;

function clientToMover(pose: Affine, scene: HTMLElement, frameW: number): Affine | null {
  const sr = scene.getBoundingClientRect();
  const s = frameW > 0 && sr.width > 0 ? sr.width / frameW : 1;
  return invert({
    a: pose.a * s,
    b: pose.b * s,
    c: pose.c * s,
    d: pose.d * s,
    e: sr.left + pose.e * s,
    f: sr.top + pose.f * s,
  });
}

const SUBPIXEL = 0.5;

export const within = (r: DOMRect, o: DOMRect): boolean =>
  r.left >= o.left - SUBPIXEL &&
  r.top >= o.top - SUBPIXEL &&
  r.right <= o.right + SUBPIXEL &&
  r.bottom <= o.bottom + SUBPIXEL;

function growToRect(box: Box, back: Affine, r: DOMRect): void {
  for (const [x, y] of [
    [r.left, r.top],
    [r.right, r.top],
    [r.left, r.bottom],
    [r.right, r.bottom],
  ] as const) {
    const lx = back.a * x + back.c * y + back.e;
    const ly = back.b * x + back.d * y + back.f;
    box[0] = Math.min(box[0], lx);
    box[1] = Math.min(box[1], ly);
    box[2] = Math.max(box[2], lx);
    box[3] = Math.max(box[3], ly);
  }
}

export function holdsFixedChild(el: Element): boolean {
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_ELEMENT);
  for (let n = 0; n < CONTENT_NODE_LIMIT && walker.nextNode(); n++) {
    if (getComputedStyle(walker.currentNode as Element).position === "fixed") return true;
  }
  return false;
}

const POSITIONED = new Set(["absolute", "fixed"]);
const NO_CONTENT = new Set(["none", "normal"]);

export function pseudoBox(el: HTMLElement, which: "::before" | "::after"): Box | null {
  const cs = getComputedStyle(el, which);
  if (NO_CONTENT.has(cs.content) || !POSITIONED.has(cs.position)) return null;
  const left = parseFloat(cs.left) + el.clientLeft;
  const top = parseFloat(cs.top) + el.clientTop;
  const width = parseFloat(cs.width);
  const height = parseFloat(cs.height);
  if (![left, top, width, height].every(Number.isFinite)) return null;
  return [left, top, left + width, top + height];
}

function growToBox(box: Box, other: Box | null): void {
  if (!other) return;
  box[0] = Math.min(box[0], other[0]);
  box[1] = Math.min(box[1], other[1]);
  box[2] = Math.max(box[2], other[2]);
  box[3] = Math.max(box[3], other[3]);
}

function grownBox(el: HTMLElement, pose: Affine, scene: HTMLElement, frameW: number): Box {
  const box: Box = [0, 0, el.offsetWidth, el.offsetHeight];
  growToBox(box, pseudoBox(el, "::before"));
  growToBox(box, pseudoBox(el, "::after"));
  const back = clientToMover(pose, scene, frameW);
  if (!back) return box;
  const own = el.getBoundingClientRect();
  const growOutside = (r: DOMRect): void => {
    if (r.width && r.height && !within(r, own)) growToRect(box, back, r);
  };
  const text = el.ownerDocument.createRange();
  text.selectNodeContents(el);
  growOutside(text.getBoundingClientRect());
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_ELEMENT);
  for (let n = 0; n < CONTENT_NODE_LIMIT && walker.nextNode(); n++) {
    growOutside((walker.currentNode as Element).getBoundingClientRect());
  }
  return [Math.floor(box[0]), Math.floor(box[1]), Math.ceil(box[2]), Math.ceil(box[3])];
}

const OWN_TRANSFORM = ["transform", "rotate", "scale", "translate"] as const;
// will-change keeps the mover the containing block of its absolute children.
const UNTRANSFORMED = `${OWN_TRANSFORM.map((p) => `${p}: none !important`).join("; ")}; will-change: transform !important`;

/** The crop is cut to this box, so it must hold content that overflows the mover (wide text). */
function contentBox(el: HTMLElement, reader: PoseReader, scene: HTMLElement, frameW: number): Box {
  const cs = getComputedStyle(el);
  if (cs.overflowX !== "visible" && cs.overflowY !== "visible") {
    return [0, 0, el.offsetWidth, el.offsetHeight];
  }
  const pose = reader.pose(el);
  const ownTransform = OWN_TRANSFORM.some((p) => (cs[p] || "none") !== "none");
  if ((pose.b === 0 && pose.c === 0) || !ownTransform) return grownBox(el, pose, scene, frameW);
  // Upright rects of rotated content leave its corners out, so it is measured unrotated.
  const style = el.getAttribute("style");
  el.setAttribute("style", `${style ?? ""};${UNTRANSFORMED}`);
  reader.reset();
  try {
    return grownBox(el, reader.pose(el), scene, frameW);
  } finally {
    if (style === null) el.removeAttribute("style");
    else el.setAttribute("style", style);
    reader.reset();
  }
}

export function viewportBox(el: SVGGraphicsElement) {
  const cs = getComputedStyle(el);
  const { width: w, height: h } = svgBorderBox(el, cs);
  const box: Box = [0, 0, w, h];
  const viewport = el.getCTM();
  if (viewport && (cs.overflowX === "visible" || cs.overflowY === "visible")) {
    const { x, y, width, height } = el.getBBox();
    const left = el.clientLeft + parseFloat(cs.paddingLeft);
    const top = el.clientTop + parseFloat(cs.paddingTop);
    for (const [u, v] of corners(translate(viewport, x, y), width, height)) {
      growToBox(box, [left + u, top + v, left + u, top + v]);
    }
  }
  return { box, overflowing: box[0] < 0 || box[1] < 0 || box[2] > w || box[3] > h };
}

function graphicBox(el: SVGGraphicsElement): Box {
  if (!el.ownerSVGElement) return viewportBox(el).box;
  const { x, y, width, height } = el.getBBox();
  return [x, y, x + width, y + height];
}

/** An SVG box hugs its ink, so one whose ink moves must hold every place the stills show it. */
function drawnBox(el: SVGGraphicsElement, seen: Box[] = []): Box {
  const box = graphicBox(el);
  for (const other of seen) growToBox(box, other);
  return box;
}

export interface FrameRequest {
  movers: Mover[];
  reader: PoseReader;
  seek: (t: number) => void;
  restore?: (t: number) => void;
  t: number;
  /** Pose reads across the shutter; the taps between them are interpolated. */
  reads: number;
  shutterSeconds: number;
  phaseSeconds: number;
  /** A fixed tap count, or null to size the taps to each smear. */
  taps: number | null;
  /** Px each mover's box grows by on every side (its glow); none for a mover not listed. */
  pads?: ReadonlyMap<Mover, number>;
  svgCropInCssPixels?: boolean;
  findRepaints?: boolean;
  scene?: HTMLElement;
  frameW: number;
  frameH: number;
}

export function shutterTimes(
  shutterDeg: number,
  phaseDeg: number | null,
  fps: number,
): { shutterSeconds: number; phaseSeconds: number } {
  const shutterSeconds = shutterDeg / 360 / fps;
  return {
    shutterSeconds,
    phaseSeconds: phaseDeg === null ? -shutterSeconds / 2 : phaseDeg / 360 / fps,
  };
}

// A mover's own transform and place are its pose; a child's are part of the mover's picture.
const PICTURE = [
  "opacity",
  "visibility",
  "filter",
  "clip-path",
  "mask-image",
  "color",
  "background-color",
  "background-image",
  "border-color",
  "box-shadow",
  "width",
  "height",
  "fill",
  "stroke",
  "stroke-width",
  "stroke-dashoffset",
  "d",
];
const PLACE = ["transform", "translate", "rotate", "scale", "left", "top"];

function paintState(el: Mover): string {
  const parts = [el.textContent ?? ""];
  const add = (node: Element, props: readonly string[]): void => {
    const cs = getComputedStyle(node);
    for (const p of props) parts.push(cs.getPropertyValue(p));
    if (isSvgGraphicsElement(node)) parts.push(String(graphicBox(node)));
  };
  add(el, PICTURE);
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_ELEMENT);
  for (let n = 0; n < CONTENT_NODE_LIMIT && walker.nextNode(); n++) {
    add(walker.currentNode as Element, [...PICTURE, ...PLACE]);
  }
  return parts.join("|");
}

export function stillTimes(
  t: number,
  { shutterSeconds, phaseSeconds }: { shutterSeconds: number; phaseSeconds: number },
  count: number,
): number[] {
  const start = t + phaseSeconds;
  return Array.from({ length: count }, (_, s) =>
    Math.max(0, start + ((s + 0.5) / count) * shutterSeconds),
  );
}

export function cropPose(
  m: Affine,
  [ox, oy]: [number, number] = [0, 0],
  [sx, sy]: [number, number] = [1, 1],
): Affine {
  const shifted = translate(m, ox, oy);
  if (sx === 1 && sy === 1) return shifted;
  return { ...shifted, a: m.a / sx, b: m.b / sx, c: m.c / sy, d: m.d / sy };
}

function cropMetrics(el: Mover, pose: Affine, req: FrameRequest) {
  const pad = req.pads?.get(el) ?? 0;
  if (!req.svgCropInCssPixels || !isSvgGraphicsElement(el))
    return { sx: 1, sy: 1, px: pad, py: pad };
  return svgInkMetrics(pad, pose, req.frameW, req.frameH);
}

export function readMoverFrames(req: FrameRequest): { els: Mover[]; frames: MoverFrame[] } {
  const { reader: r, shutterSeconds: shutter, t, reads, seek } = req;
  const visible = req.movers.filter(
    (el) =>
      typeof el.checkVisibility !== "function" || el.checkVisibility({ visibilityProperty: true }),
  );
  if (visible.length === 0 || shutter <= 0) return { els: [], frames: [] };
  r.newFrame();
  const start = t + req.phaseSeconds;
  const poses = visible.map((): Affine[] => []);
  const looks = visible.map(() => new Set<string>());
  const texts = visible.map(() => new Set<string>());
  const drawn = visible.map((): Box[] => []);
  const looked = new Set([0, Math.floor((reads - 1) / 2), reads - 1]);
  for (let j = 0; j < reads; j++) {
    seek(Math.max(0, start + (j / (reads - 1)) * shutter));
    r.reset();
    visible.forEach((el, i) => poses[i]?.push(r.pose(el)));
    if (!req.findRepaints) continue;
    visible.forEach((el, i) => texts[i]?.add(el.textContent ?? ""));
    if (!looked.has(j)) continue;
    visible.forEach((el, i) => {
      looks[i]?.add(paintState(el));
      if (isSvgGraphicsElement(el)) drawn[i]?.push(graphicBox(el));
    });
  }
  (req.restore ?? seek)(t);
  const repaints = visible.map((_, i) => (looks[i]?.size ?? 0) > 1 || (texts[i]?.size ?? 0) > 1);
  r.reset();
  const frames = visible.map((el, i) => {
    const [x0, y0, x1, y1] = isSvgGraphicsElement(el)
      ? drawnBox(el, repaints[i] ? drawn[i] : [])
      : req.scene
        ? contentBox(el, r, req.scene, req.frameW)
        : [0, 0, el.offsetWidth, el.offsetHeight];
    const pose = r.pose(el);
    const { sx, sy, px, py } = cropMetrics(el, pose, req);
    const w = (x1 - x0 + 2 * px) * sx;
    const h = (y1 - y0 + 2 * py) * sy;
    const ox = x0 - px;
    const oy = y0 - py;
    const grow = (m: Affine): Affine => cropPose(m, [ox, oy], [sx, sy]);
    const path = (poses[i] ?? [IDENTITY]).map(grow);
    return {
      w,
      h,
      origin: [ox, oy] as [number, number],
      cropPxPerUnit: [sx, sy] as [number, number],
      now: grow(pose),
      repaints: repaints[i] === true,
      taps:
        req.taps === null
          ? autoTaps(path, w, h, req.frameW, req.frameH)
          : tapsFromReads(path, req.taps),
    };
  });
  r.reset();
  return { els: visible, frames };
}
