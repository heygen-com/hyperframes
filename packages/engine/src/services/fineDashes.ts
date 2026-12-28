import type { Page } from "puppeteer-core";

/**
 * Dashes a frame can draw on one round-ended line {@link LIMIT_LINE_WIDTH_PX} wide before it stalls:
 * in software Chrome they take about 20 s. The time grows with the square of the count and with the
 * line's width, so {@link wrapSeek} weighs every other line against this one.
 */
const FRAME_DASH_LIMIT = 500_000;

const LIMIT_LINE_WIDTH_PX = 40;

/** What a dash with flat ends takes to draw on a curve, against one with round or square ends. */
const FLAT_END_COST = 0.4;

/** The same on straight segments: a million of these draw in about 2 s. */
const FLAT_STRAIGHT_COST = 0.03;

/** A blur this wide makes a line about three times as slow to draw. A wider one costs its square. */
const BLUR_PX = 25;

/** Chrome draws a line as solid, at once, above this many dashes. */
const SOLID_ABOVE_DASHES = 1_000_000;

/** A line below this many dashes draws in milliseconds. */
const CHEAP_BELOW_DASHES = 10_000;

/** Only a pattern whose dash and gap together are shorter than this, in device pixels, is drawn solid. */
const FINE_PERIOD_PX = 0.1;

interface FineDashSettings {
  frameLimit: number;
  limitWidthPx: number;
  flatEndCost: number;
  flatStraightCost: number;
  blurPx: number;
  solidAbove: number;
  cheapBelow: number;
  finePeriodPx: number;
}

interface FineLine {
  shape: SVGGeometryElement;
  strokeWidthPx: number;
  work: number;
}

