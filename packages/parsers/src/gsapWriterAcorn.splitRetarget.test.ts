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

  it("copies a child's tween across the cut to the right half with its own timing", () => {
    const { script, skippedSelectors } = split(SCRIPT);
    expect(script).toContain('tl.to("#t .w", { x: 50, duration: 2 }, 1)');
    expect(script).toContain('tl.to("#t-split .w", { x: 50, duration: 2 }, 1)');
    expect(skippedSelectors).toEqual([]);
  });

  it("leaves tweens on other clips alone", () => {
    expect(split(SCRIPT).script).toContain('tl.to("#other", { x: 1, duration: 1 }, 3)');
  });
  it("reports a tween placed after the one before it, which a copy would move", () => {
    const { script, skippedSelectors } = split(`var tl = gsap.timeline({ paused: true });
tl.to("#t", { x: 100, duration: 1 }, 0);
tl.to("#t", { y: 20, duration: 1 }, "+=0.2");`);
    expect(script).not.toContain('"#t-split", { y: 20');
    expect(skippedSelectors).toEqual(["#t (a tween that could not be copied)"]);
  });
  const SCRIPT_WITH_CALLBACK = `var tl = gsap.timeline({ paused: true });
tl.to("#t", { x: 100, duration: 1, onComplete: done }, 3);`;

  it("copies a tween without its callbacks, so each runs once", () => {
    const { script } = split(`var tl = gsap.timeline({ paused: true });
tl.to("#t", { x: 100, duration: 1, onComplete: done, onStartParams: [1], ease: "none" }, 3);`);
    expect(script).toContain(
      'tl.to("#t", { x: 100, duration: 1, onComplete: done, onStartParams: [1], ease: "none" }, 3)',
    );
    expect(script).toContain('tl.to("#t-split", { x: 100, duration: 1, ease: "none" }, 3)');
    expect(split(SCRIPT_WITH_CALLBACK).skippedSelectors).toEqual([
      "#t (a copy leaves out its callbacks)",
    ]);
  });
  it("reports a tween at a label the script defines later, which a copy would place elsewhere", () => {
    const { script, skippedSelectors } = split(`var tl = gsap.timeline({ paused: true });
tl.to("#t", { x: 100, duration: 1 }, "L");
tl.addLabel("L", 3);`);
    expect(script).not.toContain('"#t-split"');
    expect(skippedSelectors).toEqual(["#t (a tween that could not be copied)"]);
  });
});
