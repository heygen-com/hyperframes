import { describe, expect, it } from "vitest";
import { readTimelineDurationSeconds } from "./timelineDuration";

describe("readTimelineDurationSeconds", () => {
  it("counts a paused child beyond the engine's function argument limit", () => {
    const running = { paused: () => false, startTime: () => 99 };
    const held = {
      paused: () => true,
      startTime: () => 3,
      totalDuration: () => 8,
      timeScale: () => -2,
    };
    const children = Array.from({ length: 500_000 }, () => running);
    children.push(held);
    const timeline = { duration: () => 4, getChildren: () => children };

    expect(readTimelineDurationSeconds(timeline)).toBe(7);
  });

  it("reads changed child timing again and rejects non-finite ends", () => {
    let start = 1;
    const child = { paused: () => true, startTime: () => start };
    const timeline = { duration: () => 2, getChildren: () => [child] };

    expect(readTimelineDurationSeconds(timeline)).toBe(2);
    start = 5;
    expect(readTimelineDurationSeconds(timeline)).toBe(5);
    start = NaN;
    expect(readTimelineDurationSeconds(timeline)).toBeNull();
  });
});
