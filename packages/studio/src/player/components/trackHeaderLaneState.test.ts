// @vitest-environment happy-dom

import { parseGsapScript } from "@hyperframes/core/gsap-parser";
import { describe, expect, it } from "vitest";
import { getTimelinePropertyLanes } from "./TimelinePropertyLanes";
import { resolveLaneHeaderState } from "./trackHeaderLaneState";

describe("overlapping animations in the Position row", () => {
  const { animations } = parseGsapScript(`
    const tl = gsap.timeline();
    tl.to("#title", { keyframes: { "0%": { x: 0 }, "50%": { x: 500 }, "100%": { x: 700 } }, duration: 10 }, 0);
    tl.to("#title", { keyframes: { "0%": { y: 0 }, "50%": { y: 200 }, "100%": { y: 300 } }, duration: 2 }, 2);
  `);
  const lane = getTimelinePropertyLanes(animations, 0, 10)[0]!;

  it("removes the midpoint at 3s without targeting the one at 5s", () => {
    const { toggleTarget, values } = resolveLaneHeaderState(lane, 3, 30);
    expect(toggleTarget).toMatchObject({
      animationId: animations[1]!.id,
      tweenPercentage: 50,
      remove: true,
    });
    expect(values).toEqual({ y: 200 });
  });

  it("adds to the active animation between keyframes even when another is nearer", () => {
    expect(resolveLaneHeaderState(lane, 2.5, 25).toggleTarget).toMatchObject({
      animationId: animations[0]!.id,
      tweenPercentage: 25,
      remove: false,
    });
  });
});
