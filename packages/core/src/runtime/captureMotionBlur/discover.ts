/**
 * Which elements to blur: the ones that move fast enough for a smear to show.
 *
 * One scan: candidates are elements whose inline style or SVG transform changes or that a CSS / WAAPI animation
 * moves; they must reach MIN_SPEED px/frame outside any 3D context (the redraw is 2D), and only
 * the outermost of nested candidates is kept. A large element that is see-through while it moves
 * (a sweep, a light leak) is no mover: its crop would carry the scene beneath it along its path.
 */

import { isSvgGraphicsElement } from "../domRealm";
import { isMover, type Mover } from "./mover";
import { inkPad } from "./ink";
import { individualIs3d } from "./pose";

/** Under this peak speed (px per frame) a smear is invisible, so the element stays sharp. */
const MIN_SPEED = 2;

/** A box this share of the scene or more holds other content, whatever sits in it. */
const LARGE_SHARE = 0.5;

/** Scan resolution: at most this many timeline samples, however long the composition. */
const SCAN_STEPS = 240;

const ANIMATED_POSE_PROPS = new Set<string>([
  "transform",
  "translate",
  "rotate",
  "scale",
  "left",
  "top",
  "right",
  "bottom",
]);

export interface DiscoverOptions {
  scene: HTMLElement;
  durationSeconds: number;
  fps: number;
  /** Seek the composition (timeline + adapters) to a time. */
  seek: (t: number) => void;
  onStep?: (i: number, steps: number) => void;
  onFast?: (i: number, steps: number, fast: ReadonlySet<Mover>) => void;
  onBoxes?: (step: number, boxes: ReadonlyMap<Mover, DOMRect>) => void;
}

export interface Discovery {
  movers: Mover[];
  /** Every element whose pose changes at all; their transforms are never cached. */
  dynamic: Set<Element>;
  /** Px each mover's ink reaches past its box (shadows, glows), the largest seen. */
  pads: Map<Mover, number>;
}

type InlinePose = { style: string | null; transform?: string | null };

function inlinePose(el: Mover): InlinePose {
  const style = el.getAttribute("style");
  return isSvgGraphicsElement(el) ? { style, transform: el.getAttribute("transform") } : { style };
}

function unchanged(el: Mover, { style, transform }: InlinePose): boolean {
  return (
    el.getAttribute("style") === style &&
    (transform === undefined || el.getAttribute("transform") === transform)
  );
}

function applyPose(el: Mover, { style, transform }: InlinePose): void {
  if (style === null) el.removeAttribute("style");
  else el.setAttribute("style", style);
  if (transform === null) el.removeAttribute("transform");
  else if (transform !== undefined) el.setAttribute("transform", transform);
}

function optedOut(el: Element, scene: Element): boolean {
  for (let n: Element | null = el; n && n !== scene; n = n.parentElement) {
    if (n.getAttribute("data-motion-blur") === "off") return true;
  }
  return false;
}

function in3d(el: Element, scene: Element): boolean {
  for (let n: Element | null = el; n && n !== scene; n = n.parentElement) {
    const cs = getComputedStyle(n);
    if (
      cs.transform.startsWith("matrix3d") ||
      cs.transformStyle === "preserve-3d" ||
      cs.perspective !== "none" ||
      (cs.offsetPath ?? "none") !== "none" ||
      individualIs3d(cs)
    ) {
      return true;
    }
  }
  return false;
}

/** Elements a CSS animation or WAAPI animation moves (no inline style to diff). */
function pageAnimated(scene: Element): Set<Mover> {
  const out = new Set<Mover>();
  if (typeof document.getAnimations !== "function") return out;
  for (const animation of document.getAnimations()) {
    const effect = animation.effect as KeyframeEffect | null;
    const target = effect?.target;
    if (!isMover(target) || !scene.contains(target)) continue;
    const frames = typeof effect?.getKeyframes === "function" ? effect.getKeyframes() : [];
    if (frames.some((frame) => Object.keys(frame).some((k) => ANIMATED_POSE_PROPS.has(k))))
      out.add(target);
  }
  return out;
}

