export interface Spill {
  id: string;
  text: string;
  selector: string;
  overflow: Record<string, number>;
  inFrame: boolean;
  line: number;
}

/**
 * Runs in the page. Text in an effect whose box runs out of the smallest painted box it starts in (a card, a
 * bubble, a framed panel), whether that box holds it or only sits behind it.
 */
// fallow-ignore-next-line complexity
export function spillsInPage(tolerance: number): Spill[] {
  const area = window.innerWidth * window.innerHeight;
  const shown = (el: Element) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const alphaOf = (color: string) => {
    const parts = color.match(/[\d.]+/g)?.map(Number) ?? [];
    return parts.length === 4 ? (parts[3] ?? 0) : parts.length === 3 ? 1 : 0;
  };
  const painted = (el: Element) => {
    const style = getComputedStyle(el);
    if (alphaOf(style.backgroundColor) > 0.1 || style.backgroundImage !== "none") return true;
    return ["top", "right", "bottom", "left"].every(
      (side) =>
        parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0 &&
        alphaOf(style.getPropertyValue(`border-${side}-color`)) > 0.1,
    );
  };
  // From the effect's own root down, one child step at a time, so the rule matches no other text in the effect.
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
      steps.unshift(`${CSS.escape(at.tagName.toLowerCase())}:nth-of-type(${same.indexOf(at) + 1})`);
    }
    return "";
  };
  const out: Spill[] = [];
  const seen = new Set<Element>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || seen.has(el) || !node.textContent?.trim()) continue;
    seen.add(el);
    const effect = el.closest('[data-composition-id^="auto-p"]');
    if (!effect || /^(SCRIPT|STYLE|TEMPLATE)$/.test(el.tagName) || !shown(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (!rects.length) continue;
    const text = {
      left: Math.min(...rects.map((r) => r.left)),
      top: Math.min(...rects.map((r) => r.top)),
      right: Math.max(...rects.map((r) => r.right)),
      bottom: Math.max(...rects.map((r) => r.bottom)),
    };
    // Where the words begin, halfway down their first line: text made smaller can rise past the top of its box.
    const first = rects[0] ?? text;
    const x = text.left + tolerance;
    const y = (first.top + first.bottom) / 2;
    let best: DOMRect | null = null;
    for (const box of effect.querySelectorAll("*")) {
      if (box !== el && el.contains(box)) continue;
      const r = box.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || r.width * r.height >= 0.9 * area) continue;
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      if (best && best.width * best.height <= r.width * r.height) continue;
      if (painted(box) && shown(box)) best = r;
    }
    if (!best) continue;
    const over = Object.entries({
      left: best.left - text.left,
      right: text.right - best.right,
      top: best.top - text.top,
      bottom: text.bottom - best.bottom,
    }).filter(([, by]) => by > tolerance);
    if (over.length)
      out.push({
        id: (effect.getAttribute("data-composition-id") ?? "").replace(/^auto-/, ""),
        text: (el.textContent ?? "").trim().slice(0, 80),
        selector: pathOf(el, effect),
        overflow: Object.fromEntries(over.map(([side, by]) => [side, Math.round(by)])),
        inFrame:
          text.left >= 0 &&
          text.top >= 0 &&
          text.right <= window.innerWidth &&
          text.bottom <= window.innerHeight,
        line: Math.round(Math.min(...rects.map((r) => r.height))),
      });
  }
  return out;
}
