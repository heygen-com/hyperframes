import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import gsap from "gsap";
import { initSandboxRuntimeModular } from "./init";
import type { RuntimeTimelineLike } from "./types";

beforeAll(() => vi.stubGlobal("CSS", { escape: (value: string) => value }));
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  document.body.innerHTML = "";
});

const LAST = 60;

/** Where the title of a nested scene stands in each frame a render worker draws that starts at `first`. */
function titlePlaces(first: number): number[] {
  document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0" data-duration="4" data-width="640" data-height="360">
    <div id="scene" data-composition-id="scene" data-start="0" data-duration="4"><h1 id="title"></h1></div></div>`;
  gsap.ticker.frame++; // a page GSAP has not ticked on yet
  const title = document.getElementById("title")!;
  const scene = gsap.timeline({ paused: true });
  scene
    .to(
      title,
      {
        keyframes: [
          { x: 100, duration: 0.5 },
          { x: 20, duration: 0.5 },
        ],
      },
      0.2,
    )
    .from(title, { x: 300, duration: 0.5 }, 1.4);
  const timelines = { main: gsap.timeline({ paused: true }), scene };
  window.__timelines = timelines as unknown as Record<string, RuntimeTimelineLike>;
  initSandboxRuntimeModular();
  return Array.from({ length: LAST - first }, (_, i) => {
    window.__player?.renderSeek((first + i) / 30);
    return Math.round(Number(gsap.getProperty(title, "x")));
  });
}

it("draws a frame the same wherever the worker that draws it starts", () => {
  const wanted = titlePlaces(0);
  const starts = Array.from({ length: LAST - 1 }, (_, i) => i + 1);
  expect(
    starts.filter((first) => titlePlaces(first).join() !== wanted.slice(first).join()),
  ).toEqual([]);
});

it("plays a page whose registry holds timelines from another library", () => {
  const parent = { getChildren: () => [null, { vars: {}, timeline: parent }] };
  const broken = {
    getChildren: () => {
      throw new Error("no children");
    },
  };
  document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0" data-duration="4"></div>`;
  const timelines = {
    main: gsap.timeline({ paused: true }),
    parent,
    broken,
    odd: { getChildren: () => 1 },
  };
  window.__timelines = timelines as unknown as Record<string, RuntimeTimelineLike>;
  expect(initSandboxRuntimeModular).not.toThrow();
});
