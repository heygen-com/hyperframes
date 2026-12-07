import { describe, expect, it } from "vitest";
import { parseGsapScriptAcorn } from "./gsapParserAcorn.js";

describe("a tween that lands before 0", () => {
  const placed = (body: string) =>
    parseGsapScriptAcorn(`const tl = gsap.timeline({ paused: true });\n${body}`).animations.map(
      (anim) => [anim.targetSelector, anim.resolvedStart, anim.unclampedStart],
    );

  it("keeps the start before the clamp, for numeric and relative positions alike", () => {
    expect(placed(`tl.to("#a", { x: 1, duration: 1 }, -0.6);`)).toEqual([["#a", 0, -0.6]]);
    expect(placed(`tl.to("#a", { x: 1, duration: 1 }, "-=0.5");`)).toEqual([["#a", 0, -0.5]]);
    expect(
      placed(`tl.to("#a", { x: 1, duration: 0.2 }, 0); tl.to("#b", { x: 1 }, "-=0.5");`),
    ).toEqual([
      ["#a", 0, undefined],
      ["#b", 0, -0.3],
    ]);
  });

  it("sets nothing extra for a tween at or after 0", () => {
    expect(
      placed(`tl.to("#a", { x: 1, duration: 1 }, 1); tl.to("#b", { x: 1 }, "-=0.5");`),
    ).toEqual([
      ["#a", 1, undefined],
      ["#b", 1.5, undefined],
    ]);
  });

  it("sets nothing when the start isn't certain, and leaves the resolved start alone", () => {
    expect(
      placed(`tl.to("#a", { x: 1, duration: 0.2, repeat: 3 }); tl.to("#b", { x: 1 }, "-=0.5");`),
    ).toEqual([
      ["#a", 0, undefined],
      ["#b", 0, undefined],
    ]);
  });
});