// Alpha of a computed colour (`rgba(r, g, b, a)` or `rgb(r g b / a)`); 1 when it has none.
function alphaOf(color: string): number {
  const m = /^rgba\(.*,\s*([\d.]+)\)$/.exec(color) ?? /\/\s*([\d.]+)(%?)\s*\)$/.exec(color);
  if (!m) return 1;
  return m[2] ? Number(m[1]) / 100 : Number(m[1]);
}

type Bitmap = HTMLImageElement | HTMLCanvasElement;

const isBitmap = (el: Mover): el is Bitmap => el.tagName === "IMG" || el.tagName === "CANVAS";

const ALPHA_PROBE = 32;

/** Whether any pixel of a bitmap is not fully opaque; an undecoded or unreadable one counts. */
function bitmapHasAlpha(el: Bitmap): boolean {
  if ("naturalWidth" in el && !(el.complete && el.naturalWidth > 0)) return true;
  try {
    const probe = el.ownerDocument.createElement("canvas");
    probe.width = probe.height = ALPHA_PROBE;
    const ctx = probe.getContext("2d", { willReadFrequently: true });
    if (!ctx) return true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(el, 0, 0, ALPHA_PROBE, ALPHA_PROBE);
    const { data } = ctx.getImageData(0, 0, ALPHA_PROBE, ALPHA_PROBE);
    for (let i = 3; i < data.length; i += 4) if ((data[i] ?? 0) < 255) return true;
    return false;
  } catch {
    return true;
  }
}

/** Whether the element, on screen right now, lets what is beneath its box show through. */
function seesThrough(el: Mover, scene: Element, hasAlpha: Map<Bitmap, boolean>): boolean {
  let alpha = 1;
  for (let n: Element | null = el; n && n !== scene; n = n.parentElement) {
    alpha *= parseFloat(getComputedStyle(n).opacity);
  }
  if (alpha < 0.05) return false;
  if (alpha < 0.99) return true;
  if (isBitmap(el)) {
    if (!hasAlpha.has(el)) hasAlpha.set(el, bitmapHasAlpha(el));
    return hasAlpha.get(el) === true;
  }
  return !/^(VIDEO|PICTURE)$/.test(el.tagName) && paintSeesThrough(el);
}

function transparentRect(cs: CSSStyleDeclaration): boolean {
  return (
    parseFloat(cs.getPropertyValue("rx")) > 0 ||
    parseFloat(cs.getPropertyValue("ry")) > 0 ||
    cs.fill === "none" ||
    cs.fill.startsWith("url(") ||
    alphaOf(cs.fill) * parseFloat(cs.fillOpacity) < 0.99 ||
    cs.clipPath !== "none" ||
    cs.maskImage !== "none"
  );
}

function paintSeesThrough(el: Mover): boolean {
  const cs = getComputedStyle(el);
  if (isSvgGraphicsElement(el) && el.localName === "rect") return transparentRect(cs);
  if (alphaOf(cs.backgroundColor) >= 0.99) return false;
  if (cs.backgroundImage === "none") return true;
  return [...cs.backgroundImage.matchAll(/rgba\([^)]*,\s*([\d.]+)\)/g)].some(
    (m) => Number(m[1]) < 0.99,
  );
}

/** How far a box's farthest-moving edge travelled between two reads, including vertical SVG strokes. */
function edgeShift(el: Mover, a: DOMRect | undefined, b: DOMRect | undefined): number {
  if (!a || !b) return 0;
  if ((!a.width || !b.width) && !(isSvgGraphicsElement(el) && a.height && b.height)) return 0;
  return Math.max(
    Math.abs(a.left - b.left),
    Math.abs(a.top - b.top),
    Math.abs(a.right - b.right),
    Math.abs(a.bottom - b.bottom),
  );
}

