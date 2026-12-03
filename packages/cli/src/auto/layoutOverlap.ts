// fallow-ignore-file code-duplication
// A function the page runs is sent as its own source, so it cannot share helpers with layoutSpill.ts.
export interface Overlap {
  id: string;
  text: string;
  /** Empty for words painted on a canvas: no rule can move one line of it. */
  selector: string;
  /** Painted on a canvas, with the words it is drawn over or on the same one. */
  canvas?: boolean;
  /** The text or picture it is drawn over. */
  other: string;
  picture: boolean;
  /** The share of the smaller of the two that the other covers. */
  share: number;
  /** The shortest move that clears the other and stays in the frame; absent when none does. */
  move?: { x: number; y: number };
}

/**
 * Runs in the page. Words in an effect drawn over other words of the same effect, or over one of its pictures (an
 * image or icon it shows as content): what is mid-fade, clipped away, or a picture the words sit inside is left out.
 * Words a canvas paints count too, a line to an item, as `recordCanvasText` (layoutWords.ts) kept them.
 */
// fallow-ignore-next-line complexity
export function overlapsInPage(only: string, least: number, gap: number): Overlap[] {
  type Box = { left: number; top: number; right: number; bottom: number };
  // `owner` is what a fix acts on: a letter set on its own is moved with its word. A line painted on a canvas is its
  // own owner: the canvas holds every line, and none can be moved apart from the rest.
  type Item = {
    el: Element;
    owner: Element;
    rects: Box[];
    box: Box;
    picture: boolean;
    label: string;
    /** For a line painted on a canvas, the font it is painted in. */
    drawn?: string;
  };
  const INK = 0.2;
  const W = window.innerWidth;
  const H = window.innerHeight;
  const areaOf = (b: Box) => Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);
  const meet = (a: Box, b: Box): Box => ({
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  });
  const hull = (rects: Box[]): Box => ({
    left: Math.min(...rects.map((r) => r.left)),
    top: Math.min(...rects.map((r) => r.top)),
    right: Math.max(...rects.map((r) => r.right)),
    bottom: Math.max(...rects.map((r) => r.bottom)),
  });
  // What an element shows: its opacity with its parents', inside every parent that clips.
  const seen = (el: Element, root: Element): { alpha: number; clip: Box } => {
    let alpha = 1;
    let clip: Box = { left: 0, top: 0, right: W, bottom: H };
    for (let at: Element | null = el; at; at = at.parentElement) {
      const style = getComputedStyle(at);
      alpha *= parseFloat(style.opacity || "1");
      if (at !== el && style.overflow !== "visible" && !(at instanceof SVGElement))
        clip = meet(clip, at.getBoundingClientRect());
      if (at === root) break;
    }
    return { alpha, clip };
  };
  const shown = (el: Element) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const pathOf = (el: Element, root: Element): string => {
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
  const ownerOf = (el: Element, effect: Element): Element => {
    let owner = el;
    while (
      (owner.textContent ?? "").trim().length <= 2 &&
      owner.parentElement &&
      owner.parentElement !== effect
    )
      owner = owner.parentElement;
    return owner;
  };
  const itemOf = (
    effect: Element,
    el: Element,
    rects: Box[],
    picture: boolean,
    label: string,
    drawn?: string,
  ): Item[] => {
    const { alpha, clip } = seen(el, effect);
    const kept = rects.map((r) => meet(r, clip)).filter((r) => areaOf(r) > 4);
    if (alpha < 0.5 || !kept.length) return [];
    const owner = picture || drawn ? el : ownerOf(el, effect);
    return [
      { el, owner, rects: kept, box: hull(kept), picture, label, ...(drawn ? { drawn } : {}) },
    ];
  };
  // A line's box runs from the font's ascent to its descent; the letters fill about its middle three fifths, so
  // tightly set lines whose boxes touch are not counted as words over words.
  const inkOf = (el: Element): Box[] => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return [...range.getClientRects()]
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => ({
        left: r.left,
        right: r.right,
        top: r.top + INK * r.height,
        bottom: r.bottom - INK * r.height,
      }));
  };
  const textsOf = (effect: Element): Item[] => {
    const els = new Set<Element>();
    const walker = document.createTreeWalker(effect, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node.parentElement;
      if (
        el &&
        node.textContent?.trim() &&
        !/^(SCRIPT|STYLE|TEMPLATE)$/.test(el.tagName) &&
        shown(el)
      )
        els.add(el);
    }
    return [...els].flatMap((el) =>
      itemOf(effect, el, inkOf(el), false, (el.textContent ?? "").trim().slice(0, 80)),
    );
  };
  const drawnOf = Reflect.get(window, "__hfCanvasText");
  const paintedOf = (effect: Element): Item[] =>
    typeof drawnOf !== "function"
      ? []
      : [...effect.querySelectorAll("canvas")]
          .filter((canvas) => shown(canvas))
          .flatMap((canvas) => {
            const lines: { text: string; font: string; rects: Box[] }[] = Reflect.apply(
              drawnOf,
              window,
              [canvas],
            );
            return lines.flatMap((line) =>
              itemOf(effect, canvas, line.rects, false, line.text.slice(0, 80), line.font),
            );
          });
  // A picture is content when it fills a slot: a logo, an icon, a photo the effect was given.
  const picturesOf = (effect: Element): Item[] =>
    [...effect.querySelectorAll("img, svg")]
      .filter(
        (el) =>
          !el.parentElement?.closest("svg") &&
          shown(el) &&
          effect.contains(el.closest("[data-slot]")),
      )
      .flatMap((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 16 || r.height < 16 || r.width * r.height > 0.5 * W * H) return [];
        return itemOf(
          effect,
          el,
          [r],
          true,
          el.closest("[data-slot]")?.getAttribute("data-slot") ?? el.tagName.toLowerCase(),
        );
      });
  const covered = (a: Item, b: Item) => {
    let both = 0;
    for (const x of a.rects) for (const y of b.rects) both += areaOf(meet(x, y));
    return both;
  };
  // The shortest move of `a` that clears `b`, inside the frame.
  const moveOf = (a: Box, b: Box): { x: number; y: number } | undefined => {
    const tries = [
      { x: b.right + gap - a.left, y: 0 },
      { x: b.left - gap - a.right, y: 0 },
      { x: 0, y: b.bottom + gap - a.top },
      { x: 0, y: b.top - gap - a.bottom },
    ].filter(
      (m) => a.left + m.x >= 0 && a.right + m.x <= W && a.top + m.y >= 0 && a.bottom + m.y <= H,
    );
    tries.sort((m, n) => Math.abs(m.x) + Math.abs(m.y) - Math.abs(n.x) - Math.abs(n.y));
    const best = tries[0];
    return best ? { x: Math.round(best.x), y: Math.round(best.y) } : undefined;
  };
  const out: Overlap[] = [];
  for (const effect of document.querySelectorAll(`[data-composition-id="auto-${only}"]`)) {
    const id = (effect.getAttribute("data-composition-id") ?? "").replace(/^auto-/, "");
    const texts = [...textsOf(effect), ...paintedOf(effect)];
    const pictures = picturesOf(effect);
    const said = new Set<Element | Item>();
    const keyOf = (one: Item) => (one.drawn ? one : one.owner);
    for (const [k, a] of texts.entries())
      for (const b of [...texts.slice(k + 1), ...pictures]) {
        if (!areaOf(meet(a.box, b.box)) || said.has(keyOf(a)) || keyOf(a) === keyOf(b)) continue;
        if (!(a.drawn && b.drawn) && (a.owner.contains(b.el) || b.owner.contains(a.el))) continue;
        // Painted lines in one font set over each other are a pile; a smaller or other line laid over a word is how a
        // layered title is drawn.
        if (a.drawn && b.drawn && a.drawn !== b.drawn) continue;
        // The same words twice are a glow, a shadow or a depth layer; two lone letters are a word set letter by letter.
        if (!b.picture && a.label.toLowerCase() === b.label.toLowerCase()) continue;
        if (!b.picture && a.label.length <= 2 && b.label.length <= 2) continue;
        const both = covered(a, b);
        if (!both) continue;
        const area = (one: Item) => one.rects.reduce((sum, r) => sum + areaOf(r), 0);
        // Words set inside a picture (a badge, a ring) sit on it by design.
        if (b.picture && areaOf(meet(a.box, b.box)) >= 0.9 * areaOf(a.box)) continue;
        const share = both / Math.min(area(a), area(b));
        if (share < least) continue;
        const moved = b.picture || area(a) <= area(b) ? a : b;
        const still = moved === a ? b : a;
        const move = moveOf(moved.box, still.box);
        said.add(keyOf(moved));
        out.push({
          id,
          text: moved.label,
          selector: moved.drawn ? "" : pathOf(moved.owner, effect),
          ...(moved.drawn ? { canvas: true } : {}),
          other: still.label,
          picture: b.picture,
          share: Math.round(share * 100) / 100,
          ...(move && !moved.drawn ? { move } : {}),
        });
      }
  }
  return out;
}
