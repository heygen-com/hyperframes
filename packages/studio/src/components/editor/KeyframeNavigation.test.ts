import { describe, expect, it } from "vitest";
import { clipToTweenPercentage, getKeyframeNavigationState } from "./KeyframeNavigation";

/**
 * Regression: keyframe add/remove are keyed by TWEEN-relative percentage (what the
 * GSAP writer + runtime use), NOT the clip-relative playhead used for display/seek.
 * The Layout-panel diamond used to emit clip-relative %, so the mutation missed
 * every keyframe (off by the tween's offset/scale) → a silent no-op on disk that
 * the optimistic cache hid, so the motion path never refreshed.
 */

// A tween that starts partway through the element's lifetime and is shorter than
// it: the clip→tween map is linear with tween% = (clip% - 20) * 2.5 over [20, 60].
const KEYFRAMES = [
  { percentage: 20, tweenPercentage: 0, properties: { x: 0 } },
  { percentage: 30, tweenPercentage: 25, properties: { x: -180 } },
  { percentage: 50, tweenPercentage: 75, properties: { x: -320 } },
  { percentage: 60, tweenPercentage: 100, properties: { x: -460 } },
];

describe("clipToTweenPercentage", () => {
  it("maps anchor keyframes to their tween-relative percentages", () => {
    expect(clipToTweenPercentage(KEYFRAMES, 20)).toBeCloseTo(0, 5);
    expect(clipToTweenPercentage(KEYFRAMES, 60)).toBeCloseTo(100, 5);
  });

  it("linearly interpolates a clip-relative playhead into tween space", () => {
    // clip 40% is the midpoint of the tween's clip span [20, 60] → tween 50%.
    expect(clipToTweenPercentage(KEYFRAMES, 40)).toBeCloseTo(50, 5);
  });

  it("falls back to the input when there's no usable mapping", () => {
    expect(clipToTweenPercentage([], 40)).toBe(40);
    expect(clipToTweenPercentage([{ percentage: 10 }], 40)).toBe(40);
  });
});

describe("current keyframe", () => {
  const a = { percentage: 30, properties: { x: 500 } };
  const b = { percentage: 30.4, properties: { x: 200 } };

  it("uses the nearest candidate in either order", () => {
    expect(getKeyframeNavigationState([a, b], 30.35).currentKeyframe).toBe(b);
    expect(getKeyframeNavigationState([b, a], 30.05).currentKeyframe).toBe(a);
  });

  it("filters by property before choosing the closest keyframe", () => {
    const other = { percentage: 30.4, properties: { y: 1 } };
    expect(getKeyframeNavigationState([a, other], 30.4, "x").currentKeyframe).toBe(a);
  });

  it("chooses the earlier point on an exact tie in either row order", () => {
    expect(getKeyframeNavigationState([a, b], 30.2).currentKeyframe).toBe(a);
    expect(getKeyframeNavigationState([b, a], 30.2).currentKeyframe).toBe(a);
    expect(getKeyframeNavigationState([b, a], 30.199).currentKeyframe).toBe(a);
    expect(getKeyframeNavigationState([a, b], 30.201).currentKeyframe).toBe(b);
  });

  it("includes the half-percent boundary", () => {
    const later = { ...b, percentage: 31 };
    expect(getKeyframeNavigationState([a, later], 30.5).currentKeyframe).toBe(a);
    expect(getKeyframeNavigationState([a], 30.501).currentKeyframe).toBeNull();
    expect(getKeyframeNavigationState([], 30).currentKeyframe).toBeNull();
  });
});
