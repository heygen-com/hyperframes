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
  faintShare: number;
}

interface FineLine {
  shape: SVGGeometryElement;
  strokeWidthPx: number;
  work: number;
}

/** Flat dashes that cover less of a line than this are faint, and draw fast. */
const FAINT_SHARE = 0.05;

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

  /** False for no pattern, and for one a user unit or more long: only a page zoomed far out shrinks that enough. */
  const mayBeFine = (dashes: string): boolean => {
    if (!dashes || dashes === "none" || dashes.includes("%")) return false;
    const lengths = dashes.split(/[\s,]+/);
    const plain = lengths.every((n) => /^[\d.]+(px)?$/.test(n));
    return !plain || lengths.reduce((sum, n) => sum + parseFloat(n), 0) < 1;
  };

  const innerSelectors = (rule: CSSRule): string[] => {
    const { cssRules } = rule as Partial<CSSGroupingRule>;
    return cssRules?.length ? Array.from(cssRules).flatMap(fineDashSelectors) : [];
  };

  /** What a rule with fine dashes matches: every shape for keyframes and nested rules. */
  const fineDashSelectors = (rule: CSSRule): string[] => {
    const inner = innerSelectors(rule);
    if (inner.length > 0) return rule instanceof CSSGroupingRule ? inner : [SHAPES];
    if (!mayBeFine((rule as Partial<CSSStyleRule>).style?.strokeDasharray ?? "")) return [];
    return rule instanceof CSSStyleRule ? [rule.selectorText] : [SHAPES];
  };

  /** Read on every seek: a page can change a rule in place, which leaves no sign to look for. */
  const selectorsIn = (candidate: CSSStyleSheet): string[] => {
    try {
      const selectors = Array.from(candidate.cssRules).flatMap(fineDashSelectors);
      if (selectors.length > 0) document.querySelector(selectors.join());
      return selectors;
    } catch {
      return []; // a sheet from another origin cannot be read
    }
  };

  const shapesToCheck = (): Set<SVGGeometryElement> => {
    const shapes = new Set<SVGGeometryElement>();
    const add = (el: Element) => {
      if (el.matches(SHAPES)) shapes.add(el as SVGGeometryElement);
      else for (const s of el.querySelectorAll<SVGGeometryElement>(SHAPES)) shapes.add(s);
    };
    for (const el of document.querySelectorAll<SVGElement>(DASHED))
      if ([el.getAttribute("stroke-dasharray") ?? "", el.style.strokeDasharray].some(mayBeFine))
        add(el);
    const adopted = document.adoptedStyleSheets.filter((s) => s !== sheet);
    const selectors = [...document.styleSheets, ...adopted].flatMap(selectorsIn);
    if (selectors.length > 0) document.querySelectorAll(selectors.join()).forEach(add);
    return shapes;
  };

  /** How much slower every glow and blur around a shape makes it. An SVG filter is not weighed. */
  const blurCost = (shape: Element): number => {
    let cost = 1;
    for (let el: Element | null = shape; el; el = el.parentElement) {
      const { filter } = getComputedStyle(el);
      if (filter === "none") continue;
      for (const [, px = "0"] of filter.matchAll(/(?:blur\(| )([\d.]+)px\)/g)) {
        const wide = (parseFloat(px) * devicePixelRatio) / settings.blurPx;
        cost += wide + wide ** 2;
      }
    }
    return cost;
  };

  const isStraight = (shape: Element, { rx, ry }: CSSStyleDeclaration): boolean => {
    if (shape instanceof SVGRectElement) return [rx, ry].every((r) => r === "auto" || r === "0px");
    if (shape instanceof SVGPathElement) return !/[csqta]/i.test(shape.getAttribute("d") ?? "c");
    return shape.matches("line,polyline,polygon");
  };

  /** The pattern's dashes and its length, once an odd list is drawn twice over to pair dash with gap. */
  const readPattern = (dashes: string) => {
    const lengths = dashes.split(",").map(parseFloat);
    const repeats = lengths.length % 2 ? 2 : 1;
    const period = lengths.reduce((sum, n) => sum + n, 0) * repeats;
    const inked = lengths.filter((_, i) => i % 2 === 0).reduce((sum, n) => sum + n, 0);
    const share = repeats === 2 ? 0.5 : inked / period;
    return { period, dashCount: (lengths.length * repeats) / 2, share };
  };

  /** The shape's length in its own dash units, and the device pixels one unit and one stroke unit take. */
  const readScale = (shape: SVGGeometryElement, fixedStroke: boolean) => {
    const matrix = shape.getScreenCTM() ?? new DOMMatrix();
    const zooms = [Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d)];
    const zoom = Math.max(...zooms);
    const drawn = shape.getTotalLength() * (fixedStroke ? zoom : 1);
    const strokePx = (fixedStroke ? 1 : zoom) * devicePixelRatio;
    const length = shape.pathLength.baseVal || drawn;
    // A stretched line is long by the larger scale, and as a rule thick by the smaller.
    const thickPx = (fixedStroke ? 1 : Math.min(...zooms)) * devicePixelRatio;
    return { length, dashPx: (drawn / length) * strokePx, thickPx };
  };

  /** A copy of a scene that an effect keeps in a canvas for its next frame; its original counts instead. */
  const isCopy = (shape: Element): boolean => {
    const canvas = shape.closest("canvas");
    return canvas !== null && !canvas.contains(document.querySelector("[data-composition-id]"));
  };

  /** `rgb(255, 0, 0)` ends in a zero too, and a gradient can name a clear color to fall back on. */
  const isClear = (color: string): boolean => /^(rgba\(.*,|(?!url\().*\/) 0\)$/.test(color);

  const showsFineDashes = (
    shape: Element,
    { strokeDasharray, stroke, strokeOpacity }: CSSStyleDeclaration,
  ) =>
    mayBeFine(strokeDasharray) &&
    stroke !== "none" &&
    !isClear(stroke) &&
    strokeOpacity !== "0" &&
    shape instanceof SVGGeometryElement &&
    !shape.closest("defs,symbol,clipPath,marker,pattern") &&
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
    const { period, dashCount, share } = readPattern(style.strokeDasharray);
    const { length, dashPx, thickPx } = readScale(
      shape,
      style.vectorEffect === "non-scaling-stroke",
    );
    const count = (dashCount * length) / period;
    const slow = count >= settings.cheapBelow && count <= settings.solidAbove;
    const flat = style.strokeLinecap === "butt";
    if (!slow || period * dashPx >= settings.finePeriodPx || (flat && share < settings.faintShare))
      return null;
    const strokeWidthPx = parseFloat(style.strokeWidth) * thickPx;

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
    // Chrome takes in the page's own pattern now, or a transition from it would start from ours.
    for (const el of lines) void getComputedStyle(el).strokeDasharray;
  };
  const restore = (): void => {
    if (marked.length > 0) safely(unmark);
  };

  // A film with video sends its seek event again once the video's frame is in. The page's own values
  // are back while its listeners run, and the frame is judged after them, before anything is drawn.
  const dispatch = window.dispatchEvent;
  window.dispatchEvent = function (this: EventTarget | undefined, event) {
    const target = this ?? window;
    if (seeking || target !== window || event.type !== "hf-seek")
      return dispatch.call(target, event);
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
    faintShare: FAINT_SHARE,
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
