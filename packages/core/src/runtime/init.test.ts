import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mediaElementTime } from "./mediaClock";
import { readFileSync } from "node:fs";
import { initSandboxRuntimeModular, installFlatGsapTransforms } from "./init";
import {
  hideTimedClipsUntilFirstPass,
  revealTimedClipsAfterFirstPass,
  SKIPPED_CLIP,
} from "./timedClipHide";
import { applyAuthoredTiming, STUDIO_PREVIEW_MARK_META } from "../studioPreviewMark";
import { runtimeProtocolMetadata } from "./protocol";
import { collectRuntimeTimelinePayload } from "./timeline";
import { TYPEGPU_PRESENT_HEARTBEAT_MS } from "./adapters/typegpu";
import { WebAudioTransport } from "./webAudioTransport";
import { bytesOfSource } from "./preloadMedia";
import { hasPendingSeekCompletion, registerSeekCompletion } from "./adapters/seek-dispatch";
import type { RuntimeTimelineChildLike, RuntimeTimelineLike } from "./types";
import {
  registerRuntimeDataHandler,
  resetRuntimeDataForTests,
  setRuntimeData,
} from "./runtimeData";
import gsap from "gsap";

// Importing gsap installs it on window; a test opts in by setting window.gsap itself.
delete window.gsap;
// A sleeping ticker wakes on the next tween with the frame function then installed, and under a synchronous stub
// it requests its next tick inside the current one forever. Kept awake, it stays on the timer it started with.
gsap.config({ autoSleep: 0 });

it("schedules WebAudio element gain from author volume without bridge volume", () => {
  const source = readFileSync("src/runtime/init.ts", "utf8");
  expect(source).not.toMatch(/vol\s*\*\s*state\.bridgeVolume/);
});

// The page log crosses into the host as text, so it must be one string.
function loggedRuntimeFps(infoSpy: { mock: { calls: unknown[][] } }): unknown {
  const prefix = "[hyperframes] render runtime fps ";
  const call = infoSpy.mock.calls.find(([message]) => String(message).startsWith(prefix));
  expect(call).toHaveLength(1);
  return JSON.parse(String(call?.[0]).slice(prefix.length));
}

function createMockTimeline(duration: number): RuntimeTimelineLike {
  const state = { time: 0, paused: true, duration };
  return {
    play: () => {
      state.paused = false;
    },
    pause: () => {
      state.paused = true;
    },
    seek: (time?: number) => {
      if (time !== undefined) state.time = time;
      return state.time;
    },
    totalTime: (time?: number) => {
      if (time !== undefined) state.time = time;
      return state.time;
    },
    time: () => state.time,
    duration: () => state.duration,
    add: () => {},
    paused: (value?: boolean) => {
      if (typeof value === "boolean") {
        state.paused = value;
      }
      return state.paused;
    },
    timeScale: () => {},
    set: () => {},
    getChildren: () => [],
  };
}

type MockTimelineChild = RuntimeTimelineChildLike & {
  totalDuration: () => number;
  timeScale: () => number;
};

// Mirrors GSAP: a tween's duration() is one iteration, its totalDuration() counts the repeats.
function mockTween(start: number, duration: number, repeat = 0, data?: unknown): MockTimelineChild {
  return {
    startTime: () => start,
    duration: () => duration,
    totalDuration: () => duration * (repeat + 1),
    timeScale: () => 1,
    data,
  };
}

// Mirrors GSAP: a timeline ends where its last child's repeats end, in the timeline's time.
function endOfChildren(children: MockTimelineChild[]): number {
  return Math.max(
    0,
    ...children.map((c) => (c.startTime?.() ?? 0) + c.totalDuration() / c.timeScale()),
  );
}

function mockNestedTimeline(
  start: number,
  timeScale: number,
  children: MockTimelineChild[],
): MockTimelineChild {
  const duration = endOfChildren(children);
  return {
    startTime: () => start,
    duration: () => duration,
    totalDuration: () => duration,
    timeScale: () => timeScale,
    getChildren: () => children,
  };
}

function createMockTimelineOf(children: MockTimelineChild[]): RuntimeTimelineLike {
  return { ...createMockTimeline(endOfChildren(children)), getChildren: () => children };
}

function createPaddableMockTimeline(duration: number): RuntimeTimelineLike {
  const children = duration > 0 ? [mockTween(0, duration)] : [];
  const timeline = createMockTimelineOf(children) as RuntimeTimelineLike & {
    to: (
      _target: object,
      vars: { duration: number; data?: unknown },
      position?: number,
    ) => RuntimeTimelineLike;
  };
  timeline.duration = () => endOfChildren(children);
  // Mirrors GSAP: an omitted position appends at the current end, and to() returns the timeline.
  timeline.to = (_target, vars, position) => {
    children.push(
      mockTween(
        position ?? endOfChildren(children),
        Math.max(0, Number(vars.duration) || 0),
        0,
        vars.data,
      ),
    );
    return timeline;
  };
  return timeline;
}

function createManualRaf() {
  let now = 0;
  let nextId = 0;
  const callbacks = new Map<number, FrameRequestCallback>();
  return {
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      nextId += 1;
      callbacks.set(nextId, callback);
      return nextId;
    },
    cancelAnimationFrame: (id: number) => {
      callbacks.delete(id);
    },
    step: (milliseconds: number) => {
      now += milliseconds;
      const pending = Array.from(callbacks.entries());
      callbacks.clear();
      for (const [, callback] of pending) {
        callback(now);
      }
    },
    now: () => now,
  };
}

function withStudioIframe(run: () => void): void {
  const originalParent = window.parent;
  Object.defineProperty(window, "parent", {
    configurable: true,
    value: {},
  });
  try {
    run();
  } finally {
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: originalParent,
    });
  }
}

