import { afterEach, expect, it, vi } from "vitest";
import gsap from "gsap";
import { initSandboxRuntimeModular } from "./init";
import type { RuntimeTimelineLike } from "./types";

// Importing gsap installs it on window; a test opts in by setting window.gsap itself.
delete window.gsap;

afterEach(() => {
  window.__hfRuntimeTeardown?.();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function mount() {
  document.body.innerHTML =
    `<div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="4" data-width="640" data-height="360">` +
    `<div id="box" class="clip" data-start="0" data-duration="4"></div></div>`;
  const tl = gsap.timeline({ paused: true });
  tl.fromTo("#box", { width: 200 }, { width: 800, duration: 4, ease: "none" }, 0);
  window.__timelines = { main: tl as unknown as RuntimeTimelineLike };
  const parent = window.parent;
  Object.defineProperty(window, "parent", { configurable: true, value: {} });
  try {
    initSandboxRuntimeModular();
  } finally {
    Object.defineProperty(window, "parent", { configurable: true, value: parent });
  }
  return tl;
}

it("counts every redraw of the page, a seek to the time it already shows included", () => {
  mount();
  const redraws = () => window.__hf?.redraws ?? 0;

  window.__player?.seek(2);
  const afterSeek = redraws();
  window.__player?.seek(2);
  expect(redraws()).toBe(afterSeek + 1);
  window.__player?.renderSeek(3);
  expect(redraws()).toBe(afterSeek + 2);
});

it("reads the full timeline once per capture and sees a callback added between seeks", () => {
  const tl = mount();
  for (let i = 0; i < 500; i++) tl.to({ x: 0 }, { x: 1, duration: 1 }, i / 200);
  const seek = (t: number) => window.__player!.renderSeek(t);
  seek(0.25);
  const read = vi.spyOn(tl, "getChildren");
  seek(0.5);
  const walks = read.mock.calls.filter(
    ([nested, tweens, timelines]) => nested && tweens && timelines,
  );
  expect(walks).toHaveLength(1);
  const call = vi.fn();
  tl.call(call, [], 0.75);
  seek(1);
  expect(call).toHaveBeenCalledOnce();
  seek(0.5);
  expect(call).toHaveBeenCalledTimes(2);
  expect(document.getElementById("box")!.style.width).toBe("275px");
});

it("draws a tween added in a seek callback and skips the tween it removed", () => {
  const tl = mount();
  const box = document.getElementById("box")!;
  box.style.height = "10px";
  const removed = gsap.to(box, { height: 510, duration: 1, ease: "none" });
  tl.add(removed, 1.25);
  let added: gsap.core.Animation | undefined;
  tl.to(
    {},
    {
      duration: 1,
      onStart() {
        tl.remove(removed);
        tl.to(box, { height: 110, duration: 1, ease: "none" }, 1);
        added = tl.recent();
      },
    },
    1,
  );
  window.__player!.renderSeek(0.25);
  const read = vi.spyOn(tl, "getChildren");
  window.__player!.renderSeek(1.5);
  expect(box.style.height).toBe("60px");
  const full = read.mock.calls.findIndex(
    ([nested, tweens, timelines]) => nested && tweens && timelines,
  );
  const descendants = read.mock.results[full]?.value;
  expect(added).toBeDefined();
  expect(descendants).toContain(added);
  expect(descendants).not.toContain(removed);
});
