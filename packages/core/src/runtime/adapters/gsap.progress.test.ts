import { afterEach, expect, it } from "vitest";
import gsap from "gsap";
import { HF_PAGE_PROGRESS_BINDING } from "../../pageProgress";
import { redrawGsapTimelineAt, seekGsapTimeline } from "./gsap";
import type { RuntimeTimelineLike } from "../types";

afterEach(() => {
  Reflect.deleteProperty(window, HF_PAGE_PROGRESS_BINDING);
});

// #10287: a canvas drawn from a tweened setter took 5 s a draw; the render's watchdog must hear between draws.
it("reports progress to the render after every step of a seek or redraw", () => {
  const events: string[] = [];
  Reflect.set(window, HF_PAGE_PROGRESS_BINDING, () => events.push("progress"));
  const clock = {
    _t: 0,
    get t() {
      return this._t;
    },
    set t(value: number) {
      this._t = value;
      events.push("draw");
    },
  };
  const tl = gsap.timeline({ paused: true });
  tl.fromTo(clock, { t: 0 }, { t: 2, duration: 2, ease: "none" }, 0);
  const timeline = tl as unknown as RuntimeTimelineLike;

  events.length = 0;
  seekGsapTimeline(timeline, 1, true);
  redrawGsapTimelineAt(timeline, 1);

  // One report after each step the runtime takes. The first step holds GSAP's own tween setup and the landing
  // render, whose setter calls vary with GSAP's lazy-render timing (three or four), so only that count is open.
  expect(events.join(",")).toMatch(/^(draw,)+progress,draw,progress,progress,draw,progress$/);
});
