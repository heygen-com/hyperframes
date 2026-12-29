import type { CaptureSession } from "./frameCapture.js";
import { countByKind, unanswered } from "./openRequests.js";

/** What a page held when its frame stalled, shown shapes and filters only. Never a name, text or address. */
export interface StallPageCounts {
  elements: number;
  shapes: number;
  dashedShapes: number;
  /** Dashes on the shape that has the most. */
  mostDashes: number;
  /** Shown elements with a CSS filter, such as a blur or a glow. */
  filters: number;
  canvases: number;
  videos: number;
  /** What the page's seek still waits for, by kind. Absent when the page's runtime cannot tell. */
  waits?: Record<string, number>;
  /** Files asked for and not answered yet, by kind. */
  openRequests: Record<string, number>;
}

type SeekWaitsWindow = Window & { __hfPendingSeekHolds?: () => Record<string, number> };
type PageCounts = Omit<StallPageCounts, "openRequests">;

/** The abort reason of a stall check's stop. It takes the counts of each stopped worker's page. */
export interface StallStop {
  stallMs: number;
  notePage?: (counts: StallPageCounts) => void;
}

export const STALL_PAGE_COUNTS_TIMEOUT_MS = 2_000;

/** Runs in the page, so it uses nothing from this module. */
function countPage(): PageCounts {
  const all = Array.from(document.querySelectorAll("*"));
  const counts = {
    elements: all.length,
    shapes: 0,
    dashedShapes: 0,
    mostDashes: 0,
    filters: 0,
    canvases: document.querySelectorAll("canvas").length,
    videos: document.querySelectorAll("video").length,
    waits: (window as SeekWaitsWindow).__hfPendingSeekHolds?.(),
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

const SEEK_WAITS = [
  "video-frame",
  "hf-seek",
  "frame-source",
  "scene-window",
  "motion-blur",
  "vfx",
  "image-decode",
];

const isCount = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;

/** The page's script can change what the count returns: only whole numbers under known names are taken. */
function numbersOnly(counts: PageCounts): PageCounts | undefined {
  const { elements, shapes, dashedShapes, mostDashes, filters, canvases, videos } = counts;
  const read = { elements, shapes, dashedShapes, mostDashes, filters, canvases, videos };
  if (!Object.values(read).every(isCount)) return undefined;
  if (!counts.waits) return read;
  const waits = Object.entries(counts.waits).filter(
    ([kind, n]) => SEEK_WAITS.includes(kind) && isCount(n),
  );
  return { ...read, waits: Object.fromEntries(waits) };
}

/**
 * After a stall check has stopped a worker, tells the stop what the stuck page holds. It never throws
 * and takes at most {@link STALL_PAGE_COUNTS_TIMEOUT_MS}: without an answer the failure reads as before.
 */
export async function noteStalledPage(
  session: Pick<CaptureSession, "page" | "requestsInFlight"> | null | undefined,
  stop: unknown,
): Promise<void> {
  const { stallMs, notePage } = (stop ?? {}) as Partial<StallStop>;
  if (!session?.page || typeof stallMs !== "number" || !notePage) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const counts = await Promise.race([
      session.page.evaluate(countPage),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), STALL_PAGE_COUNTS_TIMEOUT_MS);
      }),
    ]);
    const numbers = counts && numbersOnly(counts);
    if (!numbers) return;
    const open = [...(session.requestsInFlight ?? [])].filter(unanswered);
    notePage.call(stop, { ...numbers, openRequests: Object.fromEntries(countByKind(open)) });
  } catch {
    // The page is gone or cannot be read: the stall is reported without counts.
  } finally {
    clearTimeout(timer);
  }
}
