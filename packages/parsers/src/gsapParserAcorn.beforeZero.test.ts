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
});

describe("a call() or add() child that lands before 0", () => {
  const beforeZero = (body: string) =>
    parseGsapScriptAcorn(`const tl = gsap.timeline({ paused: true });\n${body}`).childrenBeforeZero;

  it("keeps its start, for numeric and relative positions alike", () => {
    expect(beforeZero(`tl.call(fn, [], -0.3);`)).toEqual([
      { method: "call", child: "fn", position: -0.3, start: -0.3 },
    ]);
    expect(beforeZero(`tl.add(sub, "<-1");`)).toEqual([
      { method: "add", child: "sub", position: "<-1", start: -1 },
    ]);
    expect(
      beforeZero(`tl.to("#a", { x: 1, duration: 0.2 }, 0); tl.call(fn, null, "-=0.5");`),
    ).toEqual([{ method: "call", child: "fn", position: "-=0.5", start: -0.3 }]);
  });

  it("leaves out labels and children at or after 0", () => {
    expect(
      beforeZero(
        `tl.add("intro", -1); tl.call(fn); tl.to("#a", { x: 1, duration: 1 }, 1); tl.add(sub, "-=0.5");`,
      ),
    ).toBeUndefined();
  });
});
