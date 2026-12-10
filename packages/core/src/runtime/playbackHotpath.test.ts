import gsap from "gsap";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCssAdapter } from "./adapters/css";
import { seekGsapTimeline } from "./adapters/gsap";
import { clipsFirstRenderedIn } from "./firstRenderReveal";
import { initSandboxRuntimeModular } from "./init";
import type { RuntimeTimelineChildLike, RuntimeTimelineLike } from "./types";

function buildMultiSceneTimeline(scenes: number, tweensPerScene: number) {
  const root = gsap.timeline({ paused: true });
  for (let s = 0; s < scenes; s++) {
    const scene = gsap.timeline();
    for (let i = 0; i < tweensPerScene; i++) {
      scene.to({ x: 0 }, { x: 100 + i, duration: 0.8 }, (i % 4) * 0.5);
    }
    root.add(scene, s * 2);
  }
  return root;
}

describe("runtime playback hotpath", () => {
  afterEach(() => {
    window.__player?.pause();
    window.__player?.dispose?.();
    delete window.__timelines;
    delete window.__player;
    document.head.replaceChildren();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("seeks the root GSAP timeline once per continuous playing frame while preserving redraw on seek and renderSeek", () => {
    document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0" data-duration="20" data-width="1920" data-height="1080"></div>`;
    const root = buildMultiSceneTimeline(6, 10);
    const totalTimeCalls: Array<{ time: number; suppressEvents?: boolean }> = [];
    const origTotalTime = root.totalTime.bind(root);
    root.totalTime = ((time?: number, suppressEvents?: boolean) => {
      if (time !== undefined) totalTimeCalls.push({ time, suppressEvents });
      return origTotalTime(time as number, suppressEvents);
    }) as typeof root.totalTime;

    vi.stubGlobal("CSS", { escape: (value: string) => value });
    let now = 1000;
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(performance, "now").mockImplementation(() => now);

    window.__timelines = { main: root as unknown as RuntimeTimelineLike };
    initSandboxRuntimeModular();
    window.__player!.play();
    for (const cb of rafQueue.splice(0)) cb(now);

    totalTimeCalls.length = 0;
    for (let f = 1; f <= 10; f++) {
      now += 1000 / 60;
      for (const cb of rafQueue.splice(0)) cb(now);
    }
    expect(totalTimeCalls).toHaveLength(10);
    expect(totalTimeCalls.every((call) => call.suppressEvents === false)).toBe(true);

    window.__player!.pause();
    totalTimeCalls.length = 0;
    window.__player!.seek(2);
    expect(totalTimeCalls).toEqual([
      { time: 2, suppressEvents: false },
      { time: 1.999, suppressEvents: true },
      { time: 2, suppressEvents: true },
    ]);

    totalTimeCalls.length = 0;
    window.__player!.renderSeek(3);
    expect(totalTimeCalls).toEqual([
      { time: 3, suppressEvents: false },
      { time: 2.999, suppressEvents: true },
      { time: 3, suppressEvents: true },
    ]);
  });

  it("caches deferred immediateRender tweens and indexed first-render reveals across frames", () => {
    document.body.innerHTML = `<div id="clip" data-hf-clip-hidden><span id="label"></span></div>`;
    const root = buildMultiSceneTimeline(6, 10);
    const lateScene = gsap.timeline();
    lateScene.to("#label", { opacity: 1, duration: 1 }, 1);
    root.add(lateScene, 2);

    const getChildrenSpy = vi.spyOn(root, "getChildren");
    const structure = { owner: root, version: "1:7" };

    let prev = -Infinity;
    const revealed: string[] = [];
    for (let f = 0; f <= 120; f++) {
      if (f === 2) getChildrenSpy.mockClear();
      const t = f / 30;
      const clips = clipsFirstRenderedIn(
        root as unknown as RuntimeTimelineChildLike,
        prev,
        t,
        structure,
      );
      if (clips && clips.size > 0) revealed.push(...[...clips].map((el) => el.id));
      seekGsapTimeline(root as unknown as RuntimeTimelineLike, t, false, structure);
      prev = t;
    }

    expect(revealed).toEqual(["clip"]);
    expect(getChildrenSpy).not.toHaveBeenCalled();
  });

  it("still replays immediateRender:false tweens whose _startAt is created lazily after first render", () => {
    const target = { x: 0 };
    const tl = gsap.timeline({ paused: true });
    tl.fromTo(target, { x: 10 }, { x: 100, duration: 1, ease: "none", immediateRender: false }, 1);
    const structure = { owner: tl, version: "1:1" };

    seekGsapTimeline(tl as unknown as RuntimeTimelineLike, 0, false, structure);
    expect(target.x).toBe(0);

    seekGsapTimeline(tl as unknown as RuntimeTimelineLike, 1.5, false, structure);
    expect(target.x).toBeCloseTo(55, 5);

    seekGsapTimeline(tl as unknown as RuntimeTimelineLike, 0.5, false, structure);
    seekGsapTimeline(tl as unknown as RuntimeTimelineLike, 1.5, false, structure);
    expect(target.x).toBeCloseTo(55, 5);
  });

  it("skips getComputedStyle on non-animated DOM and targets only stylesheet/inline animation candidates", () => {
    const container = document.createElement("div");
    for (let i = 0; i < 300; i++) {
      const node = document.createElement("div");
      node.className = i === 10 ? "pulse" : i === 20 ? "media-fade" : "plain";
      container.appendChild(node);
    }
    document.body.appendChild(container);

    const gcsSpy = vi.spyOn(window, "getComputedStyle");
    const adapter = createCssAdapter();

    adapter.discover();
    expect(gcsSpy).not.toHaveBeenCalled();

    const style = document.createElement("style");
    style.textContent = `
      .plain { opacity: 1; }
      .pulse { animation: pulse 2s linear; }
      @media all { .media-fade { animation-name: fade; animation-duration: 1s; } }
    `;
    document.head.appendChild(style);
    gcsSpy.mockImplementation((el) => {
      const cls = el.className;
      if (cls === "pulse") {
        return {
          animationName: "pulse",
          animationDuration: "2s",
          animationDelay: "0s",
        } as CSSStyleDeclaration;
      }
      if (cls === "media-fade") {
        return {
          animationName: "fade",
          animationDuration: "1s",
          animationDelay: "0s",
        } as CSSStyleDeclaration;
      }
      return { animationName: "none" } as CSSStyleDeclaration;
    });

    gcsSpy.mockClear();
    adapter.discover();
    expect(gcsSpy).toHaveBeenCalledTimes(2);
    expect(adapter.getAnimationCycleEndSeconds?.()).toBe(2);
  });

  it("falls back to scanning all elements when a stylesheet denies cssRules access", () => {
    const el = document.createElement("div");
    el.className = "remote";
    document.body.appendChild(el);

    const origSheets = Object.getOwnPropertyDescriptor(Document.prototype, "styleSheets");
    Object.defineProperty(document, "styleSheets", {
      configurable: true,
      get: () => [
        {
          disabled: false,
          get cssRules() {
            throw new DOMException("SecurityError");
          },
        },
      ],
    });
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (target) =>
        (target === el
          ? { animationName: "remoteSpin", animationDuration: "3s", animationDelay: "0s" }
          : { animationName: "none" }) as CSSStyleDeclaration,
    );

    try {
      const adapter = createCssAdapter();
      adapter.discover();
      expect(adapter.getAnimationCycleEndSeconds?.()).toBe(3);
    } finally {
      if (origSheets) Object.defineProperty(document, "styleSheets", origSheets);
      else Reflect.deleteProperty(document, "styleSheets");
    }
  });
});
