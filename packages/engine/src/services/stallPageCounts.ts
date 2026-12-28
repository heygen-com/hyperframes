import type { Page } from "puppeteer-core";

/** What a page held when its frame stalled. Only numbers: no name, text, selector or address of the page's. */
export interface StallPageCounts {
  /** Every element, shown or not. */
  elements: number;
  /** SVG shapes shown on the page. */
  shapes: number;
  /** Those with a dash pattern. */
  dashedShapes: number;
  /** Dashes on the shape that has the most. */
  mostDashes: number;
  /** Shown elements with a CSS filter, such as a blur or a glow. */
  filters: number;
  canvases: number;
  videos: number;
}

/** The abort reason of a stall check's stop. It takes the counts of each stopped worker's page. */
export interface StallStop {
  stallMs: number;
  notePage?: (counts: StallPageCounts) => void;
}

export const STALL_PAGE_COUNTS_TIMEOUT_MS = 2_000;

/** Runs in the page, so it uses nothing from this module. */
function countPage(): StallPageCounts {
  const all = Array.from(document.querySelectorAll("*"));
  const counts = {
    elements: all.length,
    shapes: 0,
    dashedShapes: 0,
    mostDashes: 0,
    filters: 0,
    canvases: document.querySelectorAll("canvas").length,
    videos: document.querySelectorAll("video").length,
  };
  const dashesOn = (shape: SVGGeometryElement, style: CSSStyleDeclaration): number => {
    const lengths = style.strokeDasharray.split(",").map(parseFloat);
    const period = lengths.reduce((sum, n) => sum + n, 0);
    // A percentage is of the page's size, not a length, so its dashes are not counted.
    if (!(period > 0) || style.strokeDasharray.includes("%")) return 0;
    const matrix = shape.getScreenCTM();
    const zoom =
      matrix && style.vectorEffect === "non-scaling-stroke"
        ? Math.max(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d))
        : 1;
    const length = shape.pathLength.baseVal || shape.getTotalLength() * zoom;
    return Math.round((lengths.length / 2) * (length / period));
  };
  for (const el of all) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const style = getComputedStyle(el);
    if (style.filter !== "none") counts.filters++;
    if (!(el instanceof SVGGeometryElement)) continue;
    counts.shapes++;
    if (style.strokeDasharray === "none" || style.stroke === "none") continue;
    counts.dashedShapes++;
    counts.mostDashes = Math.max(counts.mostDashes, dashesOn(el, style));
  }
  return counts;
}

/** The page's script can change what the count returns, so anything but whole numbers is dropped. */
function numbersOnly(counts: StallPageCounts): StallPageCounts | undefined {
  const { elements, shapes, dashedShapes, mostDashes, filters, canvases, videos } = counts;
  const read = { elements, shapes, dashedShapes, mostDashes, filters, canvases, videos };
  return Object.values(read).every((n) => Number.isSafeInteger(n) && n >= 0) ? read : undefined;
}

/**
 * After a stall check has stopped a worker, tells the stop what the stuck page holds. It never throws
 * and takes at most {@link STALL_PAGE_COUNTS_TIMEOUT_MS}: without an answer the failure reads as before.
 */
export async function noteStalledPage(
  page: Pick<Page, "evaluate"> | undefined,
  stop: unknown,
): Promise<void> {
  const { stallMs, notePage } = (stop ?? {}) as Partial<StallStop>;
  if (!page || typeof stallMs !== "number" || !notePage) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const counts = await Promise.race([
      page.evaluate(countPage),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), STALL_PAGE_COUNTS_TIMEOUT_MS);
      }),
    ]);
    const numbers = counts && numbersOnly(counts);
    if (numbers) notePage.call(stop, numbers);
  } catch {
    // The page is gone or cannot be read: the stall is reported without counts.
  } finally {
    clearTimeout(timer);
  }
}