describe("initSandboxRuntimeModular", () => {
  const originalRequestAnimationFrame = window.requestAnimationFrame;
  const originalCancelAnimationFrame = window.cancelAnimationFrame;

  beforeEach(() => {
    resetRuntimeDataForTests();
    document.body.innerHTML = "";
    (globalThis as typeof globalThis & { CSS?: { escape?: (value: string) => string } }).CSS ??= {};
    globalThis.CSS.escape ??= (value: string) => value;
    window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = (() => {}) as typeof window.cancelAnimationFrame;
  });

  it.each([
    ["2x", 5],
    ["0x2", 10],
  ])("derives a native-parsed natural media window for rate %s", (rate, expected) => {
    document.body.innerHTML = `<div data-composition-id="main" data-root="true"><video data-start="0" data-playback-rate="${rate}"></video></div>`;
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "duration", { value: 10, configurable: true });
    window.__timelines = {};
    initSandboxRuntimeModular();
    expect(window.__player?.getDuration()).toBe(expected);
  });

  it.each([10, 11])(
    "preserves a known zero natural media window at source EOF (start=%s)",
    (start) => {
      document.body.innerHTML = `<div data-composition-id="main" data-root="true"><video data-start="0" data-media-start="${start}"></video></div>`;
      const video = document.querySelector("video")!;
      Object.defineProperty(video, "duration", { value: 10, configurable: true });
      window.__timelines = {};
      initSandboxRuntimeModular();
      expect(window.__player?.getDuration()).toBe(0);
    },
  );

  it("keeps a boosted clip legal on the element when the bridge sets volume", () => {
    // `data-volume` may hold up to 12 dB of authored gain. `el.volume` is
    // spec-pinned to [0,1] and THROWS outside it, so assigning the product raw
    // aborted the loop — every element after the boosted one kept its old
    // volume, and the bridge's own state said otherwise.
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true">` +
      `<audio data-start="0" data-volume="3.98"></audio>` +
      `<audio data-start="0" data-volume="0.5"></audio>` +
      `</div>`;
    window.__timelines = {};
    initSandboxRuntimeModular();

    const [boosted, quiet] = Array.from(document.querySelectorAll("audio"));
    if (!boosted || !quiet) throw new Error("expected both clips");
    // Sentinels, so the assertions cannot be satisfied by what the runtime
    // already applied while starting up.
    boosted.volume = 0.2;
    quiet.volume = 0.1;

    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { source: "hf-parent", type: "control", action: "set-volume", volume: 1 },
      }),
    );

    expect(boosted.volume).toBe(1);
    // The clip after the boosted one is what a throw mid-loop strands.
    expect(quiet.volume).toBeCloseTo(0.5, 5);
  });

  afterEach(() => {
    window.__hfRuntimeTeardown?.();
    resetRuntimeDataForTests();
    document.body.innerHTML = "";
    // The runtime sizes html/body from the root, so an init'd test would
    // otherwise leave inline dimensions behind for the next one.
    document.documentElement.removeAttribute("style");
    document.body.removeAttribute("style");
    window.__timelines = {} as Record<string, RuntimeTimelineLike>;
    delete window.__player;
    delete window.__playerReady;
    delete window.__renderReady;
    delete (window as { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown }).__HF_EXPORT_RENDER_SEEK_CONFIG;
    delete window.__HF_REPLAY_SKIPPED_FRAMES;
    delete window.__hfTimelinesBuilding;
    delete (window as { THREE?: unknown }).THREE;
    delete (window as { __hfAutoNoopRegistered?: boolean }).__hfAutoNoopRegistered;
    delete window.__hf;
    delete window.gsap;
    vi.restoreAllMocks();
    vi.useRealTimers();
    window.requestAnimationFrame = originalRequestAnimationFrame;
    window.cancelAnimationFrame = originalCancelAnimationFrame;
  });

  /**
   * `data-volume` is an authoring GAIN up to `MAX_AUDIO_GAIN` (12 dB ~ 3.98) —
   * `HTMLMediaElement.volume` accepts only 0..1. The bridge clamps its own
   * argument, but the PRODUCT `clipVolume * volume` was assigned unclamped, so a
   * clip authored above unity threw
   * `IndexSizeError: The volume provided (2.42103) is outside the range [0, 1]`
   * (2.42103 is the +7.68 dB fader stop) — and the throw aborted the loop, so
   * every media element after it kept its old volume too.
   */
  it("clamps the native volume of an over-unity clip instead of throwing", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const loud = document.createElement("audio");
    loud.setAttribute("data-start", "0");
    loud.setAttribute("data-duration", "10");
    loud.setAttribute("data-volume", "2.42103");
    loud.load = () => {};
    root.appendChild(loud);
    // Second element proves the throw took the whole sweep down with it, not just
    // the offending clip.
    const quiet = document.createElement("audio");
    quiet.setAttribute("data-start", "0");
    quiet.setAttribute("data-duration", "10");
    quiet.setAttribute("data-volume", "0.5");
    quiet.load = () => {};
    root.appendChild(quiet);

    window.__timelines = { main: createMockTimeline(10) };
    initSandboxRuntimeModular();

    const errors: string[] = [];
    const onError = (e: ErrorEvent) => errors.push(String(e.message ?? e.error));
    window.addEventListener("error", onError);
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { source: "hf-parent", type: "control", action: "set-volume", volume: 1 },
      }),
    );
    window.removeEventListener("error", onError);
    expect(errors).toEqual([]);
  });

  /**
   * The runtime stamps `data-start`/`data-duration` on every id'd child of the
   * composition root so a blank canvas still shows selectable rows. An
   * `<hf-audio-group>` is a mixer BUS, not a clip: stamping it put it in
   * `__clipManifest` as a full-duration element, which the studio drew as an
   * ordinary clip row above the real group header — draggable, trimmable, and
   * deletable, and deleting it takes the bus (so the group's FX rack) with it.
   */
  it("does not stamp timing onto an <hf-audio-group> bus", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const bus = document.createElement("hf-audio-group");
    bus.id = "voiceover";
    bus.setAttribute("data-label", "Voiceover");
    root.appendChild(bus);

    // A plain id'd sibling proves the stamp still happens for everything else.
    const caption = document.createElement("div");
    caption.id = "cap-1";
    root.appendChild(caption);

    window.__timelines = { main: createMockTimeline(10) };
    // The stamp only runs inside the studio preview (`window.parent !== window`),
    // which jsdom is not — so the condition has to be staged for the test.
    const realParent = window.parent;
    Object.defineProperty(window, "parent", { value: {}, configurable: true });
    try {
      initSandboxRuntimeModular();
    } finally {
      Object.defineProperty(window, "parent", { value: realParent, configurable: true });
    }

    expect(bus.hasAttribute("data-start")).toBe(false);
    expect(bus.hasAttribute("data-duration")).toBe(false);
    expect(caption.getAttribute("data-start")).toBe("0");
  });

  it("does not stamp timing onto an element the runtime marks as its own", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const gradingCanvas = document.createElement("canvas");
    gradingCanvas.id = "__hf_color_grading_clip";
    gradingCanvas.setAttribute("data-hf-ignore", "");
    root.appendChild(gradingCanvas);
    const helperHost = document.createElement("div");
    helperHost.setAttribute("data-hyperframes-ignore", "");
    const helperChild = document.createElement("div");
    helperChild.id = "helper-child";
    helperHost.appendChild(helperChild);
    root.appendChild(helperHost);
    const caption = document.createElement("div");
    caption.id = "cap-1";
    root.appendChild(caption);

    const main = createMockTimeline(10);
    const tweenOnHelper = { ...mockTween(0, 10), targets: () => [helperChild] };
    main.getChildren = () => [tweenOnHelper as unknown as RuntimeTimelineLike];
    window.__timelines = { main };
    const realParent = window.parent;
    Object.defineProperty(window, "parent", { value: {}, configurable: true });
    try {
      initSandboxRuntimeModular();
    } finally {
      Object.defineProperty(window, "parent", { value: realParent, configurable: true });
    }

    expect(gradingCanvas.hasAttribute("data-start")).toBe(false);
    expect(helperChild.hasAttribute("data-start")).toBe(false);
    expect(caption.getAttribute("data-start")).toBe("0");
  });

  describe("visibility of runtime-stamped elements in Studio preview", () => {
    afterEach(() => vi.restoreAllMocks());

    // A 10 s film: a video clip, an untimed full-frame backdrop the composition's per-frame script
    // shows only from 6 s to 8 s, and an untimed badge it never touches. Driven by real GSAP.
    const mountFilm = () => {
      const raf = createManualRaf();
      vi.spyOn(performance, "now").mockImplementation(() => raf.now());
      window.requestAnimationFrame =
        raf.requestAnimationFrame as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;
      document.body.innerHTML =
        `<div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1080" data-height="1920">` +
        `<video id="aroll" class="clip" data-start="0" data-duration="10" muted></video>` +
        `<div id="plate" style="visibility: hidden"></div>` +
        `<div id="badge"></div>` +
        `</div>`;
      const video = document.querySelector("video")!;
      video.play = vi.fn(() => Promise.resolve());
      video.pause = vi.fn();
      video.load = vi.fn();
      const plate = document.getElementById("plate")!;
      const tl = gsap.timeline({ paused: true });
      const frame = { t: 0 };
      tl.to(frame, {
        t: 10,
        duration: 10,
        ease: "none",
        modifiers: {
          t: (value: number) => {
            plate.style.visibility = value >= 6 && value < 8 ? "visible" : "hidden";
            return value;
          },
        },
      });
      window.__timelines = { main: tl as unknown as RuntimeTimelineLike };
      withStudioIframe(() => initSandboxRuntimeModular());
      return { raf, plate, badge: document.getElementById("badge")! };
    };

    it("keeps a stamped backdrop its script hides hidden on every playing tick", () => {
      const { raf, plate } = mountFilm();
      expect(plate.getAttribute("data-hf-autostamped")).toBe("1");

      window.__player?.seek(1);
      window.__player?.play();
      const seen = new Set<string>();
      for (let frame = 0; frame < 120; frame++) {
        raf.step(16);
        seen.add(plate.style.visibility);
      }

      expect(window.__player?.getTime()).toBeGreaterThan(2.5);
      expect(window.__player?.getTime()).toBeLessThan(6);
      expect([...seen]).toEqual(["hidden"]);
    });

    it("still shows a stamped element its author never hides", () => {
      const { raf, badge } = mountFilm();
      expect(badge.getAttribute("data-hf-autostamped")).toBe("1");

      window.__player?.seek(1);
      window.__player?.play();
      for (let frame = 0; frame < 30; frame++) raf.step(16);

      expect(badge.style.visibility).not.toBe("hidden");
      expect(getComputedStyle(badge).visibility).toBe("visible");
    });

    it("hides an authored clip inside a hidden authored clip under a stamped wrapper", () => {
      document.body.innerHTML =
        `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1080" data-height="1920">` +
        `<div id="wall"><div id="scene" data-start="0" data-duration="2">` +
        `<div id="card" data-start="0" data-duration="10"></div></div></div>` +
        `</div>`;
      window.__timelines = { main: createMockTimeline(10) };
      withStudioIframe(() => initSandboxRuntimeModular());
      const wall = document.getElementById("wall")!;
      const scene = document.getElementById("scene")!;
      const card = document.getElementById("card")!;
      expect(wall.getAttribute("data-hf-autostamped")).toBe("1");

      window.__player?.renderSeek(1);
      expect([scene.style.visibility, card.style.visibility]).toEqual(["visible", "visible"]);

      window.__player?.renderSeek(5);
      expect([scene.style.visibility, card.style.visibility]).toEqual(["hidden", "hidden"]);
    });

    it("hides a stamped element Studio re-times outside its new window", () => {
      document.body.innerHTML =
        `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1080" data-height="1920">` +
        `<div id="title" style="position: absolute"></div>` +
        `</div>`;
      window.__timelines = { main: createMockTimeline(10) };
      withStudioIframe(() => initSandboxRuntimeModular());
      const title = document.getElementById("title")!;
      expect(title.getAttribute("data-hf-autostamped")).toBe("1");

      applyAuthoredTiming(title, [
        ["data-start", "4"],
        ["data-duration", "2"],
      ]);
      (window as Window & { __hfForceTimelineRebind?: () => void }).__hfForceTimelineRebind?.();

      const at = (time: number) => {
        window.__player?.renderSeek(time);
        return title.style.visibility;
      };
      expect([at(1), at(5), at(8)]).toEqual(["hidden", "visible", "hidden"]);
    });

    it("times a clip by its window in a render even when its source carries the stamp", () => {
      document.body.innerHTML =
        `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1080" data-height="1920">` +
        `<div id="title" style="position: absolute" data-start="5" data-duration="2" data-hf-autostamped="1"></div>` +
        `</div>`;
      window.__timelines = { main: createMockTimeline(10) };
      initSandboxRuntimeModular();
      const title = document.getElementById("title")!;

      const at = (time: number) => {
        window.__player?.renderSeek(time);
        return title.style.visibility;
      };
      expect([at(1), at(6), at(9)]).toEqual(["hidden", "visible", "hidden"]);
    });

    it.each([
      ["no mark", undefined, ["auto", "auto", "auto"]],
      ["a preview mark", "", ["auto", "none", "none"]],
      ["a capture-mode mark", "capture", ["auto", "none", "none"]],
    ])("loads media near the playhead under %s", (_label, mode, expected) => {
      if (mode !== undefined) {
        const mark = document.createElement("meta");
        mark.name = STUDIO_PREVIEW_MARK_META;
        if (mode) mark.content = mode;
        document.head.append(mark);
      }
      try {
        document.body.innerHTML =
          `<div data-composition-id="main" data-root="true" data-start="0" data-duration="60" data-width="1920" data-height="1080">` +
          [0, 20, 40]
            .map(
              (start, i) =>
                `<video id="v${i}" src="a.mp4" data-start="${start}" data-duration="2" data-track-index="0"></video>`,
            )
            .join("") +
          `</div>`;
        window.__timelines = { main: createMockTimeline(60) };
        for (const video of document.querySelectorAll("video")) video.load = vi.fn();
        initSandboxRuntimeModular();
        window.__player?.seek(0.5);
        expect([...document.querySelectorAll("video")].map((v) => v.preload)).toEqual(expected);
      } finally {
        document.head.querySelector(`meta[name="${STUDIO_PREVIEW_MARK_META}"]`)?.remove();
      }
    });

    it("does not hold a paused seek on images in a stamped container its script hides", () => {
      const mark = Object.assign(document.createElement("meta"), {
        name: STUDIO_PREVIEW_MARK_META,
      });
      document.head.append(mark);
      try {
        hideTimedClipsUntilFirstPass();
        const { plate } = mountFilm();
        plate.append(Object.assign(document.createElement("img"), { src: "backdrop.png" }));

        expect(plate.matches(SKIPPED_CLIP)).toBe(false);
        expect(window.__player?.seek(1)).toBeUndefined();
      } finally {
        mark.remove();
        revealTimedClipsAfterFirstPass();
        document.head.querySelector("style[data-hf-skip-hidden-images]")?.remove();
      }
    });

    it.each(["seek", "renderSeek"] as const)(
      "shows a clip's child again after a %s skipped past the GSAP set that hides it at the clip's end",
      (seek) => {
        document.body.innerHTML =
          `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1920" data-height="1080">` +
          `<div id="line" style="position: absolute" data-start="2" data-duration="2"><div id="words"></div></div>` +
          `</div>`;
        const tl = gsap.timeline({ paused: true });
        tl.set("#words", { visibility: "hidden" }, 3.9);
        window.__timelines = { main: tl as unknown as RuntimeTimelineLike };
        initSandboxRuntimeModular();
        const words = document.getElementById("words")!;
        // The set first renders on this jump, while its clip is off screen.
        window.__player?.[seek](6);
        window.__player?.[seek](3);
        expect(getComputedStyle(words).visibility).toBe("visible");
      },
    );

    it("shows only the clips a first render crosses, not later ones", () => {
      document.body.innerHTML =
        `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1920" data-height="1080">` +
        `<div id="line" style="position: absolute" data-start="2" data-duration="2"><p id="said"></p></div>` +
        `<div id="later" style="position: absolute" data-start="8" data-duration="1"><p id="next"></p></div>` +
        `</div>`;
      const seen: string[] = [];
      const read = () => {
        for (const id of ["line", "later"])
          seen.push(document.getElementById(id)!.style.visibility);
        return 1;
      };
      const tl = gsap.timeline({ paused: true });
      tl.to("#said", { x: read, duration: 0.1 }, 3);
      tl.to("#next", { x: 1, duration: 0.1 }, 8);
      window.__timelines = { main: tl as unknown as RuntimeTimelineLike };
      initSandboxRuntimeModular();
      window.__player?.seek(1);
      window.__player?.seek(3.5);
      expect(seen).toEqual(["visible", "hidden"]);
    });

    it("looks for hidden clips only on a jump where some tween draws for the first time", () => {
      document.body.innerHTML =
        `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1920" data-height="1080">` +
        `<div id="line" style="position: absolute" data-start="2" data-duration="2"><p id="said"></p></div>` +
        `</div>`;
      const tl = gsap.timeline({ paused: true });
      tl.to("#said", { x: 1, duration: 0.1 }, 3);
      window.__timelines = { main: tl as unknown as RuntimeTimelineLike };
      initSandboxRuntimeModular();
      const query = vi.spyOn(document, "querySelectorAll");
      const looked = () =>
        query.mock.calls.filter(([selector]) => selector === "[data-hf-clip-hidden]").length;
      try {
        window.__player?.seek(1);
        window.__player?.seek(1.5);
        const beforeTheTween = looked();
        // Past the line's span: its tween at 3 s draws for the first time while the line is hidden.
        window.__player?.seek(6);
        expect([beforeTheTween, looked()]).toEqual([0, 1]);
      } finally {
        query.mockRestore();
      }
    });

    it("leaves hidden clips alone on every jump when the page has no timeline", () => {
      document.body.innerHTML =
        `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1920" data-height="1080">` +
        `<video id="first" src="a.mp4" data-start="0" data-duration="2" data-track-index="0"></video>` +
        `<video id="second" src="a.mp4" data-start="2" data-duration="8" data-track-index="0"></video>` +
        `</div>`;
      window.__timelines = {};
      initSandboxRuntimeModular();
      const query = vi.spyOn(document, "querySelectorAll");
      const looked = () =>
        query.mock.calls.filter(([selector]) => selector === "[data-hf-clip-hidden]").length;
      try {
        for (const t of [0.5, 1, 1.5, 3, 6]) window.__player?.seek(t);
        expect(looked()).toBe(0);
      } finally {
        query.mockRestore();
      }
    });

    it("styles a hidden clip visible once while playing toward its start, far scene included", () => {
      document.body.innerHTML =
        `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1920" data-height="1080">` +
        `<div id="later" style="position: absolute" data-start="8" data-duration="1" data-hf-far-scene><p></p></div>` +
        `</div>`;
      window.__timelines = { main: createMockTimeline(10) };
      const later = document.getElementById("later")!;
      let styledVisible = 0;
      const original = window.getComputedStyle.bind(window);
      const style = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
        const shown =
          later.style.visibility === "visible" && !later.hasAttribute("data-hf-clip-hidden");
        if (el === later && shown && !later.hasAttribute("data-hf-far-scene")) styledVisible++;
        return original(el, pseudo);
      });
      const raf = createManualRaf();
      vi.spyOn(performance, "now").mockImplementation(() => raf.now());
      window.requestAnimationFrame =
        raf.requestAnimationFrame as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;
      try {
        initSandboxRuntimeModular();
        const counts: number[] = [];
        const playFor = (ms: number) => {
          for (let at = 0; at < ms; at += 100) raf.step(100);
          counts.push(styledVisible);
        };
        for (const t of [6.5, 4]) {
          window.__player?.seek(t);
          counts.push(styledVisible);
        }
        window.__player?.play();
        playFor(300);
        playFor(1800);
        playFor(1000);
        window.__player?.pause();
        expect(counts).toEqual([0, 0, 0, 1, 1]);
        expect([later.style.visibility, later.hasAttribute("data-hf-clip-hidden")]).toEqual([
          "hidden",
          true,
        ]);
        expect(later.hasAttribute("data-hf-far-scene")).toBe(true);
      } finally {
        style.mockRestore();
      }
    });

    it("keeps a hidden scene's contents hidden when a rewound GSAP set marks one visible inline", () => {
      hideTimedClipsUntilFirstPass();
      try {
        document.body.innerHTML =
          `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1920" data-height="1080">` +
          `<div id="scene" style="position: absolute" data-start="5" data-duration="2"><div id="layer"></div></div>` +
          `</div>`;
        window.__timelines = { main: createMockTimeline(10) };
        initSandboxRuntimeModular();
        const layer = document.getElementById("layer")!;
        const shown = (time: number) => {
          window.__player?.seek(time);
          return getComputedStyle(layer).visibility;
        };
        expect(shown(6)).toBe("visible");
        // What GSAP writes when a set recorded while the scene showed is rewound past.
        layer.style.visibility = "visible";
        expect([shown(1), shown(6), shown(8)]).toEqual(["hidden", "visible", "hidden"]);
      } finally {
        revealTimedClipsAfterFirstPass();
        document.head.querySelector("style[data-hf-hidden-clip-contents]")?.remove();
      }
    });

    it("shows a hidden scene's contents in a copy a shader transition forces visible", () => {
      hideTimedClipsUntilFirstPass();
      try {
        document.body.innerHTML =
          `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1920" data-height="1080">` +
          `<div id="scene" style="position: absolute" data-start="5" data-duration="2"><p id="title">Title</p></div>` +
          `</div>`;
        window.__timelines = { main: createMockTimeline(10) };
        initSandboxRuntimeModular();
        window.__player?.seek(1);
        const copy = document.getElementById("scene")!.cloneNode(true) as HTMLElement;
        document.body.append(copy);
        expect(copy.hasAttribute("data-hf-clip-hidden")).toBe(true);
        // As showSceneAndClips forces a captured scene and its clips visible and drops the mark.
        copy.style.setProperty("visibility", "visible", "important");
        copy.removeAttribute("data-hf-clip-hidden");
        const sheet = document.querySelector<HTMLStyleElement>(
          "style[data-hf-hidden-clip-contents]",
        )!.sheet!;
        const rule = sheet.cssRules[0] as CSSStyleRule;
        expect(copy.querySelector("p")!.matches(rule.selectorText)).toBe(false);
        expect(document.getElementById("title")!.matches(rule.selectorText)).toBe(true);
      } finally {
        revealTimedClipsAfterFirstPass();
        document.head.querySelector("style[data-hf-hidden-clip-contents]")?.remove();
      }
    });

    it("leaves an image the HDR layer mask shows inside a container the mask hides", () => {
      hideTimedClipsUntilFirstPass();
      try {
        document.body.innerHTML =
          `<div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1920" data-height="1080">` +
          `<img id="logo" src="logo.png" style="position: absolute" data-start="0" data-duration="10" data-hf-render-id="logo">` +
          `</div>`;
        window.__timelines = { main: createMockTimeline(10) };
        initSandboxRuntimeModular();
        window.__player?.seek(1);
        // As the engine's DOM-layer mask hides the other layers of an HDR frame; its show rule is weaker than ours.
        document.getElementById("root")!.style.setProperty("visibility", "hidden", "important");
        const sheet = document.querySelector<HTMLStyleElement>(
          "style[data-hf-hidden-clip-contents]",
        )!.sheet!;
        const rule = sheet.cssRules[0] as CSSStyleRule;
        expect(document.getElementById("logo")!.matches(rule.selectorText)).toBe(false);
      } finally {
        revealTimedClipsAfterFirstPass();
        document.head.querySelector("style[data-hf-hidden-clip-contents]")?.remove();
      }
    });
  });

  /**
   * GH#4001: a root edited to portrait dims whose scaffolded `html, body` CSS
   * is left at the old landscape size renders successfully with everything
   * below the stale body height clipped away by body's own `overflow: hidden`.
   * That guard stays (it keeps browser-default margins out of renders); sizing
   * body to the root it contains is what stops it clipping. `applyResolutionPreset`
   * (packages/cli/src/commands/init.ts) already keeps html/body in sync when a
   * project scaffolds WITH `--resolution`, so only the edit-afterward path needs
   * this — forcing the same values back is a no-op for the scaffolded path.
   */
  it("mirrors the root's forced dimensions onto html/body", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "1");
    root.setAttribute("data-width", "1080");
    root.setAttribute("data-height", "1920");
    document.body.appendChild(root);
    window.__timelines = { main: createMockTimeline(1) };

    // Mimics the scaffolded template's `html, body { width: 1920px; height:
    // 1080px; }` — the stale landscape size this composition was edited on
    // top of without `--resolution`.
    document.documentElement.style.width = "1920px";
    document.documentElement.style.height = "1080px";
    document.body.style.width = "1920px";
    document.body.style.height = "1080px";

    initSandboxRuntimeModular();

    expect(document.documentElement.style.width).toBe("1080px");
    expect(document.documentElement.style.height).toBe("1920px");
    expect(document.body.style.width).toBe("1080px");
    expect(document.body.style.height).toBe("1920px");
  });

  it("resolves Studio hold as a deterministic step at the segment end", () => {
    const defaultEase = (progress: number) => progress;
    const originalParseEase = vi.fn(() => defaultEase);
    window.gsap = {
      timeline: () => createMockTimeline(1),
      parseEase: originalParseEase,
      registerPlugin: vi.fn(),
    };

    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "1");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);
    window.__timelines = { main: createMockTimeline(1) };

    initSandboxRuntimeModular();

    const first = window.gsap.parseEase?.("hold");
    const second = window.gsap.parseEase?.("hold");
    expect(first).toBeTypeOf("function");
    expect(second).toBe(first);
    if (typeof first !== "function") return;

    expect([0, 0.25, 0.5, 0.99].map(first)).toEqual([0, 0, 0, 0]);
    expect(first(1)).toBe(1);
    expect(first(1.01)).toBe(1);
    expect(originalParseEase).not.toHaveBeenCalledWith("hold");
  });

  it("repairs a keyframes tween's inner-timeline ease baked to undefined before custom-ease registration", () => {
    // The composition inline script builds keyframes tweens BEFORE this runtime
    // registers the custom eases, so a `{keyframes, ease:"hold"}` tween's inner
    // timeline `_ease` bakes to undefined (GSAP resolves it once at build via the
    // internal ease map). GSAP then throws "_ease is not a function" on the first
    // render. The runtime must re-resolve that inner ease after registration.
    window.gsap = {
      timeline: () => createMockTimeline(20),
      parseEase: vi.fn(() => (progress: number) => progress),
      registerPlugin: vi.fn(),
      registerEase: vi.fn(),
    } as unknown as typeof window.gsap;

    const innerTimeline: { _ease?: unknown } = { _ease: undefined };
    const keyframesTween = {
      vars: { ease: "hold", keyframes: { "0%": { x: 0 }, "100%": { x: 50 } } },
      timeline: innerTimeline,
      _ease: (progress: number) => progress,
      targets: () => [document.createElement("div")],
    };
    const main = createMockTimeline(20);
    main.getChildren = () => [keyframesTween as unknown as RuntimeTimelineLike];

    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "20");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);
    window.__timelines = { main };

    expect(innerTimeline._ease).toBeUndefined();
    initSandboxRuntimeModular();
    // Bind re-resolves the inner ease to a real function (the installed hold ease),
    // so a subsequent render can call `timeline._ease(...)` without throwing.
    expect(innerTimeline._ease).toBeTypeOf("function");
  });

  it.each([
    ["1080px", "1920px", "1080x1920"],
    ["1080.5", "1920", "1080x1920"],
  ])(
    "reports one composition size in stage-size and timeline for %s x %s",
    (width, height, size) => {
      const outbound: Array<Record<string, unknown>> = [];
      vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
        if (typeof message === "object" && message !== null) {
          outbound.push(message as Record<string, unknown>);
        }
      });
      document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-duration="4" data-width="${width}" data-height="${height}"></div>`;
      window.__timelines = { main: createMockTimeline(4) };

      initSandboxRuntimeModular();

      const stageSizes = outbound
        .filter((m) => m.type === "stage-size")
        .map((m) => `${m.width}x${m.height}`);
      const timelineSizes = outbound
        .filter((m) => m.type === "timeline")
        .map((m) => `${m.compositionWidth}x${m.compositionHeight}`);
      expect(stageSizes.length).toBeGreaterThan(0);
      expect(timelineSizes.length).toBeGreaterThan(0);
      expect(new Set([...stageSizes, ...timelineSizes])).toEqual(new Set([size]));
    },
  );

  it.each([
    ["1080px", "1920px"],
    ["1080.5", "1920"],
  ])("lays the stage out at the authored size for %s x %s", (width, height) => {
    document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-duration="4" data-width="${width}" data-height="${height}"></div>`;
    window.__timelines = { main: createMockTimeline(4) };

    initSandboxRuntimeModular();

    const root = document.querySelector<HTMLElement>("[data-composition-id]")!;
    expect(root.style.width).toBe(`${parseFloat(width)}px`);
    expect(root.style.height).toBe("1920px");
  });

  it("keeps a subpixel size on a timed clip", () => {
    document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-duration="4" data-width="1920" data-height="1080"><div id="hairline" data-start="0" data-duration="4" data-width="0.5" data-height="0.5"></div></div>`;
    window.__timelines = { main: createMockTimeline(4) };

    initSandboxRuntimeModular();

    const clip = document.getElementById("hairline")!;
    expect(clip.style.width).toBe("0.5px");
    expect(clip.style.height).toBe("0.5px");
  });

  // fails without the fix: a root with no declared size posted no stage size at all, so a sealed Studio, which can't
  // measure the frame itself, had no scale for its overlay.
  describe("a root that declares no size", () => {
    const capture = () => {
      const outbound: Array<Record<string, unknown>> = [];
      vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
        if (typeof message === "object" && message !== null)
          outbound.push(message as Record<string, unknown>);
      });
      return () => outbound.filter((m) => m.type === "stage-size");
    };
    const mountUndeclared = (width: number, height: number) => {
      document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-duration="4"></div>`;
      const root = document.querySelector<HTMLElement>("[data-composition-id]")!;
      Object.defineProperty(root, "offsetWidth", { value: width, configurable: true });
      Object.defineProperty(root, "offsetHeight", { value: height, configurable: true });
      window.__timelines = { main: createMockTimeline(4) };
      return root;
    };

    it("posts its measured layout box as measuredSize, with no width or height a host would size by", () => {
      const sent = capture();
      mountUndeclared(1280, 720);
      initSandboxRuntimeModular();
      expect(sent().length).toBeGreaterThan(0);
      for (const message of sent()) {
        expect(message.measuredSize).toEqual({ width: 1280, height: 720 });
        expect(message).not.toHaveProperty("width");
        expect(message).not.toHaveProperty("height");
      }
    });

    it("posts the box again when the root resizes, and stops at teardown", () => {
      let resized: (() => void) | null = null;
      const disconnect = vi.fn();
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(callback: () => void) {
            resized = callback;
          }
          observe() {}
          disconnect() {
            disconnect();
          }
        },
      );
      try {
        const sent = capture();
        const root = mountUndeclared(1280, 720);
        initSandboxRuntimeModular();
        Object.defineProperty(root, "offsetWidth", { value: 640, configurable: true });
        resized!();
        expect(sent().at(-1)?.measuredSize).toEqual({ width: 640, height: 720 });
        window.__hfRuntimeTeardown?.();
        expect(disconnect).toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("leaves measuredSize off a root that declares its size", () => {
      const sent = capture();
      document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-duration="4" data-width="1920" data-height="1080"></div>`;
      window.__timelines = { main: createMockTimeline(4) };
      initSandboxRuntimeModular();
      expect(sent().length).toBeGreaterThan(0);
      for (const message of sent()) expect(message).not.toHaveProperty("measuredSize");
    });
  });

  it("reports the explicit root's size when another composition comes first", () => {
    const outbound: Array<Record<string, unknown>> = [];
    vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
      if (typeof message === "object" && message !== null) {
        outbound.push(message as Record<string, unknown>);
      }
    });
    document.body.innerHTML = `<div data-composition-id="card" data-width="800px" data-height="600px"></div><div data-composition-id="main" data-root="true" data-duration="4" data-width="1920" data-height="1080"></div>`;
    window.__timelines = { main: createMockTimeline(4) };

    initSandboxRuntimeModular();

    const sizes = outbound
      .filter((m) => m.type === "stage-size" || m.type === "timeline")
      .map((m) =>
        m.type === "stage-size"
          ? `${m.width}x${m.height}`
          : `${m.compositionWidth}x${m.compositionHeight}`,
      );
    expect(sizes.length).toBeGreaterThan(1);
    expect(new Set(sizes)).toEqual(new Set(["1920x1080"]));
    const loaded = outbound.find((m) => m.event === "composition_loaded");
    expect(loaded?.properties).toMatchObject({ compositionId: "main" });
  });

  it("reports a collapsed stage for a px-suffixed root size", () => {
    const outbound: Array<Record<string, unknown>> = [];
    vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
      if (typeof message === "object" && message !== null) {
        outbound.push(message as Record<string, unknown>);
      }
    });
    document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-duration="4" data-width="1080px" data-height="1920px"></div>`;
    window.__timelines = { main: createMockTimeline(4) };

    initSandboxRuntimeModular();

    const collapsed = outbound.find((m) => m.code === "root_stage_layout_zero");
    expect(collapsed?.details).toMatchObject({ declaredWidth: 1080, declaredHeight: 1920 });
  });

  it("isolates a failed keyframe ease repair and reports it without skipping siblings", () => {
    const outbound: Array<{ type?: string; event?: string }> = [];
    vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
      if (typeof message === "object" && message !== null) {
        outbound.push(message as { type?: string; event?: string });
      }
    });
    window.gsap = {
      timeline: () => createMockTimeline(20),
      parseEase: vi.fn((ease: unknown) => {
        if (ease === "bad-ease") throw new Error("bad ease");
        return (progress: number) => progress;
      }),
      registerPlugin: vi.fn(),
      registerEase: vi.fn(),
    } as unknown as typeof window.gsap;

    const failedInner: { _ease?: unknown } = { _ease: undefined };
    const repairedInner: { _ease?: unknown } = { _ease: undefined };
    const main = createMockTimeline(20);
    main.getChildren = () =>
      [
        { vars: { ease: "bad-ease", keyframes: {} }, timeline: failedInner },
        { vars: { ease: "hold", keyframes: {} }, timeline: repairedInner },
      ] as unknown as RuntimeTimelineLike[];

    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-duration", "20");
    document.body.appendChild(root);
    window.__timelines = { main };

    initSandboxRuntimeModular();

    expect(failedInner._ease).toBeUndefined();
    expect(repairedInner._ease).toBeTypeOf("function");
    expect(outbound).toContainEqual(
      expect.objectContaining({
        type: "analytics",
        event: "keyframe_ease_repair_failed",
      }),
    );
  });

  it("posts the exact time a pause on the last frame lands on, next to its rounded frame", () => {
    const outbound: Array<Record<string, unknown>> = [];
    vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
      if (typeof message === "object" && message !== null) {
        outbound.push(message as Record<string, unknown>);
      }
    });
    let nowMs = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-duration="4.97"></div>`;
    window.__timelines = { main: createMockTimeline(4.97) };
    initSandboxRuntimeModular();

    window.__player?.play();
    // Steps under the clock's 500 ms stall threshold, read each time as playback does.
    for (let step = 0; step < 99; step += 1) {
      nowMs += 50;
      window.__player?.getTime();
    }
    window.__player?.pause();

    const states = outbound.filter((m) => m.type === "state");
    expect(states.at(-1)).toMatchObject({
      frame: 149,
      currentTime: 4.95,
      ended: false,
      isPlaying: false,
    });
  });

  it("resolves Studio custom cubic-bezier eases on the composition GSAP instance", () => {
    const defaultEase = (progress: number) => 1 - (1 - progress) ** 2;
    const originalParseEase = vi.fn(() => defaultEase);
    window.gsap = {
      timeline: () => createMockTimeline(1),
      parseEase: originalParseEase,
      registerPlugin: vi.fn(),
    };

    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "1");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);
    window.__timelines = { main: createMockTimeline(1) };

    initSandboxRuntimeModular();

    const custom = "custom(M0,0 C0.42,0 0.58,1 1,1)";
    const first = window.gsap.parseEase?.(custom);
    const second = window.gsap.parseEase?.(custom);
    expect(first).toBeTypeOf("function");
    expect(second).toBe(first);
    if (typeof first !== "function" || typeof second !== "function") return;

    const progressSamples = [0, 0.25, 0.5, 0.75, 1];
    expect(progressSamples.map(first)).toEqual(progressSamples.map(second));
    expect(first(0.25)).toBeCloseTo(0.1292, 4);
    expect(first(0.5)).toBeCloseTo(0.5, 6);
    expect(first(0.5)).not.toBeCloseTo(defaultEase(0.5), 6);
    expect(first(0.75)).toBeCloseTo(0.8708, 4);
    expect(originalParseEase).not.toHaveBeenCalledWith(custom);

    expect(window.gsap.parseEase?.("power1.out")).toBe(defaultEase);
    expect(originalParseEase).toHaveBeenCalledWith("power1.out");
    expect(window.gsap.parseEase?.("custom(not-a-path)")).toBe(defaultEase);
    expect(originalParseEase).toHaveBeenCalledWith("custom(not-a-path)");

    const installedParseEase = window.gsap.parseEase;
    initSandboxRuntimeModular();
    expect(window.gsap.parseEase).toBe(installedParseEase);

    window.gsap = {
      timeline: () => createMockTimeline(1),
      parseEase: vi.fn(() => defaultEase),
      registerPlugin: vi.fn(),
    };
    initSandboxRuntimeModular();
    const freshResolution = window.gsap.parseEase?.(custom);
    expect(freshResolution).toBeTypeOf("function");
    if (typeof freshResolution === "function") {
      expect(progressSamples.map(freshResolution)).toEqual(progressSamples.map(first));
    }
  });

  it("resolves Studio spring eases as deterministic oscillations that settle exactly", () => {
    const defaultEase = (progress: number) => progress;
    const originalParseEase = vi.fn(() => defaultEase);
    window.gsap = {
      timeline: () => createMockTimeline(1),
      parseEase: originalParseEase,
      registerPlugin: vi.fn(),
    };

    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "1");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);
    window.__timelines = { main: createMockTimeline(1) };

    initSandboxRuntimeModular();

    const first = window.gsap.parseEase?.("spring(0.5)");
    const second = window.gsap.parseEase?.("spring(0.5)");
    expect(first).toBeTypeOf("function");
    expect(second).toBe(first);
    if (typeof first !== "function" || typeof second !== "function") return;

    const samples = Array.from({ length: 101 }, (_, index) => first(index / 100));
    expect(first(0)).toBe(0);
    expect(first(1)).toBe(1);
    expect(Math.max(...samples)).toBeGreaterThan(1);
    expect(samples).toEqual(Array.from({ length: 101 }, (_, index) => second(index / 100)));
    expect(originalParseEase).not.toHaveBeenCalledWith("spring(0.5)");

    expect(window.gsap.parseEase?.("power1.out")).toBe(defaultEase);
    expect(originalParseEase).toHaveBeenCalledWith("power1.out");
  });

  it("keeps authored composition hosts visible when the live child timeline is shorter", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "slide-1");
    child.setAttribute("data-start", "0");
    child.setAttribute("data-hf-authored-duration", "14");
    root.appendChild(child);

    window.__timelines = {
      main: createMockTimeline(20),
      "slide-1": createMockTimeline(8),
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    player?.renderSeek(9);

    expect(child.style.visibility).toBe("visible");
  });

  it("keeps WebGPU presentation active after renderSeek pauses the frame", async () => {
    vi.useFakeTimers();

    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-requires-webgpu", "");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);
    window.__timelines = { main: createMockTimeline(10) };

    const times: number[] = [];
    const onSeek = (event: Event) => {
      times.push((event as CustomEvent<{ time: number }>).detail.time);
    };
    window.addEventListener("hf-seek", onSeek);

    initSandboxRuntimeModular();
    window.__player?.renderSeek(4);
    await vi.advanceTimersByTimeAsync(TYPEGPU_PRESENT_HEARTBEAT_MS);

    window.removeEventListener("hf-seek", onSeek);
    expect(times).toEqual([0, 4, 4]);
  });

  it("uses export render fps when quantizing renderSeek", () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "1");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const timeline = createMockTimeline(1);
    window.__timelines = { main: timeline };
    (
      window as {
        __HF_EXPORT_RENDER_SEEK_CONFIG?: { fps: number; fpsSource: "render-options" };
      }
    ).__HF_EXPORT_RENDER_SEEK_CONFIG = {
      fps: 60,
      fpsSource: "render-options",
    };

    initSandboxRuntimeModular();

    window.__player?.renderSeek(1 / 60);

    expect(timeline.time()).toBeCloseTo(1 / 60, 6);
    expect(loggedRuntimeFps(infoSpy)).toMatchObject({
      canonicalFps: 60,
      source: "render-options",
      rawFpsSource: "render-options",
      rawFps: 60,
    });
  });

  it("gives a still the value playback shows when its capture page asks to replay skipped frames", () => {
    const zoomFilm = () => {
      const params = { z: 1 };
      const timeline = gsap.timeline({ paused: true });
      timeline.to(params, { z: 1.45, duration: 0.3, ease: "power4.out" }, 0.573);
      timeline.set(params, { z: 1.04 }, 0.8);
      timeline.to(params, { z: 1.12, duration: 1.39, ease: "power1.in" }, 0.869);
      return { params, timeline };
    };
    const played = zoomFilm();
    for (let frame = 0; frame <= 56; frame++) played.timeline.totalTime(frame / 60, true);
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "3");
    root.setAttribute("data-fps", "60");
    root.setAttribute("data-width", "640");
    root.setAttribute("data-height", "360");
    document.body.appendChild(root);
    const still = zoomFilm();
    window.__timelines = { main: still.timeline as unknown as RuntimeTimelineLike };
    window.__HF_REPLAY_SKIPPED_FRAMES = true;

    initSandboxRuntimeModular();
    window.__player?.renderSeek(56 / 60);

    expect(still.params.z).toBeCloseTo(played.params.z, 9);
  });

  it("activates a nested outro on frame 584 when its authored start rounds just above it", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "20");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const outro = document.createElement("div");
    outro.setAttribute("data-composition-id", "outro");
    outro.setAttribute("data-start", "19.466666666667");
    outro.setAttribute("data-duration", "0.533333333333");
    root.appendChild(outro);

    const video = document.createElement("video");
    video.setAttribute("data-start", "0");
    video.setAttribute("data-duration", "0.533333333333");
    outro.appendChild(video);

    window.__timelines = {
      main: createMockTimeline(20),
      outro: createMockTimeline(0.533333333333),
    };
    window.__HF_EXPORT_RENDER_SEEK_CONFIG = { fps: 30, fpsSource: "render-options" };

    initSandboxRuntimeModular();
    window.__player?.renderSeek(584 / 30);

    expect(outro.style.visibility).toBe("visible");
    expect(video.style.visibility).toBe("visible");
  });

  it("keeps the producer's final sample visible through a fractional authored end", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1080");
    root.setAttribute("data-height", "1920");
    document.body.appendChild(root);

    const ctaHost = document.createElement("div");
    ctaHost.setAttribute("data-start", "0");
    root.appendChild(ctaHost);

    const cta = document.createElement("div");
    cta.setAttribute("data-start", "0");
    ctaHost.appendChild(cta);

    const setDuration = (duration: number) => {
      for (const element of [root, ctaHost, cta]) {
        element.setAttribute("data-duration", String(duration));
      }
    };
    setDuration(79.402);

    window.__timelines = { main: createMockTimeline(79.402) };
    window.__HF_EXPORT_RENDER_SEEK_CONFIG = { fps: 60, fpsSource: "render-options" };
    initSandboxRuntimeModular();

    const finalSample = 4764 / 60;
    window.__player?.renderSeek(finalSample);
    expect([root, ctaHost, cta].map((element) => element.style.visibility)).toEqual([
      "visible",
      "visible",
      "visible",
    ]);

    // 79.4 s is now the film's end, which a clip running to the end rests on (the render stops before it).
    setDuration(79.4);
    window.__player?.renderSeek(finalSample);
    expect([root, ctaHost, cta].map((element) => element.style.visibility)).toEqual([
      "visible",
      "visible",
      "visible",
    ]);

    setDuration(79.41666666666667);
    window.__player?.renderSeek(finalSample);
    expect([root, ctaHost, cta].map((element) => element.style.visibility)).toEqual([
      "visible",
      "visible",
      "visible",
    ]);
  });

  it("keeps all 14 reported nested cumulative tail samples paintable", () => {
    const segmentFrameCounts = [
      484, 728, 551, 633, 477, 257, 383, 305, 446, 640, 414, 511, 904, 3028,
    ];
    const reportedTailFrames = [
      483, 1211, 1762, 2395, 2872, 3129, 3512, 3817, 4263, 4903, 5317, 5828, 6732, 9760,
    ];
    const fps = 30;
    const fractionalFrameRemainder = 0.99;
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", String((9760 + fractionalFrameRemainder) / fps));
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    let startFrame = 0;
    const seams = segmentFrameCounts.map((frameCount, index) => {
      const host = document.createElement("section");
      host.setAttribute("data-start", String(startFrame / fps));
      host.setAttribute("data-duration", String((frameCount - 1 + fractionalFrameRemainder) / fps));
      const child = document.createElement("span");
      child.setAttribute("data-start", String(startFrame / fps));
      child.setAttribute(
        "data-duration",
        String((frameCount - 1 + fractionalFrameRemainder) / fps),
      );
      host.appendChild(child);
      root.appendChild(host);
      const tailFrame = startFrame + frameCount - 1;
      expect(tailFrame).toBe(reportedTailFrames[index]);
      startFrame += frameCount;
      return { host, child, tailFrame };
    });
    expect(startFrame).toBe(9761);

    window.__timelines = { main: createMockTimeline(9761 / fps) };
    window.__HF_EXPORT_RENDER_SEEK_CONFIG = { fps, fpsSource: "render-options" };
    initSandboxRuntimeModular();

    // Screenshot and drawElement both call the engine's shared
    // prepareFrameForCapture -> window.__hf.seek path before reading pixels.
    // Lock the visibility state at that common pre-capture boundary; the
    // unavailable private project is still required for buffer/encode proof.
    for (const [index, { host, child, tailFrame }] of seams.entries()) {
      window.__player?.renderSeek(tailFrame / fps);
      expect([host.style.visibility, child.style.visibility]).toEqual(["visible", "visible"]);

      // Past the last seam is past the film's end, where its final clip rests.
      const after = index === seams.length - 1 ? "visible" : "hidden";
      window.__player?.renderSeek((tailFrame + 1) / fps);
      expect([host.style.visibility, child.style.visibility]).toEqual([after, after]);
    }
  });

  it("surfaces unknown export render fps sources without collapsing them to render-options", () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "1");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    window.__timelines = { main: createMockTimeline(1) };
    (
      window as {
        __HF_EXPORT_RENDER_SEEK_CONFIG?: { fps: number; fpsSource: string };
      }
    ).__HF_EXPORT_RENDER_SEEK_CONFIG = {
      fps: 60,
      fpsSource: "future-source",
    };

    initSandboxRuntimeModular();

    expect(loggedRuntimeFps(infoSpy)).toMatchObject({
      canonicalFps: 60,
      source: "unknown",
      rawFpsSource: "future-source",
    });
  });

  it("keeps the default 30fps renderSeek grid when export render fps is absent", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "1");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const timeline = createMockTimeline(1);
    window.__timelines = { main: timeline };

    initSandboxRuntimeModular();

    // This is the originally broken 60fps render sample under the historical
    // 30fps runtime default: floor((1 / 60) * 30) / 30 = 0.
    window.__player?.renderSeek(1 / 60);

    expect(timeline.time()).toBe(0);
  });

  describe("issue #4430 sweep on a 29.97fps project", () => {
    // `snapshot --at` times from the issue, with where the 30fps grid floors each one.
    const sweep = [
      { at: 19.019018, grid: 19 },
      { at: 19.05, grid: 571 / 30 },
    ];

    function seekOnNtscProject(at: number, options?: { exact?: boolean }): number {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-start", "0");
      root.setAttribute("data-duration", "20");
      root.setAttribute("data-fps", "29.97");
      root.setAttribute("data-width", "1920");
      root.setAttribute("data-height", "1080");
      document.body.appendChild(root);

      const timeline = createMockTimeline(20);
      window.__timelines = { main: timeline };

      initSandboxRuntimeModular();
      window.__player?.renderSeek(at, options);
      return timeline.time();
    }

    it.each(sweep)("an exact renderSeek to $at lands on $at", ({ at }) => {
      expect(seekOnNtscProject(at, { exact: true })).toBe(at);
    });

    // Frame export never passes `exact`, so its seeks keep flooring onto the frame grid.
    it.each(sweep)("a default renderSeek to $at still floors to $grid", ({ at, grid }) => {
      expect(seekOnNtscProject(at)).toBeCloseTo(grid, 9);
    });
  });

  describe("a preview seek lands on the composition's own frame grid", () => {
    // Frame 7 on a 30 fps grid would be 7/30: earlier than frame 7 at 25 and 29.97 fps.
    const rates = [
      { dataFps: "25", fps: 25 },
      { dataFps: "30000/1001", fps: 30_000 / 1_001 },
    ];

    function previewTimeline(dataFps: string): RuntimeTimelineLike {
      document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0" data-duration="20" data-fps="${dataFps}" data-width="1920" data-height="1080"></div>`;
      const timeline = createMockTimeline(20);
      window.__timelines = { main: timeline };
      initSandboxRuntimeModular();
      return timeline;
    }

    it.each(rates)("player.seek to frame 7 at $dataFps fps", ({ dataFps, fps }) => {
      const timeline = previewTimeline(dataFps);
      window.__player?.seek(7 / fps);
      expect(timeline.time()).toBeCloseTo(7 / fps, 9);
    });

    it.each(rates)("a parent frame seek to frame 7 at $dataFps fps", ({ dataFps, fps }) => {
      const timeline = previewTimeline(dataFps);
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window.parent,
          data: {
            source: "hf-parent",
            type: "control",
            action: "seek",
            frame: 7,
            ...runtimeProtocolMetadata(fps),
          },
        }),
      );
      expect(timeline.time()).toBeCloseTo(7 / fps, 9);
    });
  });

  it("uses live child timeline duration when a composition host has no authored duration", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "slide-1");
    child.setAttribute("data-start", "0");
    root.appendChild(child);

    window.__timelines = {
      main: createMockTimeline(20),
      "slide-1": createMockTimeline(8),
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    player?.renderSeek(7);
    expect(child.style.visibility).toBe("visible");

    player?.renderSeek(9);
    expect(child.style.visibility).toBe("hidden");
  });

  it("binds the sole registered timeline even when the root id is missing", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Root is MISSING data-composition-id, but there is exactly one usable
    // timeline registered. The DX fallback can bind it unambiguously instead of
    // letting the render freeze at t=0.
    const root = document.createElement("div");
    root.className = "clip";
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    window.__timelines = { main: createMockTimeline(6) };

    initSandboxRuntimeModular();

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(window.__player?.getDuration()).toBe(6);
    expect(warned).not.toContain("Root timeline not bound");
  });

  it("uses the shorter authored host window when the child timeline is longer", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "slide-1");
    child.setAttribute("data-start", "0");
    child.setAttribute("data-hf-authored-duration", "2");
    root.appendChild(child);

    window.__timelines = {
      main: createMockTimeline(20),
      "slide-1": createMockTimeline(8),
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    player?.renderSeek(3);

    expect(child.style.visibility).toBe("hidden");
  });

  it("uses a half-open interval around a timed element's end boundary", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const clip = document.createElement("div");
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", "2.5");
    root.appendChild(clip);

    window.__timelines = { main: createMockTimeline(5) };
    initSandboxRuntimeModular();

    window.__player?.renderSeek(2.5 - 1e-9);
    expect(clip.style.visibility).toBe("visible");

    window.__player?.renderSeek(2.5);
    expect(clip.style.visibility).toBe("hidden");

    window.__player?.renderSeek(2.5 + 1e-9);
    expect(clip.style.visibility).toBe("hidden");
  });

  describe("at the composition's terminal time", () => {
    const buildRoot = () => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-start", "0");
      root.setAttribute("data-width", "1920");
      root.setAttribute("data-height", "1080");
      document.body.appendChild(root);
      return root;
    };
    const addClip = (root: HTMLElement, start: number, duration: number) => {
      const clip = document.createElement("div");
      clip.setAttribute("data-start", String(start));
      clip.setAttribute("data-duration", String(duration));
      root.appendChild(clip);
      return clip;
    };

    it("keeps a clip that runs to the composition duration visible at and past the duration", () => {
      const root = buildRoot();
      const lastClip = addClip(root, 2.5, 2.5);
      window.__timelines = { main: createMockTimeline(5) };
      initSandboxRuntimeModular();

      window.__player?.renderSeek(5 - 1e-9);
      expect(lastClip.style.visibility).toBe("visible");
      window.__player?.renderSeek(5);
      expect(lastClip.style.visibility).toBe("visible");
      window.__player?.renderSeek(5.5);
      expect(lastClip.style.visibility).toBe("visible");
    });

    it("seeks a terminal video to its last authored frame and keeps it paused on a direct seek", () => {
      const root = buildRoot();
      const video = document.createElement("video");
      video.setAttribute("data-start", "2.5");
      video.setAttribute("data-duration", "2.5");
      root.appendChild(video);
      Object.defineProperty(video, "duration", { value: 10, configurable: true });
      Object.defineProperty(video, "currentTime", { value: 0, writable: true, configurable: true });
      video.play = vi.fn(() => Promise.resolve());
      window.__timelines = { main: createMockTimeline(5) };
      initSandboxRuntimeModular();

      window.__player?.renderSeek(5);

      expect(video.style.visibility).toBe("visible");
      expect(video.currentTime).toBeCloseTo(mediaElementTime(2.5 - 1 / 30), 9);
      expect(video.paused).toBe(true);
      expect(video.play).not.toHaveBeenCalled();
    });

    it("keeps a nested clip visible when its summed end falls one ulp short of the timeline duration", () => {
      const root = buildRoot();
      // GSAP reports 0.8 for a 0.7s tween followed by a 0.1s tween; the authored end sums to 0.7999999999999999.
      const nested = addClip(root, 0.7, 0.1);
      window.__timelines = { main: createMockTimeline(0.8) };
      initSandboxRuntimeModular();

      window.__player?.renderSeek(0.8);
      expect(nested.style.visibility).toBe("visible");
    });

    it("still hides a clip that ended before the composition duration", () => {
      const root = buildRoot();
      const earlyClip = addClip(root, 0, 2.5);
      addClip(root, 2.5, 2.5);
      window.__timelines = { main: createMockTimeline(5) };
      initSandboxRuntimeModular();

      window.__player?.renderSeek(5);
      expect(earlyClip.style.visibility).toBe("hidden");
    });

    it("shows only the full-frame <svg> clip whose window holds the seek", () => {
      const root = buildRoot();
      const SVG_NS = "http://www.w3.org/2000/svg";
      const windows = [
        [0, 4],
        [4, 8],
        [12, 8],
      ];
      const layers = windows.map(([start, duration]) => {
        const svg = document.createElementNS(SVG_NS, "svg");
        svg.setAttribute("data-start", String(start));
        svg.setAttribute("data-duration", String(duration));
        // A timed shape that outlives its layer must still go with it.
        const shape = document.createElementNS(SVG_NS, "rect");
        shape.setAttribute("data-start", "0");
        shape.setAttribute("data-duration", "20");
        svg.appendChild(shape);
        root.appendChild(svg);
        return { svg, shape };
      });
      window.__timelines = { main: createMockTimeline(20) };
      initSandboxRuntimeModular();

      for (const [time, shown] of [
        [1, 0],
        [5, 1],
        [16, 2],
      ]) {
        window.__player?.renderSeek(time);
        expect(
          layers.map(({ svg }) => svg.style.visibility),
          `layers at ${time}s`,
        ).toEqual(layers.map((_, i) => (i === shown ? "visible" : "hidden")));
        expect(
          layers.map(({ shape }) => shape.style.visibility),
          `shapes at ${time}s`,
        ).toEqual(layers.map((_, i) => (i === shown ? "visible" : "hidden")));
      }
    });

    it("never shows two back-to-back clips at their shared boundary", () => {
      const root = buildRoot();
      const first = addClip(root, 0, 2.5);
      const second = addClip(root, 2.5, 2.5);
      window.__timelines = { main: createMockTimeline(5) };
      initSandboxRuntimeModular();

      window.__player?.renderSeek(2.5);
      expect([first.style.visibility, second.style.visibility]).toEqual(["hidden", "visible"]);
      window.__player?.renderSeek(5);
      expect([first.style.visibility, second.style.visibility]).toEqual(["hidden", "visible"]);
    });
  });

  it("keeps external composition hosts visible through their authored duration", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "sub");
    child.setAttribute("data-composition-src", "compositions/sub.html");
    child.setAttribute("data-start", "0");
    child.setAttribute("data-duration", "3");
    root.appendChild(child);

    const template = document.createElement("template");
    template.id = "sub-template";
    template.innerHTML = `
      <div data-composition-id="sub" data-width="1920" data-height="1080">
        <div id="hold-marker">HOLD ME</div>
      </div>
    `;
    document.body.appendChild(template);

    window.__timelines = {
      main: createMockTimeline(3),
      sub: createMockTimeline(1),
    };

    initSandboxRuntimeModular();
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));

    const player = window.__player;
    expect(player).toBeDefined();
    expect(child.querySelector("#hold-marker")?.textContent).toBe("HOLD ME");

    player?.renderSeek(2);

    expect(child.style.visibility).toBe("visible");
  });

  it("removes external composition head links during runtime teardown", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "sub");
    child.setAttribute("data-composition-src", "compositions/sub.html");
    child.setAttribute("data-start", "0");
    child.setAttribute("data-duration", "3");
    root.appendChild(child);

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        `<html><head><link rel="stylesheet" href="./sub.css"></head><body><template id="sub-template"><div data-composition-id="sub">Sub</div></template></body></html>`,
        { status: 200 },
      ),
    );
    window.__timelines = { main: createMockTimeline(3), sub: createMockTimeline(3) };

    initSandboxRuntimeModular();
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));

    const injectedLink = document.head.querySelector<HTMLLinkElement>(
      `link[href="${new URL("compositions/sub.css", document.baseURI).href}"]`,
    );
    expect(injectedLink).not.toBeNull();

    window.__hfRuntimeTeardown?.();

    expect(injectedLink?.isConnected).toBe(false);
  });

  it("keeps compiled external composition hosts visible through their authored duration", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "sub");
    child.setAttribute("data-composition-file", "compositions/sub.html");
    child.setAttribute("data-start", "0");
    child.setAttribute("data-duration", "3");
    child.innerHTML = '<div id="hold-marker">HOLD ME</div>';
    root.appendChild(child);

    window.__timelines = {
      main: createMockTimeline(3),
      sub: createMockTimeline(1),
    };

    initSandboxRuntimeModular();
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));

    const player = window.__player;
    expect(player).toBeDefined();

    player?.renderSeek(2);

    expect(child.style.visibility).toBe("visible");
  });

  it("pads the root timeline to the authored composition schedule before seeking visibility", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const slide1 = document.createElement("div");
    slide1.id = "slide-1";
    slide1.setAttribute("data-composition-id", "slide-1");
    slide1.setAttribute("data-start", "0");
    slide1.setAttribute("data-hf-authored-duration", "14");
    root.appendChild(slide1);

    const slide2 = document.createElement("div");
    slide2.id = "slide-2";
    slide2.setAttribute("data-composition-id", "slide-2");
    slide2.setAttribute("data-start", "slide-1");
    slide2.setAttribute("data-hf-authored-duration", "12");
    root.appendChild(slide2);

    const slide3 = document.createElement("div");
    slide3.id = "slide-3";
    slide3.setAttribute("data-composition-id", "slide-3");
    slide3.setAttribute("data-start", "slide-2");
    slide3.setAttribute("data-hf-authored-duration", "16");
    root.appendChild(slide3);

    window.__timelines = {
      main: createPaddableMockTimeline(14),
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();
    expect(player?.getDuration()).toBe(42);

    player?.seek(30);

    expect(root.style.visibility).toBe("visible");
    expect(slide1.style.visibility).toBe("hidden");
    expect(slide2.style.visibility).toBe("hidden");
    expect(slide3.style.visibility).toBe("visible");
  });

  it("extends the playable duration to the root's declared data-duration when the timeline ends short", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "250.5");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    // GSAP timeline ends 0.1s short of the declared duration — the declared
    // data-duration must win, or duration-gated consumers (studio adapter
    // selection) reject the runtime player and audio is silently lost.
    window.__timelines = {
      main: createMockTimeline(250.4),
    };

    initSandboxRuntimeModular();

    expect(window.__player?.getDuration()).toBe(250.5);
  });

  it("cuts a timeline that runs past the root's declared data-duration to the declared length", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    window.__timelines = {
      main: createMockTimeline(12),
    };

    initSandboxRuntimeModular();

    expect(window.__player?.getDuration()).toBe(10);
  });

  describe("animation end", () => {
    const mountRoot = (declared: string) => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-start", "0");
      root.setAttribute("data-duration", declared);
      document.body.appendChild(root);
    };

    it("reports where a padded timeline's animation ends, not the declared length", () => {
      mountRoot("10");
      const timeline = createPaddableMockTimeline(4);
      window.__timelines = { main: timeline };
      initSandboxRuntimeModular();

      expect(timeline.duration()).toBe(10);
      expect(window.__hf?.animationEnd?.()).toBe(4);
    });

    it("reports a clip's window with its start reference resolved", () => {
      mountRoot("20");
      const intro = document.createElement("div");
      intro.id = "intro";
      intro.setAttribute("data-start", "0");
      intro.setAttribute("data-duration", "3");
      const next = document.createElement("div");
      next.setAttribute("data-start", "intro + 1");
      next.setAttribute("data-duration", "4");
      document.querySelector("[data-root]")!.append(intro, next);
      window.__timelines = { main: createPaddableMockTimeline(4) };
      initSandboxRuntimeModular();

      expect(window.__hf?.clipWindow?.(next)).toEqual({ start: 4, end: 8 });
    });

    it("keeps the animation end when a longer declared length pads the timeline again", () => {
      mountRoot("10");
      const timeline = createPaddableMockTimeline(4);
      window.__timelines = { main: timeline };
      initSandboxRuntimeModular();

      document.querySelector("[data-root]")!.setAttribute("data-duration", "12");
      (window as Window & { __hfForceTimelineRebind?: () => void }).__hfForceTimelineRebind?.();

      expect(timeline.duration()).toBe(12);
      expect(window.__hf?.animationEnd?.()).toBe(4);
    });

    it("reports no animation for an empty root timeline the runtime fills to the declared length", () => {
      mountRoot("10");
      window.gsap = {
        timeline: () => createPaddableMockTimeline(0),
      } as unknown as typeof window.gsap;
      window.__timelines = { main: createMockTimeline(0) };
      initSandboxRuntimeModular();

      expect(window.__player?.getDuration()).toBe(10);
      expect(window.__hf?.animationEnd?.()).toBeNull();
    });

    it("counts an animation adapter that runs past the root timeline", () => {
      mountRoot("3");
      window.__hfLottie = [{ goToAndStop: () => {}, totalFrames: 600, frameRate: 30 }] as never;
      window.__timelines = { main: createMockTimelineOf([mockTween(0, 2)]) };
      try {
        initSandboxRuntimeModular();
        expect(window.__hf?.animationEnd?.()).toBeCloseTo(20, 3);
      } finally {
        delete (window as Window & { __hfLottie?: unknown[] }).__hfLottie;
      }
    });

    it("reports an animation that runs past the declared length", () => {
      mountRoot("3");
      window.__timelines = { main: createMockTimelineOf([mockTween(0, 5)]) };
      initSandboxRuntimeModular();

      expect(window.__hf?.animationEnd?.()).toBe(5);
    });

    it("reports no end for a loop-inflated timeline", () => {
      mountRoot("3");
      window.__timelines = { main: createMockTimelineOf([mockTween(0, 100_000)]) };
      initSandboxRuntimeModular();

      expect(window.__hf?.animationEnd?.()).toBeNull();
    });

    it("counts one cycle of a repeating tween, not its repeats", () => {
      mountRoot("10");
      const timeline = createMockTimelineOf([mockTween(0.5, 1, 40)]);
      window.__timelines = { main: timeline };
      initSandboxRuntimeModular();

      expect(timeline.duration()).toBe(41.5);
      expect(window.__hf?.animationEnd?.()).toBe(1.5);
    });

    it("counts one cycle of a repeating tween inside a nested, time-scaled timeline", () => {
      mountRoot("10");
      const timeline = createMockTimelineOf([
        mockTween(0, 0.5),
        mockNestedTimeline(2, 2, [mockTween(0, 1, 40)]),
      ]);
      window.__timelines = { main: timeline };
      initSandboxRuntimeModular();

      expect(timeline.duration()).toBe(22.5);
      expect(window.__hf?.animationEnd?.()).toBe(2.5);
    });

    it("skips a child that is still endless and keeps the others", () => {
      mountRoot("3");
      window.__timelines = { main: createMockTimelineOf([mockTween(0, 2), mockTween(0, 1e10)]) };
      initSandboxRuntimeModular();

      expect(window.__hf?.animationEnd?.()).toBe(2);
    });

    // Its end is anchored where the runtime first sees it, so it would move with seeks and swaps.
    it("does not count a script-created WAAPI animation", () => {
      mountRoot("10");
      const doc = document as Document & { getAnimations?: () => unknown[] };
      doc.getAnimations = () => [
        {
          currentTime: 0,
          pause: () => {},
          addEventListener: () => {},
          effect: {
            getComputedTiming: () => ({
              delay: 0,
              duration: 1000,
              iterations: 40,
              endTime: 40_000,
            }),
          },
        },
      ];
      window.__timelines = { main: createMockTimelineOf([mockTween(0, 0.5)]) };
      try {
        initSandboxRuntimeModular();
        expect(window.__hf?.animationEnd?.()).toBe(0.5);
      } finally {
        delete doc.getAnimations;
      }
    });

    describe("under real GSAP", () => {
      const paused = () => gsap.timeline({ paused: true });
      const initWithRoot = (declared: string, root: ReturnType<typeof paused>) => {
        mountRoot(declared);
        window.gsap = gsap as unknown as typeof window.gsap;
        window.__timelines = { main: root as unknown as RuntimeTimelineLike };
        initSandboxRuntimeModular();
      };

      it("skips the filler that pads a short timeline to the declared length", () => {
        const root = paused().to({ x: 0 }, { x: 1, duration: 4 }, 0);
        initWithRoot("10", root);

        expect(root.duration()).toBe(10);
        expect(window.__hf?.animationEnd?.()).toBe(4);
      });

      it("reports no animation for an empty timeline the runtime fills", () => {
        initWithRoot("10", paused());

        expect(window.__player?.getDuration()).toBe(10);
        expect(window.__hf?.animationEnd?.()).toBeNull();
      });

      it("counts one cycle of a repeating tween", () => {
        const root = paused().to({ x: 0 }, { x: 1, duration: 1, repeat: 40 }, 0.5);
        initWithRoot("10", root);

        expect(root.duration()).toBe(41.5);
        expect(window.__hf?.animationEnd?.()).toBe(1.5);
      });

      it("counts a nested timeline's cycle in its parent's time", () => {
        const nested = gsap.timeline().to({ x: 0 }, { x: 1, duration: 1, repeat: 40 }).timeScale(2);
        const root = paused().to({ x: 0 }, { x: 1, duration: 0.5 }, 0).add(nested, 2);
        initWithRoot("10", root);

        expect(window.__hf?.animationEnd?.()).toBe(2.5);
      });

      it("counts a reversed tween forwards", () => {
        const reversed = gsap.to({ x: 0 }, { x: 1, duration: 2 }).reverse();
        const root = paused().add(reversed, 1);
        initWithRoot("20", root);

        expect(reversed.timeScale()).toBe(-1);
        expect(window.__hf?.animationEnd?.()).toBe(3);
      });

      const dots = (n: number) => Array.from({ length: n }, () => ({ x: 0 }));

      it("counts the first pass of a stagger that repeats each item", () => {
        const root = paused().to(
          dots(3),
          { x: 1, duration: 1, stagger: { each: 0.2, repeat: 2 } },
          0,
        );
        initWithRoot("10", root);

        expect(root.getChildren()[0]!.duration()).toBeCloseTo(3.4, 6);
        expect(window.__hf?.animationEnd?.()).toBeCloseTo(1.4, 6);
      });

      it("counts the first pass of a stagger that repeats each item forever", () => {
        const root = paused()
          .to({ x: 0 }, { x: 1, duration: 1 }, 0)
          .to(dots(5), { x: 1, duration: 1, stagger: { each: 1, repeat: -1 } }, 0);
        initWithRoot("10", root);

        expect(window.__hf?.animationEnd?.()).toBe(5);
      });

      it("counts one cycle of repeating keyframes", () => {
        const keyframes = [
          { x: 1, duration: 1 },
          { x: 2, duration: 1 },
        ];
        const root = paused().to({ x: 0 }, { keyframes, repeat: 3 }, 0);
        initWithRoot("10", root);

        expect(root.getChildren()[0]!.totalDuration()).toBe(8);
        expect(window.__hf?.animationEnd?.()).toBe(2);
      });

      it("counts a plain stagger to its last item's end", () => {
        const root = paused().to(dots(3), { x: 1, duration: 1, stagger: 0.2 }, 0.5);
        initWithRoot("10", root);

        expect(window.__hf?.animationEnd?.()).toBeCloseTo(1.9, 6);
      });

      it("stretches array keyframes to the tween's own duration", () => {
        const keyframes = [{ x: 0 }, { x: 100 }, { x: 200 }, { x: 300 }];
        const root = paused().to({ x: 0 }, { keyframes, duration: 4.4, ease: "none" }, 1);
        initWithRoot("10", root);

        expect(window.__hf?.animationEnd?.()).toBeCloseTo(5.4, 6);
      });

      it("stretches each staggered item's keyframes to the tween's duration", () => {
        const keyframes = [{ x: 10 }, { x: 20 }];
        const root = paused().to(dots(3), { keyframes, duration: 3, stagger: 0.5 }, 0);
        initWithRoot("10", root);

        expect(window.__hf?.animationEnd?.()).toBeCloseTo(4, 6);
      });

      it("counts a stagger tween at the duration set after it was made", () => {
        const stagger = gsap.to(dots(3), { x: 1, duration: 1, stagger: 0.2 }).duration(4);
        const root = paused().add(stagger, 0);
        initWithRoot("10", root);

        expect(window.__hf?.animationEnd?.()).toBeCloseTo(4, 6);
      });

      it("keeps the end when zero-length keyframes give no stretch", () => {
        const keyframes = [
          { x: 1, duration: 0 },
          { x: 2, duration: 0 },
        ];
        const root = paused()
          .to({ x: 0 }, { x: 1, duration: 1 }, 0)
          .to({ x: 0 }, { keyframes }, 0.5);
        initWithRoot("10", root);

        expect(window.__hf?.animationEnd?.()).toBe(1);
      });

      // GSAP leaves a paused child out of its parent, but author code may play it later.
      it("counts a paused child the same before and after author code plays it", () => {
        const sub = paused().to({ x: 0 }, { x: 100, duration: 6 });
        const root = paused().to({ x: 0 }, { x: 1, duration: 1 }, 0).add(sub, 1);
        root.call(() => void sub.play(), undefined, 0.5);
        initWithRoot("10", root);

        expect(window.__hf?.animationEnd?.()).toBe(7);
        root.seek(2, false);
        expect(sub.paused()).toBe(false);
        expect(window.__hf?.animationEnd?.()).toBe(7);
      });

      it("caps an auto-nested sub-composition at its host clip's end", () => {
        mountRoot("9");
        const host = document.createElement("div");
        host.setAttribute("data-composition-id", "scene");
        host.setAttribute("data-start", "1");
        host.setAttribute("data-duration", "3");
        host.classList.add("clip");
        document.querySelector("[data-root]")!.appendChild(host);
        // Authored scene timelines are commonly padded to their full length.
        const scene = paused().to({ x: 0 }, { x: 1, duration: 2 }, 0).to({}, { duration: 8 }, 0);
        const root = paused().to({ x: 0 }, { x: 1, duration: 1 }, 0);
        window.gsap = gsap as unknown as typeof window.gsap;
        window.__timelines = { main: root, scene } as never;
        initSandboxRuntimeModular();

        expect(root.duration()).toBe(9);
        expect(window.__hf?.animationEnd?.()).toBe(4);
      });
    });
  });

  describe("duration floor under real GSAP", () => {
    type Timeline = ReturnType<typeof gsap.timeline>;
    const seekBoxWidthAt = (time: number, build: (box: HTMLElement) => Timeline) => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-duration", "4");
      const box = document.createElement("div");
      box.style.width = "240px";
      root.appendChild(box);
      document.body.appendChild(root);
      const main = build(box);
      window.gsap = gsap as unknown as typeof window.gsap;
      window.__timelines = { main: main as unknown as RuntimeTimelineLike };
      initSandboxRuntimeModular();
      window.__player?.seek(time);
      return box.style.width;
    };

    it("renders a set-only root that the floor wraps", () => {
      const width = seekBoxWidthAt(1, (box) =>
        gsap.timeline({ paused: true }).set(box, { width: 340 }, 0),
      );
      expect(window.__player?.getDuration()).toBe(4);
      expect(width).toBe("340px");
    });

    it("leaves a root as long as the floor unwrapped", () => {
      let main: Timeline | undefined;
      const width = seekBoxWidthAt(1, (box) => {
        main = gsap.timeline({ paused: true }).set(box, { width: 340 }, 0).to({}, { duration: 4 });
        return main;
      });
      expect(main?.parent).toBe(gsap.globalTimeline);
      expect(main?.paused()).toBe(true);
      expect(width).toBe("340px");
    });
  });

  describe("mid-tween transforms under real GSAP", () => {
    type Timeline = ReturnType<typeof gsap.timeline>;
    afterEach(() => {
      delete (window as { gsap?: unknown }).gsap;
      gsap.config({ force3D: "auto" });
    });
    // Page order: the runtime script, the GSAP bundle, the composition's script, then DOMContentLoaded.
    const transformAt = (
      time: number,
      build: (box: HTMLElement) => Timeline,
      { gsapBeforeRuntime = false } = {},
    ) => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-duration", "4");
      const box = document.createElement("div");
      box.style.clipPath = "inset(0px 35.55px 0px 0px)";
      root.appendChild(box);
      document.body.appendChild(root);
      const raf = createManualRaf();
      const now = vi.spyOn(performance, "now").mockImplementation(() => raf.now());
      window.requestAnimationFrame =
        raf.requestAnimationFrame as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;
      try {
        window.__timelines = {};
        if (gsapBeforeRuntime) window.gsap = gsap as unknown as typeof window.gsap;
        installFlatGsapTransforms();
        if (!gsapBeforeRuntime) window.gsap = gsap as unknown as typeof window.gsap;
        expect(window.gsap).toBe(gsap);
        window.__timelines.main = build(box) as unknown as RuntimeTimelineLike;
        initSandboxRuntimeModular();
        for (let frame = 0; frame < 60; frame += 1) raf.step(16);
        window.__player?.seek(time);
        return box.style.transform;
      } finally {
        now.mockRestore();
      }
    };
    const tween = (vars: gsap.TweenVars) => ({ ...vars, duration: 2, ease: "none" });

    // A 3D transform puts the element on its own layer, where Chrome snaps a crop edge to whole pixels.
    it.each([
      [
        "a to() tween",
        (box: HTMLElement) => gsap.timeline({ paused: true }).to(box, tween({ scale: 1.25 }), 0),
      ],
      [
        "a from() tween",
        (box: HTMLElement) => gsap.timeline({ paused: true }).from(box, tween({ scale: 1.25 }), 0),
      ],
      [
        "a fromTo() tween",
        (box: HTMLElement) =>
          gsap.timeline({ paused: true }).fromTo(box, { scale: 1 }, tween({ scale: 1.25 }), 0),
      ],
      [
        "a tween on an element the script set() first",
        (box: HTMLElement) => {
          gsap.set(box, { scale: 1 });
          return gsap.timeline({ paused: true }).to(box, tween({ scale: 1.25 }), 0);
        },
      ],
    ])("draws %s in 2D mid-tween", (_name, build) => {
      expect(transformAt(1, build)).toBe("scale(1.125, 1.125)");
    });

    it("draws a set() then moved element in 2D when GSAP loaded before the runtime", () => {
      const transform = transformAt(
        1,
        (box) => {
          gsap.set(box, { x: 0 });
          return gsap.timeline({ paused: true }).to(box, tween({ x: 40 }), 0);
        },
        { gsapBeforeRuntime: true },
      );
      expect(transform).toBe("translate(20px, 0px)");
    });

    it("keeps a composition's own force3D setting", () => {
      const transform = transformAt(1, (box) => {
        gsap.config({ force3D: true });
        return gsap.timeline({ paused: true }).to(box, tween({ scale: 1.25 }), 0);
      });
      expect(transform).toBe("translate3d(0px, 0px, 0px) scale(1.125, 1.125)");
    });

    it("leaves an element GSAP only fades without an inline transform", () => {
      const transform = transformAt(1, (box) =>
        gsap.timeline({ paused: true }).to(box, tween({ opacity: 0.5 }), 0),
      );
      expect(transform).toBe("");
    });

    it("configures GSAP once when the runtime script runs twice", () => {
      const config = vi.spyOn(gsap, "config");
      try {
        installFlatGsapTransforms();
        installFlatGsapTransforms();
        window.gsap = gsap as unknown as typeof window.gsap;
        expect(config).toHaveBeenCalledTimes(1);
      } finally {
        config.mockRestore();
      }
    });

    it("still hands GSAP to an accessor that trapped window.gsap before the runtime", () => {
      const seen: unknown[] = [];
      let held: unknown;
      Object.defineProperty(window, "gsap", {
        configurable: true,
        get: () => held,
        set: (g) => {
          seen.push(g);
          held = g;
        },
      });
      const transform = transformAt(1, (box) =>
        gsap.timeline({ paused: true }).to(box, tween({ scale: 1.25 }), 0),
      );
      expect(seen).toEqual([gsap]);
      expect(transform).toBe("scale(1.125, 1.125)");
    });
  });

  // #6: a single timeline registered under a key that does NOT match the root's
  // data-composition-id must still bind (sole-timeline fallback) instead of
  // silently rendering the frozen t=0 DOM.
  it("binds the sole registered timeline when its key does not match the root id", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    // Registered under "wrong-key", not "main".
    window.__timelines = {
      "wrong-key": createMockTimeline(7),
    };

    initSandboxRuntimeModular();

    expect(window.__player?.getDuration()).toBe(7);
  });

  // #6: when the root id is unmatched AND two timelines are registered, the
  // fallback is ambiguous, so nothing is bound and the loud warning fires.
  it("does not bind any timeline when the root id is unmatched and multiple are registered", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    window.__timelines = {
      "wrong-key-a": createMockTimeline(7),
      "wrong-key-b": createMockTimeline(9),
    };

    initSandboxRuntimeModular();

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(window.__player?.getDuration()).toBe(0);
    expect(warned).toContain("[hyperframes]");
    expect(warned).toContain("Root timeline not bound");
    expect(warned).toContain("wrong-key-a");
    expect(warned).toContain("wrong-key-b");
  });

  it("pauses nested media that is outside the timed-media cache after a seek", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "slide-translation");
    child.setAttribute("data-start", "20");
    child.setAttribute("data-duration", "16");
    root.appendChild(child);

    const video = document.createElement("video");
    child.appendChild(video);
    Object.defineProperty(video, "duration", { value: 20, writable: true, configurable: true });
    Object.defineProperty(video, "paused", { value: false, writable: true, configurable: true });
    Object.defineProperty(video, "readyState", { value: 4, writable: true, configurable: true });
    Object.defineProperty(video, "currentTime", { value: 0, writable: true, configurable: true });
    const pause = () => {
      Object.defineProperty(video, "paused", { value: true, writable: true, configurable: true });
    };
    video.load = () => {};
    video.pause = pause;

    window.__timelines = {
      main: createMockTimeline(40),
      "slide-translation": createMockTimeline(16),
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    player?.seek(29);

    expect(video.paused).toBe(true);
    expect(video.currentTime).toBe(mediaElementTime(9));
  });

  // Regression (#1838): a video authoring its OWN data-start (the normal case
  // for a timed clip the studio positions on a track) took a fast literal-
  // value path that skipped adding the host composition's start offset —
  // unlike the no-own-data-start case above, which already went through
  // resolveStartForElement and got the offset for free. The video played
  // from the ROOT timeline's time instead of holding until its parent scene
  // began, desyncing from the correctly-offset GSAP overlay in the same scene.
  it("offsets a nested video's own data-start by its host composition's start", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "scene-2");
    child.setAttribute("data-start", "20");
    child.setAttribute("data-duration", "16");
    root.appendChild(child);

    const video = document.createElement("video");
    // Authored relative to scene-2's own local timeline, not the root's.
    video.setAttribute("data-start", "0");
    video.setAttribute("data-duration", "16");
    child.appendChild(video);
    Object.defineProperty(video, "duration", { value: 20, writable: true, configurable: true });
    Object.defineProperty(video, "paused", { value: true, writable: true, configurable: true });
    Object.defineProperty(video, "readyState", { value: 4, writable: true, configurable: true });
    Object.defineProperty(video, "currentTime", { value: 0, writable: true, configurable: true });
    video.load = () => {};
    video.play = () => Promise.resolve();

    window.__timelines = {
      main: createMockTimeline(40),
      "scene-2": createMockTimeline(16),
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    // Root t=25 is 5s into scene-2 (which starts at root t=20) — the video
    // must be 5s into its own local playback, not 25s (root time).
    player?.seek(25);

    expect(video.currentTime).toBe(mediaElementTime(5));
  });

  it("keeps a scene-local video visible inside a later template-mounted host", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "6");
    root.setAttribute("data-width", "360");
    root.setAttribute("data-height", "640");
    document.body.appendChild(root);

    const firstHost = document.createElement("div");
    firstHost.setAttribute("data-composition-id", "first");
    firstHost.setAttribute("data-composition-file", "compositions/first.html");
    firstHost.setAttribute("data-start", "0");
    firstHost.setAttribute("data-duration", "3");
    root.appendChild(firstHost);

    const firstVideo = document.createElement("video");
    firstVideo.setAttribute("data-start", "0");
    firstVideo.setAttribute("data-duration", "3");
    firstHost.appendChild(firstVideo);

    const secondHost = document.createElement("div");
    secondHost.setAttribute("data-composition-id", "second");
    secondHost.setAttribute("data-composition-file", "compositions/second.html");
    secondHost.setAttribute("data-start", "3");
    secondHost.setAttribute("data-duration", "3");
    root.appendChild(secondHost);

    const secondVideo = document.createElement("video");
    secondVideo.setAttribute("data-start", "0");
    secondVideo.setAttribute("data-duration", "3");
    secondHost.appendChild(secondVideo);

    window.__timelines = {
      main: createMockTimeline(6),
      first: createMockTimeline(3),
      second: createMockTimeline(3),
    };

    initSandboxRuntimeModular();
    window.__player?.renderSeek(4);

    expect(firstHost.style.visibility).toBe("hidden");
    expect(firstVideo.style.visibility).toBe("hidden");
    expect(secondHost.style.visibility).toBe("visible");
    expect(secondVideo.style.visibility).toBe("visible");
  });

  it("resolves media starts through arbitrarily nested composition hosts", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const outerHost = document.createElement("div");
    outerHost.setAttribute("data-composition-id", "outer");
    outerHost.setAttribute("data-composition-file", "outer.html");
    outerHost.setAttribute("data-start", "2");
    outerHost.setAttribute("data-duration", "6");
    root.appendChild(outerHost);

    const innerHost = document.createElement("div");
    innerHost.setAttribute("data-composition-id", "inner");
    innerHost.setAttribute("data-composition-file", "inner.html");
    innerHost.setAttribute("data-start", "3");
    innerHost.setAttribute("data-duration", "3");
    outerHost.appendChild(innerHost);

    const video = document.createElement("video");
    video.setAttribute("data-start", "1");
    video.setAttribute("data-duration", "1");
    innerHost.appendChild(video);

    window.__timelines = {
      main: createMockTimeline(10),
      outer: createMockTimeline(6),
      inner: createMockTimeline(3),
    };

    initSandboxRuntimeModular();

    expect(window.__hfResolveMediaStartSeconds?.(video)).toBe(6);
    window.__player?.renderSeek(5.5);
    expect(video.style.visibility).toBe("hidden");
    window.__player?.renderSeek(6.5);
    expect(video.style.visibility).toBe("visible");
  });

  it("keeps an overlapping numeric media start local to its delayed host", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const host = document.createElement("div");
    host.setAttribute("data-composition-id", "nested");
    host.setAttribute("data-composition-file", "nested.html");
    host.setAttribute("data-start", "2");
    host.setAttribute("data-duration", "6");
    root.appendChild(host);

    const video = document.createElement("video");
    video.setAttribute("data-start", "2");
    video.setAttribute("data-duration", "2");
    video.load = () => {};
    host.appendChild(video);

    window.__timelines = {
      main: createMockTimeline(10),
      nested: createMockTimeline(6),
    };

    initSandboxRuntimeModular();

    expect(window.__hfResolveMediaStartSeconds?.(video)).toBe(4);
    window.__player?.renderSeek(2.5);
    expect(video.style.visibility).toBe("hidden");
    window.__player?.renderSeek(4.5);
    expect(video.style.visibility).toBe("visible");
  });

  it("keeps a long video starting at zero local to its delayed composition host", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "120");
    document.body.appendChild(root);

    const host = document.createElement("div");
    host.setAttribute("data-composition-id", "nested-video");
    host.setAttribute("data-composition-file", "compositions/nested.html");
    host.setAttribute("data-start", "39.233");
    host.setAttribute("data-duration", "80");
    root.appendChild(host);

    const video = document.createElement("video");
    video.setAttribute("data-start", "0");
    video.setAttribute("data-duration", "80");
    video.load = () => {};
    host.appendChild(video);

    window.__timelines = {
      main: createMockTimeline(120),
      "nested-video": createMockTimeline(80),
    };

    initSandboxRuntimeModular();

    for (const globalTime of [
      42.353, 49.412, 56.471, 63.529, 70.588, 77.647, 84.706, 91.765, 98.824, 105.882, 112.941,
    ]) {
      window.__player?.renderSeek(globalTime);
      expect(video.style.visibility, `global ${globalTime}s`).toBe("visible");
    }
    expect(window.__hfResolveMediaStartSeconds?.(video)).toBeCloseTo(39.233);
  });

  it("uses the canonical resolver for reference starts, auto-start media, and inline hosts", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const intro = document.createElement("section");
    intro.id = "intro";
    intro.setAttribute("data-start", "0");
    intro.setAttribute("data-duration", "2");
    root.appendChild(intro);

    const inlineHost = document.createElement("div");
    inlineHost.setAttribute("data-composition-id", "inline");
    inlineHost.setAttribute("data-start", "intro + 1");
    inlineHost.setAttribute("data-duration", "2");
    root.appendChild(inlineHost);

    const video = document.createElement("video");
    video.setAttribute("data-hf-auto-start", "true");
    video.setAttribute("data-duration", "2");
    inlineHost.appendChild(video);

    window.__timelines = {
      main: createMockTimeline(10),
      inline: createMockTimeline(2),
    };

    initSandboxRuntimeModular();

    expect(window.__hfResolveMediaStartSeconds?.(video)).toBe(3);
  });

  it("updates visibility for timed elements inside nested compositions", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "nested");
    child.setAttribute("data-start", "10");
    child.setAttribute("data-duration", "10");
    root.appendChild(child);

    const sceneA = document.createElement("section");
    sceneA.id = "scene-a";
    sceneA.setAttribute("data-start", "0");
    sceneA.setAttribute("data-duration", "4");
    child.appendChild(sceneA);

    const sceneB = document.createElement("section");
    sceneB.id = "scene-b";
    sceneB.setAttribute("data-start", "4");
    sceneB.setAttribute("data-duration", "4");
    child.appendChild(sceneB);

    window.__timelines = {
      main: createMockTimeline(20),
      nested: createMockTimeline(8),
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    player?.seek(11);

    expect(sceneA.style.visibility).toBe("visible");
    expect(sceneB.style.visibility).toBe("hidden");

    player?.seek(15);

    expect(sceneA.style.visibility).toBe("hidden");
    expect(sceneB.style.visibility).toBe("visible");
  });

  it("hides GSAP tween targets inside a hidden timed clip (issue #1387)", () => {
    withStudioIframe(() => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-start", "0");
      root.setAttribute("data-duration", "8");
      root.setAttribute("data-width", "1920");
      root.setAttribute("data-height", "1080");
      document.body.appendChild(root);

      const captionOne = document.createElement("div");
      captionOne.id = "t01";
      captionOne.setAttribute("data-start", "0");
      captionOne.setAttribute("data-duration", "4");
      root.appendChild(captionOne);

      const lineOne = document.createElement("div");
      lineOne.className = "line";
      // Studio stamps full-duration pseudo-clips on GSAP tween targets.
      lineOne.setAttribute("data-start", "0");
      lineOne.setAttribute("data-duration", "8");
      captionOne.appendChild(lineOne);

      const captionTwo = document.createElement("div");
      captionTwo.id = "t02";
      captionTwo.setAttribute("data-start", "4");
      captionTwo.setAttribute("data-duration", "4");
      root.appendChild(captionTwo);

      const lineTwo = document.createElement("div");
      lineTwo.className = "line";
      lineTwo.setAttribute("data-start", "0");
      lineTwo.setAttribute("data-duration", "8");
      captionTwo.appendChild(lineTwo);

      window.__timelines = {
        main: createMockTimeline(8),
      };

      initSandboxRuntimeModular();

      const player = window.__player;
      expect(player).toBeDefined();

      player?.seek(1);

      expect(captionOne.style.visibility).toBe("visible");
      expect(lineOne.style.visibility).toBe("visible");
      expect(captionTwo.style.visibility).toBe("hidden");
      expect(lineTwo.style.visibility).toBe("hidden");

      player?.seek(5);

      expect(captionOne.style.visibility).toBe("hidden");
      expect(lineOne.style.visibility).toBe("hidden");
      expect(captionTwo.style.visibility).toBe("visible");
      expect(lineTwo.style.visibility).toBe("visible");
    });
  });

  it("hides timed descendants inside a hidden timed clip in render mode", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "8");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const panel = document.createElement("div");
    panel.id = "panel";
    panel.setAttribute("data-start", "0");
    panel.setAttribute("data-duration", "2");
    root.appendChild(panel);

    const bottomBand = document.createElement("div");
    bottomBand.className = "bottom-band";
    // Regression shape: a child strip outlives its parent scene. Without
    // ancestor suppression it can paint through after the parent has ended.
    bottomBand.setAttribute("data-start", "0");
    bottomBand.setAttribute("data-duration", "8");
    panel.appendChild(bottomBand);

    window.__timelines = {
      main: createMockTimeline(8),
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    player?.seek(3);

    expect(panel.style.visibility).toBe("hidden");
    expect(bottomBand.style.visibility).toBe("hidden");
  });

  it("forces data-hidden timed elements out of layout until the attribute is removed", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const hiddenClip = document.createElement("div");
    hiddenClip.style.position = "absolute";
    hiddenClip.setAttribute("data-start", "2");
    hiddenClip.setAttribute("data-duration", "4");
    hiddenClip.setAttribute("data-hidden", "");
    root.appendChild(hiddenClip);

    window.__timelines = {
      main: createMockTimeline(10),
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    player?.seek(0);
    expect(hiddenClip.style.display).toBe("none");

    player?.seek(3);
    expect(hiddenClip.style.display).toBe("none");

    player?.seek(7);
    expect(hiddenClip.style.display).toBe("none");

    hiddenClip.removeAttribute("data-hidden");

    player?.seek(3);
    expect(hiddenClip.style.visibility).toBe("visible");
    expect(hiddenClip.style.display).toBe("");

    player?.seek(7);
    expect(hiddenClip.style.visibility).toBe("hidden");
    expect(hiddenClip.style.display).toBe("");
  });

  it("hides a static data-hidden element that has no data-start, as the Studio-stamped copy is", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const overlay = document.createElement("div");
    overlay.setAttribute("data-hidden", "");
    root.appendChild(overlay);

    window.__timelines = {
      main: createMockTimeline(10),
    };

    initSandboxRuntimeModular();

    window.__player?.seek(1);
    expect(overlay.style.display).toBe("none");

    overlay.removeAttribute("data-hidden");
    window.__player?.seek(2);
    expect(overlay.style.display).toBe("");
    expect(overlay.style.visibility).toBe("");
  });

  it("hides an element with no data-start once it is given data-hidden after the film loaded", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const image = document.createElement("img");
    root.appendChild(image);

    window.__timelines = {
      main: createMockTimeline(10),
    };

    initSandboxRuntimeModular();

    window.__player?.seek(1);
    expect(image.style.display).toBe("");

    image.setAttribute("data-hidden", "");
    window.__player?.seek(2);
    expect(image.style.display).toBe("none");

    image.removeAttribute("data-hidden");
    window.__player?.seek(3);
    expect(image.style.display).toBe("");
  });

  describe("a clip the visibility pass hides gets the author's inline display back", () => {
    // A relative clip under a plain wrapper stays in flow (applyClipLayout only touches
    // root children), so the pass hides it with display:none rather than visibility.
    const mountClip = (display: string, priority = "", start = "2") => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-start", "0");
      root.setAttribute("data-duration", "10");
      document.body.appendChild(root);
      const wrapper = document.createElement("div");
      root.appendChild(wrapper);
      const clip = document.createElement("div");
      clip.style.position = "relative";
      clip.style.setProperty("display", display, priority);
      clip.setAttribute("data-start", start);
      clip.setAttribute("data-duration", "4");
      wrapper.appendChild(clip);
      window.__timelines = { main: createMockTimeline(10) };
      initSandboxRuntimeModular();
      return clip;
    };

    it("keeps the author's display:flex when a later clip appears", () => {
      const clip = mountClip("flex");
      window.__player?.seek(0);
      expect(clip.style.display).toBe("none");
      window.__player?.seek(3);
      expect(clip.style.display).toBe("flex");
    });

    it("keeps an author's display:none !important once the clip's time comes", () => {
      const clip = mountClip("none", "important");
      window.__player?.seek(0);
      window.__player?.seek(3);
      expect(clip.style.getPropertyValue("display")).toBe("none");
      expect(clip.style.getPropertyPriority("display")).toBe("important");
    });

    it("shows a clip whose inline display is a plain none at its start", () => {
      const clip = mountClip("none");
      window.__player?.seek(0);
      expect(clip.style.display).toBe("none");
      window.__player?.seek(3);
      expect(clip.style.display).toBe("");
    });

    it("keeps an author's plain display:none through a data-hidden toggle", () => {
      const clip = mountClip("none", "", "0");
      window.__player?.seek(1);
      clip.setAttribute("data-hidden", "");
      window.__player?.seek(1);
      clip.removeAttribute("data-hidden");
      window.__player?.seek(1);
      expect(clip.style.display).toBe("none");
    });

    it("keeps a data-hidden clip's own display, priority included, when the attribute goes", () => {
      const clip = mountClip("grid", "important");
      clip.setAttribute("data-hidden", "");
      window.__player?.seek(3);
      expect(clip.style.display).toBe("none");
      clip.removeAttribute("data-hidden");
      window.__player?.seek(3);
      expect(clip.style.getPropertyValue("display")).toBe("grid");
      expect(clip.style.getPropertyPriority("display")).toBe("important");
    });
  });

  it("excludes a data-hidden audio clip from Web Audio scheduling", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const hiddenAudio = document.createElement("audio");
    hiddenAudio.setAttribute("data-start", "0");
    hiddenAudio.setAttribute("data-duration", "10");
    hiddenAudio.setAttribute("data-hidden", "");
    hiddenAudio.load = () => {};
    hiddenAudio.play = vi.fn(() => Promise.resolve());
    root.appendChild(hiddenAudio);

    const audibleAudio = document.createElement("audio");
    audibleAudio.setAttribute("data-start", "0");
    audibleAudio.setAttribute("data-duration", "10");
    audibleAudio.load = () => {};
    audibleAudio.play = vi.fn(() => Promise.resolve());
    root.appendChild(audibleAudio);

    window.__timelines = { main: createMockTimeline(10) };
    initSandboxRuntimeModular();

    // `scheduleMediaElementPlayback`, not `decodeAudioElement`: the media-element
    // transport is the path the runtime tries FIRST for audio, and the decoded
    // buffer is only its fallback. What is under test either way is which
    // ELEMENTS get scheduled at all.
    const scheduleSpy = vi
      .spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback")
      .mockResolvedValue(null);

    const player = window.__player;
    player?.play();
    player?.seek(0);

    expect(scheduleSpy).toHaveBeenCalledTimes(1);
    expect(scheduleSpy.mock.calls[0]?.[0]).toBe(audibleAudio);
  });

  it("reschedules only when a data-hidden mutation actually moved something", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const hiddenAudio = document.createElement("audio");
    hiddenAudio.setAttribute("data-start", "0");
    hiddenAudio.setAttribute("data-duration", "10");
    hiddenAudio.setAttribute("data-hidden", "");
    hiddenAudio.load = () => {};
    hiddenAudio.play = vi.fn(() => Promise.resolve());
    root.appendChild(hiddenAudio);

    window.__timelines = { main: createMockTimeline(10) };
    initSandboxRuntimeModular();

    const stopSpy = vi.spyOn(WebAudioTransport.prototype, "stopAll");
    const player = window.__player;
    player?.play();

    // A seek stops the transport itself, so the COUNT is the measure. Without
    // the dirty gate the reschedule fired on every visibility pass, adding a
    // second stop — an audible stop-and-restart across the whole mix — to
    // rebuild an identical active set.
    stopSpy.mockClear();
    player?.seek(1, { keepPlaying: true });
    const seekOnly = stopSpy.mock.calls.length;

    // The dirty flag is set by a data-hidden MUTATION, so the toggle is the
    // gesture; a plain seek never reaches the reschedule at all.
    stopSpy.mockClear();
    hiddenAudio.removeAttribute("data-hidden");
    player?.seek(2, { keepPlaying: true });
    const afterToggle = stopSpy.mock.calls.length;

    expect(seekOnly).toBe(1);
    expect(afterToggle).toBe(seekOnly + 1);
  });

  it("batches a mid-playback data-hidden toggle into exactly one Web Audio reschedule", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    // Two separately-toggled audio clips (not a wrapper div — the visibility
    // sweep only walks [data-start] nodes, so the attribute must sit on each
    // timed element itself, matching how the eye button hides per-element).
    const audioA = document.createElement("audio");
    audioA.setAttribute("data-start", "0");
    audioA.setAttribute("data-duration", "10");
    audioA.setAttribute("data-hidden", "");
    audioA.load = () => {};
    audioA.play = vi.fn(() => Promise.resolve());
    root.appendChild(audioA);

    const audioB = document.createElement("audio");
    audioB.setAttribute("data-start", "0");
    audioB.setAttribute("data-duration", "10");
    audioB.setAttribute("data-hidden", "");
    audioB.load = () => {};
    audioB.play = vi.fn(() => Promise.resolve());
    root.appendChild(audioB);

    window.__timelines = { main: createMockTimeline(10) };
    initSandboxRuntimeModular();

    const player = window.__player;
    // play() alone (no seek) already runs one visibility pass while the clock
    // is playing, registering both clips as hidden — the baseline this test
    // toggles away from.
    player?.play();

    const scheduleSpy = vi
      .spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback")
      .mockResolvedValue(null);
    const generationSpy = vi.spyOn(WebAudioTransport.prototype, "startGeneration");

    // Both become visible in the SAME sync pass — must still be one reschedule.
    // keepPlaying: a plain seek() pauses the clock before re-syncing visibility,
    // which would make the hiddenAudioDirty branch's isPlaying() gate a no-op.
    audioA.removeAttribute("data-hidden");
    audioB.removeAttribute("data-hidden");
    player?.seek(1, { keepPlaying: true });

    expect(generationSpy).toHaveBeenCalledTimes(1);
    expect(scheduleSpy).toHaveBeenCalledTimes(2);
  });

  // Scheduling does NOT replace the active set: it bumps a generation, which
  // only rejects schedules still in flight. Every source already started keeps
  // playing and there is no per-element dedup, so rescheduling on its own laid
  // a second buffer source over every sounding clip — the whole mix doubled,
  // slightly out of phase, from one mute click until the next pause.
  it("stops the running sources before rescheduling on a data-hidden toggle", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const audio = document.createElement("audio");
    audio.setAttribute("data-start", "0");
    audio.setAttribute("data-duration", "10");
    audio.setAttribute("data-hidden", "");
    audio.load = () => {};
    audio.play = vi.fn(() => Promise.resolve());
    root.appendChild(audio);

    window.__timelines = { main: createMockTimeline(10) };
    initSandboxRuntimeModular();
    const player = window.__player;
    player?.play();

    vi.spyOn(WebAudioTransport.prototype, "decodeAudioElement").mockResolvedValue(null);
    const stopSpy = vi.spyOn(WebAudioTransport.prototype, "stopAll");
    const generationSpy = vi.spyOn(WebAudioTransport.prototype, "startGeneration");

    audio.removeAttribute("data-hidden");
    player?.seek(1, { keepPlaying: true });

    expect(generationSpy).toHaveBeenCalledTimes(1);
    // Two: `seek` clears the graph on its way in, and the toggle's own
    // reschedule clears it again. Only the second one is what this covers —
    // without it the count is 1 and the reschedule stacks on live sources.
    expect(stopSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    // Order matters, not just presence: stopping AFTER the reschedule would
    // silence the clips it had just started.
    const lastStop = Math.max(...stopSpy.mock.invocationCallOrder);
    expect(lastStop).toBeLessThan(generationSpy.mock.invocationCallOrder[0] ?? 0);
  });

  it("does not stamp Studio timing on GSAP targets inside authored timed clips", () => {
    withStudioIframe(() => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-start", "0");
      root.setAttribute("data-duration", "8");
      root.setAttribute("data-width", "1920");
      root.setAttribute("data-height", "1080");
      document.body.appendChild(root);

      const caption = document.createElement("div");
      caption.id = "t01";
      caption.setAttribute("data-start", "0");
      caption.setAttribute("data-duration", "4");
      root.appendChild(caption);

      const line = document.createElement("div");
      line.className = "line";
      caption.appendChild(line);

      const tweenTarget = {
        targets: () => [line],
      };
      const timeline = createMockTimeline(8) as RuntimeTimelineLike & {
        getChildren: (nested?: boolean) => Array<{ targets: () => Element[] }>;
      };
      timeline.getChildren = () => [tweenTarget];

      window.__timelines = {
        main: timeline,
      };

      initSandboxRuntimeModular();

      expect(line.hasAttribute("data-start")).toBe(false);
      expect(line.hasAttribute("data-duration")).toBe(false);
    });
  });

  it("hides tween targets inside inactive multi-panel beats (niemmo panel stack)", () => {
    withStudioIframe(() => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "niemmo-launch-50");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-start", "0");
      root.setAttribute("data-duration", "50");
      root.setAttribute("data-width", "1280");
      root.setAttribute("data-height", "720");
      document.body.appendChild(root);

      const panelA = document.createElement("div");
      panelA.className = "panel clip";
      panelA.setAttribute("data-composition-id", "cold-open");
      panelA.setAttribute("data-start", "0");
      panelA.setAttribute("data-duration", "2");
      root.appendChild(panelA);

      const headlineA = document.createElement("h1");
      headlineA.className = "co-headline";
      headlineA.setAttribute("data-start", "0");
      headlineA.setAttribute("data-duration", "50");
      panelA.appendChild(headlineA);

      const panelB = document.createElement("div");
      panelB.className = "panel clip";
      panelB.setAttribute("data-composition-id", "problem-dev-beat");
      panelB.setAttribute("data-start", "2");
      panelB.setAttribute("data-duration", "2.5");
      root.appendChild(panelB);

      const headlineB = document.createElement("h1");
      headlineB.className = "pb-headline";
      headlineB.setAttribute("data-start", "0");
      headlineB.setAttribute("data-duration", "50");
      panelB.appendChild(headlineB);

      window.__timelines = {
        "niemmo-launch-50": createMockTimeline(50),
      };

      initSandboxRuntimeModular();

      const player = window.__player;
      expect(player).toBeDefined();

      player?.seek(1);

      expect(panelA.style.visibility).toBe("visible");
      expect(headlineA.style.visibility).toBe("visible");
      expect(panelB.style.visibility).toBe("hidden");
      expect(headlineB.style.visibility).toBe("hidden");

      player?.seek(3);

      expect(panelA.style.visibility).toBe("hidden");
      expect(headlineA.style.visibility).toBe("hidden");
      expect(panelB.style.visibility).toBe("visible");
      expect(headlineB.style.visibility).toBe("visible");
    });
  });

  it("clamps nested media to the authored host window on seek", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "slide-translation");
    child.setAttribute("data-start", "20");
    child.setAttribute("data-duration", "16");
    root.appendChild(child);

    const video = document.createElement("video");
    child.appendChild(video);
    Object.defineProperty(video, "duration", { value: 20, writable: true, configurable: true });
    Object.defineProperty(video, "paused", { value: false, writable: true, configurable: true });
    Object.defineProperty(video, "readyState", { value: 4, writable: true, configurable: true });
    Object.defineProperty(video, "currentTime", { value: 0, writable: true, configurable: true });
    const pause = () => {
      Object.defineProperty(video, "paused", { value: true, writable: true, configurable: true });
    };
    video.load = () => {};
    video.pause = pause;

    window.__timelines = {
      main: createMockTimeline(40),
      "slide-translation": createMockTimeline(16),
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    player?.seek(37);

    expect(video.paused).toBe(true);
    expect(video.currentTime).toBe(0);
  });

  describe("a looped sound in a slot longer than its source", () => {
    function audioIn(loop: boolean): HTMLAudioElement {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-width", "1920");
      root.setAttribute("data-height", "1080");
      document.body.appendChild(root);
      const audio = document.createElement("audio");
      audio.setAttribute("data-start", "2");
      audio.setAttribute("data-duration", "18");
      audio.loop = loop;
      root.appendChild(audio);
      Object.defineProperty(audio, "duration", { value: 4, writable: true, configurable: true });
      Object.defineProperty(audio, "paused", { value: true, writable: true, configurable: true });
      Object.defineProperty(audio, "readyState", { value: 4, writable: true, configurable: true });
      Object.defineProperty(audio, "currentTime", { value: 0, writable: true, configurable: true });
      audio.load = () => {};
      audio.pause = () => {};
      window.__timelines = { main: createMockTimeline(20) };
      initSandboxRuntimeModular();
      return audio;
    }

    // fails without the fix: the clip ended at its 4 s source, so preview paused it after one pass.
    it("is placed on its second pass at 7 s", () => {
      const audio = audioIn(true);
      window.__player?.seek(7);
      expect(audio.currentTime).toBeCloseTo(1, 3);
    });

    it("still ends with its source when it does not loop", () => {
      const audio = audioIn(false);
      window.__player?.seek(7);
      expect(audio.currentTime).toBe(0);
    });
  });

  it("seeks sub-composition timelines at data-start near 0 during renderSeek", () => {
    // Regression: sub-compositions starting at or near t=0 kept their initial CSS state
    // in render. Each scene now gets its own seek, so the paused root need not reach it.
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "24");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const hookHost = document.createElement("div");
    hookHost.setAttribute("data-composition-id", "hook");
    hookHost.setAttribute("data-start", "0.001");
    hookHost.setAttribute("data-duration", "2");
    hookHost.setAttribute("data-track-index", "0");
    hookHost.classList.add("clip");
    root.appendChild(hookHost);

    const laterHost = document.createElement("div");
    laterHost.setAttribute("data-composition-id", "tweet");
    laterHost.setAttribute("data-start", "1.5");
    laterHost.setAttribute("data-duration", "4.5");
    laterHost.setAttribute("data-track-index", "1");
    laterHost.classList.add("clip");
    root.appendChild(laterHost);

    const hookTimeline = createMockTimeline(2);
    const tweetTimeline = createMockTimeline(4.5);
    const rootTimeline = createMockTimeline(24);

    window.__timelines = {
      main: rootTimeline,
      hook: hookTimeline,
      tweet: tweetTimeline,
    };

    // A scene's callbacks must not run inside the root's pass, so the root sees it paused.
    const pausedDuringRootSeek: Array<[boolean, boolean]> = [];
    const rootTotalTime = rootTimeline.totalTime!;
    rootTimeline.totalTime = (time?: number, suppressEvents?: boolean) => {
      pausedDuringRootSeek.push([hookTimeline.paused!(), tweetTimeline.paused!()]);
      return rootTotalTime.call(rootTimeline, time, suppressEvents);
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    // Simulate that the hook timeline was paused (as happens when
    // children are added to a paused root timeline in GSAP)
    hookTimeline.paused!(true);
    tweetTimeline.paused!(true);
    pausedDuringRootSeek.length = 0;

    // Seek to 0.5s — well within the hook's window [0.001, 2.001]
    player?.renderSeek(0.5);

    expect(pausedDuringRootSeek.length).toBeGreaterThan(0);
    for (const pausedPair of pausedDuringRootSeek) expect(pausedPair).toEqual([true, true]);
    expect(hookTimeline.time()).toBeCloseTo(0.499, 6);
    expect(tweetTimeline.time()).toBe(0);

    // The hook host should be visible at t=0.5
    expect(hookHost.style.visibility).toBe("visible");
  });

  it("seeks child compositions in source time using host offset and playback rate", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "20");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "child");
    child.setAttribute("data-start", "3");
    child.setAttribute("data-duration", "8");
    child.setAttribute("data-playback-start", "1.5");
    child.setAttribute("data-playback-rate", "2");
    root.appendChild(child);

    const childTimeline = createMockTimeline(6);
    window.__timelines = { main: createMockTimeline(20), child: childTimeline };
    initSandboxRuntimeModular();

    window.__player?.renderSeek(5);
    expect(childTimeline.time()).toBeCloseTo(5.5);

    window.__player?.renderSeek(10);
    expect(childTimeline.time()).toBe(6);
  });

  it("keeps the root GSAP render nudge for normal frames but not silent probes", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const seekCalls: Array<{ time: number; suppressEvents?: boolean }> = [];
    const rootTimeline = createMockTimeline(10);
    const originalTotalTime = rootTimeline.totalTime;
    rootTimeline.totalTime = (time: number, suppressEvents?: boolean) => {
      if (time !== undefined) seekCalls.push({ time, suppressEvents });
      return originalTotalTime?.(time, suppressEvents);
    };

    window.__timelines = { main: rootTimeline };
    initSandboxRuntimeModular();
    seekCalls.length = 0;

    window.__player?.renderSeek(2);

    expect(seekCalls).toEqual([
      { time: 2, suppressEvents: false },
      { time: 1.999, suppressEvents: true },
      { time: 2, suppressEvents: true },
    ]);

    seekCalls.length = 0;
    window.__player?.renderSeek(3, { suppressEvents: true });

    expect(seekCalls).toEqual([{ time: 3, suppressEvents: true }]);
  });

  it("does not nudge root GSAP timelines that contain zero-duration callbacks", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const seekCalls: Array<{ time: number; suppressEvents?: boolean }> = [];
    const rootTimeline = createMockTimeline(10);
    const originalTotalTime = rootTimeline.totalTime;
    rootTimeline.totalTime = (time: number, suppressEvents?: boolean) => {
      if (time !== undefined) seekCalls.push({ time, suppressEvents });
      return originalTotalTime?.(time, suppressEvents);
    };
    Object.assign(rootTimeline, {
      getChildren: () => [
        {
          vars: { onComplete: () => {} },
          duration: () => 0,
          totalDuration: () => 0,
        },
      ],
    });

    window.__timelines = { main: rootTimeline };
    initSandboxRuntimeModular();
    seekCalls.length = 0;

    window.__player?.renderSeek(2);

    expect(seekCalls).toEqual([{ time: 2, suppressEvents: false }]);
  });

  // A sealed frame gets each seek as its own message, so Studio re-renders it with one seek to the time it shows.
  const rootSeeking = (children?: unknown[]) => {
    document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1920" data-height="1080"></div>`;
    const seekCalls: Array<{ time: number; suppressEvents?: boolean }> = [];
    const rootTimeline = createMockTimeline(10);
    const originalTotalTime = rootTimeline.totalTime;
    rootTimeline.totalTime = (time: number, suppressEvents?: boolean) => {
      if (time !== undefined) seekCalls.push({ time, suppressEvents });
      return originalTotalTime?.(time, suppressEvents);
    };
    if (children) Object.assign(rootTimeline, { getChildren: () => children });
    window.__timelines = { main: rootTimeline };
    initSandboxRuntimeModular();
    window.__player?.seek(2);
    seekCalls.length = 0;
    window.__player?.seek(2);
    return seekCalls;
  };

  it("redraws the root timeline on a seek to the time it already shows", () => {
    expect(rootSeeking()).toEqual([
      { time: 2, suppressEvents: false },
      { time: 1.999, suppressEvents: true },
      { time: 2, suppressEvents: true },
    ]);
  });

  it("does not redraw a root timeline holding a zero-duration callback on a seek to its own time", () => {
    const callback = { vars: { onComplete: () => {} }, duration: () => 0, totalDuration: () => 0 };
    // Known limit: a redraw would fire the callback again, so only the seek itself lands.
    expect(rootSeeking([callback])).toEqual([{ time: 2, suppressEvents: false }]);
  });

  it("keeps a later root tween's value over a nested scene the root already drew", () => {
    document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0" data-duration="2" data-width="1920" data-height="1080"><div data-composition-id="child" data-start="0" data-duration="2"><div id="box"></div></div></div>`;
    const box = document.getElementById("box")!;
    const options = { duration: 2, ease: "none", immediateRender: false, lazy: false };
    const child = gsap.timeline({ smoothChildTiming: false });
    child.fromTo(box, { opacity: 0 }, { ...options, opacity: 1, overwrite: false }, 0);
    const main = gsap.timeline({ paused: true, smoothChildTiming: false });
    main.add(child, 0);
    main.fromTo(box, { opacity: 0.8 }, { ...options, opacity: 1, overwrite: false }, 0);
    window.__timelines = { main, child };
    initSandboxRuntimeModular();

    window.__player?.renderSeek(1);
    expect(Number(box.style.opacity)).toBeCloseTo(0.9, 5);

    child.set({}, {}, 1.5);
    window.__player?.renderSeek(1);
    expect(Number(box.style.opacity)).toBeCloseTo(0.9, 5);
  });

  it("fires a call added after the first seek exactly once", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const main = gsap.timeline({ paused: true }).to({ x: 0 }, { x: 1, duration: 10 });
    window.__timelines = { main };
    initSandboxRuntimeModular();
    window.__player?.renderSeek(1);

    const fired = vi.fn();
    main.call(fired, [], 2);
    window.__player?.renderSeek(2);
    window.__player?.renderSeek(3);

    expect(fired).toHaveBeenCalledTimes(1);
  });

  it("fires a call on the playhead once when a readiness pass runs between seeks", () => {
    vi.useFakeTimers();
    document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1920" data-height="1080"></div>`;
    const fired = vi.fn();
    const main = gsap.timeline({ paused: true }).to({ x: 0 }, { x: 1, duration: 10 });
    main.call(fired, [], 2);
    window.__timelines = { main };
    initSandboxRuntimeModular();

    window.__player?.renderSeek(2);
    vi.runOnlyPendingTimers();
    window.__player?.renderSeek(3);

    expect(fired).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("shows pip video at global start time even when host composition starts late", () => {
    // Regression: resolveStartForElement used to add the host composition's start on top of
    // the video's own data-start, causing double-offset. A pip video with data-start="45.40"
    // inside a host at data-start="45.40" would resolve to 90.80 and stay permanently hidden.
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const host = document.createElement("div");
    host.setAttribute("data-composition-id", "scene-pip");
    host.setAttribute("data-composition-file", "compositions/pip.html");
    host.setAttribute("data-start", "45.40");
    host.setAttribute("data-duration", "7.06");
    root.appendChild(host);

    const innerRoot = document.createElement("div");
    innerRoot.setAttribute("data-composition-id", "scene-pip");
    host.appendChild(innerRoot);

    // pip-wired video: data-start is authored in global time (same value as host)
    const pipVideo = document.createElement("video");
    pipVideo.setAttribute("data-start", "45.40");
    pipVideo.setAttribute("data-hf-media-start-basis", "global");
    pipVideo.setAttribute("data-duration", "7.06");
    Object.defineProperty(pipVideo, "paused", { value: true, configurable: true });
    Object.defineProperty(pipVideo, "readyState", { value: 0, configurable: true });
    Object.defineProperty(pipVideo, "currentTime", {
      value: 0,
      writable: true,
      configurable: true,
    });
    pipVideo.load = () => {};
    innerRoot.appendChild(pipVideo);

    (window as Window & { __timelines?: Record<string, RuntimeTimelineLike> }).__timelines = {
      main: createMockTimeline(60),
      "scene-pip": createMockTimeline(7.06),
    };

    initSandboxRuntimeModular();

    expect(window.__hfResolveMediaStartSeconds?.(pipVideo)).toBeCloseTo(45.4);

    const player = (
      window as Window & {
        __player?: { seek: (timeSeconds: number) => void };
      }
    ).__player;
    expect(player).toBeDefined();

    // Before the fix: resolveStartForElement(pipVideo) = 45.40 + 45.40 = 90.80, so the
    // video would be hidden at t=46 (90.80 > 46). After the fix: start = 45.40, visible.
    player?.seek(46);
    expect(pipVideo.style.visibility).toBe("visible");

    player?.seek(53);
    expect(pipVideo.style.visibility).toBe("hidden");

    player?.seek(44);
    expect(pipVideo.style.visibility).toBe("hidden");
  });

  // The clip manifest the studio timeline draws and the runtime that actually
  // plays the media must resolve a media element's absolute start through the
  // same function. When they disagree the editor is a lie: the clip is drawn at
  // one time and plays at another, and nothing fails.
  //
  // Both cases below are read from the SAME DOM the runtime just initialised,
  // so the expected value is whatever playback uses, never a hardcoded number.
  it("reports the same media start in the clip manifest as the runtime plays at", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    document.body.appendChild(root);

    const host = document.createElement("div");
    host.setAttribute("data-composition-id", "scene-pip");
    host.setAttribute("data-composition-file", "compositions/pip.html");
    host.setAttribute("data-start", "45.40");
    host.setAttribute("data-duration", "7.06");
    root.appendChild(host);

    // Legacy root-global authoring: data-start is already absolute, so the host
    // offset must NOT be added on top of it.
    const pipVideo = document.createElement("video");
    pipVideo.id = "pip";
    pipVideo.setAttribute("data-start", "45.40");
    pipVideo.setAttribute("data-hf-media-start-basis", "global");
    pipVideo.setAttribute("data-duration", "7.06");
    host.appendChild(pipVideo);

    window.__timelines = {
      main: createMockTimeline(60),
      "scene-pip": createMockTimeline(7.06),
    };
    initSandboxRuntimeModular();

    const runtimeStart = window.__hfResolveMediaStartSeconds?.(pipVideo);
    const manifestClip = collectRuntimeTimelinePayload({ canonicalFps: 30 }).clips.find(
      (clip) => clip.id === "pip",
    );
    expect(runtimeStart).toBeCloseTo(45.4);
    expect(manifestClip?.start).toBeCloseTo(runtimeStart!);
  });

  it("keeps a composition-local media clip in the manifest at the time it plays", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    document.body.appendChild(root);

    // No data-duration and no registered timeline anywhere, so the media window
    // IS the composition's duration — which is what the second, attribute-only
    // start derivation used to get wrong.
    const host = document.createElement("div");
    host.setAttribute("data-composition-id", "scene-a");
    host.setAttribute("data-start", "10");
    root.appendChild(host);

    const nested = document.createElement("video");
    nested.id = "nested";
    nested.setAttribute("data-start", "2");
    nested.setAttribute("data-duration", "3");
    host.appendChild(nested);

    window.__timelines = {};
    initSandboxRuntimeModular();

    const runtimeStart = window.__hfResolveMediaStartSeconds?.(nested);
    const manifestClip = collectRuntimeTimelinePayload({ canonicalFps: 30 }).clips.find(
      (clip) => clip.id === "nested",
    );
    expect(runtimeStart).toBeCloseTo(12);
    expect(manifestClip?.start).toBeCloseTo(runtimeStart!);
    expect(manifestClip?.duration).toBeCloseTo(3);
  });

  it("shows auto-injected video at host time, not at t=0", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const host = document.createElement("div");
    host.setAttribute("data-composition-id", "intro");
    host.setAttribute("data-start", "10");
    host.setAttribute("data-duration", "5");
    root.appendChild(host);

    const innerRoot = document.createElement("div");
    innerRoot.setAttribute("data-composition-id", "intro");
    host.appendChild(innerRoot);

    const video = document.createElement("video");
    video.setAttribute("data-start", "0");
    video.setAttribute("data-hf-auto-start", "");
    video.setAttribute("data-duration", "5");
    Object.defineProperty(video, "paused", { value: true, configurable: true });
    Object.defineProperty(video, "readyState", { value: 0, configurable: true });
    Object.defineProperty(video, "currentTime", {
      value: 0,
      writable: true,
      configurable: true,
    });
    video.load = () => {};
    innerRoot.appendChild(video);

    (window as Window & { __timelines?: Record<string, RuntimeTimelineLike> }).__timelines = {
      main: createMockTimeline(30),
      intro: createMockTimeline(5),
    };

    initSandboxRuntimeModular();

    const player = (
      window as Window & {
        __player?: { seek: (timeSeconds: number) => void };
      }
    ).__player;
    expect(player).toBeDefined();

    player?.seek(12);
    expect(video.style.visibility).toBe("visible");

    player?.seek(5);
    expect(video.style.visibility).toBe("hidden");

    player?.seek(16);
    expect(video.style.visibility).toBe("hidden");
  });

  it("un-hides a later root-level video once active, even though it starts inactive and unstyled", () => {
    // Root-level `[data-start]` children with no authored `position` start out
    // `position: static` until `applyClipLayout` force-absolutizes them, so a
    // visibility pass over the still-inactive second clip can observe `static`
    // and cache it as in-flow before that forcing runs. The un-hide path used to
    // re-derive that in-flow status rather than track whether it had actually
    // applied `display:none`, so the corrected, no-longer-in-flow reading made
    // it skip the removal and the clip stayed `display:none` for the rest of the
    // render even once active.
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "20");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const clipA = document.createElement("video");
    clipA.id = "clip-a";
    clipA.setAttribute("data-start", "0");
    clipA.setAttribute("data-duration", "10");
    root.appendChild(clipA);

    const clipB = document.createElement("video");
    clipB.id = "clip-b";
    clipB.setAttribute("data-start", "10");
    clipB.setAttribute("data-duration", "10");
    root.appendChild(clipB);

    window.__timelines = { main: createMockTimeline(20) };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    // Evaluate the still-inactive second clip at least once before it becomes
    // active — the shape that used to poison the cache.
    player?.seek(0);
    expect(clipB.style.visibility).toBe("hidden");

    player?.seek(15);
    expect(clipB.style.visibility).toBe("visible");
    expect(clipB.style.display).not.toBe("none");
  });

  it("allocates color grading only for the active timed media", () => {
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "4");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const futureComposition = document.createElement("div");
    futureComposition.id = "future-composition";
    futureComposition.setAttribute("data-start", "2");
    root.appendChild(futureComposition);

    for (const [id, start] of [
      ["first", "0"],
      ["second", "2"],
    ]) {
      const video = document.createElement("video");
      video.id = id;
      video.setAttribute("data-start", start);
      video.setAttribute("data-duration", "2");
      video.setAttribute("data-color-grading", '{"adjust":{"exposure":0.1}}');
      Object.defineProperty(video, "paused", { value: true, configurable: true });
      Object.defineProperty(video, "readyState", { value: 0, configurable: true });
      video.load = () => {};
      root.appendChild(video);
    }

    window.__timelines = { main: createMockTimeline(4) };
    initSandboxRuntimeModular();

    expect(getContextSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById("first")?.style.visibility).toBe("visible");
    expect(document.getElementById("second")?.style.visibility).toBe("hidden");
    expect(futureComposition.style.visibility).toBe("hidden");
    expect(futureComposition.style.display).toBe("none");

    window.__player?.seek(3);

    expect(getContextSpy).toHaveBeenCalledTimes(2);
    expect(document.getElementById("first")?.style.visibility).toBe("hidden");
    expect(document.getElementById("second")?.style.visibility).toBe("visible");
  });

  it("plays scheduled child timelines without a captured root timeline when audio has failed", () => {
    const raf = createManualRaf();
    vi.spyOn(performance, "now").mockImplementation(() => raf.now());
    window.requestAnimationFrame = raf.requestAnimationFrame as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;

    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "4");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const child = document.createElement("div");
    child.setAttribute("data-composition-id", "scene");
    child.setAttribute("data-start", "0");
    child.setAttribute("data-duration", "4");
    root.appendChild(child);

    const audio = document.createElement("audio");
    audio.setAttribute("data-start", "0");
    audio.setAttribute("data-duration", "4");
    Object.defineProperty(audio, "error", {
      value: { code: 4, message: "format error" },
      configurable: true,
    });
    Object.defineProperty(audio, "networkState", {
      value: HTMLMediaElement.NETWORK_NO_SOURCE,
      configurable: true,
    });
    Object.defineProperty(audio, "readyState", {
      value: HTMLMediaElement.HAVE_NOTHING,
      configurable: true,
    });
    Object.defineProperty(audio, "paused", { value: true, configurable: true });
    Object.defineProperty(audio, "currentTime", { value: 0, writable: true, configurable: true });
    audio.load = () => {};
    audio.play = vi.fn(() => Promise.reject(new Error("format error")));
    root.appendChild(audio);

    const childTimeline = createMockTimeline(4);
    window.__timelines = {
      scene: childTimeline,
    };

    initSandboxRuntimeModular();

    const player = window.__player;
    expect(player).toBeDefined();

    player?.play();
    // Sub-threshold steps: the stall policy treats one big unread jump as a stall.
    for (let steps = 0; steps < 4; steps++) raf.step(250);

    expect(player?.isPlaying()).toBe(true);
    expect(player?.getTime()).toBeCloseTo(1, 1);
    expect(childTimeline.time()).toBeCloseTo(1, 1);
  });

  const mountLateSfx = () => {
    const raf = createManualRaf();
    vi.spyOn(performance, "now").mockImplementation(() => raf.now());
    window.requestAnimationFrame = raf.requestAnimationFrame as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "4");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);
    const sfx = document.createElement("audio");
    sfx.setAttribute("data-start", "1");
    sfx.setAttribute("data-duration", "1");
    sfx.setAttribute("src", "/assets/click.mp3");
    Object.defineProperty(sfx, "paused", { value: true, writable: true, configurable: true });
    Object.defineProperty(sfx, "currentTime", { value: 0, writable: true, configurable: true });
    Object.defineProperty(sfx, "readyState", { value: 4, configurable: true });
    const startedAt: number[] = [];
    sfx.play = vi.fn(() => {
      startedAt.push(window.__player!.getTime());
      Object.assign(sfx, { paused: false });
      return Promise.resolve();
    });
    sfx.pause = vi.fn(() => Object.assign(sfx, { paused: true }));
    root.appendChild(sfx);
    window.__timelines = { main: createMockTimeline(4) };
    initSandboxRuntimeModular();
    return { raf, sfx, startedAt };
  };

  it("starts an audio clip on the tick before its time, not the tick after", () => {
    const { raf, startedAt } = mountLateSfx();
    window.__player?.play();
    for (let frame = 0; frame < 75; frame++) raf.step(16);

    expect(startedAt.length).toBeGreaterThan(0);
    expect(startedAt[0]).toBeLessThan(1);
    expect(startedAt[0]).toBeGreaterThanOrEqual(1 - 0.02);
  });

  it("primes a clip that starts later inside the tap on iOS, so a late start is not refused", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
    );
    const { sfx } = mountLateSfx();
    window.__player?.play();
    expect(sfx.play).toHaveBeenCalledTimes(1);
    expect(sfx.pause).toHaveBeenCalledTimes(1);
  });

  const setRate = (playbackRate: number) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { source: "hf-parent", type: "control", action: "set-playback-rate", playbackRate },
      }),
    );

  it.each([1, 4])(
    "stops a clip it started early when a seek jumps back before it, at %sx",
    (rate) => {
      const { raf, sfx, startedAt } = mountLateSfx();
      setRate(rate);
      window.__player?.play();
      for (let frame = 0; frame < 120 && startedAt.length === 0; frame++) raf.step(13);
      expect(startedAt[0]).toBeLessThan(1);

      window.__player?.seek(0, { keepPlaying: true });
      raf.step(16);

      expect(sfx.pause).toHaveBeenCalled();
    },
  );

  it("does not start a clip early on the tick a seek lands just before it", () => {
    const { raf, startedAt } = mountLateSfx();
    window.__player?.play();
    raf.step(16);
    window.__player?.seek(0.99, { keepPlaying: true }); // lands on the frame at 0.967

    expect(startedAt).toEqual([]);
    for (let frame = 0; frame < 10 && startedAt.length === 0; frame++) raf.step(16);
    expect(startedAt[0]).toBeGreaterThanOrEqual(1 - 0.02);
  });

  it("starts a clip at most 40 ms of real time early at a slow speed", () => {
    const { raf, startedAt } = mountLateSfx();
    setRate(0.25);
    window.__player?.play();
    for (let frame = 0; frame < 60 && startedAt.length === 0; frame++) raf.step(76);

    expect(startedAt[0]).toBeGreaterThanOrEqual(1 - 0.04 * 0.25);
  });

  it("starts a clip at most 40 ms of film time early at a fast speed", () => {
    const { raf, startedAt } = mountLateSfx();
    setRate(4);
    window.__player?.play();
    for (let frame = 0; frame < 30 && startedAt.length === 0; frame++) raf.step(18);

    expect(startedAt[0]).toBeGreaterThanOrEqual(1 - 0.04);
  });

  it.each([24, 30, 60, 30_000 / 1_001])(
    "preserves public playback state across keepPlaying seeks at %s fps",
    (fps) => {
      const raf = createManualRaf();
      vi.spyOn(performance, "now").mockImplementation(() => raf.now());
      vi.spyOn(console, "info").mockImplementation(() => {});
      window.requestAnimationFrame =
        raf.requestAnimationFrame as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;

      document.body.innerHTML = `
        <div
          data-composition-id="main"
          data-root="true"
          data-start="0"
          data-duration="10"
          data-width="1920"
          data-height="1080"
        ></div>
      `;
      window.__timelines = { main: createMockTimeline(10) };
      window.__HF_EXPORT_RENDER_SEEK_CONFIG = {
        fps,
        fpsSource: "render-options",
      };

      initSandboxRuntimeModular();

      const player = window.__player;
      player?.play();
      raf.step(500);
      player?.seek(2.07, { keepPlaying: true });

      const quantized = Math.floor(2.07 * fps + 1e-9) / fps;
      expect(player?.isPlaying()).toBe(true);
      expect(player?.getTime()).toBeCloseTo(quantized, 6);

      raf.step(500);
      expect(player?.isPlaying()).toBe(true);
      expect(player?.getTime()).toBeCloseTo(quantized + 0.5, 5);
    },
  );

  it("ignores the async media-metadata duration rebind once render capture has started seeking frames (regression HF#2550)", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const video = document.createElement("video");
    video.setAttribute("data-start", "0");
    document.body.appendChild(video);

    // A root timeline with no usable duration yet — mirrors a composition
    // whose length is derived from a full-length <video> that hasn't reported
    // its metadata. window.gsap is needed because resolveRootTimelineFromDocument
    // builds a fresh duration-floor wrapper timeline via gsap.timeline().
    (
      window as unknown as {
        gsap?: { timeline: () => ReturnType<typeof createPaddableMockTimeline> };
      }
    ).gsap = {
      timeline: () => createPaddableMockTimeline(0),
    };
    window.__timelines = { main: createMockTimeline(0) };
    // Only a real producer render/export page sets this (fileServer.ts's
    // pre-head script) — required alongside renderCaptureSeekStarted so the
    // gate doesn't also disable Studio's own preview-iframe rebind.
    window.__HF_EXPORT_RENDER_SEEK_CONFIG = { fps: 30, fpsSource: "default" };

    const postMessageSpy = vi.spyOn(window, "postMessage");

    try {
      initSandboxRuntimeModular();

      // The render/producer capture protocol has claimed the timeline and is
      // now driving frames deterministically (mirrors the engine's
      // window.__hf.seek(t) -> player.renderSeek(t) bridge).
      window.__player?.renderSeek(0);

      // Let the runtime's own deferred re-bind attempt (init.ts's
      // `setTimeout(() => maybePublishRenderReady(), 0)`, unrelated to media
      // metadata) settle first, so only the metadata path below is under test.
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Video metadata resolves late — after capture has started, the exact
      // HF#2550 race (Docker/slow-I/O environments hit this; fast native
      // environments resolve metadata before capture begins and never do).
      Object.defineProperty(video, "duration", { value: 12, configurable: true });
      video.dispatchEvent(new Event("loadedmetadata"));

      // Clears init.ts's internal METADATA_REBIND_DEBOUNCE_MS (100ms, not exported).
      await new Promise((resolve) => setTimeout(resolve, 150));

      const rebindMessages = postMessageSpy.mock.calls
        .map(([message]) => message as { code?: string } | undefined)
        .filter((message) => message?.code === "timeline_rebind_after_media_metadata");
      expect(rebindMessages).toHaveLength(0);
    } finally {
      delete (window as { gsap?: unknown }).gsap;
    }
  });

  it("still applies the media-metadata duration rebind after renderSeek in Studio preview (no export render-seek config)", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const video = document.createElement("video");
    video.setAttribute("data-start", "0");
    document.body.appendChild(video);

    (
      window as unknown as {
        gsap?: { timeline: () => ReturnType<typeof createPaddableMockTimeline> };
      }
    ).gsap = {
      timeline: () => createPaddableMockTimeline(0),
    };
    window.__timelines = { main: createMockTimeline(0) };
    // No window.__HF_EXPORT_RENDER_SEEK_CONFIG here — Studio's preview iframe
    // never sets it, and useTimelinePlayer's overhang fallback drives
    // renderSeek there too. The rebind must still fire for this case.

    const postMessageSpy = vi.spyOn(window, "postMessage");

    try {
      initSandboxRuntimeModular();

      window.__player?.renderSeek(0);

      await new Promise((resolve) => setTimeout(resolve, 10));

      Object.defineProperty(video, "duration", { value: 12, configurable: true });
      video.dispatchEvent(new Event("loadedmetadata"));

      // Clears init.ts's internal METADATA_REBIND_DEBOUNCE_MS (100ms, not exported).
      await new Promise((resolve) => setTimeout(resolve, 150));

      const rebindMessages = postMessageSpy.mock.calls
        .map(([message]) => message as { code?: string } | undefined)
        .filter((message) => message?.code === "timeline_rebind_after_media_metadata");
      expect(rebindMessages).toHaveLength(1);
    } finally {
      delete (window as { gsap?: unknown }).gsap;
    }
  });

  it("ignores the async media-metadata duration rebind on a still-capture page once renderSeek has started", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const video = document.createElement("video");
    video.setAttribute("data-start", "0");
    document.body.appendChild(video);

    (
      window as unknown as {
        gsap?: { timeline: () => ReturnType<typeof createPaddableMockTimeline> };
      }
    ).gsap = {
      timeline: () => createPaddableMockTimeline(0),
    };
    window.__timelines = { main: createMockTimeline(0) };
    // A still-capture page (check / snapshot / validate / compare) sets this
    // before navigation (openSettledCompositionPage); no export render-seek
    // config is present, exactly as on a real check page. Once the sweep has
    // started driving frames with renderSeek, a metadata rebind racing the
    // sweep would rewind the scene timelines to 0 between the seek and the
    // read, so the rebind must be ignored.
    window.__HF_REPLAY_SKIPPED_FRAMES = true;

    const postMessageSpy = vi.spyOn(window, "postMessage");

    try {
      initSandboxRuntimeModular();

      // The check sweep has claimed the timeline and is now driving frames
      // deterministically (window.__hf.seek(t) -> player.renderSeek(t)).
      window.__player?.renderSeek(0);

      await new Promise((resolve) => setTimeout(resolve, 10));

      // A clip's metadata resolves late, mid-sweep.
      Object.defineProperty(video, "duration", { value: 12, configurable: true });
      video.dispatchEvent(new Event("loadedmetadata"));

      // Clears init.ts's internal METADATA_REBIND_DEBOUNCE_MS (100ms, not exported).
      await new Promise((resolve) => setTimeout(resolve, 150));

      const rebindMessages = postMessageSpy.mock.calls
        .map(([message]) => message as { code?: string } | undefined)
        .filter((message) => message?.code === "timeline_rebind_after_media_metadata");
      expect(rebindMessages).toHaveLength(0);
    } finally {
      delete (window as { gsap?: unknown }).gsap;
    }
  });

  it("still applies the media-metadata duration rebind on a still-capture page before any renderSeek", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const video = document.createElement("video");
    video.setAttribute("data-start", "0");
    document.body.appendChild(video);

    (
      window as unknown as {
        gsap?: { timeline: () => ReturnType<typeof createPaddableMockTimeline> };
      }
    ).gsap = {
      timeline: () => createPaddableMockTimeline(0),
    };
    window.__timelines = { main: createMockTimeline(0) };
    // The flag is set, but no seek has claimed the timeline yet: the
    // self-correction must still fire, as on a Studio preview page.
    window.__HF_REPLAY_SKIPPED_FRAMES = true;

    const postMessageSpy = vi.spyOn(window, "postMessage");

    try {
      initSandboxRuntimeModular();

      await new Promise((resolve) => setTimeout(resolve, 10));

      Object.defineProperty(video, "duration", { value: 12, configurable: true });
      video.dispatchEvent(new Event("loadedmetadata"));

      // Clears init.ts's internal METADATA_REBIND_DEBOUNCE_MS (100ms, not exported).
      await new Promise((resolve) => setTimeout(resolve, 150));

      const rebindMessages = postMessageSpy.mock.calls
        .map(([message]) => message as { code?: string } | undefined)
        .filter((message) => message?.code === "timeline_rebind_after_media_metadata");
      expect(rebindMessages).toHaveLength(1);
    } finally {
      delete (window as { gsap?: unknown }).gsap;
    }
  });

  it("tracks a corrected audio duration in both directions on an empty root", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const raf = createManualRaf();
    window.requestAnimationFrame = raf.requestAnimationFrame;
    window.cancelAnimationFrame = raf.cancelAnimationFrame;
    document.body.innerHTML =
      '<div data-composition-id="main" data-root="true" data-start="0">' +
      '<audio data-start="10.8"></audio></div>';
    const audio = document.querySelector("audio")!;
    const root = gsap.timeline({ paused: true });
    window.gsap = gsap;
    window.__timelines = { main: root };
    const timelines = vi.spyOn(gsap, "timeline");
    try {
      initSandboxRuntimeModular();
      vi.advanceTimersByTime(0);
      const report = (duration: number, event: string) => {
        Object.defineProperty(audio, "duration", { value: duration, configurable: true });
        audio.dispatchEvent(new Event(event));
        vi.advanceTimersByTime(100);
        raf.step(0);
        return window.__player!.getDuration();
      };
      expect(report(6, "loadedmetadata")).toBeCloseTo(16.8);
      expect(report(9, "durationchange")).toBeCloseTo(19.8);
      expect(report(2, "durationchange")).toBeCloseTo(12.8);
    } finally {
      window.__hfRuntimeTeardown?.();
      for (const result of timelines.mock.results) {
        if (result.type === "return") result.value.kill();
      }
      root.kill();
    }
  });

  it("keeps a sought standalone scene at its local time after a later media length report", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const raf = createManualRaf();
    window.requestAnimationFrame = raf.requestAnimationFrame;
    window.cancelAnimationFrame = raf.cancelAnimationFrame;
    document.body.innerHTML =
      '<div data-composition-id="main" data-root="true" data-start="0">' +
      '<audio data-start="0"></audio></div>';
    const audio = document.querySelector("audio")!;
    const root = gsap.timeline({ paused: true });
    window.gsap = gsap;
    window.__timelines = { main: root };
    const timelines = vi.spyOn(gsap, "timeline");
    try {
      initSandboxRuntimeModular();
      vi.advanceTimersByTime(0);
      Object.defineProperty(audio, "duration", { value: 9, configurable: true });
      audio.dispatchEvent(new Event("loadedmetadata"));
      vi.advanceTimersByTime(100);
      const host = document.createElement("div");
      host.setAttribute("data-composition-id", "scene");
      host.setAttribute("data-start", "3");
      host.setAttribute("data-duration", "3");
      document.querySelector('[data-composition-id="main"]')!.append(host);
      const value = { x: 0 };
      const scene = gsap.timeline({ paused: true }).to(value, { x: 90, duration: 3, ease: "none" });
      window.__timelines.scene = scene;
      window.__player?.seek(4.5);
      expect(scene.time()).toBeCloseTo(1.5);
      expect(value.x).toBeCloseTo(45);
      const parent = scene.parent;
      Object.defineProperty(audio, "duration", { value: 10, configurable: true });
      audio.dispatchEvent(new Event("durationchange"));
      vi.advanceTimersByTime(100);
      expect(scene.time()).toBeCloseTo(1.5);
      expect(value.x).toBeCloseTo(45);
      expect(scene.parent).toBe(parent);
      expect(window.__player?.getTime()).toBeCloseTo(4.5);
      raf.step(0);
      expect(window.__player?.getDuration()).toBe(10);
    } finally {
      window.__hfRuntimeTeardown?.();
      for (const result of timelines.mock.results) {
        if (result.type === "return") result.value.kill();
      }
      root.kill();
    }
  });

  it("keeps a root rebound during playback paused on GSAP's ticker", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let nowMs = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    const raf = createManualRaf();
    window.requestAnimationFrame = raf.requestAnimationFrame;
    window.cancelAnimationFrame = raf.cancelAnimationFrame;
    document.body.innerHTML =
      '<div data-composition-id="main" data-root="true" data-start="0" data-duration="1">' +
      '<video data-start="0"></video></div>';
    const video = document.querySelector("video")!;
    vi.spyOn(video, "play").mockResolvedValue(undefined);
    vi.spyOn(video, "pause").mockImplementation(() => {});
    const authored = gsap.timeline({ paused: true });
    window.gsap = gsap;
    window.__timelines = { main: authored };
    const timelines = vi.spyOn(gsap, "timeline");
    const messages = vi.spyOn(window.parent, "postMessage");

    try {
      initSandboxRuntimeModular();
      vi.advanceTimersByTime(0);
      window.__player!.play();
      nowMs = 1250;
      raf.step(250);
      Object.defineProperty(video, "duration", { value: 12, configurable: true });
      video.dispatchEvent(new Event("loadedmetadata"));
      vi.advanceTimersByTime(100);

      expect(
        messages.mock.calls.some(
          ([message]) =>
            (message as { code?: string }).code === "timeline_rebind_after_media_metadata",
        ),
      ).toBe(true);
      const rebound = timelines.mock.results.at(-1)?.value as gsap.core.Timeline;
      expect(authored.parent).toBe(rebound);
      expect(window.__player!.isPlaying()).toBe(true);
      expect(rebound.paused()).toBe(true);
      const time = rebound.time();
      gsap.updateRoot(gsap.globalTimeline.time() + 0.5);
      expect(rebound.time()).toBe(time);
      expect(window.__player!.getTime()).toBe(0.25);
      nowMs = 1350;
      raf.step(100);
      expect(rebound.time()).toBeCloseTo(0.35, 5);
    } finally {
      window.__hfRuntimeTeardown?.();
      for (const result of timelines.mock.results) {
        if (result.type === "return") (result.value as gsap.core.Timeline).kill();
      }
      authored.kill();
    }
  });

  it("sets __renderReady only after timeline is bound, not at __playerReady time", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    window.__timelines = {
      main: createMockTimeline(10),
    };

    initSandboxRuntimeModular();

    expect(window.__playerReady).toBe(true);
    expect(window.__renderReady).toBe(true);
    expect(window.__player).toBeDefined();
  });

  function mountRootWithClip(start: string): HTMLElement {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);
    return appendClip(root, start);
  }

  function appendClip(parent: Element, start: string): HTMLElement {
    const clip = document.createElement("div");
    clip.className = "clip";
    clip.setAttribute("data-start", start);
    clip.setAttribute("data-duration", "2");
    clip.setAttribute("data-track-index", "1");
    parent.appendChild(clip);
    return clip;
  }

  it("publishes render readiness with out-of-window clips already hidden, no seek needed", () => {
    const caption = mountRootWithClip("5");
    window.__timelines = { main: createMockTimeline(10) };

    initSandboxRuntimeModular();

    expect(window.__renderReady).toBe(true);
    expect(caption.style.visibility).toBe("hidden");
  });

  it("paints clips mounted before readiness at the time sought before readiness", () => {
    mountRootWithClip("0");
    const root = document.querySelector("[data-composition-id='main']")!;
    window.__timelines = { main: createMockTimeline(10) };
    window.__hfTimelinesBuilding = true;

    initSandboxRuntimeModular();
    expect(window.__renderReady).toBe(false);
    window.__player?.seek(6);
    const inWindow = appendClip(root, "5");
    const outOfWindow = appendClip(root, "0");
    window.__hfTimelinesBuilding = false;
    window.dispatchEvent(new CustomEvent("hf-timelines-built"));

    expect(window.__renderReady).toBe(true);
    expect(window.__player?.getTime()).toBe(6);
    expect([inWindow.style.visibility, outOfWindow.style.visibility]).toEqual([
      "visible",
      "hidden",
    ]);
  });

  it("waits for GSAP batching to finish before publishing render readiness", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    let timelineDuration = 0;
    const timeline = createMockTimeline(0);
    timeline.duration = () => timelineDuration;
    window.__timelines = {
      main: timeline,
    };
    window.__hfTimelinesBuilding = true;

    initSandboxRuntimeModular();

    expect(window.__playerReady).toBe(true);
    expect(window.__renderReady).toBe(false);
    expect(window.__player?.getDuration()).toBe(0);

    timelineDuration = 10;
    window.__hfTimelinesBuilding = false;
    window.dispatchEvent(new CustomEvent("hf-timelines-built"));

    expect(window.__renderReady).toBe(true);
    expect(window.__player?.getDuration()).toBe(10);
  });

  it("resumes readiness when GSAP batching starts after runtime initialization", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    let timelineDuration = 0;
    const timeline = createMockTimeline(0);
    timeline.duration = () => timelineDuration;
    window.__timelines = { main: timeline };
    window.__hfTimelinesBuilding = false;

    initSandboxRuntimeModular();
    expect(window.__renderReady).toBe(true);

    window.__hfTimelinesBuilding = true;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(window.__renderReady).toBe(false);

    timelineDuration = 10;
    window.__hfTimelinesBuilding = false;
    window.dispatchEvent(new CustomEvent("hf-timelines-built"));

    expect(window.__renderReady).toBe(true);
    expect(window.__player?.getDuration()).toBe(10);
  });

  it("waits for THREE.DefaultLoadingManager to drain before publishing render readiness", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    window.__timelines = {
      main: createMockTimeline(10),
    };

    // Simulate THREE with an in-flight asset load — same shape the three adapter
    // reads, no actual three.js dependency in tests. `itemsTotal > itemsLoaded`
    // means "loads pending"; resolving the wait fires `onLoad` after wrapping.
    const mgr: {
      itemsLoaded: number;
      itemsTotal: number;
      onStart?: ((url: string, loaded: number, total: number) => void) | null;
      onLoad?: (() => void) | null;
    } = {
      itemsLoaded: 0,
      itemsTotal: 1,
      onStart: null,
      onLoad: null,
    };
    (window as unknown as { THREE: { DefaultLoadingManager: typeof mgr } }).THREE = {
      DefaultLoadingManager: mgr,
    };

    initSandboxRuntimeModular();

    // Player ready, render NOT ready because an asset is pending.
    expect(window.__playerReady).toBe(true);
    expect(window.__renderReady).toBe(false);
    expect(window.__player?.getDuration()).toBe(10);

    // Simulate the asset finishing: drain the queue and fire the (now-wrapped)
    // onLoad. The adapter's wrapper resolves the readiness promise, which
    // triggers a re-publish.
    mgr.itemsLoaded = 1;
    mgr.onLoad?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(window.__renderReady).toBe(true);
    expect(window.__player?.getDuration()).toBe(10);
  });

  it("waits for window.__hf.buildReady before publishing render readiness", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    window.__timelines = {
      main: createMockTimeline(10),
    };

    // Same registration shape a composition uses: a promise it resolves once
    // its own heavy setup (mesh build, shader compile) is actually drawable.
    let resolveBuild: () => void = () => {};
    const buildPromise = new Promise<void>((resolve) => {
      resolveBuild = resolve;
    });
    window.__hf = window.__hf || {};
    window.__hf.buildReady = { frost: buildPromise };

    initSandboxRuntimeModular();

    // Player ready, render NOT ready because the declared build is pending.
    expect(window.__playerReady).toBe(true);
    expect(window.__renderReady).toBe(false);

    resolveBuild();
    await Promise.resolve();
    await Promise.resolve();

    expect(window.__renderReady).toBe(true);
  });

  it("settles window.__hf.buildReady with two or more registered keys", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    window.__timelines = { main: createMockTimeline(10) };

    // A multi-key registry rebuilds a fresh Promise.all on every poll; a
    // settled-tracker that compares that combined promise's identity (rather
    // than the source promises) never observes "settled" and hangs forever.
    window.__hf = window.__hf || {};
    window.__hf.buildReady = { a: Promise.resolve(), b: Promise.resolve() };

    initSandboxRuntimeModular();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(window.__renderReady).toBe(true);
  });

  // GH #5603: a rejected hold must fail render, snapshot and check rather than let them capture a
  // scene that was never built.
  describe("a rejected window.__hf.buildReady promise", () => {
    const mountRoot = () => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-start", "0");
      root.setAttribute("data-width", "1920");
      root.setAttribute("data-height", "1080");
      document.body.appendChild(root);
      window.__timelines = { main: createMockTimeline(10) };
    };
    const flush = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    afterEach(() => {
      delete window.__hfStartupError;
      delete window.__hfBuildReadyRejection;
    });

    it("records a startup error naming the key and the reason", async () => {
      mountRoot();
      window.__hf = window.__hf || {};
      window.__hf.buildReady = {
        mesh: Promise.resolve(),
        scene: Promise.reject(new Error("build failed: bad baked data")),
      };

      initSandboxRuntimeModular();
      await flush();

      expect(window.__hfStartupError).toContain('window.__hf.buildReady["scene"] rejected');
      expect(window.__hfStartupError).toContain("Error: build failed: bad baked data");
      expect(window.__hfStartupError).not.toContain('"mesh"');
    });

    it("records which key rejected beside the startup error, so a reader need not parse the text", async () => {
      mountRoot();
      window.__hf = window.__hf || {};
      window.__hf.buildReady = {
        scene: Promise.reject(new Error("build failed")),
        mesh: Promise.resolve(),
      };

      initSandboxRuntimeModular();
      await flush();

      expect(window.__hfBuildReadyRejection).toEqual({
        key: "scene",
        message: window.__hfStartupError,
        pending: [],
      });

      window.__hfRuntimeTeardown?.();

      expect(window.__hfBuildReadyRejection).toBeUndefined();
    });

    it("records the keys still unsettled when one rejects, even if they settle before anyone reads", async () => {
      mountRoot();
      let finishLate = (): void => {};
      window.__hf = window.__hf || {};
      window.__hf.buildReady = {
        scene: Promise.reject(new Error("build failed")),
        late: new Promise<void>((resolve) => (finishLate = resolve)),
      };

      initSandboxRuntimeModular();
      await flush();
      finishLate();
      await flush();

      expect(window.__hfBuildReadyRejection?.pending).toEqual(["late"]);
    });

    it("holds render-ready until the rejection, then releases it with the error set", async () => {
      mountRoot();
      let rejectBuild: (reason: unknown) => void = () => {};
      window.__hf = window.__hf || {};
      window.__hf.buildReady = {
        scene: new Promise<void>((_, reject) => {
          rejectBuild = reject;
        }),
      };

      initSandboxRuntimeModular();
      expect(window.__renderReady).toBe(false);
      expect(window.__hfStartupError).toBeUndefined();

      rejectBuild("no WebGPU adapter");
      await flush();

      // The error lands in the same tick as render-ready, so no readiness poll sees one without the other.
      expect(window.__renderReady).toBe(true);
      expect(window.__hfStartupError).toContain('["scene"] rejected: no WebGPU adapter');
    });

    it("leaves no startup error when every hold resolves", async () => {
      mountRoot();
      window.__hf = window.__hf || {};
      window.__hf.buildReady = { scene: Promise.resolve() };

      initSandboxRuntimeModular();
      await flush();

      expect(window.__renderReady).toBe(true);
      expect(window.__hfStartupError).toBeUndefined();
    });

    it("does not fail the next composition loaded after teardown", async () => {
      mountRoot();
      window.__hf = window.__hf || {};
      window.__hf.buildReady = { scene: Promise.reject(new Error("first build failed")) };
      initSandboxRuntimeModular();
      await flush();
      expect(window.__hfStartupError).toContain("first build failed");

      window.__hfRuntimeTeardown?.();

      expect(window.__hfStartupError).toBeUndefined();
    });
  });

  it("clears a stale buildReady entry on teardown so the next init isn't blocked by it", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    window.__timelines = { main: createMockTimeline(10) };
    window.__hf = window.__hf || {};
    // Simulates a composition that registered a build hold and was torn down
    // (piece removed, project swapped) before that promise ever resolved.
    window.__hf.buildReady = { stale: new Promise<void>(() => {}) };

    initSandboxRuntimeModular();
    window.__hfRuntimeTeardown?.();

    // A fresh composition loads into the same window without registering
    // anything under "stale" — the leftover promise must not still be polled.
    window.__timelines = { main: createMockTimeline(10) };
    initSandboxRuntimeModular();
    await Promise.resolve();
    await Promise.resolve();

    expect(window.__renderReady).toBe(true);
  });

  // fails without the fix: a never-loaded video's frame wait outlived teardown and held the next timeline post.
  it("forgets the seeks a torn-down composition still waits on", () => {
    document.body.innerHTML = `<div data-composition-id="main" data-root="true"></div>`;
    window.__timelines = { main: createMockTimeline(10) };
    initSandboxRuntimeModular();
    registerSeekCompletion(new Promise<void>(() => {}), "video-frame");

    window.__hfRuntimeTeardown?.();

    expect(hasPendingSeekCompletion()).toBe(false);
  });

  it("drops motion-blur filters and its window api on teardown", () => {
    const raf = createManualRaf();
    vi.spyOn(performance, "now").mockImplementation(() => raf.now());
    window.requestAnimationFrame = raf.requestAnimationFrame as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;

    document.body.innerHTML =
      `<div id="root" data-composition-id="main" data-root="true" data-start="0" ` +
      `data-duration="1" data-width="640" data-height="360" data-motion-blur="on" ` +
      `data-motion-blur-tier="filter">` +
      `<div id="slider" class="clip" data-start="0" data-duration="1" data-track-index="1"></div>` +
      `</div>`;
    const slider = document.getElementById("slider")!;
    for (const [k, v] of Object.entries({
      offsetWidth: 10,
      offsetHeight: 10,
      offsetLeft: 0,
      offsetTop: 0,
      offsetParent: document.getElementById("root")!,
    })) {
      Object.defineProperty(slider, k, { value: v, configurable: true });
    }
    const x = () => Number(/translate3d\(([-\d.e]+)px/.exec(slider.style.transform)?.[1] ?? 0);
    slider.getBoundingClientRect = () =>
      ({ left: x(), top: 0, right: x() + 10, bottom: 10, width: 10, height: 10 }) as DOMRect;
    // A browser resolves the tween's translate to matrix(...) in the computed style;
    // jsdom keeps the string. The pose reader only parses matrix(...).
    const realComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudoElt) => {
      const cs = realComputedStyle(el, pseudoElt);
      if (el !== slider) return cs;
      return new Proxy(cs, {
        get: (target, prop) => {
          if (prop === "transform") return `matrix(1, 0, 0, 1, ${x()}, 0)`;
          if (prop === "translate" || prop === "rotate" || prop === "scale") {
            return Reflect.get(target, prop) || "none";
          }
          const v = Reflect.get(target, prop);
          return typeof v === "function" ? v.bind(target) : v;
        },
        // gsap's transform parse writes the individual properties back to "none"
        // on the computed view it was handed; jsdom has no setters for them.
        set: () => true,
      });
    });
    const tl = gsap.timeline({ paused: true });
    tl.to(slider, { x: 300, duration: 1, ease: "none" }, 0);
    window.__timelines = { main: tl as unknown as RuntimeTimelineLike };

    const blurWindow = window as { __hfMotionBlur?: unknown };
    const blurFilters = () => document.documentElement.querySelectorAll('filter[id^="hf-mb"]');

    const rangeRect = Range.prototype.getBoundingClientRect;
    Range.prototype.getBoundingClientRect = () => new DOMRect();
    try {
      initSandboxRuntimeModular();
      window.__player?.play();
      for (let frame = 0; frame < 30; frame++) raf.step(16);

      expect(blurFilters()).toHaveLength(1);
      expect(slider.style.filter).toMatch(/hf-mb-0/);
      expect(blurWindow.__hfMotionBlur).toBeDefined();

      window.__hfRuntimeTeardown?.();

      // The filter <svg> sits on <html>, outside the body swap a re-init performs.
      // Left behind, the next run's hf-mb-0 collides with it and `url(#hf-mb-0)`
      // resolves to the stale filter's old region, drawing the new mover blank.
      expect(blurFilters()).toHaveLength(0);
      expect(document.documentElement.querySelector("svg")).toBeNull();
      expect(blurWindow.__hfMotionBlur).toBeUndefined();
      expect(slider.style.filter).not.toMatch(/hf-mb/);

      window.__timelines = { main: tl as unknown as RuntimeTimelineLike };
      initSandboxRuntimeModular();
      window.__player?.play();
      for (let frame = 0; frame < 30; frame++) raf.step(16);

      const ids = [...blurFilters()].map((filter) => filter.id);
      expect(document.documentElement.querySelectorAll("svg")).toHaveLength(1);
      expect(ids).toEqual(["hf-mb-0"]);
      expect(slider.style.filter).toMatch(/hf-mb-0/);
    } finally {
      Range.prototype.getBoundingClientRect = rangeRect;
    }
  });

  it("a torn-down runtime's pending readiness check leaves the next document alone", () => {
    vi.useFakeTimers();
    try {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-start", "0");
      document.body.appendChild(root);
      window.__timelines = { main: createMockTimeline(10) };

      initSandboxRuntimeModular();
      window.__hfRuntimeTeardown?.();
      // The next document is still batching its timelines when the old check fires.
      delete window.__renderReady;
      window.__hfTimelinesBuilding = true;
      vi.runAllTimers();

      expect(window.__renderReady).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sets __renderReady even without a GSAP timeline (CSS/WAAPI compositions)", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    window.__timelines = {};

    initSandboxRuntimeModular();

    expect(window.__playerReady).toBe(true);
    expect(window.__renderReady).toBe(true);
  });

  it("infers hf.duration from a CSS animation's computed timing without data-duration or a GSAP timeline", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const animated = document.createElement("div");
    animated.style.animationName = "fadeIn";
    root.appendChild(animated);

    vi.spyOn(window, "getComputedStyle").mockImplementation((target) => {
      const real =
        Object.getPrototypeOf(window).getComputedStyle ?? (() => ({}) as CSSStyleDeclaration);
      return {
        ...real,
        animationName: target === animated ? "fadeIn" : "none",
      } as CSSStyleDeclaration;
    });
    (animated as HTMLElement & { getAnimations?: () => Animation[] }).getAnimations = () => [
      {
        currentTime: 0,
        pause: () => {},
        play: () => {},
        effect: { getComputedTiming: () => ({ endTime: 6000 }) },
      } as unknown as Animation,
    ];

    window.__timelines = {};

    initSandboxRuntimeModular();

    expect(window.__renderReady).toBe(true);
    expect(window.__player?.getDuration()).toBe(6);
  });

  it("still requires data-duration when a CSS animation is infinite (unbounded end time)", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const animated = document.createElement("div");
    animated.style.animationName = "spin";
    root.appendChild(animated);

    vi.spyOn(window, "getComputedStyle").mockImplementation((target) => {
      const real =
        Object.getPrototypeOf(window).getComputedStyle ?? (() => ({}) as CSSStyleDeclaration);
      return {
        ...real,
        animationName: target === animated ? "spin" : "none",
      } as CSSStyleDeclaration;
    });
    (animated as HTMLElement & { getAnimations?: () => Animation[] }).getAnimations = () => [
      {
        currentTime: 0,
        pause: () => {},
        play: () => {},
        effect: { getComputedTiming: () => ({ endTime: Infinity }) },
      } as unknown as Animation,
    ];

    window.__timelines = {};

    initSandboxRuntimeModular();

    // No data-duration, no GSAP timeline, and the only animation is
    // unbounded — duration cannot be inferred, so it stays at 0. This is the
    // case that must still surface the "add data-duration" lint/runtime error.
    expect(window.__player?.getDuration()).toBe(0);
  });

  it("reads document animations once per seek pass across the WAAPI and CSS adapters", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const animated = document.createElement("div");
    animated.setAttribute("data-start", "1");
    root.appendChild(animated);

    vi.spyOn(window, "getComputedStyle").mockImplementation((target) => {
      const real =
        Object.getPrototypeOf(window).getComputedStyle ?? (() => ({}) as CSSStyleDeclaration);
      return {
        ...real,
        animationName: target === animated ? "slide" : "none",
      } as CSSStyleDeclaration;
    });
    // jsdom has no CSSAnimation; the CSS adapter seeks only its instances.
    class CSSAnimation {}
    vi.stubGlobal("CSSAnimation", CSSAnimation);
    const animation = Object.assign(new CSSAnimation(), {
      currentTime: 0,
      pause: vi.fn(),
      play: vi.fn(),
      addEventListener: vi.fn(),
      effect: { target: animated },
    }) as unknown as Animation;
    const getAnimations = vi.fn(() => [animation]);
    document.getAnimations = getAnimations;
    window.__timelines = {};

    try {
      initSandboxRuntimeModular();

      getAnimations.mockClear();
      window.__player!.renderSeek(2);
      expect(getAnimations).toHaveBeenCalledTimes(1);
      // The WAAPI adapter writes 2000; only the CSS adapter, reading the same list, writes clip time.
      expect(animation.currentTime).toBe(1000);

      getAnimations.mockClear();
      window.__player!.seek(3);
      expect(getAnimations).toHaveBeenCalledTimes(1);

      // Each pass reads afresh: the runtime can show a clip between two seeks.
      getAnimations.mockClear();
      window.__player!.seek(4);
      window.__player!.seek(5);
      expect(getAnimations).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(document, "getAnimations");
    }
  });

  it("times a CSS animation without data-start from its clip inside a nested composition", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "12");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    const host = document.createElement("div");
    host.setAttribute("data-composition-id", "sub");
    host.setAttribute("data-start", "6");
    host.setAttribute("data-duration", "4");
    const clip = document.createElement("div");
    clip.className = "clip";
    clip.setAttribute("data-start", "1");
    clip.setAttribute("data-duration", "3");
    const box = document.createElement("div");
    clip.appendChild(box);
    host.appendChild(clip);
    root.appendChild(host);
    document.body.appendChild(root);

    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (target) => ({ animationName: target === box ? "slide" : "none" }) as CSSStyleDeclaration,
    );
    class CSSAnimation {}
    vi.stubGlobal("CSSAnimation", CSSAnimation);
    const animation = Object.assign(new CSSAnimation(), {
      currentTime: 0,
      pause: vi.fn(),
      play: vi.fn(),
      addEventListener: vi.fn(),
      effect: { target: box },
    }) as unknown as Animation;
    document.getAnimations = () => [animation];
    window.__timelines = {};

    try {
      initSandboxRuntimeModular();

      // The clip starts 1 s into a sub-composition hosted at 6 s: 8 s is 1 s into the clip.
      window.__player!.seek(8);
      expect(animation.currentTime).toBe(1000);
      window.__player!.renderSeek(9);
      expect(animation.currentTime).toBe(2000);
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(document, "getAnimations");
    }
  });

  it("keeps an authored CSS animation delay when seeking into a clip that started hidden", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    const clip = document.createElement("div");
    clip.className = "clip";
    clip.setAttribute("data-start", "6");
    clip.setAttribute("data-duration", "3");
    const box = document.createElement("div");
    clip.appendChild(box);
    root.appendChild(clip);
    document.body.appendChild(root);

    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (target) =>
        (target === box
          ? { animationName: "slide", animationDelay: "1s", animationDuration: "2s" }
          : { animationName: "none" }) as CSSStyleDeclaration,
    );
    // A hidden clip has no live CSSAnimation, so the runtime poses it through the inline delay.
    document.getAnimations = () => [];
    window.__timelines = {};

    try {
      initSandboxRuntimeModular();
      const player = window.__player!;
      for (const move of [player.seek, player.renderSeek]) {
        player.seek(0);
        expect(clip.style.visibility).toBe("hidden");
        // 0.5 s into the clip, 0.5 s of the authored 1 s delay is still to run.
        move(6.5);
        expect(box.style.animationDelay).toBe("0.5s");
        move(8);
        expect(box.style.animationDelay).toBe("-1s");
      }
    } finally {
      Reflect.deleteProperty(document, "getAnimations");
    }
  });

  it("infers hf.duration from a registered Lottie animation without data-duration or a GSAP timeline", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    (window as Window & { __hfLottie?: unknown[] }).__hfLottie = [
      { play: () => {}, pause: () => {}, totalFrames: 150, frameRate: 30 },
    ];

    window.__timelines = {};

    initSandboxRuntimeModular();

    expect(window.__renderReady).toBe(true);
    expect(window.__player?.getDuration()).toBe(5);

    delete (window as Window & { __hfLottie?: unknown[] }).__hfLottie;
  });

  describe("a root with no data-duration and no timeline takes its length from its clips", () => {
    const mountRoot = (children: string) => {
      document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0" data-width="1920" data-height="1080">${children}</div>`;
      window.__timelines = {};
      initSandboxRuntimeModular();
    };

    it("counts a timed image at the dropped-image default and reports the derived source", () => {
      mountRoot('<img id="a" data-start="2" src="a.png" />');
      expect(window.__player?.getDuration()).toBe(5);
      expect(window.__hf?.durationSource).toEqual({
        source: "derived",
        seconds: 5,
        pendingClips: 0,
      });
    });

    it("counts a plain clip with data-start and data-duration", () => {
      mountRoot('<div class="clip" data-start="1" data-duration="4"></div>');
      expect(window.__player?.getDuration()).toBe(5);
    });

    it("stays at zero while a video's length is pending, so a renderer never locks in a short one", () => {
      mountRoot(
        '<div class="clip" data-start="0" data-duration="2"></div><video data-start="0"></video>',
      );
      expect(window.__player?.getDuration()).toBe(0);
      expect(window.__hf?.durationSource).toEqual({
        source: "unresolved",
        seconds: null,
        pendingClips: 1,
      });
    });

    it("stays at zero while a sub-composition's own length is not known yet", () => {
      mountRoot(
        '<div class="clip" data-start="0" data-duration="2"></div><div data-composition-id="sub" data-start="0"></div>',
      );
      expect(window.__player?.getDuration()).toBe(0);
      expect(window.__hf?.durationSource?.pendingClips).toBe(1);
    });

    it("stays at zero while a loaded Lottie has registered no animation, instead of locking in the clip's length", () => {
      const lottieWindow = window as Window & { lottie?: unknown };
      lottieWindow.lottie = { getRegisteredAnimations: () => [] };
      try {
        mountRoot('<div class="clip" data-start="0" data-duration="2"></div>');
        expect(window.__player?.getDuration()).toBe(0);
        expect(window.__hf?.durationSource).toEqual({
          source: "unresolved",
          seconds: null,
          pendingClips: 1,
        });
      } finally {
        delete lottieWindow.lottie;
      }
    });

    it("treats a declared data-lottie-src or a loaded DotLottie as a pending clip too", () => {
      mountRoot(
        '<div class="clip" data-start="0" data-duration="2"></div><div data-lottie-src="a.json"></div>',
      );
      expect(window.__player?.getDuration()).toBe(0);
      const dotLottieWindow = window as Window & { DotLottie?: unknown };
      dotLottieWindow.DotLottie = class {};
      try {
        mountRoot('<div class="clip" data-start="0" data-duration="2"></div>');
        expect(window.__hf?.durationSource?.pendingClips).toBe(1);
      } finally {
        delete dotLottieWindow.DotLottie;
      }
    });

    it("uses the Lottie's own length once it is registered, not the clips' length", () => {
      const lottieWindow = window as Window & { lottie?: unknown; __hfLottie?: unknown[] };
      lottieWindow.lottie = { getRegisteredAnimations: () => [] };
      lottieWindow.__hfLottie = [
        { play: () => {}, pause: () => {}, totalFrames: 150, frameRate: 30 },
      ];
      try {
        mountRoot('<div class="clip" data-start="0" data-duration="2"></div>');
        expect(window.__player?.getDuration()).toBe(5);
        expect(window.__hf?.durationSource).toBeUndefined();
      } finally {
        delete lottieWindow.lottie;
        delete lottieWindow.__hfLottie;
      }
    });

    it("posts the derived-length diagnostic only for a derived length", () => {
      const spy = vi.spyOn(window, "postMessage");
      const codes = () =>
        spy.mock.calls
          .map(([message]) => (message as { code?: string } | undefined)?.code)
          .filter((code) => code === "composition_duration_derived");
      mountRoot("<p>static</p>");
      expect(codes()).toHaveLength(0);
      mountRoot('<div class="clip" data-start="0" data-duration="2"></div>');
      expect(codes()).toHaveLength(1);
    });

    it("reports no derived source when a timeline supplies the length", () => {
      mountRoot('<div class="clip" data-start="0" data-duration="2"></div>');
      expect(window.__hf?.durationSource?.source).toBe("derived");
      document.body.innerHTML = "";
      window.__timelines = {};
      document.body.innerHTML =
        '<div data-composition-id="main" data-root="true" data-start="0" data-duration="8"></div>';
      initSandboxRuntimeModular();
      expect(window.__player?.getDuration()).toBe(8);
      expect(window.__hf?.durationSource).toBeUndefined();
    });

    it("stays at zero, reported unresolved, when there is no timed content", () => {
      mountRoot("<p>static</p>");
      expect(window.__player?.getDuration()).toBe(0);
      expect(window.__hf?.durationSource?.source).toBe("unresolved");
    });
  });

  it("regression: a GSAP timeline's duration is unaffected by adapter duration inference", () => {
    // A GSAP composition can legitimately have an incidental, short CSS
    // animation running alongside the timeline (e.g. a decorative shimmer).
    // The GSAP timeline must remain the source of truth for total duration —
    // the new adapter-inference floor (resolveAdapterDurationFloorSeconds)
    // must not shrink or otherwise override it.
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "root");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const shimmer = document.createElement("div");
    shimmer.style.animationName = "shimmer";
    root.appendChild(shimmer);

    vi.spyOn(window, "getComputedStyle").mockImplementation((target) => {
      return {
        animationName: target === shimmer ? "shimmer" : "none",
      } as CSSStyleDeclaration;
    });
    (shimmer as HTMLElement & { getAnimations?: () => Animation[] }).getAnimations = () => [
      {
        currentTime: 0,
        pause: () => {},
        play: () => {},
        // Much shorter than the GSAP timeline below (2s vs 12s) — must not
        // become the reported duration.
        effect: { getComputedTiming: () => ({ endTime: 2000 }) },
      } as unknown as Animation,
    ];

    window.__timelines = { root: createMockTimeline(12) };

    initSandboxRuntimeModular();

    expect(window.__renderReady).toBe(true);
    expect(window.__player?.getDuration()).toBe(12);
  });

  it("seeks captured timeline to currentTime on initial bind", () => {
    const seekTimes: number[] = [];
    const tl = createMockTimeline(5);
    const origTotalTime = tl.totalTime;
    tl.totalTime = ((time: number, ...rest: unknown[]) => {
      seekTimes.push(time);
      (origTotalTime as Function).call(tl, time, ...rest);
    }) as RuntimeTimelineLike["totalTime"];

    document.body.innerHTML = `
      <div data-composition-id="root" data-duration="5" data-width="1920" data-height="1080"></div>
    `;
    window.__timelines = { root: tl };
    initSandboxRuntimeModular();

    expect(seekTimes.length).toBeGreaterThanOrEqual(2);
    expect(seekTimes[seekTimes.length - 1]).toBe(0);
  });

  it("posts assets-ready past a stalled opening picture, but not where a play range goes back to it", async () => {
    document.body.innerHTML = `<div data-composition-id="root" data-root="true" data-duration="5" data-width="1920" data-height="1080">
      <img data-start="0" data-duration="1"></div>`;
    const img = document.querySelector("img")!;
    Object.defineProperty(img, "complete", { value: false });
    img.decode = () => new Promise<void>(() => {});
    window.__timelines = { root: createMockTimeline(5) };
    const types: unknown[] = [];
    vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
      types.push((message as { type?: unknown } | null)?.type);
    });

    initSandboxRuntimeModular();
    const range = (startSeconds: number, endSeconds: number | null) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window.parent,
          data: {
            source: "hf-parent",
            type: "control",
            action: "set-play-range",
            startSeconds,
            endSeconds,
          },
        }),
      );
    range(0, 2);
    window.__player!.seek(3);
    await new Promise((r) => setTimeout(r, 400));
    expect(types).not.toContain("assets-ready");

    range(0, null);
    window.__player!.seek(3);
    await vi.waitFor(() => expect(types).toContain("assets-ready"), { timeout: 4000 });
  });

  it("posts assets-ready once, after the timeline, and only once a pending image settles", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "root");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-duration", "5");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    const img = document.createElement("img");
    const decodes: Array<() => void> = [];
    Object.defineProperty(img, "complete", { value: false, configurable: true });
    img.decode = () => new Promise<void>((resolve) => decodes.push(resolve));
    root.appendChild(img);
    document.body.appendChild(root);
    window.__timelines = { root: createMockTimeline(5) };
    const outbound: Array<Record<string, unknown>> = [];
    vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
      if (typeof message === "object" && message !== null) {
        outbound.push(message as Record<string, unknown>);
      }
    });

    initSandboxRuntimeModular();
    const types = () => outbound.map((m) => m.type);
    expect(outbound.find((m) => m.type === "timeline")?.assetsReady).toBe(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(types()).not.toContain("assets-ready");

    decodes.forEach((resolve) => resolve());
    await vi.waitFor(() => expect(types()).toContain("assets-ready"));
    window.__player!.renderSeek(1);
    await new Promise((r) => setTimeout(r, 100));
    expect(types().filter((t) => t === "assets-ready")).toHaveLength(1);
    expect(decodes).toHaveLength(1);
    expect(types().indexOf("assets-ready")).toBeGreaterThan(types().indexOf("timeline"));
  });

  it("accepts replayed transport controls when the bridge announces ready without duplicate listeners", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "root");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-duration", "5");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const timeline = createMockTimeline(5);
    timeline.timeScale = vi.fn();
    window.__timelines = { root: timeline };
    const outbound: Array<Record<string, unknown>> = [];
    vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
      if (typeof message !== "object" || message === null) return;
      const payload = message as Record<string, unknown>;
      outbound.push(payload);
      if (payload.source !== "hf-preview" || payload.type !== "ready") return;
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window.parent,
          data: {
            source: "hf-parent",
            type: "control",
            action: "seek",
            timeSeconds: 2,
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window.parent,
          data: {
            source: "hf-parent",
            type: "control",
            action: "set-playback-rate",
            playbackRate: 2,
          },
        }),
      );
    });

    expect(() => initSandboxRuntimeModular()).not.toThrow();
    expect(() => initSandboxRuntimeModular()).not.toThrow();

    expect(timeline.time()).toBe(2);
    expect(timeline.timeScale).toHaveBeenLastCalledWith(2);
    expect(outbound.filter((message) => message.type === "ready")).toHaveLength(2);
    expect(
      outbound.filter(
        (message) => message.type === "analytics" && message.event === "composition_seeked",
      ),
    ).toHaveLength(2);
  });

  it("restores timed element visibility after a forced timeline rebind", () => {
    document.body.innerHTML = `
      <div data-composition-id="root" data-root="true" data-duration="30" data-width="1920" data-height="1080">
        <div class="clip" id="clip-expired" data-start="0" data-duration="15.234"></div>
        <div class="clip" id="clip-future" data-start="20.83" data-duration="3"></div>
        <div class="clip" id="clip-control" data-start="10" data-duration="10"></div>
      </div>
    `;
    const clipExpired = document.querySelector<HTMLElement>("#clip-expired");
    const clipFuture = document.querySelector<HTMLElement>("#clip-future");
    const clipControl = document.querySelector<HTMLElement>("#clip-control");
    window.__timelines = { root: createMockTimeline(30) };

    initSandboxRuntimeModular();
    window.__player?.seek(16.2);

    expect(clipExpired?.style.visibility).toBe("hidden");
    expect(clipFuture?.style.visibility).toBe("hidden");
    expect(clipControl?.style.visibility).toBe("visible");

    if (clipExpired) clipExpired.style.visibility = "visible";
    if (clipFuture) clipFuture.style.visibility = "visible";

    window.__hfForceTimelineRebind?.();

    expect(clipExpired?.style.visibility).toBe("hidden");
    expect(clipFuture?.style.visibility).toBe("hidden");
    expect(clipControl?.style.visibility).toBe("visible");
  });

  it("rebinds the injected player before reporting runtime-data applied", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const first = createMockTimeline(10);
    const replacement = createMockTimeline(10);
    window.__timelines = { main: first };
    const applied: Array<Record<string, unknown>> = [];
    const deliveryOrder: string[] = [];
    vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
      if (typeof message !== "object" || message === null) return;
      const payload = message as Record<string, unknown>;
      if (payload.type === "timeline" || payload.type === "runtime-data-applied") {
        deliveryOrder.push(String(payload.type));
      }
      if (payload.type === "runtime-data-applied") applied.push(payload);
    });

    initSandboxRuntimeModular();
    deliveryOrder.length = 0;
    window.__player?.seek(0.25);
    registerRuntimeDataHandler("captions", async () => {
      await Promise.resolve();
      window.__timelines = { main: replacement };
    });

    setRuntimeData("captions", { style: "replacement" }, 7);
    await vi.waitFor(() => expect(applied).toHaveLength(1));

    // Runtime seeks are canonicalized to the configured frame rate.
    expect(replacement.time()).toBeCloseTo(7 / 30, 5);
    expect(first.time()).toBeCloseTo(7 / 30, 5);

    window.__player?.seek(1.25);

    expect(first.time()).toBeCloseTo(7 / 30, 5);
    expect(replacement.time()).toBeCloseTo(37 / 30, 5);
    expect(applied[0]).toMatchObject({ channel: "captions", requestId: 7 });
    expect(deliveryOrder.slice(0, 2)).toEqual(["timeline", "runtime-data-applied"]);
  });

  it("does not seek a removed timeline after runtime data is cleared", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const first = createMockTimeline(10);
    window.__timelines = { main: first };
    const applied: Array<Record<string, unknown>> = [];
    vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
      if (typeof message !== "object" || message === null) return;
      const payload = message as Record<string, unknown>;
      if (payload.type === "runtime-data-applied") applied.push(payload);
    });

    initSandboxRuntimeModular();
    window.__player?.seek(0.25);
    registerRuntimeDataHandler("captions", () => {
      window.__timelines = {};
    });

    setRuntimeData("captions", undefined, 8);
    await vi.waitFor(() => expect(applied).toHaveLength(1));
    const timeAtClear = first.time();

    window.__player?.seek(1.25);

    expect(first.time()).toBe(timeAtClear);
  });

  it("does not report applied when a runtime-data handler rejects", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);
    window.__timelines = { main: createMockTimeline(10) };

    const applied: Array<Record<string, unknown>> = [];
    const errors: Array<Record<string, unknown>> = [];
    vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
      if (typeof message !== "object" || message === null) return;
      const payload = message as Record<string, unknown>;
      if (payload.type === "runtime-data-applied") applied.push(payload);
      if (payload.type === "runtime-data-error") errors.push(payload);
    });

    initSandboxRuntimeModular();
    registerRuntimeDataHandler("captions", async () => {
      await Promise.resolve();
      throw new Error("attach failed");
    });

    setRuntimeData("captions", { style: "broken" }, 9);
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    expect(applied).toHaveLength(0);
    expect(errors[0]).toMatchObject({ channel: "captions", requestId: 9 });
  });

  it("onSetMuted preserves authored muted attribute on video elements", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "root");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const video = document.createElement("video");
    video.setAttribute("muted", "");
    video.muted = true; // browsers auto-sync from attribute; jsdom doesn't
    video.setAttribute("src", "avatar.mp4");
    root.appendChild(video);

    const audio = document.createElement("audio");
    audio.setAttribute("data-start", "0");
    audio.setAttribute("data-duration", "10");
    audio.setAttribute("src", "voiceover.mp3");
    root.appendChild(audio);

    window.__timelines = { root: createMockTimeline(10) };
    initSandboxRuntimeModular();

    expect(video.defaultMuted).toBe(true);
    expect(video.muted).toBe(true);
    expect(audio.muted).toBe(false);

    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { source: "hf-parent", type: "control", action: "set-muted", muted: false },
      }),
    );

    expect(video.muted).toBe(true);
    expect(audio.muted).toBe(false);

    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { source: "hf-parent", type: "control", action: "set-muted", muted: true },
      }),
    );

    expect(video.muted).toBe(true);
    expect(audio.muted).toBe(true);

    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { source: "hf-parent", type: "control", action: "set-muted", muted: false },
      }),
    );

    expect(video.muted).toBe(true);
    expect(audio.muted).toBe(false);
  });

  it("onSetMediaOutputMuted preserves authored muted attribute on video elements", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "root");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const video = document.createElement("video");
    video.setAttribute("muted", "");
    video.muted = true;
    video.setAttribute("src", "avatar.mp4");
    root.appendChild(video);

    const audio = document.createElement("audio");
    audio.setAttribute("data-start", "0");
    audio.setAttribute("data-duration", "10");
    audio.setAttribute("src", "voiceover.mp3");
    root.appendChild(audio);

    window.__timelines = { root: createMockTimeline(10) };
    initSandboxRuntimeModular();

    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: {
          source: "hf-parent",
          type: "control",
          action: "set-media-output-muted",
          muted: false,
        },
      }),
    );

    expect(video.muted).toBe(true);
    expect(audio.muted).toBe(false);
  });

  it("native media sync opt-out leaves user-started media playing while timeline is paused", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "root");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const audio = document.createElement("audio");
    audio.setAttribute("data-start", "0");
    audio.setAttribute("data-duration", "10");
    audio.setAttribute("src", "voiceover.mp3");
    Object.defineProperty(audio, "duration", { value: 10, configurable: true });
    Object.defineProperty(audio, "readyState", {
      value: HTMLMediaElement.HAVE_FUTURE_DATA,
      configurable: true,
    });
    Object.defineProperty(audio, "currentTime", { value: 0, writable: true, configurable: true });
    Object.defineProperty(audio, "paused", { value: true, writable: true, configurable: true });
    audio.pause = vi.fn(() => {
      Object.defineProperty(audio, "paused", {
        value: true,
        writable: true,
        configurable: true,
      });
    });
    root.appendChild(audio);

    window.__timelines = { root: createMockTimeline(10) };
    initSandboxRuntimeModular();

    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: {
          source: "hf-parent",
          type: "control",
          action: "set-native-media-sync-disabled",
          disabled: true,
        },
      }),
    );
    Object.defineProperty(audio, "paused", { value: false, writable: true, configurable: true });
    vi.mocked(audio.pause).mockClear();

    window.__player?.renderSeek(5);

    expect(audio.pause).not.toHaveBeenCalled();
  });

  it("skips the per-frame transport re-seek while a Studio manual-edit gesture is active", () => {
    const raf = createManualRaf();
    vi.spyOn(performance, "now").mockImplementation(() => raf.now());
    window.requestAnimationFrame = raf.requestAnimationFrame as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;

    const seekTimes: number[] = [];
    const tl = createMockTimeline(5);
    const origTotalTime = tl.totalTime;
    tl.totalTime = ((time: number, ...rest: unknown[]) => {
      seekTimes.push(time);
      (origTotalTime as Function).call(tl, time, ...rest);
    }) as RuntimeTimelineLike["totalTime"];

    document.body.innerHTML = `
      <div data-composition-id="root" data-duration="5" data-width="1920" data-height="1080">
        <div id="dragged" data-hf-studio-manual-edit-gesture="tok-1"></div>
      </div>
    `;
    window.__timelines = { root: tl };
    initSandboxRuntimeModular();

    // (1) Paused + gesture active → the per-frame transport tick must NOT
    // re-seek the timeline, otherwise it re-applies the animated value and
    // clobbers the draft writer (gsap.set) that owns the dragged element,
    // freezing it mid-drag.
    const afterInit = seekTimes.length;
    raf.step(16);
    raf.step(16);
    raf.step(16);
    expect(seekTimes.length).toBe(afterInit);

    // (2) Playback always wins: with the SAME gesture marker still present, a
    // playing clock must keep re-seeking (the gate must never freeze playback).
    // Guards the clock.isPlaying() short-circuit — a regression flipping `||`
    // to `&&` would skip the seek here and this assertion would catch it.
    const player = window.__player;
    const beforePlaying = seekTimes.length;
    player?.play();
    raf.step(16);
    expect(seekTimes.length).toBeGreaterThan(beforePlaying);
    player?.pause();

    // (3) Paused + marker cleared (drop/cancel) → one reconciliation seek runs.
    document.getElementById("dragged")?.removeAttribute("data-hf-studio-manual-edit-gesture");
    const beforeResume = seekTimes.length;
    raf.step(16);
    expect(seekTimes.length).toBeGreaterThan(beforeResume);
  });

  it("does not re-seek an unchanged paused timeline on every animation frame", () => {
    const raf = createManualRaf();
    vi.spyOn(performance, "now").mockImplementation(() => raf.now());
    window.requestAnimationFrame = raf.requestAnimationFrame as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;

    const seekTimes: number[] = [];
    const tl = createMockTimeline(5);
    const origTotalTime = tl.totalTime;
    tl.totalTime = ((time: number, ...rest: unknown[]) => {
      seekTimes.push(time);
      (origTotalTime as Function).call(tl, time, ...rest);
    }) as RuntimeTimelineLike["totalTime"];

    document.body.innerHTML = `
      <div data-composition-id="root" data-duration="5" data-width="1920" data-height="1080"></div>
    `;
    window.__timelines = { root: tl };
    initSandboxRuntimeModular();

    // The first transport frame reconciles the initial timeline at the paused playhead.
    raf.step(16);
    const afterInitialFrame = seekTimes.length;
    expect(afterInitialFrame).toBeGreaterThan(0);

    // No time or timeline change means there is no new frame to render.
    raf.step(16);
    raf.step(16);
    raf.step(16);
    expect(seekTimes.length).toBe(afterInitialFrame);

    // An explicit paused seek still renders immediately, then settles again after the transport
    // records the new playhead on its next frame.
    window.__player?.seek(2);
    expect(seekTimes.some((time) => time === 2)).toBe(true);
    raf.step(16);
    const afterPausedSeek = seekTimes.length;
    raf.step(16);
    expect(seekTimes.length).toBe(afterPausedSeek);

    // A runtime-data rebuild can replace the timeline without moving the paused playhead. The
    // identity check must render that new object once instead of treating it as the old frame.
    const replacementSeekTimes: number[] = [];
    const replacement = createMockTimeline(5);
    const replacementTotalTime = replacement.totalTime;
    replacement.totalTime = ((time: number, ...rest: unknown[]) => {
      replacementSeekTimes.push(time);
      (replacementTotalTime as Function).call(replacement, time, ...rest);
    }) as RuntimeTimelineLike["totalTime"];
    window.__timelines = { root: replacement };
    window.__hfForceTimelineRebind?.();
    raf.step(16);
    expect(replacementSeekTimes.length).toBeGreaterThan(0);
    const afterReplacementFrame = replacementSeekTimes.length;
    raf.step(16);
    expect(replacementSeekTimes.length).toBe(afterReplacementFrame);

    // Playback still traverses the timeline every frame.
    window.__player?.play();
    raf.step(16);
    expect(replacementSeekTimes.length).toBeGreaterThan(afterReplacementFrame);
  });

  it("redraws animated grading from the transport clock only during playback", () => {
    const raf = createManualRaf();
    vi.spyOn(performance, "now").mockImplementation(() => raf.now());
    window.requestAnimationFrame = raf.requestAnimationFrame as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;

    document.body.innerHTML = `
      <div data-composition-id="root" data-duration="5" data-width="1920" data-height="1080"></div>
    `;
    window.__timelines = { root: createMockTimeline(5) };
    initSandboxRuntimeModular();

    const runtime = (
      window as Window & { __hf?: { colorGrading?: { redrawAnimated: () => number } } }
    ).__hf?.colorGrading;
    if (!runtime) throw new Error("Expected color grading runtime");
    const redrawAnimated = vi.spyOn(runtime, "redrawAnimated");

    raf.step(16);
    expect(redrawAnimated).not.toHaveBeenCalled();

    window.__player?.play();
    raf.step(16);
    expect(redrawAnimated).toHaveBeenCalledTimes(1);

    window.__player?.pause();
    raf.step(16);
    expect(redrawAnimated).toHaveBeenCalledTimes(1);
  });

  it("defers video color-grading redraws on export renderSeek and flushes before seek completion", async () => {
    document.body.innerHTML = `
      <div data-composition-id="root" data-duration="5" data-width="1920" data-height="1080"></div>
    `;
    window.__timelines = { root: createMockTimeline(5) };
    initSandboxRuntimeModular();

    const runtime = (
      window as Window & {
        __hf?: {
          colorGrading?: {
            redraw: (options?: { skipVideos?: boolean }) => number;
            flushDeferredVideos: () => number;
          };
        };
      }
    ).__hf?.colorGrading;
    if (!runtime) throw new Error("Expected color grading runtime");
    const redraw = vi.spyOn(runtime, "redraw");
    const flushDeferredVideos = vi.spyOn(runtime, "flushDeferredVideos");

    window.__player?.renderSeek?.(0.5);
    expect(redraw).toHaveBeenLastCalledWith({ skipVideos: false });

    (
      window as Window & { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown }
    ).__HF_EXPORT_RENDER_SEEK_CONFIG = { fps: 30 };
    try {
      window.__player?.renderSeek?.(1.0);
      expect(redraw).toHaveBeenLastCalledWith({ skipVideos: true });
      await window.__hfWaitForSeekCompletion?.();
      expect(flushDeferredVideos).toHaveBeenCalledTimes(1);
    } finally {
      delete (window as Window & { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown })
        .__HF_EXPORT_RENDER_SEEK_CONFIG;
    }
  });

  it("defers hf-seek during export renderSeek when video exists and flushes once on reseek or seek completion", async () => {
    document.body.innerHTML = `
      <div data-composition-id="root" data-duration="5" data-width="1920" data-height="1080">
        <video id="clip" src="clip.mp4" muted></video>
      </div>
    `;
    window.__timelines = { root: createMockTimeline(5) };
    initSandboxRuntimeModular();

    const times: number[] = [];
    const onSeek = (event: Event) => {
      times.push((event as CustomEvent<{ time: number }>).detail.time);
    };
    window.addEventListener("hf-seek", onSeek);

    try {
      window.__player?.renderSeek?.(0.5);
      expect(times).toEqual([0.5]);

      (
        window as Window & { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown }
      ).__HF_EXPORT_RENDER_SEEK_CONFIG = { fps: 30 };

      times.length = 0;
      window.__player?.renderSeek?.(1.0);
      expect(times).toEqual([]);
      expect(window.__hfThreeTime).toBe(1.0);
      expect(window.__hfTypegpuTime).toBe(1.0);

      window.__hfReseekGpu?.(1.0);
      await window.__hfWaitForSeekCompletion?.();
      expect(times).toEqual([1.0]);

      times.length = 0;
      window.__player?.renderSeek?.(1.5);
      expect(times).toEqual([]);
      await window.__hfWaitForSeekCompletion?.();
      expect(times).toEqual([1.5]);
    } finally {
      window.removeEventListener("hf-seek", onSeek);
      delete (window as Window & { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown })
        .__HF_EXPORT_RENDER_SEEK_CONFIG;
    }
  });

  it("keeps a usable bound timeline when the registry entry is replaced", () => {
    const raf = createManualRaf();
    vi.spyOn(performance, "now").mockImplementation(() => raf.now());
    window.requestAnimationFrame = raf.requestAnimationFrame as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;

    document.body.innerHTML = `
      <div data-composition-id="root" data-start="0" data-duration="5" data-width="1920" data-height="1080"></div>
    `;
    const originalTimeline = createMockTimeline(5);
    window.__timelines = { root: originalTimeline };
    initSandboxRuntimeModular();

    const replacementTimeline = createMockTimeline(8);
    window.__timelines.root = replacementTimeline;
    for (let frame = 0; frame < 60; frame += 1) raf.step(16);

    expect(window.__player?.getDuration()).toBe(5);
  });

  // applyClipLayout force-absolutizes authored root-level timed clips, leaves their
  // position to CSS, and measures hidden clips as shown. Runtime-stamped flow
  // children (`data-hf-autostamped`) stay in flow, or a flex column collapses.
  describe("applyClipLayout", () => {
    const makeRoot = () => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-start", "0");
      root.setAttribute("data-width", "1920");
      root.setAttribute("data-height", "1080");
      document.body.appendChild(root);
      return root;
    };

    // jsdom does no layout, so a static clip can report computed top "auto" or
    // "" inconsistently. Pin the values the layout pass reads so the assertion
    // is deterministic.
    const overrideComputed = (
      target: HTMLElement,
      overrides: Partial<Record<"position" | "top" | "left" | "bottom" | "right", string>>,
    ) => {
      const real = window.getComputedStyle.bind(window);
      vi.spyOn(window, "getComputedStyle").mockImplementation(((
        el: Element,
        pseudo?: string | null,
      ) => {
        const style = real(el as Element, pseudo ?? undefined);
        if (el !== target) return style;
        return new Proxy(style, {
          get(t, prop) {
            if (typeof prop === "string" && prop in overrides) {
              return overrides[prop as keyof typeof overrides];
            }
            const value = Reflect.get(t, prop);
            return typeof value === "function" ? value.bind(t) : value;
          },
        }) as CSSStyleDeclaration;
      }) as typeof window.getComputedStyle);
    };

    it("lays a clip out again only once its layout inputs change", async () => {
      const raf = createManualRaf();
      vi.spyOn(performance, "now").mockImplementation(() => raf.now());
      window.requestAnimationFrame =
        raf.requestAnimationFrame as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;
      const root = makeRoot();
      const clip = document.createElement("div");
      clip.setAttribute("data-start", "0");
      root.appendChild(clip);
      const reads = vi.spyOn(window, "getComputedStyle");
      const readsOfClip = () => reads.mock.calls.filter(([el]) => el === clip).length;
      const frames = async (n: number) => {
        for (let i = 0; i < n; i++) {
          raf.step(1000 / 60);
          await Promise.resolve();
        }
      };
      const posts = vi.spyOn(window.parent, "postMessage");
      const timelinePosts = () =>
        posts.mock.calls.filter(([m]) => (m as { type?: string })?.type === "stage-size").length;

      window.__timelines = { main: createMockTimeline(10) };
      initSandboxRuntimeModular();
      await frames(5);
      const settled = readsOfClip();
      const postedBefore = timelinePosts();
      expect(settled).toBeGreaterThan(0);

      // A timing edit posts the timeline again; the clip's layout inputs did not move.
      clip.setAttribute("data-duration", "5");
      await frames(60);
      expect(timelinePosts()).toBeGreaterThan(postedBefore);
      expect(readsOfClip()).toBe(settled);

      clip.setAttribute("data-width", "640");
      await frames(60);
      expect(readsOfClip()).toBeGreaterThan(settled);
      expect(clip.style.width).toBe("640px");
    });

    it("force-absolutizes an authored data-start clip and leaves its position to CSS", () => {
      const root = makeRoot();
      const clip = document.createElement("div");
      clip.setAttribute("data-start", "0"); // authored clip, no autostamp marker
      root.appendChild(clip);
      overrideComputed(clip, {
        position: "static",
        top: "auto",
        left: "auto",
        bottom: "auto",
        right: "auto",
      });

      window.__timelines = { main: createMockTimeline(10) };
      initSandboxRuntimeModular();

      expect(clip.style.position).toBe("absolute");
      expect(clip.style.top).toBe("");
      expect(clip.style.left).toBe("");
    });

    // A browser reports "auto" for every box value of a display:none element and pixels once
    // it shows. jsdom does no layout, so model that for the clip under test.
    const modelBrowserLayout = (target: HTMLElement, shown: { width: string; height: string }) => {
      const real = window.getComputedStyle.bind(window);
      vi.spyOn(window, "getComputedStyle").mockImplementation(((
        el: Element,
        pseudo?: string | null,
      ) => {
        const style = real(el as Element, pseudo ?? undefined);
        if (el !== target) return style;
        const box = (): Record<string, string> => {
          if (target.style.display === "none") {
            return { width: "auto", height: "auto", top: "auto", left: "auto" };
          }
          return { ...shown, top: "499px", left: "784px" };
        };
        return new Proxy(style, {
          get(t, prop) {
            if (prop === "position") return target.style.position || "static";
            if (prop === "bottom" || prop === "right") return "auto";
            if (typeof prop === "string" && prop in box()) return box()[prop];
            const value = Reflect.get(t, prop);
            return typeof value === "function" ? value.bind(t) : value;
          },
        }) as CSSStyleDeclaration;
      }) as typeof window.getComputedStyle);
    };

    it("keeps a clip that starts later where its CSS puts it (flex-centred title)", () => {
      const root = makeRoot();
      root.style.cssText = "display:flex;align-items:center;justify-content:center";
      const title = document.createElement("h1");
      title.setAttribute("data-start", "0.88");
      title.setAttribute("data-duration", "5");
      title.textContent = "Agent one";
      root.appendChild(title);
      modelBrowserLayout(title, { width: "352px", height: "82px" });

      window.__timelines = { main: createMockTimeline(10) };
      initSandboxRuntimeModular();

      expect(title.style.display).toBe("none");
      expect(title.getAttribute("data-hf-clip-hidden")).toBe("display:");
      expect(title.style.position).toBe("absolute");
      expect(title.style.top).toBe("");
      expect(title.style.left).toBe("");
    });

    it("notes the display of a hidden scene's clips only where the scene's copy shows them", () => {
      const root = makeRoot();
      const clip = (id: string, start: number, duration: number, inner = "") =>
        `<div id="${id}" style="position: ${inner ? "absolute" : "relative"}" data-start="${start}" data-duration="${duration}">${inner}</div>`;
      root.innerHTML =
        clip("out", 0, 4, clip("a", 0, 2) + clip("b", 2, 2)) +
        clip(
          "in",
          4,
          6,
          clip("title", 4, 6) +
            clip("sub", 4, 6, clip("first", 4, 2) + clip("late", 8, 2)) +
            clip("later-sub", 6, 4, clip("nested", 6, 2)),
        );
      window.__timelines = { main: createMockTimeline(10) };
      initSandboxRuntimeModular();
      const noted = (time: number, scene: string) => {
        window.__player?.renderSeek(time);
        const clips = document.querySelectorAll(`#${scene} [data-hf-clip-hidden^="display:"]`);
        return Array.from(clips, (el) => el.id);
      };

      expect(noted(3, "in")).toEqual(["title", "first"]);
      expect(noted(1, "in")).toEqual(["title", "first"]);
      expect(noted(5, "out")).toEqual(["b"]);
    });

    it("sizes an empty clip that starts later like one showing at load", () => {
      const root = makeRoot();
      const card = document.createElement("div");
      card.setAttribute("data-start", "1");
      card.setAttribute("data-duration", "5");
      root.appendChild(card);
      modelBrowserLayout(card, { width: "0px", height: "0px" });

      window.__timelines = { main: createMockTimeline(10) };
      initSandboxRuntimeModular();

      expect(card.style.display).toBe("none");
      expect(card.style.width).toBe("100%");
      expect(card.style.height).toBe("100%");
    });

    it("leaves a still-loading image at its own size instead of filling the frame", () => {
      const root = makeRoot();
      const logo = document.createElement("img");
      logo.setAttribute("data-start", "0");
      logo.setAttribute("data-duration", "5");
      logo.style.width = "340px";
      root.appendChild(logo);
      // Before its file loads, a width-only <img> measures 0px tall.
      modelBrowserLayout(logo, { width: "340px", height: "0px" });

      window.__timelines = { main: createMockTimeline(10) };
      initSandboxRuntimeModular();

      expect(logo.style.height).toBe("");
      expect(logo.style.width).toBe("340px");
    });

    it("leaves a video with no size of its own at its file's size while its file loads", () => {
      const root = makeRoot();
      const clip = document.createElement("video");
      clip.setAttribute("data-start", "0");
      clip.setAttribute("data-duration", "5");
      root.appendChild(clip);
      // A video waiting for its source measures 0px; once loaded it takes its file's size, as a render draws it.
      modelBrowserLayout(clip, { width: "0px", height: "0px" });

      window.__timelines = { main: createMockTimeline(10) };
      initSandboxRuntimeModular();

      expect(clip.style.width).toBe("");
      expect(clip.style.height).toBe("");
    });

    it("puts back an author's display:none !important after measuring the clip", () => {
      const root = makeRoot();
      const card = document.createElement("div");
      card.setAttribute("data-start", "0");
      card.setAttribute("data-duration", "5");
      card.style.setProperty("display", "none", "important");
      root.appendChild(card);
      modelBrowserLayout(card, { width: "0px", height: "0px" });

      window.__timelines = { main: createMockTimeline(10) };
      initSandboxRuntimeModular();

      expect(card.style.width).toBe("100%");
      expect(card.style.getPropertyValue("display")).toBe("none");
      expect(card.style.getPropertyPriority("display")).toBe("important");
    });

    it("leaves a runtime-stamped flow child untouched so the layout is preserved", () => {
      const root = makeRoot();
      const footer = document.createElement("footer");
      footer.setAttribute("data-start", "0");
      footer.setAttribute("data-hf-autostamped", "1"); // stamped flow child, not an overlay clip
      root.appendChild(footer);
      overrideComputed(footer, {
        position: "static",
        top: "auto",
        left: "auto",
        bottom: "auto",
        right: "auto",
      });

      window.__timelines = { main: createMockTimeline(10) };
      initSandboxRuntimeModular();

      // Skipped entirely: stays in document flow (no forced absolute, no anchor),
      // so a flex-column footer keeps full width and `space-between` spreads — the
      // preview then matches the rendered video, which never stamps.
      expect(footer.style.position).toBe("");
      expect(footer.style.top).toBe("");
      expect(footer.style.left).toBe("");
    });
  });
  describe("partial registry timelines", () => {
    it("survives play/pause/seek when the sole registered timeline lacks pause()", () => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-start", "0");
      root.setAttribute("data-duration", "10");
      root.setAttribute("data-width", "1920");
      root.setAttribute("data-height", "1080");
      document.body.appendChild(root);

      // An authored composition can register a PARTIAL timeline — duration/seek
      // only. It renders fine (the render path never pauses), so the interactive
      // transport must tolerate the missing pause() instead of throwing
      // "tl.pause is not a function" (top recurring studio unhandled error).
      const partial = createMockTimeline(10) as RuntimeTimelineLike & { pause?: unknown };
      delete partial.pause;
      window.__timelines = { main: partial as RuntimeTimelineLike };

      initSandboxRuntimeModular();
      const player = window.__player;
      expect(player).toBeDefined();

      expect(() => {
        player?.play();
        player?.pause();
        player?.seek(1);
        player?.renderSeek(2);
      }).not.toThrow();
    });

    const throwingDurationGetter = Object.defineProperty({ seek() {} }, "duration", {
      get() {
        throw new Error("getter");
      },
    });
    it.each([
      ["a number", { duration: 4, seek() {} }],
      [
        "a method that throws",
        {
          duration() {
            throw new Error("boom");
          },
          seek() {},
        },
      ],
      ["a getter that throws", throwingDurationGetter],
    ])("starts and seeks when a sub-composition's registered duration is %s", (_, extra) => {
      document.body.innerHTML = `
        <div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="1920" data-height="1080">
          <div data-composition-id="extra" data-start="0"></div>
        </div>`;
      window.__timelines = {
        main: createMockTimeline(10),
        extra: extra as unknown as RuntimeTimelineLike,
      };

      expect(() => initSandboxRuntimeModular()).not.toThrow();
      expect(() => window.__player?.renderSeek(1)).not.toThrow();
    });
  });

  // jsdom has no AudioContext; without one `WebAudioTransport.init()` fails, Web Audio scheduling
  // never runs, and every Web Audio assertion passes for the wrong reason.
  function useMockAudioContext() {
    const ctx = { time: 0, mediaElementSources: 0 };
    class MockAudioContext {
      state = "running";
      destination = {};
      get currentTime() {
        return ctx.time;
      }
      resume() {
        return Promise.resolve();
      }
      suspend() {
        return Promise.resolve();
      }
      createGain() {
        return { gain: { value: 1 }, connect() {}, disconnect() {} };
      }
      createMediaElementSource() {
        ctx.mediaElementSources += 1;
        return { connect() {}, disconnect() {} };
      }
    }
    const originalAudioContext = (globalThis as Record<string, unknown>).AudioContext;

    beforeEach(() => {
      ctx.time = 0;
      ctx.mediaElementSources = 0;
      (globalThis as Record<string, unknown>).AudioContext = MockAudioContext;
    });

    afterEach(() => {
      (globalThis as Record<string, unknown>).AudioContext = originalAudioContext;
    });
    return ctx;
  }

  /** `webAudio.init()` resolves on a microtask, so `webAudioReady` is still
   *  false on the tick `initSandboxRuntimeModular()` returns. */
  async function startPlayback() {
    initSandboxRuntimeModular();
    await Promise.resolve();
    window.__player?.play();
    await Promise.resolve();
    await Promise.resolve();
  }

  function mountAudio(
    src: string,
    attrs: Record<string, string> = {},
    tag: "audio" | "video" = "audio",
  ) {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const audio = document.createElement(tag);
    audio.setAttribute("data-start", "0");
    audio.setAttribute("data-duration", "10");
    audio.setAttribute("src", src);
    for (const [name, value] of Object.entries(attrs)) audio.setAttribute(name, value);
    audio.load = () => {};
    audio.play = vi.fn(() => Promise.resolve());
    root.appendChild(audio);

    window.__timelines = { main: createMockTimeline(10) };
    return audio;
  }

  // #3458: cross-origin media with no CORS opt-in. `createMediaElementSource`
  // returns a node that outputs silence per the Web Audio spec rather than
  // throwing, so the composition played through with visuals animating and no
  // sound, and nothing was logged.
  describe("bare audio in WebKit", () => {
    useMockAudioContext();

    const SAFARI =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

    const startRouted = async (
      userAgent?: string,
      duration = 10,
      src = "/assets/track.mp3",
      loop = false,
    ) => {
      if (userAgent) vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
      const audio = mountAudio(src);
      Object.defineProperty(audio, "duration", { value: duration });
      audio.loop = loop;
      const capture = vi
        .spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback")
        .mockResolvedValue({ el: audio } as never);
      vi.spyOn(WebAudioTransport.prototype, "decodeAudioElement").mockResolvedValue(
        {} as AudioBuffer,
      );
      const schedule = vi
        .spyOn(WebAudioTransport.prototype, "schedulePlayback")
        .mockResolvedValue({} as never);
      const release = vi.spyOn(WebAudioTransport.prototype, "releaseRouted");
      await startPlayback();
      return { audio, schedule, release, capture };
    };

    it("hands the sound to a decoded buffer on the context clock once it is decoded", async () => {
      const { audio, schedule, release } = await startRouted(SAFARI);
      await vi.waitFor(() => expect(release).toHaveBeenCalledWith(audio));
      expect(schedule).toHaveBeenCalledTimes(1);
    });

    // fails without the fix: a looped clip stayed on its element, heard ~300 ms behind the picture on iOS.
    it("hands a looped clip to a decoded buffer too", async () => {
      const { audio, schedule, release } = await startRouted(SAFARI, 10, "/assets/track.mp3", true);
      await vi.waitFor(() => expect(release).toHaveBeenCalledWith(audio));
      expect(schedule).toHaveBeenCalledTimes(1);
    });

    it("hands a 10 minute source to a decoded buffer", async () => {
      const { audio, release } = await startRouted(SAFARI, 600);
      await vi.waitFor(() => expect(release).toHaveBeenCalledWith(audio));
    });

    it("hands a 650 s source to a decoded buffer, past the old 600 s limit", async () => {
      const { audio, release } = await startRouted(SAFARI, 650);
      await vi.waitFor(() => expect(release).toHaveBeenCalledWith(audio));
    });

    it("leaves an hour-long source on its element", async () => {
      const { schedule, release } = await startRouted(SAFARI, 3600);
      await Promise.resolve();
      expect(schedule).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    });

    it("leaves a clip of a long file on its element: decoding it would fetch the whole file first", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(null, { status: 206, headers: { "content-range": "bytes 0-0/68000000" } }),
        ),
      );
      await bytesOfSource("/assets/long-film.mp4");
      vi.unstubAllGlobals();
      const { schedule, release } = await startRouted(SAFARI, 321, "/assets/long-film.mp4");
      await Promise.resolve();
      expect(schedule).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    });

    it("gives a clip that has not loaded its source's verdict", async () => {
      vi.spyOn(WebAudioTransport.prototype, "fitsDecodeBudget").mockReturnValue(true);
      const { audio, release } = await startRouted(SAFARI, Number.NaN);
      await vi.waitFor(() => expect(release).toHaveBeenCalledWith(audio));
    });

    it("keeps a clip that has not loaded, of a source nobody decodes, on its element", async () => {
      const { schedule, release } = await startRouted(SAFARI, Number.NaN);
      await Promise.resolve();
      expect(schedule).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    });

    it("returns a handed-over track to its element when the speed changes, to hold its pitch", async () => {
      const { audio, schedule, release, capture } = await startRouted(SAFARI);
      await vi.waitFor(() => expect(release).toHaveBeenCalledWith(audio));
      vi.spyOn(WebAudioTransport.prototype, "hasHandedOverSources").mockReturnValue(true);
      schedule.mockClear();
      capture.mockClear();

      setRate(1.5);

      await vi.waitFor(() => expect(capture).toHaveBeenCalled());
      expect(schedule).not.toHaveBeenCalled();
    });

    it("leaves the element on its route elsewhere", async () => {
      const { schedule, release } = await startRouted();
      await Promise.resolve();
      expect(schedule).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    });
  });

  describe("cross-origin audio without a CORS opt-in", () => {
    useMockAudioContext();

    it("withholds Web Audio capture but still tries decode, which keeps the FX graph", async () => {
      // Decode is the BEST outcome here, not a consolation: a CDN that sends
      // `Access-Control-Allow-Origin` while the author simply never wrote the
      // `crossorigin` attribute decodes fine, and that route keeps every
      // effect and automation lane the media-element route would have had.
      const audio = mountAudio("https://cdn.example.com/track.mp3");
      vi.spyOn(console, "info").mockImplementation(() => {});
      const captureSpy = vi.spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback");
      const decodeSpy = vi
        .spyOn(WebAudioTransport.prototype, "decodeAudioElement")
        .mockResolvedValue(null);

      await startPlayback();

      expect(captureSpy).not.toHaveBeenCalled();
      expect(decodeSpy).toHaveBeenCalledWith(audio);
    });

    it("holds a decoded clip a split half cut until that half starts, timed from the clip's own start", async () => {
      const audio = mountAudio("https://cdn.example.com/track.mp3", {
        "data-start": "2",
        "data-duration": "4",
      });
      // A half at 2 s with in-point 3 puts the clip's own t=0 at 1 s; the half cuts it to 2-5 s.
      const half = document.createElement("div");
      for (const [name, value] of Object.entries({
        "data-composition-id": "half",
        "data-composition-file": "half.html",
        "data-start": "2",
        "data-duration": "4",
        "data-playback-start": "3",
      }))
        half.setAttribute(name, value);
      audio.replaceWith(half);
      half.appendChild(audio);
      vi.spyOn(console, "info").mockImplementation(() => {});
      const buffer = {} as AudioBuffer;
      vi.spyOn(WebAudioTransport.prototype, "decodeAudioElement").mockResolvedValue(buffer);
      const schedule = vi
        .spyOn(WebAudioTransport.prototype, "schedulePlayback")
        .mockResolvedValue(null);

      await startPlayback();

      await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
      const [el, decoded, clipStart, mediaStart, , , , , clipDuration, windowStart] =
        schedule.mock.calls[0]!;
      expect([el, decoded, clipStart, mediaStart, clipDuration, windowStart]).toEqual([
        audio,
        buffer,
        1,
        0,
        4,
        2,
      ]);
    });

    it("stops a decoded clip at the end of a scene whose length comes from its animation", async () => {
      const audio = mountAudio("https://cdn.example.com/track.mp3", { "data-start": "1" });
      audio.removeAttribute("data-duration");
      const scene = document.createElement("div");
      scene.setAttribute("data-composition-id", "scene");
      scene.setAttribute("data-composition-file", "scene.html");
      scene.setAttribute("data-start", "0");
      audio.replaceWith(scene);
      scene.appendChild(audio);
      window.__timelines = { main: createMockTimeline(10), scene: createMockTimeline(3) };
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.spyOn(WebAudioTransport.prototype, "decodeAudioElement").mockResolvedValue(
        {} as AudioBuffer,
      );
      const schedule = vi
        .spyOn(WebAudioTransport.prototype, "schedulePlayback")
        .mockResolvedValue(null);

      await startPlayback();

      await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
      expect(schedule.mock.calls[0]![8]).toBe(2);
    });

    it("never routes a clip that an in-point host cuts away entirely", async () => {
      const audio = mountAudio("/assets/early.mp3", { "data-start": "0", "data-duration": "3" });
      // A half at 5 s with in-point 5: the clip's own 0-3 s plays at 0-3 s, before the half starts.
      const half = document.createElement("div");
      for (const [name, value] of Object.entries({
        "data-composition-id": "half",
        "data-composition-file": "half.html",
        "data-start": "5",
        "data-duration": "5",
        "data-playback-start": "5",
      }))
        half.setAttribute(name, value);
      audio.replaceWith(half);
      half.appendChild(audio);
      const capture = vi
        .spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback")
        .mockResolvedValue(null);

      await startPlayback();

      expect(capture).not.toHaveBeenCalled();
    });

    it("leaves the element audible on native output when decode also fails", async () => {
      const audio = mountAudio("https://cdn.example.com/track.mp3");
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.spyOn(WebAudioTransport.prototype, "decodeAudioElement").mockResolvedValue(null);

      await startPlayback();

      // The three things that add up to "the user hears it".
      expect(audio.muted).toBe(false);
      expect(audio.volume).toBeGreaterThan(0);
      expect(audio.play).toHaveBeenCalled();
      expect(window.__player?.isPlaying()).toBe(true);
    });

    it("does not fail closed into silence for an FX track it deliberately withheld", async () => {
      // The pre-existing non-unit-rate rule mutes a processed track rather than
      // let it lose its graph. On this route capture was withheld ON PURPOSE
      // and native output IS the fix, so muting would hand back the exact
      // silence being fixed — now with the runtime's blessing.
      const audio = mountAudio("https://cdn.example.com/track.mp3", {
        "data-fx-chain": "[]",
        "data-playback-rate": "2",
      });
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.spyOn(WebAudioTransport.prototype, "decodeAudioElement").mockResolvedValue(null);

      await startPlayback();

      expect(audio.muted).toBe(false);
    });

    it("reports the bypass at media discovery, without anyone calling play()", () => {
      // `hyperframes check` seeks, it never plays. A diagnostic raised only
      // from the schedule path would be invisible to the one gate whose job is
      // to surface this.
      mountAudio("https://cdn.example.com/track.mp3", { "data-fx-chain": "[]" });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      initSandboxRuntimeModular();

      const line = info.mock.calls.find(([first]) =>
        String(first).includes("runtime_web_audio_bypass"),
      );
      expect(line).toBeDefined();
      // Names what native playback cannot carry, so the author knows the track
      // is audible but no longer processed.
      expect(String(line?.[0])).toContain("fx-chain");
    });

    it("says nothing about a cross-origin <video> at unity, which never routes through Web Audio", () => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      root.setAttribute("data-root", "true");
      root.setAttribute("data-width", "1920");
      root.setAttribute("data-height", "1080");
      document.body.appendChild(root);
      const video = document.createElement("video");
      video.setAttribute("data-start", "0");
      video.setAttribute("src", "https://cdn.example.com/clip.mp4");
      video.load = () => {};
      root.appendChild(video);
      window.__timelines = { main: createMockTimeline(10) };
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      initSandboxRuntimeModular();

      expect(
        info.mock.calls.some(([first]) => String(first).includes("runtime_web_audio_bypass")),
      ).toBe(false);
    });

    it("still routes same-origin audio through Web Audio", async () => {
      const audio = mountAudio("/assets/vo.mp3");
      const captureSpy = vi
        .spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback")
        .mockResolvedValue(null);

      await startPlayback();

      expect(captureSpy).toHaveBeenCalledTimes(1);
      expect(captureSpy.mock.calls[0]?.[0]).toBe(audio);
    });

    // The fail-closed rule and the bypass diagnostic answer different
    // questions, so they deliberately test different attributes. The
    // diagnostic lists everything native output cannot carry; the rule below
    // only decides whether losing the FX graph is worse than silence.
    describe("the non-unit-rate fail-closed rule keeps its original scope", () => {
      function playWithFailedCapture() {
        vi.spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback").mockResolvedValue(
          null,
        );
        vi.spyOn(WebAudioTransport.prototype, "decodeAudioElement").mockResolvedValue(null);
        return startPlayback();
      }

      it("still mutes an fx-chain track whose capture failed at a non-unit rate", async () => {
        const audio = mountAudio("/assets/vo.mp3", {
          "data-fx-chain": "[]",
          "data-playback-rate": "2",
        });

        await playWithFailedCapture();

        expect(audio.muted).toBe(true);
      });

      it("leaves a grouped track audible, as it was before #3458", async () => {
        // Group membership is reported as unexpressible on the bypass route,
        // but it was never part of the fail-closed pair. Folding it in here
        // would silence a same-origin grouped clip at a non-unit rate that
        // plays today — a behaviour change #3458 does not call for.
        const audio = mountAudio("/assets/vo.mp3", {
          "data-audio-group": "vo",
          "data-playback-rate": "2",
        });

        await playWithFailedCapture();

        expect(audio.muted).toBe(false);
      });

      it("leaves an above-unity data-volume track audible", async () => {
        const audio = mountAudio("/assets/vo.mp3", {
          "data-volume": "2",
          "data-playback-rate": "2",
        });

        await playWithFailedCapture();

        expect(audio.muted).toBe(false);
      });
    });
  });

  describe("decoded audio across edits", () => {
    useMockAudioContext();
    afterEach(() => vi.unstubAllGlobals());

    it("releases buffers for sources the film no longer uses and keeps the rest without re-decoding", async () => {
      const first = mountAudio("https://cdn.example.com/clip-0.mp3");
      const audios = [first];
      for (let i = 1; i < 8; i++) {
        const audio = document.createElement("audio");
        audio.setAttribute("data-start", String(i));
        audio.setAttribute("data-duration", "1");
        audio.setAttribute("src", `https://cdn.example.com/clip-${i}.mp3`);
        audio.load = () => {};
        audio.play = vi.fn(() => Promise.resolve());
        first.parentElement!.appendChild(audio);
        audios.push(audio);
      }
      (AudioContext.prototype as unknown as { decodeAudioData: unknown }).decodeAudioData =
        async () => ({}) as AudioBuffer;
      const fetchMock = vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(8),
      }));
      vi.stubGlobal("fetch", fetchMock);
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.spyOn(WebAudioTransport.prototype, "schedulePlayback").mockResolvedValue(null);
      const decode = vi.spyOn(WebAudioTransport.prototype, "decodeAudioElement");
      const settled = async (calls: number) => {
        await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(calls));
        await Promise.all(decode.mock.results.map((r) => r.value));
      };
      const cached = () =>
        [
          ...(
            decode.mock.contexts[0] as unknown as { _bufferCache: Map<string, unknown> }
          )._bufferCache.keys(),
        ].sort();

      await startPlayback();
      await settled(8);
      expect(cached()).toHaveLength(8);

      // An edit swaps the second half of the clips to new sources.
      window.__player?.pause();
      audios
        .slice(4)
        .forEach((a, i) => a.setAttribute("src", `https://cdn.example.com/edit-${i}.mp3`));
      window.__player?.play();
      await settled(16);

      expect(cached()).toEqual(audios.map((a) => a.getAttribute("src")).sort());
      expect(fetchMock).toHaveBeenCalledTimes(12);
    });

    it("plays the film when a clip's src cannot be read as a URL", async () => {
      mountAudio("http://localhost:PORT/vo.mp3");

      await startPlayback();

      expect(window.__player?.isPlaying()).toBe(true);
    });
  });

  describe("Web Audio on a long film", () => {
    const ctx = useMockAudioContext();

    it("schedules a clip only as the playhead comes near it, and none that already ended", async () => {
      const raf = createManualRaf();
      vi.spyOn(performance, "now").mockImplementation(() => raf.now());
      window.requestAnimationFrame =
        raf.requestAnimationFrame as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;
      document.body.innerHTML =
        `<div data-composition-id="main" data-root="true" data-start="0" data-duration="200" data-width="1920" data-height="1080">` +
        `<audio id="past" src="/past.mp3" data-start="0" data-duration="5"></audio>` +
        `<audio id="now" src="/now.mp3" data-start="0" data-duration="60"></audio>` +
        `<audio id="later" src="/later.mp3" data-start="100" data-duration="10"></audio>` +
        `</div>`;
      for (const audio of document.querySelectorAll("audio")) {
        audio.load = () => {};
        audio.play = vi.fn(() => Promise.resolve());
        // Loaded: a buffering clip would hold the playhead.
        Object.defineProperty(audio, "readyState", { value: 4, configurable: true });
      }
      window.__timelines = { main: createMockTimeline(200) };
      const capture = vi
        .spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback")
        .mockResolvedValue(null);
      vi.spyOn(WebAudioTransport.prototype, "decodeAudioElement").mockResolvedValue(null);
      const scheduled = () => capture.mock.calls.map(([el]) => el.id);
      initSandboxRuntimeModular();
      await Promise.resolve();
      window.__player?.seek(20);
      window.__player?.play();
      await Promise.resolve();
      expect(scheduled()).toEqual(["now"]);
      const playTo = (time: number) => {
        // Steps under the clock's stall threshold, which would fold a longer gap away.
        for (let i = 0; i < 400 && (window.__player?.getTime() ?? 0) < time; i++) {
          ctx.time += 0.4;
          raf.step(400);
        }
        expect(window.__player?.getTime()).toBeGreaterThanOrEqual(time);
      };
      playTo(85);
      expect(scheduled()).toEqual(["now"]);
      playTo(92);
      expect(scheduled()).toEqual(["now", "later"]);
    });
  });

  // `el.volume` stops at 1, so a video's authored boost can only be carried by a Web Audio gain.
  describe("a video's sound above unity", () => {
    const ctx = useMockAudioContext();

    it("plays a video at data-volume 1.5 through a Web Audio gain of 1.5", async () => {
      const video = mountAudio("/assets/broll.mp4", { "data-volume": "1.5" }, "video");
      const captureSpy = vi.spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback");

      await startPlayback();
      const scheduled = await captureSpy.mock.results[0]?.value;

      expect(captureSpy.mock.calls[0]?.[0]).toBe(video);
      expect(ctx.mediaElementSources).toBe(1);
      expect(scheduled?.gainNode.gain.value).toBe(1.5);
      expect(video.volume).toBe(1);
      expect(video.muted).toBe(false);
    });

    it("leaves a video at unity on its native output", async () => {
      mountAudio("/assets/broll.mp4", { "data-volume": "1" }, "video");
      const captureSpy = vi.spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback");

      await startPlayback();

      expect(captureSpy).not.toHaveBeenCalled();
      expect(ctx.mediaElementSources).toBe(0);
    });

    it("silences a captured video hidden after its volume drops to 1", async () => {
      const raf = createManualRaf();
      vi.spyOn(performance, "now").mockImplementation(() => raf.now());
      window.requestAnimationFrame =
        raf.requestAnimationFrame as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;
      const video = mountAudio("/assets/broll.mp4", { "data-volume": "1.5" }, "video");
      Object.defineProperty(video, "paused", { value: false, configurable: true });
      Object.defineProperty(video, "readyState", { value: 4, configurable: true });
      const captureSpy = vi.spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback");
      const step = async () => {
        for (let frame = 0; frame < 5; frame++) {
          ctx.time += 1 / 60;
          raf.step(1000 / 60);
          await Promise.resolve();
        }
      };

      await startPlayback();
      await captureSpy.mock.results[0]?.value;
      const transport = captureSpy.mock.contexts[0] as WebAudioTransport;
      await step();
      video.setAttribute("data-volume", "1");
      await step();
      video.setAttribute("data-hidden", "");
      await step();

      expect(transport.routesElement(video)).toBe(false);
      expect(video.volume).toBe(0);
    });

    it("keeps a cross-origin boosted video native and never decodes it", async () => {
      const video = mountAudio(
        "https://cdn.example.com/broll.mp4",
        { "data-volume": "1.5" },
        "video",
      );
      vi.spyOn(console, "info").mockImplementation(() => {});
      const decodeSpy = vi.spyOn(WebAudioTransport.prototype, "decodeAudioElement");

      await startPlayback();

      expect(ctx.mediaElementSources).toBe(0);
      expect(decodeSpy).not.toHaveBeenCalled();
      expect(video.muted).toBe(false);
    });
  });

  describe("a voiceover routed through Web Audio", () => {
    const ctx = useMockAudioContext();

    it("holds the timeline while the voiceover buffers instead of seeking it forward", async () => {
      const raf = createManualRaf();
      vi.spyOn(performance, "now").mockImplementation(() => raf.now());
      window.requestAnimationFrame =
        raf.requestAnimationFrame as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;
      const audio = mountAudio("/assets/vo.mp3");
      // Playing, but stuck buffering at 0 like a cold mp3.
      const seeks: number[] = [];
      Object.defineProperty(audio, "paused", { value: false, configurable: true });
      Object.defineProperty(audio, "readyState", { value: 1, configurable: true });
      Object.defineProperty(audio, "currentTime", {
        get: () => 0,
        set: (t: number) => seeks.push(t),
        configurable: true,
      });

      await startPlayback();
      expect(ctx.mediaElementSources).toBe(1);

      for (let frame = 0; frame < 120; frame++) {
        ctx.time += 1 / 60;
        raf.step(1000 / 60);
      }

      expect(window.__player?.getTime()).toBeLessThan(0.1);
      expect(seeks.filter((t) => t > 0.1)).toEqual([]);
    });
  });
  describe("a video the browser never starts loading", () => {
    it("moves the film on past it after the wait and names it", async () => {
      const raf = createManualRaf();
      vi.spyOn(performance, "now").mockImplementation(() => raf.now());
      window.requestAnimationFrame =
        raf.requestAnimationFrame as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const video = mountAudio("/assets/clip.mp4", { muted: "" }, "video");
      // What Safari reports for a video it never requested: loading, with no data and no bytes.
      Object.defineProperty(video, "readyState", { value: 0, configurable: true });
      Object.defineProperty(video, "networkState", { value: 2, configurable: true });

      await startPlayback();
      for (let frame = 0; frame < 60 * 7; frame++) raf.step(1000 / 60);

      expect(window.__player?.getTime()).toBeGreaterThan(1);
      expect(
        warn.mock.calls.some(([line]) =>
          String(line).includes('clip.mp4": the browser never started loading it'),
        ),
      ).toBe(true);
    });
  });
  describe("an audible <video> routed through Web Audio", () => {
    const ctx = useMockAudioContext();

    function mountMedia(tag: "audio" | "video", attrs: Record<string, string> = {}) {
      let root = document.querySelector<HTMLElement>("[data-root]");
      if (!root) {
        root = document.createElement("div");
        root.setAttribute("data-composition-id", "main");
        root.setAttribute("data-root", "true");
        root.setAttribute("data-start", "0");
        root.setAttribute("data-duration", "10");
        root.setAttribute("data-width", "1920");
        root.setAttribute("data-height", "1080");
        document.body.appendChild(root);
      }
      const el = document.createElement(tag);
      el.setAttribute("data-start", "0");
      el.setAttribute("data-duration", "10");
      el.setAttribute("src", "/assets/talk.mp4");
      for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
      el.load = () => {};
      el.play = vi.fn(() => Promise.resolve());
      root.appendChild(el);
      window.__timelines = { main: createMockTimeline(10) };
      return el;
    }

    function spyCapture() {
      return vi
        .spyOn(WebAudioTransport.prototype, "scheduleMediaElementPlayback")
        .mockResolvedValue(null);
    }

    it("schedules it through the media-element transport with its above-unity gain", async () => {
      const video = mountMedia("video", { "data-has-audio": "true", "data-volume": "2" });
      const captureSpy = spyCapture();

      await startPlayback();

      expect(captureSpy).toHaveBeenCalledTimes(1);
      expect(captureSpy.mock.calls[0]?.[0]).toBe(video);
      expect(captureSpy.mock.calls[0]?.[4]).toBe(2);
    });

    it("leaves a plain audible video at unity on native output", async () => {
      mountMedia("video", { "data-has-audio": "true" });

      await startPlayback();
      await Promise.resolve();

      expect(ctx.mediaElementSources).toBe(0);
    });

    describe("under a composition root with a master chain", () => {
      const MASTER_CHAIN = '{"version":1,"nodes":[]}';
      const setRootChain = () =>
        document.querySelector("[data-root]")?.setAttribute("data-fx-chain", MASTER_CHAIN);

      it("joins the graph for a plain audible video at unity, so the master bus limits it", async () => {
        const video = mountMedia("video", { "data-has-audio": "true", "data-volume": "1" });
        setRootChain();
        const captureSpy = spyCapture();

        await startPlayback();

        expect(captureSpy).toHaveBeenCalledTimes(1);
        expect(captureSpy.mock.calls[0]?.[0]).toBe(video);
        expect(captureSpy.mock.calls[0]?.[4]).toBe(1);
      });

      it("acquires a media element source for it", async () => {
        mountMedia("video", { "data-has-audio": "true" });
        setRootChain();

        await startPlayback();
        await Promise.resolve();

        expect(ctx.mediaElementSources).toBe(1);
      });

      it("joins a video whose only audio is the composition, and every audio clip beside it", async () => {
        const video = mountMedia("video", { "data-has-audio": "true" });
        const audio = mountMedia("audio");
        setRootChain();
        const captureSpy = spyCapture();

        await startPlayback();

        expect(captureSpy.mock.calls.map((call) => call[0])).toEqual([video, audio]);
      });

      it("still keeps a muted or data-has-audio=false video out of the graph", async () => {
        mountMedia("video", { "data-has-audio": "true", muted: "" });
        mountMedia("video", { "data-has-audio": "false" });
        setRootChain();
        const captureSpy = spyCapture();

        await startPlayback();

        expect(captureSpy).not.toHaveBeenCalled();
      });

      it("does not count a chain on a sub-composition root", async () => {
        const video = mountMedia("video", { "data-has-audio": "true" });
        const inner = document.createElement("div");
        inner.setAttribute("data-composition-id", "inner");
        inner.setAttribute("data-fx-chain", MASTER_CHAIN);
        video.before(inner);
        const captureSpy = spyCapture();

        await startPlayback();

        expect(captureSpy).not.toHaveBeenCalled();
      });
    });

    it.each([
      ["data-fx-chain", "[]"],
      ["data-automation", "[]"],
      ["data-audio-group", "music"],
    ])("acquires a media element source for an audible video carrying %s", async (name, value) => {
      mountMedia("video", { "data-has-audio": "true", [name]: value });

      await startPlayback();
      await Promise.resolve();

      expect(ctx.mediaElementSources).toBe(1);
    });

    it("never schedules a muted or data-has-audio=false video", async () => {
      mountMedia("video", { "data-has-audio": "true", muted: "" });
      mountMedia("video", { "data-has-audio": "false" });
      const captureSpy = spyCapture();

      await startPlayback();

      expect(captureSpy).not.toHaveBeenCalled();
    });

    it("routes only the <audio> of a legacy split (muted video + audio on the same file)", async () => {
      mountMedia("video", { muted: "" });
      const audio = mountMedia("audio");
      const captureSpy = spyCapture();

      await startPlayback();

      expect(captureSpy).toHaveBeenCalledTimes(1);
      expect(captureSpy.mock.calls[0]?.[0]).toBe(audio);
    });

    it("never whole-file decodes a video whose capture failed, and leaves it unmuted", async () => {
      const video = mountMedia("video", {
        "data-has-audio": "true",
        "data-fx-chain": "[]",
        "data-playback-rate": "2",
      });
      const plainVideo = mountMedia("video", { "data-has-audio": "true" });
      const audio = mountMedia("audio");
      spyCapture();
      const decodeSpy = vi
        .spyOn(WebAudioTransport.prototype, "decodeAudioElement")
        .mockResolvedValue(null);

      await startPlayback();
      await Promise.resolve();

      expect(decodeSpy).toHaveBeenCalledWith(audio);
      expect(decodeSpy).not.toHaveBeenCalledWith(video);
      expect(decodeSpy).not.toHaveBeenCalledWith(plainVideo);
      expect(video.muted).toBe(false);
    });

    const rateRamp = JSON.stringify({
      version: 1,
      lanes: [
        {
          target: "rate",
          points: [
            { t: 0, v: 1 },
            { t: 5, v: 2 },
          ],
        },
      ],
    });

    it("captures a ramped audible video in a group, so the group bus carries it", async () => {
      const video = mountMedia("video", {
        "data-has-audio": "true",
        "data-audio-group": "music",
        "data-automation": rateRamp,
      });
      const captureSpy = spyCapture();

      await startPlayback();

      expect(captureSpy.mock.calls.map((call) => call[0])).toContain(video);
    });

    it("never decodes a ramped audio clip whose capture failed", async () => {
      const audio = mountMedia("audio", { "data-automation": rateRamp });
      spyCapture();
      const decodeSpy = vi
        .spyOn(WebAudioTransport.prototype, "decodeAudioElement")
        .mockResolvedValue(null);

      await startPlayback();
      await Promise.resolve();

      expect(decodeSpy).not.toHaveBeenCalledWith(audio);
      expect(audio.muted).toBe(false);
    });

    it("adds exactly one reschedule when a routed video's data-hidden toggles mid-playback", async () => {
      const video = mountMedia("video", {
        "data-has-audio": "true",
        "data-fx-chain": "[]",
        "data-hidden": "",
      });
      await startPlayback();
      const captureSpy = spyCapture();
      const generationSpy = vi.spyOn(WebAudioTransport.prototype, "startGeneration");

      window.__player?.seek(1, { keepPlaying: true });
      const seekOnly = generationSpy.mock.calls.length;
      generationSpy.mockClear();
      video.removeAttribute("data-hidden");
      window.__player?.seek(2, { keepPlaying: true });

      expect(generationSpy.mock.calls.length).toBe(seekOnly + 1);
      expect(captureSpy.mock.calls.at(-1)?.[0]).toBe(video);
    });
  });
});

