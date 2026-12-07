// fallow-ignore-file code-duplication complexity
// The last step for every effect: code shrinks words into their box, moves blocks back into the frame, takes back a move
// onto other words, and reports what is still out or shows too briefly to read.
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
/** Words covering this share of other words of the same effect are over them. */
const OVER_SHARE = 0.2;
/** The least time any words must be on screen for a viewer to read them, in seconds. */
export const READ_LEAST = 0.6;
/** How often the words' time on screen is sampled, in seconds. */
const READ_STEP = 0.2;
/** Words are at rest when they are in the same place this much later, in seconds. */
const REST_STEP = 0.1;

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
function boundsInPage(rootSelector: string): Bound[] {
  const root = document.querySelector(rootSelector);
  if (!root) return [];
  const area = innerWidth * innerHeight;
  // Shown: visible, and at least half seen through every parent's opacity (a letter fading or diving in is not yet shown).
  const shown = (el: Element) => {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    let alpha = 1;
    for (let at: Element | null = el; at && at !== root.parentElement; at = at.parentElement)
      alpha *= Number(getComputedStyle(at).opacity || 1);
    return alpha >= 0.5;
  };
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
    // A letter flown past the camera's eye in 3D measures thousands of frames away: it is not drawn, so not shown.
    const far =
      words.left < -3 * innerWidth ||
      words.right > 4 * innerWidth ||
      words.top < -3 * innerHeight ||
      words.bottom > 4 * innerHeight;
    if (far) continue;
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
function fontFix(one: Bound): number | null {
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
function frameFix(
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

const within = (a: Rect, b: Rect) =>
  a.left >= b.left - TOLERANCE &&
  a.top >= b.top - TOLERANCE &&
  a.right <= b.right + TOLERANCE &&
  a.bottom <= b.bottom + TOLERANCE;

const drawnOf = (list: Bound[], block: string): Rect => {
  const rects = list
    .filter((b) => b.block === block)
    .flatMap((b) => (b.box && within(b.box, b.blockRect) ? [b.words, b.box] : [b.words]));
  return {
    left: Math.min(...rects.map((r) => r.left)),
    top: Math.min(...rects.map((r) => r.top)),
    right: Math.max(...rects.map((r) => r.right)),
    bottom: Math.max(...rects.map((r) => r.bottom)),
  };
};

const pastFrame = (r: Rect, frame: { width: number; height: number }): number =>
  Math.round(Math.max(0, -r.left, -r.top, r.right - frame.width, r.bottom - frame.height));

const shareOver = (a: Rect, b: Rect): number => {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  const least = Math.min(width(a) * height(a), width(b) * height(b));
  return w > 0 && h > 0 && least > 0 ? (w * h) / least : 0;
};

/** Pairs of words over each other at each moment, by their elements: "moment selector|selector" -> their texts. */
export function overPairs(moments: Bound[][]): Map<string, string> {
  const pairs = new Map<string, string>();
  moments.forEach((list, k) => {
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]!;
        const b = list[j]!;
        if (a.selector === b.selector || shareOver(a.words, b.words) < OVER_SHARE) continue;
        const [x, y] = [a, b].sort((m, n) => m.selector.localeCompare(n.selector)) as [
          Bound,
          Bound,
        ];
        pairs.set(`${k} ${x.selector}|${y.selector}`, `"${x.text}" over "${y.text}"`);
      }
  });
  return pairs;
}

const tagged = (id: string) => (b: Bound) => ({ ...b, selector: `auto-${id} ${b.selector}` });

/** Words a move put over other words, its effect's own or `others` on screen at each moment; null when none. */
export function madeOver(
  id: string,
  before: Bound[][],
  after: Bound[][],
  others: Bound[][],
): string | null {
  const withOthers = (moments: Bound[][]) =>
    moments.map((list, k) => [...list.map(tagged(id)), ...(others[k] ?? [])]);
  const was = overPairs(withOthers(before));
  return [...overPairs(withOthers(after))].find(([key]) => !was.has(key))?.[1] ?? null;
}

/** The same words in the same place in `later`, within the tolerance: not moving. */
export function still(b: Bound, later: Bound[]): boolean {
  const same = later.find((one) => one.selector === b.selector);
  if (!same) return false;
  const keys = ["left", "top", "right", "bottom"] as const;
  return keys.every((k) => Math.abs(same.words[k] - b.words[k]) <= TOLERANCE);
}

/** Seconds any of the effect's words are shown, from what each sample saw; null when it shows no words at all. */
export function wordsShownFor(samples: boolean[], step: number): number | null {
  const n = samples.filter(Boolean).length;
  return n ? n * step : null;
}

export interface Bounded {
  /** CSS for each effect's own page that puts its words in their boxes and its blocks in the frame. */
  rules: Map<string, string[]>;
  /** Effects whose words are still past the frame with those rules, and by how much. */
  out: Map<string, { text: string; px: number }>;
  /** Effects whose words code could only move into the frame by putting them over other words of the effect. */
  crowded: Map<string, string>;
  /** Effects whose words are on screen too short a time to read, and for how long they are. */
  brief: Map<string, number>;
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
  const crowded = new Map<string, string>();
  const brief = new Map<string, number>();
  try {
    const session = await openSettledCompositionPage(html, server.url, {
      renderReadyTimeoutMs: READY_MS,
      renderReadyWarningSuffix: "",
    });
    browser = session.browser;
    if (session.renderReadyTimedOut) throw new Error("the page never became ready to measure");
    const page = session.page;
    const frame = await page.evaluate(() => {
      const box = document.getElementById("auto-canvas");
      const boxScale = box ? box.getBoundingClientRect().width / box.offsetWidth || 1 : 1;
      return { width: innerWidth, height: innerHeight, boxScale };
    });
    const inBox = (px: number) => px / (frame.boxScale || 1);
    const at = async (id: string, t: number) => {
      await seekCompositionTimeline(page, t, QUICK_SEEK);
      return page.evaluate(boundsInPage, `[data-composition-id="auto-${id}"]`);
    };
    // Words past the frame are judged at rest: one still moving a moment later is on its way in or out, as made.
    const byMoment = async (one: { id: string; start: number; end: number }) => {
      const all: Bound[][] = [];
      for (const t of momentsOf(one)) {
        const now = await at(one.id, t);
        const past = (b: Bound) =>
          pastFrame(b.words, frame) > TOLERANCE || frameFix(drawnOf(now, b.block), frame);
        if (!now.some(past)) {
          all.push(now);
          continue;
        }
        const later = await at(one.id, Math.min(t + REST_STEP, one.end - 0.01));
        all.push(now.filter((b) => !past(b) || still(b, later)));
      }
      return all;
    };
    const measure = async (one: { id: string; start: number; end: number }) =>
      (await byMoment(one)).flat();
    // The words of every other effect on screen at the same moments, so a move is judged against them too.
    const beside = async (one: { id: string; start: number; end: number }) => {
      const all: Bound[][] = [];
      for (const t of momentsOf(one)) {
        const list: Bound[] = [];
        for (const other of effects)
          if (other.id !== one.id && other.start <= t && t < other.end)
            list.push(...(await at(other.id, t)).map(tagged(other.id)));
        all.push(list);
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
      const before = await byMoment(one);
      const moves = new Map<string, [number, number, number]>();
      for (const [list, block] of before.flatMap((list) =>
        [...new Set(list.map((b) => b.block))].map((block) => [list, block] as const),
      )) {
        const fix = frameFix(drawnOf(list, block), frame);
        if (!fix) continue;
        const was = moves.get(block);
        moves.set(
          block,
          was
            ? [
                Math.min(was[0], fix[0]),
                Math.abs(fix[1]) > Math.abs(was[1]) ? fix[1] : was[1],
                Math.abs(fix[2]) > Math.abs(was[2]) ? fix[2] : was[2],
              ]
            : fix,
        );
      }
      const fonted = css.length;
      for (const [block, [scale, dx, dy]] of moves)
        css.push(
          `${block} { translate: ${g(inBox(dx))}px ${g(inBox(dy))}px !important;${scale < 1 ? ` scale: ${g(scale)} !important; transform-box: fill-box; transform-origin: center;` : ""} }`,
        );
      if (css.length) await inPage(one.id, css);
      // c) measured again with the rules in. A move that put words over other words, its own or another effect's on
      // screen then, is taken back: the effect stays as it was, and what is past the frame is reported.
      let after = await byMoment(one);
      if (moves.size) {
        const made = madeOver(one.id, before, after, await beside(one));
        if (made) {
          crowded.set(one.id, made);
          css.splice(fonted);
          await inPage(one.id, css);
          after = await byMoment(one);
        }
      }
      if (css.length) rules.set(one.id, css);
      for (const b of after.flat()) {
        const px = pastFrame(b.words, frame);
        if (px > TOLERANCE && px > (out.get(one.id)?.px ?? 0))
          out.set(one.id, { text: b.text, px });
      }
      // d) how long any of its words are on screen, enough to read once they have been.
      const samples: boolean[] = [];
      for (let t = one.start + READ_STEP / 2; t < one.end; t += READ_STEP) {
        await seekCompositionTimeline(page, t, QUICK_SEEK);
        const words = await page.evaluate(boundsInPage, `[data-composition-id="auto-${one.id}"]`);
        samples.push(words.some((b) => pastFrame(b.words, frame) <= TOLERANCE));
        if ((wordsShownFor(samples, READ_STEP) ?? 0) >= READ_LEAST) break;
      }
      const shown = wordsShownFor(samples, READ_STEP);
      if (shown !== null && shown < READ_LEAST - 1e-6)
        brief.set(one.id, Math.round(shown * 100) / 100);
    }
    return { rules, out, crowded, brief };
  } finally {
    await browser?.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}