/** Runs in the page, so it uses nothing from this module. */
function wrapSeek(settings: FineDashSettings): void {
  const hf = window.__hf as
    | { seek?: (time: number, options?: unknown) => unknown; __fineDashes?: boolean }
    | undefined;
  const seek = hf?.seek;
  if (!hf || typeof seek !== "function" || hf.__fineDashes) return;
  hf.__fineDashes = true;

  const MARK = "data-hf-fine-dash";
  const SHAPES = "path,line,polyline,polygon,circle,ellipse,rect";
  // The browser itself passes over patterns of a unit or more; a script reading thousands is slow.
  const DASHED = ["^='0'", "^='.'", "^=' '", "*='e-'", "*='('"]
    .map((start) => `[stroke-dasharray${start}]`)
    .concat("[style*='stroke-dasharray']")
    .join(",");
  // Off until every line of a frame is marked, so an error on the way changes no line.
  const sheet = new CSSStyleSheet({ disabled: true });
  let marked: Element[] = [];
  let frame = 0;
  let ready = false;
  let warned = false;
  let seeking = false;
  const sheetsRead = new WeakMap<CSSStyleSheet, { rules: number; dashed: boolean }>();

  /** False for no pattern, and for one a user unit or more long: only a page zoomed far out shrinks that enough. */
  const mayBeFine = (dashes: string): boolean => {
    if (!dashes || dashes === "none") return false;
    const lengths = dashes.split(/[\s,]+/);
    const plain = lengths.every((n) => /^[\d.]+(px)?$/.test(n));
    return !plain || lengths.reduce((sum, n) => sum + parseFloat(n), 0) < 1;
  };

  const sheetSetsFineDashes = (candidate: CSSStyleSheet): boolean => {
    try {
      const rules = candidate.cssRules;
      const known = sheetsRead.get(candidate);
      if (known?.rules === rules.length) return known.dashed;
      const dashed = Array.from(rules).some((r) =>
        Array.from(r.cssText.matchAll(/stroke-dasharray:([^;}]*)/g)).some(([, dashes = ""]) =>
          mayBeFine(dashes.replace("!important", "").trim()),
        ),
      );
      sheetsRead.set(candidate, { rules: rules.length, dashed });
      return dashed;
    } catch {
      return false; // a sheet from another origin cannot be read
    }
  };

  const shapesToCheck = (): Iterable<SVGGeometryElement> => {
    const adopted = document.adoptedStyleSheets.filter((s) => s !== sheet);
    if ([...document.styleSheets, ...adopted].some(sheetSetsFineDashes))
      return document.querySelectorAll<SVGGeometryElement>(SHAPES);
    const shapes = new Set<SVGGeometryElement>();
    for (const el of document.querySelectorAll<SVGElement>(DASHED)) {
      const own = [el.getAttribute("stroke-dasharray") ?? "", el.style.strokeDasharray];
      if (!own.some(mayBeFine)) continue;
      if (el.matches(SHAPES)) shapes.add(el as SVGGeometryElement);
      else for (const s of el.querySelectorAll<SVGGeometryElement>(SHAPES)) shapes.add(s);
    }
    return shapes;
  };

  /** How much slower every glow and blur around a shape makes it. An SVG filter counts as {@link BLUR_PX}. */
  const blurCost = (shape: Element): number => {
    let cost = 1;
    for (let el: Element | null = shape; el; el = el.parentElement) {
      const { filter } = getComputedStyle(el);
      if (filter === "none") continue;
      cost += 2 * (filter.match(/url\(/g)?.length ?? 0);
      for (const [, px = "0"] of filter.matchAll(/(?:blur\(| )([\d.]+)px\)/g)) {
        const wide = (parseFloat(px) * devicePixelRatio) / settings.blurPx;
        cost += wide + wide ** 2;
      }
    }
    return cost;
  };

  const isStraight = (shape: Element, { rx, ry }: CSSStyleDeclaration): boolean => {
    if (shape instanceof SVGRectElement) return rx === "auto" && ry === "auto";
    if (shape instanceof SVGPathElement) return !/[csqta]/i.test(shape.getAttribute("d") ?? "c");
    return shape.matches("line,polyline,polygon");
  };

  /** The pattern's dashes and its length, once an odd list is drawn twice over to pair dash with gap. */
  const readPattern = (dashes: string) => {
    const lengths = dashes.split(",").map(parseFloat);
    const repeats = lengths.length % 2 ? 2 : 1;
    const period = lengths.reduce((sum, n) => sum + n, 0) * repeats;
    const drawn = lengths.some((n, i) => n > 0 && (repeats === 2 || i % 2 === 0));
    return { period, dashCount: (lengths.length * repeats) / 2, drawn };
  };

  /** The shape's length in its own dash units, and the device pixels one unit and one stroke unit take. */
  const readScale = (shape: SVGGeometryElement, fixedStroke: boolean) => {
    const matrix = shape.getScreenCTM() ?? new DOMMatrix();
    const zoom = Math.max(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d));
    const drawn = shape.getTotalLength() * (fixedStroke ? zoom : 1);
    const strokePx = (fixedStroke ? 1 : zoom) * devicePixelRatio;
    const length = shape.pathLength.baseVal || drawn;
    return { length, dashPx: (drawn / length) * strokePx, strokePx };
  };

  /** A copy of a scene that an effect keeps in a canvas for its next frame; its original counts instead. */
  const isCopy = (shape: Element): boolean => {
    const canvas = shape.closest("canvas");
    return canvas !== null && !canvas.contains(document.querySelector("[data-composition-id]"));
  };

  const showsFineDashes = (shape: Element, { strokeDasharray, stroke }: CSSStyleDeclaration) =>
    mayBeFine(strokeDasharray) &&
    !strokeDasharray.includes("%") &&
    stroke !== "none" &&
    shape instanceof SVGGeometryElement &&
    !isCopy(shape) &&
    shape.checkVisibility({ opacityProperty: true, visibilityProperty: true });

  /** Chrome does not draw a line outside the frame, so it costs nothing. */
  const isOnScreen = ({ shape, strokeWidthPx: margin }: FineLine): boolean => {
    const { left, right, top, bottom } = shape.getBoundingClientRect();
    return (
      right + margin > 0 &&
      left - margin < innerWidth &&
      bottom + margin > 0 &&
      top - margin < innerHeight
    );
  };

  /** Solid would end a transition of the dashes at once, so such a frame stays as it is. */
  const dashesInTransition = ({ shape }: FineLine): boolean =>
    shape
      .getAnimations()
      .some((a) => a instanceof CSSTransition && a.transitionProperty === "stroke-dasharray");

  const readFineLine = (shape: SVGGeometryElement): FineLine | null => {
    const style = getComputedStyle(shape);
    if (!showsFineDashes(shape, style)) return null;
    const { period, dashCount, drawn } = readPattern(style.strokeDasharray);
    const { length, dashPx, strokePx } = readScale(
      shape,
      style.vectorEffect === "non-scaling-stroke",
    );
    const count = (dashCount * length) / period;
    const slow = count >= settings.cheapBelow && count <= settings.solidAbove;
    const flat = style.strokeLinecap === "butt";
    // A flat dash with no length draws nothing, so its line must not turn solid.
    if (!slow || period * dashPx >= settings.finePeriodPx || (flat && !drawn)) return null;
    const strokeWidthPx = parseFloat(style.strokeWidth) * strokePx;

    const width = strokeWidthPx / settings.limitWidthPx;
    const flatCost = isStraight(shape, style) ? settings.flatStraightCost : settings.flatEndCost;
    return {
      shape,
      strokeWidthPx,
      work: count ** 2 * width * (flat ? flatCost : 1) * blurCost(shape),
    };
  };

  /** An error here must never fail a render that works without the check: the page's own lines stay. */
  const safely = (step: () => void): void => {
    try {
      step();
    } catch {
      try {
        sheet.disabled = true;
        if (!warned)
          console.warn("[hyperframes] fine SVG dash check failed; dashes stay as they are");
        warned = true;
      } catch {
        // the page replaced its own console
      }
    }
  };

  /**
   * Overrides by a rule in a sheet of our own: the shape's own attribute and style stay the page's.
   * Every fine line of the frame changes or none does, so the choice has no order to depend on.
   */
  const drawSolid = (): void => {
    if (!ready) return;
    const lines = Array.from(shapesToCheck(), readFineLine)
      .filter((line) => line !== null)
      .filter(isOnScreen);
    if (lines.reduce((sum, line) => sum + line.work, 0) < settings.frameLimit ** 2) return;
    if (lines.some(dashesInTransition)) return;
    if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets.push(sheet);
    marked = lines.map((line) => line.shape);
    // A new number each time, so a mark an error left behind matches no later frame.
    const mark = `${++frame}`;
    sheet.replaceSync(`[${MARK}="${mark}"]{stroke-dasharray:none!important}`);
    for (const el of marked) el.setAttribute(MARK, mark);
    sheet.disabled = false;
  };

  const unmark = (): void => {
    sheet.disabled = true;
    const lines = marked;
    marked = [];
    for (const el of lines) el.removeAttribute(MARK);
  };
  const restore = (): void => {
    if (marked.length > 0) safely(unmark);
  };

  // A film with video sends its seek event again once the video's frame is in. The page's own values
  // are back while its listeners run, and the frame is judged after them, before anything is drawn.
  const dispatch = window.dispatchEvent;
  window.dispatchEvent = function (event) {
    if (seeking || event.type !== "hf-seek") return dispatch.call(window, event);
    restore();
    try {
      return dispatch.call(window, event);
    } finally {
      safely(drawSolid);
    }
  };
  hf.seek = function (time, options) {
    restore();
    seeking = true;
    try {
      return seek.call(hf, time, options);
    } finally {
      seeking = false;
      safely(drawSolid);
    }
  };
  ready = hf.seek !== seek;
}

