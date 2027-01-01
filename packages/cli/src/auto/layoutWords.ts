// Words an effect paints on a canvas are not in the page's text, and words that come in late are not on screen at the
// moments the check looks by default. The check records each line a 2D canvas draws as it is drawn, and asks at each
// moment whether the effect shows any words at all, so it can look again where they do.

/**
 * Runs in the page before its scripts. Each fillText and strokeText on a 2D canvas is kept, with its letters' box,
 * until what it was drawn on is cleared; `window.__hfCanvasText(canvas)` gives the canvas's lines of words, with their
 * font and where they sit on screen, letters drawn one at a time joined back into their line.
 */
// fallow-ignore-next-line complexity
export function recordCanvasText(): void {
  type Box = { left: number; top: number; right: number; bottom: number };
  type Drawn = {
    text: string;
    font: string;
    ink: Box | null;
    x: number;
    next: number;
    y: number;
    em: number;
  };
  const KEEP = 4000;
  const drawn = new WeakMap<HTMLCanvasElement, Drawn[]>();
  const proto = CanvasRenderingContext2D.prototype;
  const hull = (points: { x: number; y: number }[]): Box => ({
    left: Math.min(...points.map((p) => p.x)),
    top: Math.min(...points.map((p) => p.y)),
    right: Math.max(...points.map((p) => p.x)),
    bottom: Math.max(...points.map((p) => p.y)),
  });
  const keep = (ctx: CanvasRenderingContext2D, text: string, x: number, y: number) => {
    const canvas = ctx.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) return;
    const m = ctx.measureText(text);
    const t = ctx.getTransform();
    const at = (px: number, py: number) => ({
      x: t.a * px + t.c * py + t.e,
      y: t.b * px + t.d * py + t.f,
    });
    const left = x - m.actualBoundingBoxLeft;
    const right = x + m.actualBoundingBoxRight;
    const top = y - m.actualBoundingBoxAscent;
    const bottom = y + m.actualBoundingBoxDescent;
    const ink =
      right > left && bottom > top
        ? hull([at(left, top), at(right, top), at(left, bottom), at(right, bottom)])
        : null;
    // Letters drawn far off the canvas (a trick to cast only their shadow) are not shown.
    if (
      ink &&
      (ink.right < 0 || ink.bottom < 0 || ink.left > canvas.width || ink.top > canvas.height)
    )
      return;
    const align = ctx.textAlign;
    const from =
      align === "center" ? x - m.width / 2 : align === "right" || align === "end" ? x - m.width : x;
    const start = at(from, y);
    const end = at(from + m.width, y);
    const em = Math.hypot(t.c, t.d) * (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent || 1);
    const list = drawn.get(canvas) ?? [];
    list.push({ text, font: ctx.font, ink, x: start.x, next: end.x, y: start.y, em });
    if (list.length > KEEP) list.splice(0, list.length - KEEP);
    drawn.set(canvas, list);
  };
  for (const name of ["fillText", "strokeText"] as const) {
    const draw = proto[name];
    proto[name] = function (
      this: CanvasRenderingContext2D,
      text: string,
      x: number,
      y: number,
      maxWidth?: number,
    ) {
      try {
        keep(this, String(text), x, y);
      } catch {
        // Recording never stops the effect drawing.
      }
      return maxWidth === undefined
        ? draw.call(this, text, x, y)
        : draw.call(this, text, x, y, maxWidth);
    };
  }
  // What is cleared is gone: letters wholly inside a cleared box, all of them when the canvas is reset or resized.
  const clear = proto.clearRect;
  proto.clearRect = function (
    this: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
  ) {
    try {
      const canvas = this.canvas;
      const list = canvas instanceof HTMLCanvasElement ? drawn.get(canvas) : undefined;
      if (canvas instanceof HTMLCanvasElement && list) {
        const t = this.getTransform();
        const at = (px: number, py: number) => ({
          x: t.a * px + t.c * py + t.e,
          y: t.b * px + t.d * py + t.f,
        });
        const box = hull([at(x, y), at(x + w, y), at(x, y + h), at(x + w, y + h)]);
        const inside = (one: Drawn) =>
          !one.ink ||
          (one.ink.left >= box.left - 1 &&
            one.ink.right <= box.right + 1 &&
            one.ink.top >= box.top - 1 &&
            one.ink.bottom <= box.bottom + 1);
        drawn.set(
          canvas,
          list.filter((one) => !inside(one)),
        );
      }
    } catch {
      // Recording never stops the effect drawing.
    }
    return clear.call(this, x, y, w, h);
  };
  const reset = Reflect.get(proto, "reset");
  if (typeof reset === "function")
    Reflect.set(proto, "reset", function (this: CanvasRenderingContext2D) {
      if (this.canvas instanceof HTMLCanvasElement) drawn.delete(this.canvas);
      return Reflect.apply(reset, this, []);
    });
  for (const side of ["width", "height"] as const) {
    const was = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, side);
    const set = was?.set;
    if (!was || !set) continue;
    Object.defineProperty(HTMLCanvasElement.prototype, side, {
      ...was,
      set(this: HTMLCanvasElement, value: number) {
        drawn.delete(this);
        set.call(this, value);
      },
    });
  }
  const lines = (canvas: HTMLCanvasElement): { text: string; font: string; rects: Box[] }[] => {
    const list = drawn.get(canvas) ?? [];
    const rect = canvas.getBoundingClientRect();
    if (!list.length || !canvas.width || !canvas.height) return [];
    const sx = rect.width / canvas.width;
    const sy = rect.height / canvas.height;
    const out: { text: string; font: string; ink: Box[] }[] = [];
    let line: { text: string; font: string; ink: Box[] } | null = null;
    let prev: Drawn | null = null;
    for (const one of list) {
      const joins =
        line &&
        prev &&
        one.font === prev.font &&
        Math.abs(one.y - prev.y) <= 1 &&
        one.x >= prev.x - 1 &&
        one.x - prev.next <= 0.6 * one.em;
      if (!joins || !line) {
        line = { text: "", font: one.font, ink: [] };
        out.push(line);
      }
      line.text += one.text;
      if (one.ink) line.ink.push(one.ink);
      prev = one;
    }
    return out
      .map((one) => ({
        text: one.text.replace(/\s+/g, " ").trim(),
        font: one.font,
        rects: one.ink.map((b) => ({
          left: rect.left + b.left * sx,
          right: rect.left + b.right * sx,
          top: rect.top + b.top * sy,
          bottom: rect.top + b.bottom * sy,
        })),
      }))
      .filter((one) => one.text && one.rects.length);
  };
  Reflect.set(window, "__hfCanvasText", lines);
}

