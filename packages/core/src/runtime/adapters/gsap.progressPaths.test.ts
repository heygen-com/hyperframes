import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import gsap from "gsap";
import { HF_PAGE_PROGRESS_BINDING } from "../../pageProgress";
import { createGsapAdapter, seekGsapTimeline } from "./gsap";
import type { RuntimeTimelineLike } from "../types";

// #10287: the render's watchdog must hear after every draw the runtime completes, on every path a seek takes.

afterEach(() => {
  Reflect.deleteProperty(window, HF_PAGE_PROGRESS_BINDING);
});

function recorder() {
  const events: string[] = [];
  Reflect.set(window, HF_PAGE_PROGRESS_BINDING, () => events.push("progress"));
  const target = (label: string) => ({
    _v: 0,
    get v() {
      return this._v;
    },
    set v(value: number) {
      this._v = value;
      events.push(label);
    },
  });
  return { events, target };
}

/** The draws between reports: one entry per step the runtime took, the last empty when that step reported. */
function stepsOf(events: string[]): string[][] {
  const steps: string[][] = [[]];
  for (const event of events) {
    if (event === "progress") steps.push([]);
    else steps.at(-1)!.push(event);
  }
  return steps;
}

const seekTo4 = [
  ["seekGsapTimeline", (t: RuntimeTimelineLike) => void seekGsapTimeline(t, 4, true)],
  [
    "the adapter's seek",
    (t: RuntimeTimelineLike) => createGsapAdapter({ getTimeline: () => t }).seek({ time: 4 }),
  ],
] as const;

describe("progress reports on every seek path", () => {
  it.each(seekTo4)("reports between replayed tween starts through %s", (_, seek) => {
    const { events, target } = recorder();
    const tl = gsap.timeline({ paused: true });
    ["a", "b", "c"].forEach((label, i) =>
      tl.fromTo(target(label), { v: 0 }, { v: 1, duration: 0.5, immediateRender: false }, i + 1),
    );
    const timeline = tl as unknown as RuntimeTimelineLike;
    // Past every start and back: the next seek forward replays each start, as #9793's rewind does.
    timeline.totalTime!(4, true);
    timeline.totalTime!(0, true);
    events.length = 0;

    seek(timeline);

    const steps = stepsOf(events);
    const firstStepOf = (label: string) => steps.findIndex((step) => step.includes(label));
    expect(firstStepOf("a")).toBeGreaterThanOrEqual(0);
    expect(firstStepOf("a")).toBeLessThan(firstStepOf("b"));
    expect(firstStepOf("b")).toBeLessThan(firstStepOf("c"));
    expect(steps.at(-1)).toEqual([]);
  });

  it("reports after each seek that repairs an overlap a later set ended", () => {
    const { events, target } = recorder();
    const clock = target("draw");
    const tl = gsap.timeline({ paused: true });
    tl.fromTo(clock, { v: 0 }, { v: 2, duration: 2, ease: "none" }, 0);
    tl.set(clock, { v: 5 }, 1);
    const timeline = tl as unknown as RuntimeTimelineLike;
    seekGsapTimeline(timeline, 1.5, true);
    events.length = 0;

    seekGsapTimeline(timeline, 3, true);

    // The landing seek, then the restart before the set and the seek back to 3.
    expect(stepsOf(events).map((step) => step.length > 0)).toEqual([true, true, true, false]);
  });

  it("reports after each authored step it applies again on a seek back", () => {
    const { events, target } = recorder();
    const tl = gsap.timeline({ paused: true });
    tl.set(target("x"), { v: 1 }, 1);
    tl.set(target("y"), { v: 2 }, 1);
    tl.set({}, {}, 3);
    const timeline = tl as unknown as RuntimeTimelineLike;
    const structure = { owner: timeline, version: "1" };
    seekGsapTimeline(timeline, 2, true, structure);
    events.length = 0;

    seekGsapTimeline(timeline, 1, true, structure);

    expect(stepsOf(events).slice(-3)).toEqual([["x"], ["y"], []]);
  });

  describe.each([
    ["seekGsapTimeline", (t: RuntimeTimelineLike) => void seekGsapTimeline(t, 2, true)],
    [
      "the adapter's seek",
      (t: RuntimeTimelineLike) => createGsapAdapter({ getTimeline: () => t }).seek({ time: 2 }),
    ],
  ] as const)("a timeline with only seek, through %s", (_, seek) => {
    it("reports once after the seek draws", () => {
      const { events } = recorder();
      const timeline = { seek: vi.fn(() => events.push("draw")), pause: vi.fn() };
      seek(timeline as unknown as RuntimeTimelineLike);
      expect(events).toEqual(["draw", "progress"]);
    });

    it("completes the seek when the host's progress callback throws", () => {
      Reflect.set(window, HF_PAGE_PROGRESS_BINDING, () => {
        throw new Error("host callback failed");
      });
      const timeline = { seek: vi.fn(), pause: vi.fn() };
      expect(() => seek(timeline as unknown as RuntimeTimelineLike)).not.toThrow();
      expect(timeline.seek).toHaveBeenCalled();
    });

    it("completes the seek when reading the host's progress binding throws", () => {
      Object.defineProperty(window, HF_PAGE_PROGRESS_BINDING, {
        configurable: true,
        get: () => {
          throw new Error("host getter failed");
        },
      });
      const timeline = { seek: vi.fn(), pause: vi.fn() };
      expect(() => seek(timeline as unknown as RuntimeTimelineLike)).not.toThrow();
      expect(timeline.seek).toHaveBeenCalled();
    });

    it("does not report when the seek throws", () => {
      const { events } = recorder();
      const timeline = {
        seek: () => {
          throw new Error("seek failed");
        },
        pause: vi.fn(),
      };
      expect(() => seek(timeline as unknown as RuntimeTimelineLike)).toThrow("seek failed");
      expect(events).toEqual([]);
    });
  });

  it("draws only through seekStep and renderStep in the adapter", () => {
    const source = readFileSync("src/runtime/adapters/gsap.ts", "utf8");
    const helpers = /^function (seekStep|renderStep)\b[\s\S]*?^}\n/gm;
    expect(source.match(helpers)).toHaveLength(2);
    const rest = source.replace(helpers, "");
    // A bare totalTime() reads the time; with arguments, or seek or render, it draws.
    expect(rest.match(/\.totalTime\??\.?\((?!\))|\.seek\??\.?\(|\.render\??\.?\(/g)).toBeNull();
  });
});
