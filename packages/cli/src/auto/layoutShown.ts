// What an effect puts on screen at a moment, read in the page: its visible text, a block to a line, and whether it shows
// anything at all. Checked against what is said: the template's own sentences, figures and handles nobody said.
import { madeUpIn } from "./numbers.js";

export interface Shown {
  texts: string[];
  painted: boolean;
}

/** Runs in the page: the effect's visible text, letters set one to an element joined back into their words. */
// fallow-ignore-next-line complexity
export function shownInPage(rootSelector: string): Shown {
  const root = document.querySelector(rootSelector);
  if (!root) return { texts: [], painted: false };
  const seen = (el: Element): boolean => {
    let opacity = 1;
    for (let at: Element | null = el; at && at !== root.parentElement; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.display === "none" || style.visibility === "hidden") return false;
      opacity *= Number(style.opacity || 1);
    }
    if (opacity < 0.05) return false;
    const rect = el.getBoundingClientRect();
    return (
      rect.width > 1 &&
      rect.height > 1 &&
      rect.right > 0 &&
      rect.bottom > 0 &&
      rect.left < innerWidth &&
      rect.top < innerHeight
    );
  };
  const blockOf = (el: Element): Element => {
    for (let at: Element | null = el; at && at !== root; at = at.parentElement)
      if (!getComputedStyle(at).display.startsWith("inline")) return at;
    return root;
  };
  const lines = new Map<Element, string>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    const text = node.textContent ?? "";
    if (!el || !text.trim() || /^(script|style|title)$/i.test(el.tagName) || !seen(el)) continue;
    const block = blockOf(el);
    lines.set(block, (lines.get(block) ?? "") + text);
  }
  const texts = [...lines.values()].map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean);
  const painted =
    texts.length > 0 ||
    [...root.querySelectorAll("img, svg, canvas, div, span, p, i, b")].some((el) => {
      if (!seen(el)) return false;
      const style = getComputedStyle(el);
      return (
        /^(img|svg|canvas)$/i.test(el.tagName) ||
        style.backgroundImage !== "none" ||
        !/rgba\(0, 0, 0, 0\)|transparent/.test(style.backgroundColor) ||
        parseFloat(style.borderTopWidth) > 0
      );
    });
  return { texts, painted };
}

const plain = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

export interface Heard {
  /** The template's own sentences, as samplesOf gives them. */
  samples: string[];
  /** The figures said in the effect's seconds. */
  figures: Set<number>;
  /** The words said in its seconds, lower case. */
  words: string;
}

/** What is wrong with what an effect shows, each as [code, what, text]. */
export function shownWrong(shown: Shown, heard: Heard): ["sample" | "unsaid", string, string][] {
  const out: ["sample" | "unsaid", string, string][] = [];
  const texts = shown.texts.map(plain);
  for (const sample of heard.samples)
    if (
      texts.some(
        (text) => text.includes(sample) || (text.split(" ").length >= 3 && sample.includes(text)),
      )
    )
      out.push(["sample", "is still the template's own sample, not what is said", sample]);
  for (const text of shown.texts) {
    for (const figure of madeUpIn(text, heard.figures))
      out.push(["unsaid", `shows the figure ${figure}, which is not said in these seconds`, text]);
    for (const handle of text.match(/@[\w.]{2,}/g) ?? [])
      if (!heard.words.includes(handle.slice(1).toLowerCase()))
        out.push(["unsaid", `shows ${handle}, which is not said in these seconds`, text]);
  }
  return out;
}