export interface WordsShown {
  /** The effect has words: in its page's text and laid out in the frame, or drawn on one of its canvases. */
  has: boolean;
  /** Some of them are on screen now, at half their opacity or more. */
  shown: boolean;
}

/** Runs in the page: whether the effect has words, and whether any of them are on screen at this moment. */
// fallow-ignore-next-line complexity
export function wordsInPage(only: string): WordsShown {
  type Box = { left: number; top: number; right: number; bottom: number };
  const root = document.querySelector(`[data-composition-id="auto-${only}"]`);
  if (!root) return { has: false, shown: false };
  const W = window.innerWidth;
  const H = window.innerHeight;
  const inView = (r: Box) =>
    r.right - r.left > 1 &&
    r.bottom - r.top > 1 &&
    r.right > 0 &&
    r.bottom > 0 &&
    r.left < W &&
    r.top < H;
  // Its opacity with every parent's, up to the page: the effect's own wrapper fades it in and out too.
  const visible = (el: Element) => {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    let alpha = 1;
    for (let at: Element | null = el; at; at = at.parentElement)
      alpha *= parseFloat(getComputedStyle(at).opacity || "1");
    return alpha >= 0.5;
  };
  let has = false;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || !node.textContent?.trim() || /^(SCRIPT|STYLE|TEMPLATE|TITLE)$/.test(el.tagName))
      continue;
    // Words laid out in the frame, at any opacity; a font warmed up off screen is not words.
    const range = document.createRange();
    range.selectNodeContents(node);
    if (![...range.getClientRects()].some(inView)) continue;
    has = true;
    if (visible(el)) return { has, shown: true };
  }
  const drawnOf = Reflect.get(window, "__hfCanvasText");
  if (typeof drawnOf !== "function") return { has, shown: false };
  for (const canvas of root.querySelectorAll("canvas")) {
    const drawn: { text: string; rects: Box[] }[] = Reflect.apply(drawnOf, window, [canvas]);
    if (!drawn.length) continue;
    has = true;
    if (visible(canvas) && drawn.some((line) => line.rects.some(inView)))
      return { has, shown: true };
  }
  return { has, shown: false };
}
