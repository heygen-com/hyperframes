import { describe, expect, it } from "vitest";
import { splitAnimationsInScript } from "./gsapWriterAcorn.js";

const SCRIPT = `var tl = gsap.timeline({ paused: true });
tl.to("#t", { x: 100, duration: 1 }, 0);
tl.to("#t .w", { y: 20, duration: 0.5 }, 3);
tl.to("#t .w", { x: 50, duration: 2 }, 1);
tl.to("#other", { x: 1, duration: 1 }, 3);
window.__timelines = { stage: tl };`;

const retarget = (selector: string) =>
  /^#t(?![\w-])/.test(selector) ? selector.replace(/^#t/, "#t-split") : null;
const split = (script: string) =>
  splitAnimationsInScript(script, {
    originalId: "t",
    newId: "t-split",
    splitTime: 2,
    elementStart: 0,
    elementDuration: 4,
    rightHalfSelector: retarget,
  });

describe("splitting tweens on a clip's children", () => {
  it("hands a child's tween after the cut to the right half", () => {
    const { script } = split(SCRIPT);
    expect(script).toContain('tl.to("#t-split .w", { y: 20, duration: 0.5 }, 3)');
  });

  it("cuts a child's tween across the cut in two, the second half on the right half", () => {
    const { script, skippedSelectors } = split(SCRIPT);
    expect(script).toContain('tl.to("#t .w", { duration: 1, x: 25 }, 1)');
    expect(script).toMatch(
      /tl\.fromTo\("#t-split \.w", \{ x: 25 \}, \{ x: 50, duration: 1 \}, 2\)/,
    );
    expect(skippedSelectors).toEqual([]);
  });

  it("leaves tweens on other clips alone", () => {
    expect(split(SCRIPT).script).toContain('tl.to("#other", { x: 1, duration: 1 }, 3)');
  });
});
