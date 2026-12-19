import { describe, expect, it } from "vitest";
import { parseGsapScript, splitAnimationsInScript } from "./gsapParser.js";

const options = {
  originalId: "hero",
  newId: "right",
  splitTime: 2,
  elementStart: 0,
  elementDuration: 6,
};

const timeline = "const tl = gsap.timeline({ paused: true });";
const spanning = 'tl.to("#hero", { x: 120, duration: 4 }, 0);';
const follower = 'tl.to("#caption", { opacity: 1, duration: 1 }, ">");';

function expectSkipped(...lines: string[]) {
  const script = [timeline, ...lines].join("\n");
  const result = splitAnimationsInScript(script, options);
  expect(result.script).toBe(script);
  expect(result.skippedSelectors).toContain("#hero (dependent timeline position)");
}

describe("Recast Razor timing", () => {
  it("keeps a follower at the end of the original four-second tween", () => {
    const script = [timeline, spanning, follower].join("\n");
    const result = splitAnimationsInScript(script, options);
    const caption = parseGsapScript(result.script).animations.find(
      (animation) => animation.targetSelector === "#caption",
    );
    expect(caption?.resolvedStart).toBe(4);
    expect(result.script).toBe(script);
  });

  it("does not take the end of the longest tween for the end of the most recent one", () => {
    expectSkipped(
      'tl.to("#background", { x: 10, duration: 6 }, 0);',
      'tl.to("#caption", { y: 5, duration: 1 }, 0);',
      'tl.to("#hero", { x: 50, duration: 2 }, ">");',
    );
  });

  it.each(["<", ">-0.5", "+=1", "-=0.25", "intro", "intro+=1"])(
    "does not cut a selected tween at %s as if it started at zero",
    (position) => {
      expectSkipped(
        'tl.to("#other", { x: 10, duration: 3 }, 0);',
        `tl.to("#hero", { opacity: 1, duration: 3 }, "${position}");`,
      );
    },
  );

  it("does not treat an omitted position as zero", () => {
    expectSkipped(spanning, 'tl.to("#hero", { y: 50, duration: 1 });');
  });

  it("does not use a zero fallback for a position computed at run time", () => {
    expectSkipped('tl.fromTo("#hero", { x: 0 }, { x: 20, duration: 4 }, getStart());');
  });

  it("leaves an earlier implicit start alone when a hold at the cut would advance it", () => {
    expectSkipped(
      'tl.to("#caption", { opacity: 1, duration: 1 });',
      'tl.to("#hero", { x: 100, duration: 1 }, 0);',
    );
  });

  it("does not shorten the first link in a chain and move the second", () => {
    expectSkipped('tl.to("#hero", { x: 20, duration: 4 }, 0).set("#other", { y: 10 }, ">");');
  });

  it.each([
    'tl.addLabel("outro");',
    'tl.add(otherTimeline, "+=1");',
    'tl.call(done, [], ">");',
    "tl.addPause();",
  ])("preserves a dependent non-tween call: %s", (call) => {
    expectSkipped(spanning, call);
  });

  it("leaves the entire edit untouched, including a later retarget", () => {
    expectSkipped(spanning, follower, 'tl.to("#hero", { y: 10, duration: 1 }, 5);');
  });

  it("keeps warnings for compound selectors when declining the cut", () => {
    const script = [timeline, spanning, 'tl.to("#hero img", { x: 20 }, ">");'].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual(["#hero img", "#hero (dependent timeline position)"]);
  });

  it("still retargets a later tween when only its selector changes", () => {
    const script = [timeline, 'tl.to("#hero", { x: 10, duration: 1 }, 3);', follower].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual([]);
    expect(result.script).toContain('"#right"');
    expect(result.script).toContain(follower);
  });

  it("keeps splitting at absolute times alongside global sets and fixed labels", () => {
    const script = [
      timeline,
      'gsap.set("#caption", { opacity: 0 });',
      'tl.addLabel("outro", 5);',
      "tl.call(done, [], 6);",
      spanning,
      'tl.to("#caption", { opacity: 1, duration: 1 }, 4);',
    ].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual([]);
    const animations = parseGsapScript(result.script).animations;
    expect(animations).toContainEqual(
      expect.objectContaining({ targetSelector: "#hero", duration: 2 }),
    );
    expect(animations).toContainEqual(
      expect.objectContaining({ targetSelector: "#right", method: "fromTo", resolvedStart: 2 }),
    );
  });

  it("ignores similar method names on other objects", () => {
    const result = splitAnimationsInScript(
      [timeline, "queue.add(item);", "player.call(fn);", spanning].join("\n"),
      options,
    );
    expect(result.skippedSelectors).toEqual([]);
    expect(result.script).toContain('"#right"');
  });

  it("protects an implicit position when inheriting a global set", () => {
    expectSkipped(
      'gsap.set("#hero", { opacity: 0 });',
      'tl.to("#caption", { x: 40, duration: 1 });',
    );
  });

  it("accepts positions computed from numeric constants", () => {
    const script = [
      timeline,
      "const start = 1;",
      'tl.to("#hero", { x: 30, duration: 3 }, start);',
      'tl.to("#other", { y: 10, duration: 1 }, start + 3);',
    ].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual([]);
    expect(parseGsapScript(result.script).animations).toContainEqual(
      expect.objectContaining({ targetSelector: "#right", method: "fromTo", duration: 2 }),
    );
  });
});
