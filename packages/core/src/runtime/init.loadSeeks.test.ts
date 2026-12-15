import { afterEach, expect, it, vi } from "vitest";
import gsap from "gsap";
import { initSandboxRuntimeModular } from "./init";
import type { RuntimeTimelineLike } from "./types";

// Importing gsap installs it on window; a test opts in by setting window.gsap itself.
delete window.gsap;

afterEach(() => {
  document.body.innerHTML = "";
  vi.useRealTimers();
});

// #10287: each discover call re-seeked GSAP to the time it already showed, redrawing a slow canvas again.
it("redraws a setter-driven scene once on bind and once on its first discover, not on every discover", async () => {
  vi.useFakeTimers();
  document.body.innerHTML = `<div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="2" data-width="640" data-height="360"></div>`;
  const drawn: number[] = [];
  const clock = {
    _t: 0,
    get t() {
      return this._t;
    },
    set t(value: number) {
      this._t = value;
      drawn.push(value);
    },
  };
  const tl = gsap.timeline({ paused: true });
  tl.fromTo(clock, { t: 0 }, { t: 2, duration: 2, ease: "none" }, 0);
  window.__timelines = { main: tl as unknown as RuntimeTimelineLike };
  const parent = window.parent;
  Object.defineProperty(window, "parent", { configurable: true, value: {} });
  try {
    initSandboxRuntimeModular();
  } finally {
    Object.defineProperty(window, "parent", { configurable: true, value: parent });
  }
  await vi.advanceTimersByTimeAsync(2_000);
  // A redraw pass at 0 s steps to 1 ms and back, so each pass draws 0.001 once.
  expect(drawn.filter((time) => time === 0.001)).toHaveLength(2);
});