/** Boxes of `els` now, but with their original pose: their own change left out. */
function rectsAtPose(els: Mover[], styles: InlinePose[]): DOMRect[] {
  const now = els.map(inlinePose);
  els.forEach((el, i) => applyPose(el, styles[i]!));
  const rects = els.map((el) => el.getBoundingClientRect());
  els.forEach((el, i) => applyPose(el, now[i]!));
  return rects;
}

const scanSteps = (durationSeconds: number, fps: number): number =>
  Math.min(Math.max(1, Math.round(durationSeconds * fps)), SCAN_STEPS);

interface RecordedBoxes {
  base: ReadonlyMap<Mover, DOMRect>;
  steps: Array<ReadonlyMap<Mover, DOMRect>>;
}

function emitBoxes(
  onBoxes: DiscoverOptions["onBoxes"],
  step: number,
  all: readonly Mover[],
  rects: ReadonlyArray<DOMRect | undefined>,
): void {
  if (!onBoxes) return;
  const boxes = new Map<Mover, DOMRect>();
  rects.forEach((box, j) => {
    const el = all[j];
    if (el && box) boxes.set(el, box);
  });
  onBoxes(step, boxes);
}

function auditFastElements(
  fast: ReadonlySet<Mover>,
  scene: Element,
  threeD: Set<Mover>,
  measure: (el: Mover) => void,
): void {
  for (const el of fast) {
    if (in3d(el, scene)) threeD.add(el);
    measure(el);
  }
}

export function discoverMovers({
  scene,
  durationSeconds,
  fps,
  seek,
  onStep,
  onFast,
  onBoxes,
}: DiscoverOptions): Discovery {
  seek(0);
  const all = [...scene.querySelectorAll("*")].filter(isMover);
  const dynamic = new Set<Element>(pageAnimated(scene));
  const first = all.map(inlinePose);
  const baseRects = all.map((el) => el.getBoundingClientRect());
  emitBoxes(onBoxes, -1, all, baseRects);
  const frames = Math.max(1, Math.round(durationSeconds * fps));
  // One pass, about every other frame on a typical composition. A whip shorter than one step
  // can be under-measured; ponytail: raise SCAN_STEPS if a fast move goes unblurred.
  const steps = scanSteps(durationSeconds, fps);
  const framesPerStep = frames / steps;
  const fast = new Set<Mover>();
  const threeD = new Set<Mover>();
  const pads = new Map<Mover, number>();
  const measure = (el: Mover): void => {
    pads.set(el, Math.max(pads.get(el) ?? 0, inkPad(el)));
  };
  const seeThrough = new Set<Mover>();
  const alphaCache = new Map<Bitmap, boolean>();
  const sceneRect = scene.getBoundingClientRect();
  const largeArea = sceneRect.width * sceneRect.height * LARGE_SHARE;
  let prev: Array<DOMRect | undefined> = [];

  for (let i = 0; i <= steps; i++) {
    if (i > 0) seek((i / steps) * durationSeconds);
    onStep?.(i, steps);
    // Rects only for elements whose style has changed; a first change is judged against its
    // own baseline style at this time, so an ancestor's pan is not its move.
    const rects: Array<DOMRect | undefined> = [];
    const fresh: number[] = [];
    all.forEach((el, j) => {
      if (!dynamic.has(el) && unchanged(el, first[j]!)) return;
      if (!dynamic.has(el)) fresh.push(j);
      dynamic.add(el);
      rects[j] = el.getBoundingClientRect();
    });
    emitBoxes(onBoxes, i, all, rects);
    const away = fresh.filter(
      (j) => edgeShift(all[j]!, baseRects[j], rects[j]) / framesPerStep >= MIN_SPEED,
    );
    const before = rectsAtPose(
      away.map((j) => all[j]!),
      away.map((j) => first[j]!),
    );
    away.forEach((j, k) => {
      prev[j] = before[k];
    });
    rects.forEach((box, j) => {
      const el = all[j];
      if (!el || edgeShift(el, prev[j], box) / framesPerStep < MIN_SPEED) return;
      if (!fast.has(el)) measure(el);
      fast.add(el);
      if (
        box &&
        largeArea > 0 &&
        box.width * box.height >= largeArea &&
        seesThrough(el, scene, alphaCache)
      )
        seeThrough.add(el);
    });
    onFast?.(i, steps, fast);
    // Style reads up the chain are the costly part; every 10th step is enough to see a 3D turn.
    if (i % 10 === 0 || i === steps) auditFastElements(fast, scene, threeD, measure);
    prev = rects;
  }

  const candidates = all.filter(
    (el) => fast.has(el) && !threeD.has(el) && !seeThrough.has(el) && !optedOut(el, scene),
  );
  const movers = candidates.filter((el) => !candidates.some((o) => o !== el && o.contains(el)));
  return { movers, dynamic, pads };
}