/**
 * Keeps very fine SVG dash patterns from stalling a frame. After each seek it adds up what the
 * frame's dashes cost to draw. Past {@link FRAME_DASH_LIMIT} it draws the lines whose dash and gap
 * are far under a pixel as solid lines, as Chrome itself does past a million dashes, and puts the
 * page's own pattern back before the next seek. Only the page's own values decide, never a time, so
 * every machine and every retry draws the same picture. If it cannot start, the page renders as it is.
 */
export async function installFineDashGuard(page: Page): Promise<void> {
  const settings: FineDashSettings = {
    frameLimit: FRAME_DASH_LIMIT,
    limitWidthPx: LIMIT_LINE_WIDTH_PX,
    flatEndCost: FLAT_END_COST,
    flatStraightCost: FLAT_STRAIGHT_COST,
    blurPx: BLUR_PX,
    solidAbove: SOLID_ABOVE_DASHES,
    cheapBelow: CHEAP_BELOW_DASHES,
    finePeriodPx: FINE_PERIOD_PX,
  };
  try {
    await page.evaluate(wrapSeek, settings);
  } catch {
    // Without the error's text, which can hold the page's own.
    console.warn(
      "[FrameCapture] The fine SVG dash check could not start; dashes stay as they are.",
    );
  }
}