/**
 * The derived duration floor is a function of the composition, not of the
 * playhead — yet transportTick asked for it on every animation frame, which
 * made a paused, untouched editor scan every media element ~60 times a second.
 *
 * These tests pin the two halves of that change: the derivation must happen a
 * FIXED number of times regardless of how many frames elapse, and every input
 * that can change the answer must still force a fresh one.
 *
 * The probe is `[data-composition-id][data-start]`, which `init.ts` queries in
 * exactly one place: `resolveAuthoredCompositionDurationFloorSeconds`, reached
 * only from a real derivation. Counting it needs no production test hook, and
 * it cannot be satisfied by a derivation that was skipped.
 */
describe("derived duration floor recomputation", () => {
  const DERIVATION_PROBE_SELECTOR = "[data-composition-id][data-start]";
  const originalRequestAnimationFrame = window.requestAnimationFrame;
  const originalCancelAnimationFrame = window.cancelAnimationFrame;

  let raf: ReturnType<typeof createManualRaf>;
  let derivations: number;

  /**
   * Registers a short root timeline as well as the markup. transportTick only
   * syncs the clock duration when a timeline is BOUND, so a fixture without
   * one never reaches the per-frame call these tests are about — it would make
   * the invariance assertion pass for the wrong reason. The timeline is
   * deliberately shorter than every media window here so the derived floor,
   * not the timeline, is what the assertions read.
   */
  const mountComposition = (bodyHtml: string) => {
    document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0">${bodyHtml}</div>`;
    window.__timelines = { main: createMockTimeline(1) };
  };

  const setNativeDuration = (media: HTMLMediaElement, seconds: number) => {
    Object.defineProperty(media, "duration", { value: seconds, configurable: true });
  };

  /**
   * Drive the transport for `frames` animation frames and report the duration
   * it settled on.
   *
   * Awaits a microtask first, and that is load-bearing rather than cosmetic:
   * the transport parks itself when the editor is paused and settled, and what
   * un-parks it for a DOM edit is a MutationObserver callback, which a browser
   * delivers in a microtask before the next frame. Stepping the frame queue
   * synchronously after an edit models a world where a paint can happen
   * between a mutation and its observer, which cannot occur.
   */
  /**
   * `window.__timelines` is a plain object: no observer and no event can
   * report a change to it, so a parked transport only finds one on its own
   * slow timer. A test has to wait for that timer the way the editor does.
   */
  const waitForParkedRegistryPoll = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 200));

  const runFrames = async (frames: number): Promise<number> => {
    for (let frame = 0; frame < frames; frame += 1) {
      await Promise.resolve();
      raf.step(16);
    }
    await Promise.resolve();
    return window.__player!.getDuration();
  };

  beforeEach(() => {
    resetRuntimeDataForTests();
    document.body.innerHTML = "";
    (globalThis as typeof globalThis & { CSS?: { escape?: (value: string) => string } }).CSS ??= {};
    globalThis.CSS.escape ??= (value: string) => value;
    raf = createManualRaf();
    window.requestAnimationFrame = raf.requestAnimationFrame as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = raf.cancelAnimationFrame as typeof window.cancelAnimationFrame;
    derivations = 0;
    const originalQuerySelectorAll = Element.prototype.querySelectorAll;
    vi.spyOn(Element.prototype, "querySelectorAll").mockImplementation(function (
      this: Element,
      selector: string,
    ) {
      if (selector === DERIVATION_PROBE_SELECTOR) derivations += 1;
      return originalQuerySelectorAll.call(this, selector);
    } as typeof Element.prototype.querySelectorAll);
    window.__timelines = {};
  });

  afterEach(() => {
    window.__hfRuntimeTeardown?.();
    resetRuntimeDataForTests();
    document.body.innerHTML = "";
    window.__timelines = {} as Record<string, RuntimeTimelineLike>;
    delete window.__player;
    delete window.__playerReady;
    delete window.__renderReady;
    delete window.__HF_EXPORT_RENDER_SEEK_CONFIG;
    vi.restoreAllMocks();
    window.requestAnimationFrame = originalRequestAnimationFrame;
    window.cancelAnimationFrame = originalCancelAnimationFrame;
  });

  describe("invariance across frames", () => {
    /**
     * The load-bearing assertion, and it is INVARIANCE, not a threshold: a
     * threshold ("fewer than 10 derivations") passes on a small fixture and
     * still degrades linearly in production. Quadrupling the frame count must
     * not change the derivation count at all.
     */
    it("derives the duration floor a fixed number of times however many frames elapse", async () => {
      mountComposition(`<video data-start="0"></video>`);
      setNativeDuration(document.querySelector("video")!, 10);
      initSandboxRuntimeModular();

      const afterStartup = derivations;
      expect(await runFrames(25)).toBe(10);
      const afterShortRun = derivations - afterStartup;

      expect(await runFrames(100)).toBe(10);
      const afterLongRun = derivations - afterStartup - afterShortRun;

      // Four times the frames, the same amount of work. Before the cache both
      // numbers tracked the frame count (25 and 100).
      expect(afterShortRun).toBe(afterLongRun);
      expect(afterShortRun).toBe(0);
    });

    it("does not re-derive for a DOM change that cannot affect the duration", async () => {
      mountComposition(`<video data-start="0"></video>`);
      setNativeDuration(document.querySelector("video")!, 10);
      initSandboxRuntimeModular();
      await runFrames(2);

      const before = derivations;
      // A class and an inline transform are what an animating composition
      // writes on every frame. Treating those as duration inputs would make
      // the cache useless during playback.
      document.querySelector("video")!.classList.add("is-visible");
      document.querySelector("video")!.setAttribute("style", "opacity: 0.5");

      expect(await runFrames(5)).toBe(10);
      expect(derivations).toBe(before);
    });
  });

  describe("invalidation, one test per input that can change the answer", () => {
    /**
     * Media metadata is the input with no DOM footprint at all: `duration`
     * goes from NaN to a number on the element itself. Both halves are visible
     * here — the silent property change is served STALE (proving the cache is
     * real), and the event that always accompanies it in a browser makes it
     * fresh (proving the invalidation is real).
     */
    it("serves a stale duration for a silent metadata change and a fresh one once the event fires", async () => {
      mountComposition(`<video data-start="0"></video>`);
      const video = document.querySelector("video")!;
      setNativeDuration(video, 10);
      initSandboxRuntimeModular();
      expect(await runFrames(2)).toBe(10);

      // Half one: the input changed, nothing signalled it, the cache answers.
      setNativeDuration(video, 30);
      expect(await runFrames(2)).toBe(10);

      // Half two: the signal a real browser emits alongside that change.
      video.dispatchEvent(new Event("durationchange"));
      expect(await runFrames(1)).toBe(30);
    });

    it("re-derives when el.load() resets duration to NaN", async () => {
      mountComposition(`<video data-start="0"></video>`);
      const video = document.querySelector("video")!;
      setNativeDuration(video, 10);
      initSandboxRuntimeModular();
      expect(await runFrames(2)).toBe(10);

      // What load() does: duration back to NaN, announced by `emptied`.
      setNativeDuration(video, Number.NaN);
      expect(await runFrames(2)).toBe(10);
      video.dispatchEvent(new Event("emptied"));
      const before = derivations;
      await runFrames(1);
      expect(derivations).toBeGreaterThan(before);
    });

    it("re-derives when a timing attribute is edited", async () => {
      mountComposition(`<video data-start="0"></video>`);
      setNativeDuration(document.querySelector("video")!, 10);
      initSandboxRuntimeModular();
      expect(await runFrames(2)).toBe(10);

      document.querySelector("video")!.setAttribute("data-duration", "25");
      expect(await runFrames(1)).toBe(25);
    });

    it("re-derives when a speed-ramp lane is edited", async () => {
      mountComposition(`<video data-start="0"></video>`);
      const video = document.querySelector("video")!;
      setNativeDuration(video, 10);
      initSandboxRuntimeModular();
      expect(await runFrames(2)).toBe(10);

      video.setAttribute(
        "data-automation",
        JSON.stringify({ version: 1, lanes: [{ target: "rate", points: [{ t: 0, v: 2 }] }] }),
      );
      expect(await runFrames(1)).toBe(5);
    });

    it("re-derives when a clip is moved later on the timeline", async () => {
      mountComposition(`<video data-start="0" data-duration="10"></video>`);
      initSandboxRuntimeModular();
      expect(await runFrames(2)).toBe(10);

      document.querySelector("video")!.setAttribute("data-start", "5");
      expect(await runFrames(1)).toBe(15);
    });

    it("re-derives when a timed element is added after init", async () => {
      mountComposition(`<video data-start="0" data-duration="10"></video>`);
      initSandboxRuntimeModular();
      expect(await runFrames(2)).toBe(10);

      // Nested compositions mount asynchronously, well after init — this is
      // the ordinary case, not an edge case.
      const late = document.createElement("audio");
      late.setAttribute("data-start", "20");
      late.setAttribute("data-duration", "5");
      document.querySelector("[data-composition-id]")!.append(late);

      expect(await runFrames(1)).toBe(25);
    });

    it("re-derives when a timed element is removed", async () => {
      mountComposition(
        `<video data-start="0" data-duration="10"></video>` +
          `<audio id="tail" data-start="20" data-duration="5"></audio>`,
      );
      initSandboxRuntimeModular();
      expect(await runFrames(2)).toBe(25);

      document.querySelector("#tail")!.remove();
      expect(await runFrames(1)).toBe(10);
    });

    /**
     * `window.__timelines` is a plain object. No MutationObserver and no event
     * can see a composition script registering into it or lengthening what it
     * already registered, so the cache compares a signature of the registry on
     * every read. Nothing else in the invalidation set could catch this.
     */
    it("re-derives when a nested composition's registered timeline grows", async () => {
      mountComposition(`<div data-composition-id="scene" data-start="0" data-duration="10"></div>`);
      window.__timelines = { ...window.__timelines, scene: createMockTimeline(10) };
      initSandboxRuntimeModular();
      expect(await runFrames(2)).toBe(10);

      window.__timelines = { ...window.__timelines, scene: createMockTimeline(40) };
      const before = derivations;
      await waitForParkedRegistryPoll();
      await runFrames(1);
      expect(derivations).toBeGreaterThan(before);
    });

    /**
     * MutationObserver records are delivered in a microtask. A caller that
     * edits a timing attribute and reads the duration back in the same
     * synchronous block — which is exactly what the Studio's live editing does
     * — would be handed the pre-edit value if the cache waited for the
     * callback. It drains the queue on read instead.
     */
    it("reflects an edit read back in the same synchronous block", async () => {
      mountComposition(`<video data-start="0" data-duration="10"></video>`);
      initSandboxRuntimeModular();
      expect(await runFrames(2)).toBe(10);

      // No await, no microtask checkpoint between the write and the read.
      document.querySelector("video")!.setAttribute("data-duration", "42");
      expect(await runFrames(1)).toBe(42);
    });
  });

  /**
   * The render path depends on the exact duration and a frame captured against
   * a wrong one cannot be recovered, so it does not read the cache at all —
   * the same silent metadata change that is deliberately served stale to the
   * editor must be seen immediately here.
   */
  it("never serves a cached duration once render capture has started", async () => {
    // Constructed the way a real render is: the producer injects this config
    // into the page before it drives a single frame, and it is what tells the
    // runtime an export is in charge of the frame loop. Without it the
    // runtime is in Studio-fallback territory (`playbackAdapter` also calls
    // renderSeek), where the loop is free to park and there is no per-frame
    // derivation to count.
    window.__HF_EXPORT_RENDER_SEEK_CONFIG = { mode: "seek" };
    mountComposition(`<video data-start="0"></video>`);
    const video = document.querySelector("video")!;
    setNativeDuration(video, 10);
    initSandboxRuntimeModular();
    expect(await runFrames(2)).toBe(10);

    window.__player!.renderSeek(0);
    setNativeDuration(video, 30);
    // No `durationchange` dispatched, and the editor would still answer 10.
    expect(await runFrames(1)).toBe(30);

    const before = derivations;
    await runFrames(3);
    expect(derivations).toBeGreaterThan(before);
  });
});
