import { afterEach, expect, it, vi } from "vitest";
import gsap from "gsap";
import { initSandboxRuntimeModular } from "./init";
import type { RuntimeTimelineLike } from "./types";

// Importing gsap installs it on window; a test opts in by setting window.gsap itself.
delete window.gsap;

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

it("does not redraw a setter-driven scene during page load beyond its own starting state", async () => {
  document.body.innerHTML =
    `<div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="6" data-width="1920" data-height="1080">` +
    [0, 1, 2]
      .map(
        (index) =>
          `<div id="slot-${index + 1}" class="clip" data-composition-id="scene-${index + 1}" data-start="${index * 2}" data-duration="2" data-width="1920" data-height="1080"></div>`,
      )
      .join("") +
    `</div>`;

  window.gsap = gsap as unknown as typeof window.gsap;
  const draws: string[] = [];
  const timelines: Record<string, RuntimeTimelineLike> = {};
  for (let index = 1; index <= 3; index++) {
    const clock = {
      _t: 0,
      get t() {
        return this._t;
      },
      set t(value: number) {
        this._t = value;
        draws.push(`scene-${index}@${value}`);
      },
    };
    const timeline = gsap.timeline({ paused: true });
    timeline.fromTo(clock, { t: 0 }, { t: 2, duration: 2, ease: "none" }, 0);
    timelines[`scene-${index}`] = timeline as unknown as RuntimeTimelineLike;
  }
  timelines.main = gsap.timeline({ paused: true }) as unknown as RuntimeTimelineLike;
  window.__timelines = timelines;

  // Each scene's own fromTo renders its starting state once while it is authored.
  const authoredDraws = draws.length;
  expect(authoredDraws).toBe(3);

  initSandboxRuntimeModular();
  await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  window.__hfRuntimeTeardown?.();

  expect(draws.slice(authoredDraws)).toEqual([]);
});
