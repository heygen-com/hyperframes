// The last step for every effect, whatever the model made of it: geometry, put right by code. Words past their own box
// are made smaller until they fit (to half at most); a block past the frame is moved back in with a 5% margin, or made
// smaller when it cannot fit; then it is measured again, and what is still past the frame is reported.
import {
  AUDIT_SEEK_OPTIONS,
  openSettledCompositionPage,
  seekCompositionTimeline,
} from "../capture/captureCompositionFrame.js";
import { bundleWithLocalizedFonts } from "../utils/bundleWithLocalizedFonts.js";
import { serveStaticProjectHtml } from "../utils/staticProjectServer.js";
import { momentsOf } from "./layoutCheck.js";

const READY_MS = 45_000;
const QUICK_SEEK = { ...AUDIT_SEEK_OPTIONS, waitForVideoFrames: false, waitForFontsMs: 0 };
const SMALLEST = 0.5;
const MARGIN = 0.05;
const TOLERANCE = 2;

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Bound {
  /** The words' element, from the effect's own root. */
  selector: string;
  text: string;
  font: number;
  words: Rect;
  /** The smallest painted box the words start in, if any. */
  box: Rect | null;
  /** The outermost block under the effect's root that holds the words and is not the whole frame. */
  block: string;
  blockRect: Rect;
}

/** Runs in the page: every shown piece of words in the effect, where it is, its box and its block. */
// fallow-ignore-next-line complexity
export function boundsInPage(rootSelector: string): Bound[] {
  const root = document.querySelector(rootSelector);
  if (!root) return [];
  const area = innerWidth * innerHeight;
  const shown = (el: Element) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const alphaOf = (color: string) => {
    const parts = color.match(/[\d.]+/g)?.map(Number) ?? [];
    return parts.length === 4 ? (parts[3] ?? 0) : parts.length === 3 ? 1 : 0;
  };
  const painted = (el: Element) => {
    const style = getComputedStyle(el);
    return alphaOf(style.backgroundColor) > 0.1 || style.backgroundImage !== "none";
  };
  const pathOf = (el: Element): string => {
    const steps: string[] = [];
    for (let at: Element | null = el; at; at = at.parentElement) {
      if (at.id && at !== root) return [`#${CSS.escape(at.id)}`, ...steps].join(" > ");
      const authored = at.getAttribute("data-hf-authored-id");
      if (authored) return [`#${CSS.escape(authored)}`, ...steps].join(" > ");
      if (at === root) return "";
      const same = [...(at.parentElement?.children ?? [])].filter(
        (one) => one.tagName === at?.tagName,
      );
      steps.unshift(`${at.tagName.toLowerCase()}:nth-of-type(${same.indexOf(at) + 1})`);
    }
    return "";
  };
  const rectOf = (r: DOMRect | Rect): Rect => ({
    left: r.left,
    top: r.top,
    right: r.right,
    bottom: r.bottom,
  });
  const out: Bound[] = [];
  const seen = new Set<Element>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || seen.has(el) || !node.textContent?.trim()) continue;
    seen.add(el);
    if (/^(SCRIPT|STYLE|TEMPLATE|TITLE)$/.test(el.tagName) || !shown(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (!rects.length) continue;
    const words = {
      left: Math.min(...rects.map((r) => r.left)),
      top: Math.min(...rects.map((r) => r.top)),
      right: Math.max(...rects.map((r) => r.right)),
      bottom: Math.max(...rects.map((r) => r.bottom)),
    };
    const first = rects[0] ?? words;
    const x = words.left + 2;
    const y = (first.top + first.bottom) / 2;
    let box: DOMRect | null = null;
    for (const one of Array.from(root.querySelectorAll<Element>("*"))) {
      if (one !== el && el.contains(one)) continue;
      const r: DOMRect = one.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || r.width * r.height >= 0.9 * area) continue;
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      if (box && box.width * box.height <= r.width * r.height) continue;
      if (painted(one) && shown(one)) box = r;
    }
    // The block: the highest ancestor under the root that is not about the whole frame.
    let block: Element = el;
    for (let at: Element | null = el.parentElement; at && at !== root; at = at.parentElement) {
      const r: DOMRect = at.getBoundingClientRect();
      if (r.width * r.height >= 0.8 * area || r.width >= innerWidth * 0.98) break;
      block = at;
    }
    out.push({
      selector: pathOf(el),
      text: (el.textContent ?? "").trim().slice(0, 80),
      font: parseFloat(getComputedStyle(el).fontSize) || 0,
      words: rectOf(words),
      box: box ? rectOf(box) : null,
      block: pathOf(block),
      blockRect: rectOf(block.getBoundingClientRect()),
    });
  }
  return out.filter((one) => one.selector && one.block);
}

const width = (r: Rect) => r.right - r.left;
const height = (r: Rect) => r.bottom - r.top;
const g = (value: number) => String(Math.round(value * 1000) / 1000);

/** The font made smaller so the words fit their box, to half at most; null when they fit. */
export function fontFix(one: Bound): number | null {
  if (!one.box || !one.font) return null;
  const over = {
    x: Math.max(0, one.box.left - one.words.left) + Math.max(0, one.words.right - one.box.right),
    y: Math.max(0, one.box.top - one.words.top) + Math.max(0, one.words.bottom - one.box.bottom),
  };
  if (over.x <= TOLERANCE && over.y <= TOLERANCE) return null;
  const w = width(one.words);
  const h = height(one.words);
  const f = Math.min(w > 0 ? (w - over.x) / w : 1, h > 0 ? (h - over.y) / h : 1);
  return Math.max(SMALLEST, Math.min(1, f * 0.97));
}

