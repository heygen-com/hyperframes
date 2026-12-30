import gsap from "gsap";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mediaElementTime } from "./mediaClock";
import { initSandboxRuntimeModular } from "./init";
import type { RuntimeTimelineLike } from "./types";
import { STUDIO_MANUAL_EDIT_GESTURE_ATTR } from "../editing/draftMarkers";
import { sourceTimeAt } from "../speedRamp";
import { readElementRateSpec } from "./playbackRate";
import {
  createMockTimeline,
  resetRuntimeFixtureDom,
  stubDuration,
} from "./runtimeSeekFixture.test-helpers";

// Pins where a running runtime places a sub-composition's timeline, against what a fresh load does.
describe("runtime sub-composition placement", () => {
  beforeEach(() => {
    resetRuntimeFixtureDom();
    window.gsap = gsap as unknown as typeof window.gsap;
  });

  afterEach(() => {
    window.__hfRuntimeTeardown?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete window.__player;
    delete window.__playerReady;
    delete window.__hf;
  });

  /** A root with one scene clip at `hostStart`, whose timeline slides `#s` from 0 to 100 over 2 s. */
  function load(hostStart: number | string) {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="10">` +
      `<div id="host" class="clip" data-composition-id="scene" data-start="${hostStart}" data-duration="3">` +
      `<div id="s"></div></div></div>`;
    const scene = gsap
      .timeline({ paused: true })
      .to("#s", { x: 100, duration: 2, ease: "none" }, 0);
    const root = gsap.timeline({ paused: true }).to({}, { duration: 1 }, 0);
    window.__timelines = { main: root, scene } as unknown as Record<string, RuntimeTimelineLike>;
    initSandboxRuntimeModular();
    return { scene, root };
  }

  const shownX = () => Number(gsap.getProperty("#s", "x"));

  it("places the scene at its host's new start when a rebind follows a host move, as a fresh load does", () => {
    const { scene } = load(1);
    window.__player?.seek(5);
    expect(shownX()).toBe(100);

    document.getElementById("host")!.setAttribute("data-start", "4");
    window.__hfForceTimelineRebind?.();

    expect(scene.startTime()).toBe(4);
    expect(shownX()).toBe(50);
    window.__player?.seek(4.5);
    expect(shownX()).toBe(25);
  });

  // fails without the fix: the metadata's root lookup unpaused the scene, which put it at the film's second.
  it.each([
    ["an in-point", 'data-playback-start="4"', 3, 5],
    ["a rate", 'data-playback-rate="2"', 4, 4],
    ["a rate GSAP rounds", 'data-playback-rate="1.5"', 2.7, 1.05],
  ])(
    "keeps a scene with %s at its own second when a video reports its length",
    (_, cut, at, own) => {
      vi.useFakeTimers();
      onTestFinished(() => void vi.useRealTimers());
      document.body.innerHTML =
        `<div data-composition-id="main" data-root="true" data-duration="8">` +
        `<div id="host" class="clip" data-composition-id="scene" data-start="2" data-duration="4" ${cut}>` +
        `<div id="s"></div><video id="v" data-start="0" data-duration="4"></video></div></div>`;
      const scene = gsap
        .timeline({ paused: true })
        .to("#s", { x: 80, duration: 8, ease: "none" }, 0);
      const root = gsap.timeline({ paused: true });
      window.__timelines = { main: root, scene } as unknown as Record<string, RuntimeTimelineLike>;
      initSandboxRuntimeModular();
      window.__player?.seek(at);
      expect(shownX()).toBeCloseTo(own * 10);

      const video = document.querySelector("video")!;
      stubDuration(video, 4);
      video.dispatchEvent(new Event("loadedmetadata"));
      vi.advanceTimersByTime(1000);

      expect(shownX()).toBeCloseTo(own * 10);
      expect(scene.paused()).toBe(true);
    },
  );

  /** A scene at 3 s, played at half rate, whose timeline registers only after the film has loaded. */
  function loadWithLateScene(root?: gsap.core.Timeline) {
    vi.stubGlobal("requestAnimationFrame", () => 0);
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true"><audio data-start="0"></audio>` +
      `<div class="clip" data-composition-id="scene" data-start="3" data-duration="3" data-playback-rate="0.5">` +
      `<div id="s"></div></div></div>`;
    window.__timelines = (root ? { main: root } : {}) as Record<string, RuntimeTimelineLike>;
    initSandboxRuntimeModular();
    return () => {
      const scene = gsap
        .timeline({ paused: true })
        .fromTo("#s", { opacity: 0 }, { opacity: 1, duration: 3, ease: "none" });
      window.__timelines!.scene = scene as unknown as RuntimeTimelineLike;
      return scene;
    };
  }
  const emptyRoot = () => gsap.timeline({ paused: true });

  // fails without the fix: nesting the late scene unpaused it, which put it at the film's second.
  it.each([12, 7])(
    "keeps a sought scene that registered late at its own second when the audio turns out %s s long",
    (seconds) => {
      vi.useFakeTimers();
      onTestFinished(() => void vi.useRealTimers());
      const register = loadWithLateScene(emptyRoot());
      const audio = document.querySelector("audio")!;
      const report = (length: number, event: string) => {
        stubDuration(audio, length);
        audio.dispatchEvent(new Event(event));
        vi.advanceTimersByTime(100);
      };
      report(9, "loadedmetadata");
      const scene = register();
      window.__player?.seek(4.5);
      expect(scene.time()).toBeCloseTo(0.75);

      report(seconds, "durationchange");

      expect(scene.time()).toBeCloseTo(0.75);
      expect(Number(gsap.getProperty("#s", "opacity"))).toBeCloseTo(0.25);
      expect(window.__player?.getDuration()).toBe(seconds);
    },
  );

  it.each([
    ["an empty root", emptyRoot],
    ["a root with its own animation", () => emptyRoot().to({}, { duration: 1 })],
    ["no root timeline", () => undefined],
  ])("keeps a sought scene at its own second when a rebind nests it in %s", (_, root) => {
    const register = loadWithLateScene(root());
    const scene = register();
    window.__player?.seek(4.5);

    window.__hfForceTimelineRebind?.();

    expect(scene.time()).toBeCloseTo(0.75);
    expect(window.__player?.getTime()).toBeCloseTo(4.5);
    // GSAP counts only scenes that are not paused: one resting too soon would stop its parent's clock.
    expect(scene.parent?.time()).toBeCloseTo(4.5);
  });

  // The root counts only scenes that are not paused: one left paused here would stop its clock early.
  it("keeps the film's clock running to its end after another scene moved", () => {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="8">` +
      `<div class="clip" data-composition-id="long" data-start="0" data-duration="8" data-playback-start="1"><div id="s"></div></div>` +
      `<div id="short" class="clip" data-composition-id="short" data-start="1" data-duration="2"><div id="t"></div></div></div>`;
    const long = gsap.timeline({ paused: true }).to("#s", { x: 80, duration: 8, ease: "none" }, 0);
    const short = gsap.timeline({ paused: true }).to("#t", { x: 20, duration: 2 }, 0);
    const root = gsap.timeline({ paused: true });
    window.__timelines = { main: root, long, short } as unknown as Record<
      string,
      RuntimeTimelineLike
    >;
    initSandboxRuntimeModular();
    window.__player?.seek(6);
    document.getElementById("short")!.dataset.start = "2";
    window.__player?.seek(6);
    window.__hfForceTimelineRebind?.();

    window.__player?.seek(7);

    expect(root.time()).toBeCloseTo(7);
    expect(shownX()).toBeCloseTo(80);
  });

  // fails without the fix: a scene that draws in its own onUpdate kept the picture of the film's second.
  it("lets a scene that draws itself draw its own second last", () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="8">` +
      `<div class="clip" data-composition-id="scene" data-start="2" data-duration="4" data-playback-start="4">` +
      `<div id="s"></div><video data-start="0" data-duration="4"></video></div></div>`;
    const drawn: number[] = [];
    const scene = gsap.timeline({ paused: true, onUpdate: () => drawn.push(scene.time()) });
    scene.to("#s", { x: 80, duration: 8, ease: "none" }, 0);
    window.__timelines = { main: gsap.timeline({ paused: true }), scene } as unknown as Record<
      string,
      RuntimeTimelineLike
    >;
    initSandboxRuntimeModular();
    window.__player?.seek(3);
    const video = document.querySelector("video")!;
    stubDuration(video, 4);
    video.dispatchEvent(new Event("loadedmetadata"));
    vi.advanceTimersByTime(1000);
    expect(drawn.at(-1)).toBeCloseTo(5);
  });

  // fails without the fix: a scene's script re-run left the root at 0 after the rebind nested the new timeline.
  it("keeps the playhead when a scene's script re-runs and the rebind nests its new timeline", () => {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="3">` +
      `<div id="host" class="clip" data-composition-id="scene" data-start="0" data-duration="3">` +
      `<div id="s"></div></div></div>`;
    const slide = () =>
      gsap.timeline({ paused: true }).to("#s", { x: 90, duration: 3, ease: "none" }, 0);
    const root = gsap.timeline({ paused: true });
    const scene = slide();
    window.__timelines = { main: root, scene } as unknown as Record<string, RuntimeTimelineLike>;
    initSandboxRuntimeModular();
    window.__player?.seek(1);
    expect(shownX()).toBeCloseTo(30);

    scene.kill();
    gsap.set("#s", { clearProps: "transform" });
    window.__timelines!.scene = slide() as unknown as RuntimeTimelineLike;
    window.__player?.seek(1);
    window.__hfForceTimelineRebind?.();

    expect(root.time()).toBeCloseTo(1);
    expect(shownX()).toBeCloseTo(30);
  });

  it("keeps a playing film where it plays when a scene's script re-runs mid-play", () => {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="3">` +
      `<div id="host" class="clip" data-composition-id="scene" data-start="0" data-duration="3">` +
      `<div id="s"></div></div></div>`;
    const slide = () =>
      gsap.timeline({ paused: true }).to("#s", { x: 90, duration: 3, ease: "none" }, 0);
    const root = gsap.timeline({ paused: true });
    const scene = slide();
    window.__timelines = { main: root, scene } as unknown as Record<string, RuntimeTimelineLike>;
    initSandboxRuntimeModular();
    window.__player?.seek(1);
    window.__player?.play();

    scene.kill();
    window.__timelines!.scene = slide() as unknown as RuntimeTimelineLike;
    window.__hfForceTimelineRebind?.();

    expect(window.__player?.isPlaying()).toBe(true);
    expect(root.time()).toBeCloseTo(window.__player!.getTime(), 1);
  });

  // fails without the fix: with no GSAP on the page, the rebind read time() off a bare registered root.
  it("rebinds a root registered as a bare object on a page without GSAP, without rendering it", () => {
    delete (window as { gsap?: unknown }).gsap;
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="1">` +
      `<div data-composition-id="scene" data-start="0" data-duration="1"></div></div>`;
    window.__timelines = { main: {}, scene: {} } as unknown as Record<string, RuntimeTimelineLike>;
    initSandboxRuntimeModular();

    expect(() => {
      window.__hfForceTimelineRebind?.();
      window.__hfForceTimelineRebind?.();
    }).not.toThrow();
  });

  it("renders the root once at a scene's new end when its re-run shortens it past the playhead", () => {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true">` +
      `<div id="host" class="clip" data-composition-id="scene" data-start="0">` +
      `<div id="s"></div></div></div>`;
    const slide = (duration: number) =>
      gsap.timeline({ paused: true }).to("#s", { x: 90, duration, ease: "none" }, 0);
    const root = gsap.timeline({ paused: true });
    const scene = slide(3);
    window.__timelines = { main: root, scene } as unknown as Record<string, RuntimeTimelineLike>;
    initSandboxRuntimeModular();
    window.__player?.seek(2.5);

    scene.kill();
    gsap.set("#s", { clearProps: "transform" });
    window.__timelines!.scene = slide(2) as unknown as RuntimeTimelineLike;
    window.__hfForceTimelineRebind?.();
    expect(window.__player?.getTime()).toBeCloseTo(2);
    expect(root.time()).toBeCloseTo(2);
    expect(Number(gsap.getProperty("#s", "x"))).toBeCloseTo(90);

    const rendered = vi.spyOn(root, "totalTime");
    window.__hfForceTimelineRebind?.();
    expect(rendered).not.toHaveBeenCalled();
  });

  it("leaves a scene where the root script places it after a re-run, as a fresh load does", () => {
    const { scene } = load(1);
    const root = gsap.timeline({ paused: true }).to({}, { duration: 1 }, 0).add(scene, 2);
    window.__timelines = { main: root, scene } as unknown as Record<string, RuntimeTimelineLike>;
    window.__hfForceTimelineRebind?.();
    expect(scene.startTime()).toBe(2);

    document.getElementById("host")!.setAttribute("data-start", "4");
    window.__hfForceTimelineRebind?.();

    expect(scene.startTime()).toBe(2);
  });

  it("leaves a scene that a script moved into another timeline where that timeline put it", () => {
    const { root, scene } = load(1);
    const holder = gsap.timeline({ paused: true });
    root.add(holder, 0);
    holder.add(scene, 2);

    document.getElementById("host")!.setAttribute("data-start", "4");
    window.__hfForceTimelineRebind?.();

    expect(scene.parent).toBe(holder);
    expect(scene.startTime()).toBe(2);
  });

  it("still moves a runtime-placed scene when the root script placed another one itself", () => {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="10">` +
      // Listed first, so a throw on the script-placed intro would stop the loop before the scene.
      `<div class="clip" data-composition-id="intro" data-start="2.5" data-duration="2"></div>` +
      `<div id="host" class="clip" data-composition-id="scene" data-start="1" data-duration="3"></div></div>`;
    const intro = gsap.timeline({ paused: true }).to({}, { duration: 2 }, 0);
    const scene = gsap.timeline({ paused: true }).to({}, { duration: 3 }, 0);
    const root = gsap.timeline({ paused: true }).to({}, { duration: 1 }, 0).add(intro, 2);
    window.__timelines = { main: root, intro, scene } as unknown as Record<
      string,
      RuntimeTimelineLike
    >;
    initSandboxRuntimeModular();

    document.getElementById("host")!.setAttribute("data-start", "4");
    window.__hfForceTimelineRebind?.();

    expect(scene.startTime()).toBe(4);
    expect(intro.startTime()).toBe(2);
  });

  /** Transport frames on demand; the clock moves a second per frame, past the change-service rate limit. */
  function stubFrames() {
    const frames = new Map<number, FrameRequestCallback>();
    let next = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.set(++next, cb);
      return next;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    return async (count: number) => {
      for (let frame = 1; frame <= count; frame++) {
        now += 1000;
        await Promise.resolve();
        const due = [...frames.values()];
        frames.clear();
        for (const run of due) run(frame * 16);
      }
    };
  }

  /** A root with no timeline of its own around one scene clip, whose timeline slides `#s` from 0 to 100 over 4 s. */
  function loadWithoutRootTimeline(rootMarkup = "", rootLength = ` data-duration="10"`) {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true"${rootLength}>${rootMarkup}` +
      `<div id="host" class="clip" data-composition-id="scene" data-start="1" data-duration="4">` +
      `<div id="s"></div></div></div>`;
    const scene = gsap
      .timeline({ paused: true })
      .to("#s", { x: 100, duration: 4, ease: "none" }, 0);
    window.__timelines = { scene } as unknown as Record<string, RuntimeTimelineLike>;
    initSandboxRuntimeModular();
    return scene;
  }

  it("keeps a nested scene where the playhead left it during a drag when the root has no timeline", async () => {
    const runFrames = stubFrames();
    loadWithoutRootTimeline();
    window.__player?.seek(4);
    expect(shownX()).toBe(75);

    // Every transform GSAP writes while the drag is held, including ones a later write in the same tick hides.
    const shown: string[] = [];
    const writes = new MutationObserver((records) =>
      shown.push(...records.map((r) => r.oldValue ?? "")),
    );
    writes.observe(document.getElementById("s")!, {
      attributes: true,
      attributeFilter: ["style"],
      attributeOldValue: true,
    });
    // A Studio press marks the element; a timing edit then wakes the transport's rebind mid-drag.
    document.getElementById("s")!.setAttribute(STUDIO_MANUAL_EDIT_GESTURE_ATTR, "gesture-1:move");
    document.getElementById("host")!.setAttribute("data-duration", "4");
    await runFrames(30);

    shown.push(
      ...writes.takeRecords().map((r) => r.oldValue ?? ""),
      document.getElementById("s")!.getAttribute("style") ?? "",
    );
    writes.disconnect();
    const xs = shown.map((style) => /translate(?:3d)?\(([-\d.]+)/.exec(style)?.[1]).filter(Boolean);
    expect(xs.length).toBeGreaterThan(0);
    expect(new Set(xs)).toEqual(new Set(["75"]));
  });

  it("keeps a dragged scene where the playhead left it when another scene registers mid-drag", async () => {
    const runFrames = stubFrames();
    loadWithoutRootTimeline(
      `<div id="later" class="clip" data-composition-id="later" data-start="0" data-duration="2"><div id="l"></div></div>`,
    );
    window.__player?.seek(4);
    document.getElementById("s")!.setAttribute(STUDIO_MANUAL_EDIT_GESTURE_ATTR, "gesture-1:move");
    (window.__timelines as Record<string, unknown>).later = gsap
      .timeline({ paused: true })
      .to("#l", { x: 100, duration: 2, ease: "none" }, 0);
    await runFrames(30);

    expect(shownX()).toBe(75);
  });

  it("reports a scene's new length after a script extends it, when the root declares none", async () => {
    const runFrames = stubFrames();
    const scene = loadWithoutRootTimeline("", "");
    await runFrames(3);
    window.__player?.seek(2);
    scene.to({}, { duration: 8 }, 0);
    await runFrames(5);

    expect(window.__player?.getDuration()).toBe(9);
  });

  it("rests a scene's longer animation at its clip's end, where the clip hides", () => {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="10">` +
      `<div id="host" class="clip" data-composition-id="scene" data-start="1" data-duration="2">` +
      `<div id="s"></div></div></div>`;
    let renders = 0;
    const scene = gsap
      .timeline({ paused: true })
      .to("#s", { x: 100, duration: 8, ease: "none", onUpdate: () => renders++ }, 0);
    const root = gsap.timeline({ paused: true }).to({}, { duration: 10 }, 0);
    window.__timelines = { main: root, scene } as unknown as Record<string, RuntimeTimelineLike>;
    initSandboxRuntimeModular();

    window.__player?.seek(2);
    expect(shownX()).toBe(12.5);
    window.__player?.seek(5);
    expect(shownX()).toBe(25);
    expect(getComputedStyle(document.getElementById("host")!).visibility).toBe("hidden");
    renders = 0;
    window.__player?.seek(6);
    expect(renders).toBe(0);
  });

  it("keeps a slow scene with no clip window animating while it shows", () => {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="20">` +
      `<div id="host" data-composition-id="scene" data-playback-rate="0.5">` +
      `<div id="s"></div></div></div>`;
    const scene = gsap
      .timeline({ paused: true })
      .to("#s", { x: 100, duration: 8, ease: "none" }, 0);
    const root = gsap.timeline({ paused: true }).to({}, { duration: 20 }, 0);
    window.__timelines = { main: root, scene } as unknown as Record<string, RuntimeTimelineLike>;
    initSandboxRuntimeModular();

    window.__player?.seek(6);
    window.__player?.seek(12);
    expect(shownX()).toBe(75);
  });

  it("keeps a slow scene Studio stamped animating past its stamp, once the root has grown", () => {
    const parent = window.parent;
    Object.defineProperty(window, "parent", { configurable: true, value: {} });
    try {
      // What Studio leaves after a root extension: the host's discovery stamp still ends at 10 s.
      document.body.innerHTML =
        `<div data-composition-id="main" data-root="true" data-duration="20">` +
        `<div id="host" style="position: absolute" data-composition-id="scene" data-playback-rate="0.5"` +
        ` data-start="0" data-duration="10" data-hf-autostamped="1"><div id="s"></div></div></div>`;
      const scene = gsap
        .timeline({ paused: true })
        .to("#s", { x: 100, duration: 8, ease: "none" }, 0);
      const root = gsap.timeline({ paused: true }).to({}, { duration: 20 }, 0);
      window.__timelines = { main: root, scene } as unknown as Record<string, RuntimeTimelineLike>;
      initSandboxRuntimeModular();

      window.__player?.seek(6);
      window.__player?.seek(12);
      expect(shownX()).toBe(75);
      expect(getComputedStyle(document.getElementById("host")!).visibility).not.toBe("hidden");
    } finally {
      Object.defineProperty(window, "parent", { configurable: true, value: parent });
    }
  });

  it("rests a scene past its clip's end at the clip's end in render, as preview does, replaying no callbacks", () => {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="10">` +
      `<div id="host" class="clip" data-composition-id="scene" data-start="1" data-duration="2">` +
      `<div id="s"></div></div></div>`;
    let callbacks = 0;
    const scene = gsap.timeline({ paused: true }).to(
      "#s",
      {
        x: 100,
        duration: 8,
        ease: "none",
        onUpdate: () => callbacks++,
        onComplete: () => callbacks++,
      },
      0,
    );
    const root = gsap.timeline({ paused: true }).to({}, { duration: 10 }, 0);
    window.__timelines = { main: root, scene } as unknown as Record<string, RuntimeTimelineLike>;
    initSandboxRuntimeModular();

    window.__player?.renderSeek(9.1);
    expect(shownX()).toBe(25);
    callbacks = 0;
    window.__player?.renderSeek(9.2);
    window.__player?.renderSeek(9.3, { suppressEvents: true });
    expect(callbacks).toBe(0);
  });

  it("keeps the scene in one root after a tween first renders, when the root's own timeline is empty", async () => {
    const runFrames = stubFrames();
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="10">` +
      `<div id="host" class="clip" data-composition-id="scene" data-start="1" data-duration="9">` +
      `<div id="s"></div></div></div>`;
    const scene = gsap
      .timeline({ paused: true })
      .fromTo("#s", { x: -100 }, { x: 0, duration: 0.5, ease: "none" }, 0.5)
      .to({}, { duration: 9 }, 0);
    const root = gsap.timeline({ paused: true });
    window.__timelines = { main: root, scene } as unknown as Record<string, RuntimeTimelineLike>;
    initSandboxRuntimeModular();
    window.__player?.seek(1.2);
    const bound = scene.parent;

    window.__player?.seek(3);
    await runFrames(6);

    expect(scene.parent).toBe(bound);
    expect(shownX()).toBe(0);
  });

  it("binds a root timeline that registers after the runtime started on its children", async () => {
    const runFrames = stubFrames();
    loadWithoutRootTimeline(`<div id="r"></div>`);
    const root = gsap
      .timeline({ paused: true })
      .to("#r", { x: 100, duration: 10, ease: "none" }, 0);
    (window.__timelines as Record<string, unknown>).main = root;
    await runFrames(30);

    window.__player?.seek(5);
    expect(Number(gsap.getProperty("#r", "x"))).toBe(50);
    expect(shownX()).toBe(100);
  });

  it("places a scene at its host's new start on a rebind when the root has no timeline", () => {
    const scene = loadWithoutRootTimeline();
    document.getElementById("host")!.setAttribute("data-start", "4");
    window.__hfForceTimelineRebind?.();

    expect(scene.startTime()).toBe(4);
    window.__player?.seek(5);
    expect(shownX()).toBe(25);
  });

  it("leaves an unmoved scene in place on a rebind, whatever its start rounds to", () => {
    const { root, scene } = load("0.33333333");
    const remove = vi.spyOn(root, "remove");

    window.__hfForceTimelineRebind?.();

    expect(remove).not.toHaveBeenCalledWith(scene);
  });

  /** What Studio's split writes for a 12 s scene cut at 5 s and 9 s, each half mounting its own copy. */
  function loadSplitScene() {
    const videos = [
      ["v1", 0, 1],
      ["v2", 4, 5],
      ["v3", 8, 2],
    ]
      .map(
        ([name, start, mediaStart]) =>
          `<video class="${name}" data-start="${start}" data-duration="4" data-media-start="${mediaStart}"></video>`,
      )
      .join("");
    const hosts = [
      ["scene", 0, 5, 0],
      ["scene-split", 5, 4, 5],
      ["scene-split-split", 9, 3, 9],
    ]
      .map(
        ([id, start, duration, inPoint]) =>
          `<div id="${id}" class="clip" data-composition-id="${id}" data-composition-file="compositions/scene.html" ` +
          `data-start="${start}" data-duration="${duration}" data-playback-start="${inPoint}"><div>${videos}</div></div>`,
      )
      .join("");
    mountInRoot(hosts);
  }

  /** A 12 s root around `markup`; every video's source runs `sourceSeconds` and has not been seeked (-1). */
  function mountInRoot(markup: string, sourceSeconds = 30) {
    document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-duration="12">${markup}</div>`;
    for (const video of document.querySelectorAll("video")) {
      stubDuration(video, sourceSeconds);
      Object.defineProperty(video, "currentTime", {
        value: -1,
        writable: true,
        configurable: true,
      });
      video.play = vi.fn(() => Promise.resolve());
      video.pause = vi.fn();
    }
    window.__timelines = { main: createMockTimeline(12) };
    initSandboxRuntimeModular();
  }

  /** The half after a split at 5 s: it starts at 5 with in-point 5, so scene time t plays at t. */
  function loadSecondHalf(inner: string, sourceSeconds?: number) {
    mountInRoot(
      `<div class="clip" data-composition-id="half" data-composition-file="compositions/scene.html" ` +
        `data-start="5" data-duration="7" data-playback-start="5"><div>${inner}</div></div>`,
      sourceSeconds,
    );
  }

  const video = (id: string) => document.getElementById(id) as HTMLVideoElement;

  const sourceTimeOf = (host: string, video: string) =>
    document.querySelector<HTMLVideoElement>(`#${host} .${video}`)!.currentTime;

  it("shifts a split scene's videos by each half's in-point and cuts them to that half", () => {
    loadSplitScene();
    window.__player?.renderSeek(4.5);
    expect(sourceTimeOf("scene", "v2")).toBe(mediaElementTime(5.5));
    // The second half's v2 lands at 4-8 but is cut until that half starts at 5.
    expect(sourceTimeOf("scene-split", "v2")).toBe(-1);

    window.__player?.renderSeek(5);
    expect(sourceTimeOf("scene-split", "v2")).toBe(mediaElementTime(6));
    window.__player?.renderSeek(8.5);
    expect(sourceTimeOf("scene-split", "v3")).toBe(mediaElementTime(2.5));
    window.__player?.renderSeek(10);
    expect(sourceTimeOf("scene-split-split", "v3")).toBe(mediaElementTime(4));
  });

  it("lets a scene's video play past a shorter root animation when the root authors no length", () => {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true">` +
      `<div class="clip" data-composition-id="scene" data-composition-file="compositions/scene.html" data-start="0" data-duration="10">` +
      `<video id="long" data-start="0" data-duration="10"></video></div></div>`;
    stubDuration(video("long"), 10);
    Object.defineProperty(video("long"), "currentTime", { value: -1, writable: true });
    video("long").play = vi.fn(() => Promise.resolve());
    video("long").pause = vi.fn();
    // The root's own timeline is a 2 s title fade.
    window.__timelines = { main: createMockTimeline(2) };
    initSandboxRuntimeModular();

    const at = (t: number) => (window.__player?.renderSeek(t), video("long").currentTime);
    expect([at(1), at(5), at(8)]).toEqual([1, 5, 8].map(mediaElementTime));
  });

  it("keeps a scene trimmed to 3 s driving its 6 s file past the trim, as before in-points", () => {
    mountInRoot(
      `<div id="scene" class="clip" data-composition-id="scene" data-composition-file="compositions/scene.html" ` +
        `data-start="2" data-duration="3" data-playback-start="0">` +
        `<div data-composition-id="scene" data-duration="6"><video id="body" data-start="0"></video></div></div>`,
    );
    window.__player?.renderSeek(6);
    expect(video("body").currentTime).toBe(mediaElementTime(4));
  });

  it("cuts a split half that has no id at its own end, not its file's", () => {
    // Studio's split of a host without an id: the half is found by its composition attributes.
    mountInRoot(
      `<div class="clip" data-composition-file="compositions/scene.html" data-start="5" data-duration="4" ` +
        `data-playback-start="5"><div data-composition-id="scene" data-duration="12">` +
        `<video id="late" data-start="8" data-duration="4"></video></div></div>`,
    );
    window.__player?.renderSeek(8.5);
    expect(video("late").currentTime).toBe(mediaElementTime(0.5));
    window.__player?.renderSeek(10);
    expect(video("late").currentTime).toBe(mediaElementTime(0.5));
  });

  it("keeps a video in a composition nested inside the half silent until the half starts", () => {
    loadSecondHalf(
      `<div data-composition-id="inner" data-composition-file="compositions/inner.html" data-start="0" data-duration="12">` +
        `<video id="deep" data-start="0" data-duration="12"></video></div>`,
    );
    window.__player?.renderSeek(1);
    expect(video("deep").currentTime).toBe(-1);
    window.__player?.renderSeek(6);
    expect(video("deep").currentTime).toBe(mediaElementTime(6));
  });

  it("loops a straddling clip over its whole file, not from the cut", () => {
    loadSecondHalf(
      `<video id="loop" loop data-start="2" data-duration="10" data-media-start="0"></video>`,
      4,
    );
    const at = (t: number) => (window.__player?.renderSeek(t), video("loop").currentTime);
    expect([at(5), at(6), at(7.5)]).toEqual([3, 0, 1.5].map(mediaElementTime));
  });

  it("follows a straddling clip's speed ramp from the clip's own start", () => {
    const ramp = JSON.stringify({
      version: 1,
      lanes: [
        {
          target: "rate",
          points: [
            { t: 0, v: 1 },
            { t: 8, v: 2 },
          ],
        },
      ],
    });
    loadSecondHalf(
      `<video id="ramp" data-start="2" data-duration="8" data-automation='${ramp}'></video>`,
    );
    window.__player?.renderSeek(7);
    expect(video("ramp").currentTime).toBeCloseTo(
      mediaElementTime(sourceTimeAt(readElementRateSpec(video("ramp")), 5)),
      6,
    );
  });

  it("times a straddling clip's fade-out from the clip's own end", () => {
    loadSecondHalf(`<video id="fade" data-start="4" data-duration="4" data-fade-out="2"></video>`);
    window.__player?.renderSeek(7);
    expect(video("fade").volume).toBeCloseTo(0.5, 6);
  });

  it("times a straddling clip's fade-in from the clip's own start", () => {
    loadSecondHalf(`<video id="fade" data-start="4" data-duration="4" data-fade-in="2"></video>`);
    window.__player?.renderSeek(5);
    expect(video("fade").volume).toBeCloseTo(0.5, 6);
  });
});

// The producer's tween-batching stub registers stand-ins: the same methods on another object, the timeline behind it.
function standIn(real: gsap.core.Timeline): RuntimeTimelineLike {
  const proxy: Record<string, unknown> = { __hfIsProxy: true, __hfReal: real };
  const unwrap = (arg: unknown) => (arg as { __hfReal?: unknown } | null)?.__hfReal ?? arg;
  for (let o: object | null = real; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const key of Object.getOwnPropertyNames(o)) {
      const method = (real as unknown as Record<string, unknown>)[key];
      if (key === "constructor" || key in proxy || typeof method !== "function") continue;
      proxy[key] = (...args: unknown[]) => {
        const out = (method as (...a: unknown[]) => unknown).apply(real, args.map(unwrap));
        return out === real ? proxy : out;
      };
    }
  }
  return proxy as unknown as RuntimeTimelineLike;
}

describe("runtime placement of timelines registered as stand-ins", () => {
  beforeEach(() => {
    resetRuntimeFixtureDom();
    window.gsap = gsap as unknown as typeof window.gsap;
  });

  afterEach(() => {
    window.__hfRuntimeTeardown?.();
    vi.restoreAllMocks();
    delete window.__player;
    delete window.__playerReady;
    delete window.__hf;
  });

  // A card flies in at 0.5 s, its from-vars showing it, hidden from 0 by a fromTo authored after it.
  function cardScene(card: Element | object) {
    const scene = gsap.timeline({ paused: true });
    scene.fromTo(card, { x: -600, opacity: 1 }, { x: 0, duration: 0.34 }, 0.5);
    scene.fromTo([card], { opacity: 0 }, { opacity: 0, duration: 0.01 }, 0);
    return scene;
  }

  it("keeps a scene's fly-in on every rendered frame under an empty root, as playback does", () => {
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-duration="2">` +
      `<div class="clip" data-composition-id="scene" data-start="0" data-duration="2">` +
      `<div id="card"></div></div></div>`;
    const card = document.getElementById("card")!;
    const scene = cardScene(card);
    window.__timelines = {
      main: standIn(gsap.timeline({ paused: true })),
      scene: standIn(scene),
    };
    initSandboxRuntimeModular();
    const played = { x: 0, opacity: 0 };
    const playedScene = cardScene(played);
    for (let frame = 0; frame <= 30; frame++) {
      playedScene.totalTime(frame / 30);
      window.__player?.renderSeek(frame / 30, { suppressEvents: true });
      expect(card.style.opacity, `frame ${frame}`).toBe(String(played.opacity));
    }
  });
});
