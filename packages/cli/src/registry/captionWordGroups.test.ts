import { readFileSync } from "node:fs";
import vm from "node:vm";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";

const DEMO_GROUP_SIZES = [4, 4, 1, 4, 3, 1, 3, 3, 2, 3];
const DEMO_SIZES: Record<string, number[]> = {
  "caption-highlight": DEMO_GROUP_SIZES,
  "caption-clip-wipe": DEMO_GROUP_SIZES,
  "caption-particle-burst": DEMO_GROUP_SIZES,
  "caption-gradient-fill": [4, 4, 1, 4, 2, 2, 2, 4, 2, 3],
  "caption-neon-glow": DEMO_GROUP_SIZES,
  "caption-matrix-decode": DEMO_GROUP_SIZES,
};
const COMPONENTS = Object.keys(DEMO_SIZES);
const KOREAN = [
  ...["오늘은", "정말", "특별한", "날이에요.", "우리가", "함께", "만든", "영상을"],
  ...["처음으로", "세상에", "공개합니다.", "끝까지", "봐", "주세요.", "감사합니다."],
];

function source(name: string): string {
  const url = new URL(`../../../../registry/components/${name}/${name}.html`, import.meta.url);
  return readFileSync(url, "utf8");
}

function withWords(html: string, words: string[]): string {
  const list = words.map(
    (text, i) => `{ text: "${text}", start: ${i * 0.5}, end: ${i * 0.5 + 0.45} }`,
  );
  return html.replace(/var WORDS = \[[\s\S]*?\];/, `var WORDS = [${list.join(",")}];`);
}

function fakeTimeline(): Record<string, () => unknown> {
  const tl: Record<string, () => unknown> = {};
  for (const method of ["set", "to", "from", "fromTo", "seek", "add", "call"])
    tl[method] = () => tl;
  return tl;
}

/** Runs the component's inline script and returns how many words each caption group shows. */
function groupSizes(html: string): number[] {
  const window = new Window({
    settings: { disableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true },
  });
  window.document.write(html);
  const scripts = [...window.document.querySelectorAll("script")];
  const script = scripts.filter((el) => !el.hasAttribute("src")).at(-1)!.textContent;
  for (const el of scripts) el.remove();
  const canvasContext = { font: "", measureText: () => ({ width: 0 }) };
  window.HTMLCanvasElement.prototype.getContext = (() =>
    canvasContext) as unknown as typeof window.HTMLCanvasElement.prototype.getContext;
  const gsap = { timeline: fakeTimeline, set: () => undefined, to: () => undefined };
  vm.runInNewContext(script, { window, document: window.document, gsap, console });
  const container = window.document.querySelector('[id$="-container"]')!;
  return [...container.children]
    .filter((child) => child.className.endsWith("-group"))
    .map((group) => group.querySelectorAll('[class$="-word"], [class$="-word-wrap"]').length);
}

describe("caption components with hand-tuned word groups", () => {
  it.each(COMPONENTS)("%s keeps the demo transcript's groups", (name) => {
    expect(groupSizes(source(name))).toEqual(DEMO_SIZES[name]);
  });

  it.each(COMPONENTS)("%s groups a replaced 15-word transcript instead of crashing", (name) => {
    const sizes = groupSizes(withWords(source(name), KOREAN));
    expect(sizes.reduce((sum, n) => sum + n, 0)).toBe(KOREAN.length);
  });

  // fails without it: caption-gradient-fill threw on a transcript of 25 words or fewer, and the other two dropped words past the 28th
  it.each(COMPONENTS.flatMap((name) => [5, 23, 28, 60].map((n) => [name, n] as const)))(
    "%s shows every word of a replaced transcript of %i words",
    (name, n) => {
      const words = Array.from({ length: n }, (_, i) => `word${i}`);
      const sizes = groupSizes(withWords(source(name), words));
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(n);
    },
  );
});