/** A block moved back into the frame with a margin, made smaller first if it cannot fit: [scale, dx, dy]. */
export function frameFix(
  r: Rect,
  frame: { width: number; height: number },
): [number, number, number] | null {
  const mx = frame.width * MARGIN;
  const my = frame.height * MARGIN;
  const out =
    r.left < -TOLERANCE ||
    r.top < -TOLERANCE ||
    r.right > frame.width + TOLERANCE ||
    r.bottom > frame.height + TOLERANCE;
  if (!out) return null;
  const room = { w: frame.width - 2 * mx, h: frame.height - 2 * my };
  const scale = Math.min(1, room.w / Math.max(1, width(r)), room.h / Math.max(1, height(r)));
  // Scaled about its centre.
  const cx = (r.left + r.right) / 2;
  const cy = (r.top + r.bottom) / 2;
  const half = { w: (width(r) * scale) / 2, h: (height(r) * scale) / 2 };
  const shift = (c: number, h: number, low: number, high: number) =>
    c - h < low ? low - (c - h) : c + h > high ? high - (c + h) : 0;
  return [scale, shift(cx, half.w, mx, frame.width - mx), shift(cy, half.h, my, frame.height - my)];
}

export const pastFrame = (r: Rect, frame: { width: number; height: number }): number =>
  Math.round(Math.max(0, -r.left, -r.top, r.right - frame.width, r.bottom - frame.height));

export interface Bounded {
  /** CSS for each effect's own page that puts its words in their boxes and its blocks in the frame. */
  rules: Map<string, string[]>;
  /** Effects whose words are still past the frame with those rules, and by how much. */
  out: Map<string, { text: string; px: number }>;
}

/** Every effect measured at its moments, put right in code, and measured again with the rules in. */
export async function fixedBounds(
  project: string,
  effects: { id: string; start: number; end: number }[],
): Promise<Bounded> {
  const html = await bundleWithLocalizedFonts(project);
  const server = await serveStaticProjectHtml(project, html, "Failed to bind the bounds check");
  let browser: Awaited<ReturnType<typeof openSettledCompositionPage>>["browser"] | undefined;
  const rules = new Map<string, string[]>();
  const out = new Map<string, { text: string; px: number }>();
  try {
    const session = await openSettledCompositionPage(html, server.url, {
      renderReadyTimeoutMs: READY_MS,
      renderReadyWarningSuffix: "",
    });
    browser = session.browser;
    if (session.renderReadyTimedOut) throw new Error("the page never became ready to measure");
    const page = session.page;
    const frame = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    const measure = async (one: { id: string; start: number; end: number }) => {
      const all: Bound[] = [];
      for (const t of momentsOf(one)) {
        await seekCompositionTimeline(page, t, QUICK_SEEK);
        all.push(...(await page.evaluate(boundsInPage, `[data-composition-id="auto-${one.id}"]`)));
      }
      return all;
    };
    const inPage = async (id: string, css: string[]) =>
      page.evaluate(
        (mark: string, root: string, list: string[]) => {
          document.getElementById(mark)?.remove();
          const style = document.createElement("style");
          style.id = mark;
          style.textContent = list
            .map((rule) => (rule.startsWith("#") ? `${root} ${rule}` : `${root} > ${rule}`))
            .join("\n");
          document.head.append(style);
        },
        `hf-bounds-${id}`,
        `[data-composition-id="auto-${id}"]`,
        css,
      );
    for (const one of effects) {
      // a) words past their own box: a smaller font, the smallest any moment needs.
      const fonts = new Map<string, number>();
      for (const b of await measure(one)) {
        const f = fontFix(b);
        if (f === null) continue;
        const px = b.font * f;
        fonts.set(b.selector, Math.min(fonts.get(b.selector) ?? Infinity, px));
      }
      const css = [...fonts].map(
        ([selector, px]) => `${selector} { font-size: ${g(px)}px !important; }`,
      );
      if (css.length) await inPage(one.id, css);
      // b) blocks past the frame: moved in, or made smaller and moved in, the most any moment needs.
      const moves = new Map<string, [number, number, number]>();
      for (const b of await measure(one)) {
        const fix = frameFix(b.blockRect, frame);
        if (!fix) continue;
        const was = moves.get(b.block);
        moves.set(
          b.block,
          was
            ? [
                Math.min(was[0], fix[0]),
                Math.abs(fix[1]) > Math.abs(was[1]) ? fix[1] : was[1],
                Math.abs(fix[2]) > Math.abs(was[2]) ? fix[2] : was[2],
              ]
            : fix,
        );
      }
      for (const [block, [scale, dx, dy]] of moves)
        css.push(
          `${block} { translate: ${g(dx)}px ${g(dy)}px !important;${scale < 1 ? ` scale: ${g(scale)} !important; transform-box: fill-box; transform-origin: center;` : ""} }`,
        );
      if (css.length) {
        await inPage(one.id, css);
        rules.set(one.id, css);
      }
      // c) measured again with the rules in.
      for (const b of await measure(one)) {
        const px = pastFrame(b.words, frame);
        if (px > TOLERANCE && px > (out.get(one.id)?.px ?? 0))
          out.set(one.id, { text: b.text, px });
      }
    }
    return { rules, out };
  } finally {
    await browser?.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}