export interface ScanOptions extends Omit<DiscoverOptions, "seek"> {
  seek: (t: number, suppressEvents: boolean) => void;
  events: boolean;
}

const sameBox = (a: DOMRect, b: DOMRect): boolean =>
  Math.round(a.left * 64) === Math.round(b.left * 64) &&
  Math.round(a.top * 64) === Math.round(b.top * 64) &&
  Math.round(a.width * 64) === Math.round(b.width * 64) &&
  Math.round(a.height * 64) === Math.round(b.height * 64);

function stepBoxesDiffer(
  targets: readonly Mover[],
  recorded: RecordedBoxes,
  step: number,
): boolean {
  const stepMap = recorded.steps[step];
  const fallback = step === 0 ? recorded.base : undefined;
  return targets.some((el) => {
    const loud = stepMap?.get(el) ?? fallback?.get(el);
    return loud !== undefined && !sameBox(el.getBoundingClientRect(), loud);
  });
}

function quietBoxesDiffer(
  targets: readonly Mover[],
  recorded: RecordedBoxes,
  steps: number,
  durationSeconds: number,
  quiet: (t: number) => void,
): boolean {
  for (let i = 0; i <= steps; i++) {
    quiet((i / steps) * durationSeconds);
    if (stepBoxesDiffer(targets, recorded, i)) {
      if (i > 0) quiet(0);
      return true;
    }
  }
  quiet(0);
  return false;
}

export function whileCallbacksMuted<T>(
  host: { muteCallbacks?: () => () => void },
  muted: boolean,
  run: () => T,
): T {
  const unmute = muted ? host.muteCallbacks?.() : undefined;
  try {
    return run();
  } finally {
    unmute?.();
  }
}

/** Discovery, and whether pose reads need callbacks: when they move a mover or its ancestor. */
export function scanMovers({
  seek,
  events,
  onStep,
  onFast,
  ...scan
}: ScanOptions): Discovery & { readEvents: boolean } {
  const quiet = (t: number): void => seek(t, true);
  if (!events) {
    return { ...discoverMovers({ ...scan, seek: quiet, onStep, onFast }), readEvents: false };
  }
  const recorded: RecordedBoxes = { base: new Map(), steps: [] };
  const found = discoverMovers({
    ...scan,
    seek: (t) => seek(t, false),
    onStep,
    onFast,
    onBoxes: (step, boxes) => {
      if (step < 0) recorded.base = boxes;
      else recorded.steps[step] = boxes;
    },
  });
  // Rewind loudly right after the loud scan so one-off calls fire an even number of times even on early exit.
  seek(0, false);
  const targets = [...found.dynamic].filter(
    (el): el is Mover => isMover(el) && found.movers.some((m) => el === m || el.contains(m)),
  );
  if (targets.length === 0) return { ...found, readEvents: false };
  const steps = scanSteps(scan.durationSeconds, scan.fps);
  const differs = quietBoxesDiffer(targets, recorded, steps, scan.durationSeconds, quiet);
  return { ...found, readEvents: differs };
}
