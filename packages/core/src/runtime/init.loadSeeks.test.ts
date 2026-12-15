import { afterEach, expect, it, vi } from "vitest";
import gsap from "gsap";
import { initSandboxRuntimeModular } from "./init";
import type { RuntimeTimelineLike } from "./types";

// Importing gsap installs it on window; a test opts in by setting window.gsap itself.
delete window.gsap;

afterEach(() => {
  window.__hfRuntimeTeardown?.();
  document.body.innerHTML = "";
  delete window.__hf;
  delete window.__timelines;
  vi.useRealTimers();
});

async function boot(tl: gsap.core.Timeline): Promise<void> {
  window.__timelines = { main: tl as unknown as RuntimeTimelineLike };
  const parent = window.parent;
  Object.defineProperty(window, "parent", { configurable: true, value: {} });
  try {
    initSandboxRuntimeModular();
  } finally {
    Object.defineProperty(window, "parent", { configurable: true, value: parent });
  }
  await vi.advanceTimersByTimeAsync(2_000);
}

const ROOT = `<div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="2" data-width="640" data-height="360"></div>`;

// #10287: each discover call re-seeked GSAP to the time it already showed, redrawing a slow canvas again.
it("redraws a setter-driven scene once on bind and once on its first discover, not on every discover", async () => {
  vi.useFakeTimers();
  document.body.innerHTML = ROOT;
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
  await boot(tl);
  // A redraw pass at 0 s steps to 1 ms and back, so each pass draws 0.001 once.
  expect(drawn.filter((time) => time === 0.001)).toHaveLength(2);
});

it("draws what a build hold adds at the current time once the hold releases", async () => {
  vi.useFakeTimers();
  document.body.innerHTML = ROOT;
  let release = () => {};
  window.__hf = {
    ...window.__hf,
    buildReady: { scene: new Promise<void>((done) => (release = done)) },
  };
  const target = { v: 0 };
  const tl = gsap.timeline({ paused: true });
  tl.to({}, { duration: 2 }, 0);
  await boot(tl);
  tl.set(target, { v: 7 }, 0);
  release();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(window.__renderReady).toBe(true);
  expect(target.v).toBe(7);
});
