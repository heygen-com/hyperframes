import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { mediaElementTime } from "./mediaClock";
import { HF_COLOR_GRADING_ATTR, serializeHfColorGrading } from "../colorGrading";
import {
  PLAYER_FRAME_ATTR,
  PLAYER_FRAME_NAME,
  STUDIO_PREVIEW_LAZY_ATTR,
  STUDIO_PREVIEW_CAPTURE_MODE,
  STUDIO_PREVIEW_MARK_META,
} from "../studioPreviewMark";
import { revealClip } from "./clipReveal";
import type { RuntimeTimelineLike } from "./types";

function pausedTimeline(duration: number): RuntimeTimelineLike {
  let time = 0;
  return {
    play: () => {},
    pause: () => {},
    seek: (t?: number) => (t === undefined ? time : (time = t)),
    totalTime: (t?: number) => (t === undefined ? time : (time = t)),
    time: () => time,
    duration: () => duration,
    add: () => {},
    paused: () => true,
    timeScale: () => {},
    set: () => {},
    getChildren: () => [],
  };
}

function timed<K extends keyof HTMLElementTagNameMap>(
  parent: Element,
  tag: K,
  start: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = "clip";
  el.setAttribute("data-start", start);
  el.setAttribute("data-duration", "2");
  el.setAttribute("data-track-index", "1");
  parent.appendChild(el);
  return el;
}

function mountRoot(): HTMLElement {
  const root = document.createElement("div");
  root.setAttribute("data-composition-id", "main");
  root.setAttribute("data-root", "true");
  root.setAttribute("data-start", "0");
  root.setAttribute("data-width", "1920");
  root.setAttribute("data-height", "1080");
  document.body.appendChild(root);
  window.__timelines = { main: pausedTimeline(10) };
  return root;
}

async function evaluateRuntime(): Promise<void> {
  vi.resetModules();
  await import("./entry");
}

function resetRuntimeGlobals(): void {
  vi.useRealTimers();
  window.__hfRuntimeTeardown?.();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  window.__timelines = {};
  delete window.__player;
  delete window.__playerReady;
  delete window.__renderReady;
  delete window.__hfTimelinesBuilding;
  const win = window as {
    __hyperframeRuntimeBootstrapped?: boolean;
    __hfFirstPassHidden?: boolean;
  };
  delete win.__hyperframeRuntimeBootstrapped;
  delete win.__hfFirstPassHidden;
  delete (document as { readyState?: unknown }).readyState;
  window.name = "";
}

// The first evaluation transforms the whole runtime graph. Paying it while the file loads keeps
// that one-time cost out of the first test's timeout; every test still evaluates a fresh copy.
await evaluateRuntime();
resetRuntimeGlobals();

const visibility = (...els: HTMLElement[]) => els.map((el) => getComputedStyle(el).visibility);
const imageSkipped = (...clips: HTMLElement[]) =>
  clips.map((clip) => getComputedStyle(clip.querySelector("img")!).display === "none");
const withImage = <T extends HTMLElement>(clip: T): T => {
  clip.appendChild(document.createElement("img"));
  return clip;
};
// What Studio's preview route serves at the head start; render and player documents never carry it.
const servePreview = () =>
  document.head.appendChild(
    Object.assign(document.createElement("meta"), { name: STUDIO_PREVIEW_MARK_META }),
  );
const asSafari = () =>
  vi
    .spyOn(navigator, "userAgent", "get")
    .mockReturnValue(
      "Mozilla/5.0 AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
    );
const neverDecodes = (clip: HTMLElement) => {
  withImage(clip).querySelector("img")!.decode = () => new Promise<void>(() => {});
  return clip;
};

describe("runtime entry", () => {
  afterEach(resetRuntimeGlobals);

  it("starts a held capture-motion-blur frame when capture waits on the seek, after video injection", async () => {
    const release = vi.fn();
    vi.doMock("./captureMotionBlur", async (original) => ({
      ...(await original<typeof import("./captureMotionBlur")>()),
      releaseCaptureMotionBlurFrame: release,
    }));
    try {
      mountRoot().appendChild(document.createElement("div"));
      await evaluateRuntime();
      expect(release).not.toHaveBeenCalled();
      await window.__hfWaitForSeekCompletion?.();
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("./captureMotionBlur");
    }
  });

  it("drives an async frame source without a GSAP timeline and waits before capture", async () => {
    const root = mountRoot();
    root.setAttribute("data-duration", "10");
    root.appendChild(document.createElement("div"));
    window.__timelines = {};
    Object.defineProperty(document, "readyState", { configurable: true, get: () => "loading" });
    await evaluateRuntime();
    expect(window.__hyperframes!.createFilmBridge).toEqual(expect.any(Function));
    let finish!: () => void;
    const first = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const render = vi
      .fn()
      .mockImplementationOnce(() => first)
      .mockResolvedValue(undefined);
    window.__hyperframes!.registerFrameSource({ element: root, render });
    delete (document as { readyState?: unknown }).readyState;
    document.dispatchEvent(new Event("DOMContentLoaded"));
    await vi.waitFor(() => expect(render).toHaveBeenCalled());
    window.__player!.seek(1.2);
    let captured = false;
    const capture = window.__hfWaitForSeekCompletion!().then(() => {
      captured = true;
    });
    await Promise.resolve();
    expect(captured).toBe(false);
    finish();
    await capture;
    expect(render).toHaveBeenLastCalledWith(1.2, expect.any(AbortSignal));
  });

  it("paints no timed clip, from script evaluation until the first visibility pass decides it", async () => {
    servePreview();
    const root = mountRoot();
    const current = timed(root, "div", "0");
    const later = timed(root, "div", "5");
    const poster = timed(root, "img", "0");
    // Studio serves later scenes' images lazy; laid out, they would load before the first pass.
    const plate = later.appendChild(document.createElement("img"));
    plate.setAttribute("loading", "lazy");
    // A composition script may write visibility inline before the runtime runs.
    later.style.visibility = "visible";
    // Readiness, which runs the first pass, waits while GSAP batches timelines.
    window.__hfTimelinesBuilding = true;
    Object.defineProperty(document, "readyState", { configurable: true, get: () => "loading" });

    await evaluateRuntime();
    expect(window.__player).toBeUndefined();
    expect(visibility(current, later)).toEqual(["hidden", "hidden"]);
    expect(getComputedStyle(plate).display).toBe("none");

    delete (document as { readyState?: unknown }).readyState;
    document.dispatchEvent(new Event("DOMContentLoaded"));
    expect(window.__renderReady).toBe(false);
    expect(visibility(current, later, poster)).toEqual(["hidden", "hidden", "visible"]);

    window.__hfTimelinesBuilding = false;
    window.dispatchEvent(new CustomEvent("hf-timelines-built"));
    expect(window.__renderReady).toBe(true);
    expect(visibility(current, later, poster)).toEqual(["visible", "hidden", "visible"]);
    expect(document.querySelector("style[data-hf-first-pass-hide]")).toBeNull();
  });

  it("gives a render document neither rule, no look-ahead marks and no held seeks", async () => {
    const root = mountRoot();
    const current = timed(root, "div", "0");
    const later = neverDecodes(timed(root, "div", "5"));
    const plate = later.querySelector("img")!;
    plate.setAttribute("loading", "lazy");
    window.__hfTimelinesBuilding = true;
    Object.defineProperty(document, "readyState", { configurable: true, get: () => "loading" });

    await evaluateRuntime();
    // A setup-time measure of an authored lazy image must see it laid out.
    expect(getComputedStyle(plate).display).not.toBe("none");
    delete (document as { readyState?: unknown }).readyState;
    document.dispatchEvent(new Event("DOMContentLoaded"));
    window.__hfTimelinesBuilding = false;
    window.dispatchEvent(new CustomEvent("hf-timelines-built"));
    window.__player?.seek(3.5);
    expect(imageSkipped(later)).toEqual([false]);
    expect(document.querySelector("[data-hf-upcoming]")).toBeNull();
    window.__player?.seek(5.5);
    expect(visibility(current, later)).toEqual(["hidden", "visible"]);
  });

  it("keys preview mode on the preview meta alone, not on the GSAP fallback script captures keep", async () => {
    document.head
      .appendChild(document.createElement("script"))
      .setAttribute("data-hf-gsap-fallback", "");
    const root = mountRoot();
    const current = timed(root, "div", "0");
    const later = neverDecodes(timed(root, "div", "5"));
    const plate = later.querySelector("img")!;
    plate.setAttribute("loading", "lazy");
    window.__hfTimelinesBuilding = true;
    Object.defineProperty(document, "readyState", { configurable: true, get: () => "loading" });

    await evaluateRuntime();
    expect(getComputedStyle(plate).display).not.toBe("none");
    delete (document as { readyState?: unknown }).readyState;
    document.dispatchEvent(new Event("DOMContentLoaded"));
    window.__hfTimelinesBuilding = false;
    window.dispatchEvent(new CustomEvent("hf-timelines-built"));
    expect(document.querySelector("style[data-hf-skip-hidden-images]")).toBeNull();
    window.__player?.seek(3.5);
    expect(imageSkipped(later)).toEqual([false]);
    expect(document.querySelector("[data-hf-upcoming]")).toBeNull();
    expect(window.__player?.seek(5.5)).toBeUndefined();
    expect(visibility(current, later)).toEqual(["hidden", "visible"]);
  });

  it("skips the images of each hidden clip not due within the look-ahead, until something shows it", async () => {
    servePreview();
    const root = mountRoot();
    const current = withImage(timed(root, "div", "0"));
    const soon = withImage(timed(root, "div", "1.5"));
    const later = withImage(timed(root, "div", "5"));
    // Shorter than the look-ahead: due within it, though already over at its far end.
    const brief = withImage(timed(root, "div", "5"));
    brief.setAttribute("data-duration", "0.5");

    await evaluateRuntime();
    expect(imageSkipped(current, soon, later, brief)).toEqual([false, false, true, true]);
    window.__player?.seek(3.6);
    expect(imageSkipped(later, brief)).toEqual([false, false]);
    window.__player?.seek(0);
    // How Studio's layer reveal shows a hidden clip.
    revealClip(later);
    expect(imageSkipped(later)).toEqual([false]);
  });

  it("loads the next scene's images within the look-ahead while its clip is still hidden", async () => {
    servePreview();
    const root = mountRoot();
    timed(root, "div", "0");
    const soon = timed(root, "div", "1.5");
    const later = timed(root, "div", "5");
    const lazyPlate = (clip: HTMLElement) => {
      const img = clip.appendChild(document.createElement("img"));
      img.setAttribute("loading", "lazy");
      img.setAttribute(STUDIO_PREVIEW_LAZY_ATTR, "");
      return img;
    };
    const plate = lazyPlate(soon);
    const farPlate = lazyPlate(later);
    // A clip nested in the coming one waits for its own look-ahead.
    const nestedPlate = lazyPlate(timed(soon, "div", "8"));
    const authored = soon.appendChild(document.createElement("img"));
    authored.setAttribute("loading", "lazy");

    await evaluateRuntime();
    expect(visibility(soon)).toEqual(["hidden"]);
    expect(
      [plate, farPlate, nestedPlate, authored].map((img) => img.getAttribute("loading")),
    ).toEqual(["eager", "lazy", "lazy", "lazy"]);
    window.__player?.seek(3.5);
    expect(farPlate.getAttribute("loading")).toBe("eager");
  });

  it("holds a paused jump on the previous picture until the next scene's image decodes", async () => {
    servePreview();
    const root = mountRoot();
    const current = timed(root, "div", "0");
    const later = timed(root, "div", "5");
    const plate = later.appendChild(document.createElement("img"));
    plate.setAttribute("loading", "lazy");
    plate.setAttribute(STUDIO_PREVIEW_LAZY_ATTR, "");
    let decoded = () => {};
    plate.decode = () => new Promise<void>((resolve) => (decoded = resolve));
    const authored = later.appendChild(document.createElement("img"));
    authored.setAttribute("loading", "lazy");
    authored.decode = () => Promise.resolve();

    await evaluateRuntime();
    expect(window.__player?.seek(0.5)).toBeUndefined();
    const landed = window.__player?.seek(5.5);
    expect(landed).toBeInstanceOf(Promise);
    // Any frame painted now shows the previous scene, while the next one is unskipped so its image loads.
    expect(visibility(current, later)).toEqual(["visible", "hidden"]);
    expect(imageSkipped(later)).toEqual([false]);
    expect(window.__player?.getTime()).toBe(5.5);
    expect([plate, authored].map((img) => img.getAttribute("loading"))).toEqual(["eager", "lazy"]);
    decoded();
    await landed;
    expect(visibility(current, later)).toEqual(["hidden", "visible"]);
    await window.__hfWaitForSeekCompletion?.();
  });

  it("resolves a mixed image/video seek only after both have decoded", async () => {
    servePreview();
    const root = mountRoot();
    const current = timed(root, "div", "0");
    const later = timed(root, "div", "5");
    const image = later.appendChild(document.createElement("img"));
    let decodeImage = () => {};
    image.decode = () => new Promise<void>((resolve) => (decodeImage = resolve));
    const video = timed(later, "video", "5");
    video.src = "/movie.mp4";
    let ready = 1;
    Object.defineProperty(video, "readyState", { configurable: true, get: () => ready });
    Object.defineProperty(video, "networkState", { configurable: true, value: 2 });
    Object.defineProperty(video, "videoWidth", { configurable: true, value: 64 });
    Object.defineProperty(video, "videoHeight", { configurable: true, value: 36 });
    await evaluateRuntime();
    let settled = false;
    const landed = Promise.resolve(window.__player!.seek(5.5)).then(() => {
      settled = true;
    });
    decodeImage();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(visibility(current, later)).toEqual(["visible", "hidden"]);
    ready = 4;
    video.dispatchEvent(new Event("seeked"));
    await landed;
    expect(visibility(current, later)).toEqual(["hidden", "visible"]);
  });

  it("applies a held jump after the cap when an image never decodes", async () => {
    servePreview();
    const root = mountRoot();
    const current = timed(root, "div", "0");
    const later = timed(root, "div", "5");
    later.appendChild(document.createElement("img")).decode = () => new Promise<void>(() => {});

    await evaluateRuntime();
    const swallowed: string[] = [];
    window.__hf = {
      ...window.__hf,
      onSwallowed: ({ label }: { label: string }) => swallowed.push(label),
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    window.__player?.seek(5.5);
    await vi.advanceTimersByTimeAsync(999);
    expect(visibility(current, later)).toEqual(["visible", "hidden"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(visibility(current, later)).toEqual(["hidden", "visible"]);
    expect(swallowed).toEqual(["runtime.init.seekHoldCap"]);
  });

  it("drops a held jump when a newer seek or a render seek lands first", async () => {
    servePreview();
    const root = mountRoot();
    const current = timed(root, "div", "0");
    const mid = timed(root, "div", "1");
    const later = timed(root, "div", "5");
    const plate = later.appendChild(document.createElement("img"));
    let decoded = () => {};
    plate.decode = () => new Promise<void>((resolve) => (decoded = resolve));

    await evaluateRuntime();
    window.__player?.seek(5.5);
    window.__player?.seek(1);
    expect(visibility(current, mid, later)).toEqual(["visible", "visible", "hidden"]);
    decoded();
    await window.__hfWaitForSeekCompletion?.();
    expect(visibility(current, mid, later)).toEqual(["visible", "visible", "hidden"]);
    expect(window.__player?.getTime()).toBe(1);

    window.__player?.seek(0);
    window.__player?.seek(5.5);
    window.__player?.renderSeek(1);
    decoded();
    await window.__hfWaitForSeekCompletion?.();
    expect(visibility(current, mid, later)).toEqual(["visible", "visible", "hidden"]);
  });

  it("never holds a render seek", async () => {
    servePreview();
    const root = mountRoot();
    const current = timed(root, "div", "0");
    const later = neverDecodes(timed(root, "div", "5"));

    await evaluateRuntime();
    window.__player?.renderSeek(5.5);
    expect(visibility(current, later)).toEqual(["hidden", "visible"]);
  });

  it("shows the jump target at once when play is pressed during the hold", async () => {
    servePreview();
    const root = mountRoot();
    const current = timed(root, "div", "0");
    const later = timed(root, "div", "5");
    later.appendChild(document.createElement("img")).decode = () => new Promise<void>(() => {});

    await evaluateRuntime();
    window.__player?.seek(5.5);
    window.__player?.play();
    expect(visibility(current, later)).toEqual(["hidden", "visible"]);
  });

  it("redraws a paused scene by stepping its timeline off the current time and back after a WebGL restore", async () => {
    const root = mountRoot();
    timed(root, "div", "0");
    const timeline = window.__timelines.main!;
    await evaluateRuntime();
    window.__player!.seek(2);
    const seen: number[] = [];
    const totalTime = timeline.totalTime!;
    timeline.totalTime = (t?: number) => {
      if (t !== undefined) seen.push(t);
      return totalTime(t as number);
    };
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));

    const scene = root.appendChild(document.createElement("canvas"));
    scene.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    scene.dispatchEvent(new Event("webglcontextrestored"));
    seen.length = 0;
    frames.splice(0).forEach((cb) => cb(0));

    expect(seen[0]).toBeCloseTo(2 - 1e-4, 6);
    expect(seen.at(-1)).toBeCloseTo(2, 3);
    vi.restoreAllMocks();
  });

  it("leaves nothing hidden when the runtime is evaluated a second time", async () => {
    const root = mountRoot();
    const current = timed(root, "div", "0");

    await evaluateRuntime();
    await evaluateRuntime();
    // Paused and never sought: no later pass would lift a rule the second copy added.
    expect(visibility(root, current)).toEqual(["visible", "visible"]);
    expect(document.querySelectorAll("style[data-hf-first-pass-hide]")).toHaveLength(0);
  });

  it("never inserts the temporary first-pass hide sheet on an already-parsed page that boots synchronously", async () => {
    const root = mountRoot();
    const current = timed(root, "div", "0");
    const later = timed(root, "div", "5");
    const inserted: Element[] = [];
    const origAppend = Node.prototype.appendChild;
    const spy = vi.spyOn(Node.prototype, "appendChild").mockImplementation(function <
      T extends Node,
    >(this: Node, child: T): T {
      if (child instanceof Element && child.hasAttribute("data-hf-first-pass-hide")) {
        inserted.push(child);
      }
      return origAppend.call(this, child) as T;
    });
    try {
      await evaluateRuntime();
    } finally {
      spy.mockRestore();
    }
    expect(inserted).toHaveLength(0);
    expect(visibility(root, current, later)).toEqual(["visible", "visible", "hidden"]);
  });

  it("still inserts the temporary first-pass hide sheet when timelines are building asynchronously", async () => {
    const root = mountRoot();
    const current = timed(root, "div", "0");
    window.__hfTimelinesBuilding = true;
    await evaluateRuntime();
    expect(document.querySelector("style[data-hf-first-pass-hide]")).not.toBeNull();
    expect(visibility(current)).toEqual(["hidden"]);
    window.__hfTimelinesBuilding = false;
    window.dispatchEvent(new CustomEvent("hf-timelines-built"));
    expect(document.querySelector("style[data-hf-first-pass-hide]")).toBeNull();
    expect(visibility(current)).toEqual(["visible"]);
  });

  describe("media preload window", () => {
    const loads: HTMLMediaElement[] = [];
    const spyLoad = () => {
      loads.length = 0;
      vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(
        function (this: HTMLMediaElement) {
          loads.push(this);
        },
      );
    };
    const loadsOf = (...els: HTMLMediaElement[]) =>
      els.map((el) => loads.filter((loaded) => loaded === el).length);
    const videos = (root: HTMLElement, ...starts: string[]) =>
      starts.map((start) => timed(root, "video", start));
    const armed = (...els: HTMLMediaElement[]) => els.map((el) => el.preload !== "none");
    afterEach(() => vi.restoreAllMocks());

    it("loads a preview's media only on screen or due within the look-ahead, and frees what the playhead left", async () => {
      spyLoad();
      servePreview();
      const [now, soon, later] = videos(mountRoot(), "0", "1.5", "9");

      await evaluateRuntime();
      expect(armed(now, soon, later)).toEqual([true, true, false]);
      expect(later.preload).toBe("none");
      expect(loadsOf(now, soon, later)).toEqual([1, 1, 0]);

      now.setAttribute("src", "now.mp4");
      const srcWrites = new MutationObserver(() => {});
      srcWrites.observe(now, { attributeFilter: ["src"] });
      window.__player?.seek(7.6);
      expect(armed(now, soon, later)).toEqual([false, false, true]);
      // The two that left are reloaded empty with src dropped for the reload, ending any fetch in flight.
      expect([now.preload, soon.preload]).toEqual(["none", "none"]);
      expect(loadsOf(now, soon, later)).toEqual([2, 2, 1]);
      expect(srcWrites.takeRecords()).toHaveLength(2);
      expect(now.getAttribute("src")).toBe("now.mp4");
    });

    it("in a hidden capture page only the clip on screen loads, and the one a seek left is freed", async () => {
      spyLoad();
      servePreview().setAttribute("content", STUDIO_PREVIEW_CAPTURE_MODE);
      const [now, soon, later] = videos(mountRoot(), "0", "1.5", "9");

      await evaluateRuntime();
      expect(armed(now, soon, later)).toEqual([true, false, false]);
      expect(loadsOf(now, soon, later)).toEqual([1, 0, 0]);

      window.__player?.seek(9.4);
      expect(armed(now, soon, later)).toEqual([false, false, true]);
      expect(now.preload).toBe("none");
      // The clip left is reloaded empty; the one landed on is armed by the seek, not reloaded under it.
      expect(loadsOf(now, soon, later)).toEqual([2, 0, 0]);
    });

    // fails without the fix: hidden capture pages excluded themselves from learnsLength and kept a 4 s moveMediaWindow
    // cushion, so unauthored-duration videos stayed armed after seeking past them or after late loadedmetadata landed.
    it("in a hidden capture page clips with no authored length release on short seeks and after late loadedmetadata", async () => {
      spyLoad();
      servePreview().setAttribute("content", STUDIO_PREVIEW_CAPTURE_MODE);
      const clips = videos(mountRoot(), "0", "1.5", "3.2");
      for (const [i, clip] of clips.entries()) {
        clip.removeAttribute("data-duration");
        clip.setAttribute("src", `clip-${i}.mp4`);
      }
      const [now, soon, next] = clips as [HTMLVideoElement, HTMLVideoElement, HTMLVideoElement];

      await evaluateRuntime();
      expect(armed(now, soon, next)).toEqual([true, false, false]);
      expect(loadsOf(now, soon, next)).toEqual([1, 0, 0]);

      Object.defineProperty(now, "readyState", { value: 4, configurable: true });
      Object.defineProperty(now, "videoWidth", { value: 1920, configurable: true });
      Object.defineProperty(now, "duration", { value: 1.5, configurable: true });
      now.dispatchEvent(new Event("loadedmetadata"));

      // Short seek (1.8 s after `now` ended — within the 4 s preview cushion) frees `now` on a capture page.
      Object.defineProperty(next, "readyState", { value: 4, configurable: true });
      Object.defineProperty(next, "videoWidth", { value: 1920, configurable: true });
      Object.defineProperty(next, "duration", { value: 2, configurable: true });
      const seek = window.__player?.seek(3.3);
      // Commit the seek once `soon` is not ready yet by making `soon` load late after the seek commits.
      Object.defineProperty(soon, "readyState", { value: 4, configurable: true });
      Object.defineProperty(soon, "videoWidth", { value: 1920, configurable: true });
      soon.dispatchEvent(new Event("canplay"));
      await seek;
      expect(armed(now, soon, next)).toEqual([false, true, true]);
      expect(now.preload).toBe("none");

      // Late loadedmetadata arriving AFTER the seek committed proves `soon` (1.5..3.0 s) already ended at 3.3 s,
      // so `onMediaLoadedWhileFar` releases `soon`'s decoder immediately while keeping its measured length.
      Object.defineProperty(soon, "duration", { value: 1.5, configurable: true });
      soon.dispatchEvent(new Event("loadedmetadata"));
      expect(armed(now, soon, next)).toEqual([false, false, true]);
      expect(soon.preload).toBe("none");

      const { resolveMediaElementDurationSeconds } = await import("./playbackRate");
      Object.defineProperty(now, "duration", { value: Number.NaN, configurable: true });
      Object.defineProperty(soon, "duration", { value: Number.NaN, configurable: true });
      expect(resolveMediaElementDurationSeconds(now)).toBe(1.5);
      expect(resolveMediaElementDurationSeconds(soon)).toBe(1.5);
    });

    // fails without the fix: a capture-page clip whose metadata loaded before bind never learned its length and stayed
    // armed forever after seeking away.
    it("in a hidden capture page a pre-parsed clip with no authored length is still freed after seeking away", async () => {
      spyLoad();
      servePreview().setAttribute("content", STUDIO_PREVIEW_CAPTURE_MODE);
      const clips = videos(mountRoot(), "0", "9");
      for (const [i, clip] of clips.entries()) {
        clip.removeAttribute("data-duration");
        clip.setAttribute("src", `cached-${i}.mp4`);
      }
      const [now, later] = clips as [HTMLVideoElement, HTMLVideoElement];
      Object.defineProperty(now, "readyState", { value: 1, configurable: true });
      Object.defineProperty(now, "duration", { value: 2, configurable: true });

      await evaluateRuntime();
      expect(armed(now, later)).toEqual([true, false]);

      window.__player?.seek(9.4);
      expect(armed(now, later)).toEqual([false, true]);
      expect(now.preload).toBe("none");
      const { resolveMediaElementDurationSeconds } = await import("./playbackRate");
      Object.defineProperty(now, "duration", { value: Number.NaN, configurable: true });
      expect(resolveMediaElementDurationSeconds(now)).toBe(2);
    });

    it("in a hidden capture page a freed clip whose src is swapped waits until due, then learns and frees the new src", async () => {
      spyLoad();
      servePreview().setAttribute("content", STUDIO_PREVIEW_CAPTURE_MODE);
      const clips = videos(mountRoot(), "0", "9");
      for (const [i, clip] of clips.entries()) {
        clip.removeAttribute("data-duration");
        clip.setAttribute("src", `orig-${i}.mp4`);
      }
      const [now, later] = clips as [HTMLVideoElement, HTMLVideoElement];

      await evaluateRuntime();
      Object.defineProperty(now, "readyState", { value: 4, configurable: true });
      Object.defineProperty(now, "videoWidth", { value: 1920, configurable: true });
      Object.defineProperty(now, "duration", { value: 2, configurable: true });
      now.dispatchEvent(new Event("loadedmetadata"));

      window.__player?.seek(9.4);
      Object.defineProperty(later, "readyState", { value: 4, configurable: true });
      Object.defineProperty(later, "videoWidth", { value: 1920, configurable: true });
      Object.defineProperty(later, "duration", { value: 2, configurable: true });
      later.dispatchEvent(new Event("loadedmetadata"));
      later.dispatchEvent(new Event("canplay"));

      // Seek back to 0.5 s: `later` (start 9 s) is freed, then its src is swapped while far.
      window.__player?.seek(0.5);
      expect(armed(now, later)).toEqual([true, false]);

      Object.defineProperty(later, "readyState", { value: 0, configurable: true });
      Object.defineProperty(later, "duration", { value: Number.NaN, configurable: true });
      later.setAttribute("src", "swapped-later.mp4");
      window.__player?.seek(0.6);
      // Far swapped clip stays unloaded on a capture page rather than eagerly probing.
      expect(armed(now, later)).toEqual([true, false]);

      window.__player?.seek(9.4);
      expect(armed(now, later)).toEqual([false, true]);
      Object.defineProperty(later, "readyState", { value: 4, configurable: true });
      Object.defineProperty(later, "videoWidth", { value: 1920, configurable: true });
      Object.defineProperty(later, "duration", { value: 3, configurable: true });
      later.dispatchEvent(new Event("loadedmetadata"));
      later.dispatchEvent(new Event("canplay"));

      window.__player?.seek(0.5);
      expect(armed(now, later)).toEqual([true, false]);
      const { resolveMediaElementDurationSeconds } = await import("./playbackRate");
      Object.defineProperty(later, "duration", { value: Number.NaN, configurable: true });
      expect(resolveMediaElementDurationSeconds(later)).toBe(3);
    });

    // fails without the fix: an already off-screen capture clip receiving loadedmetadata skipped release at
    // decided === near in preloadNearPlayhead.
    it("in a hidden capture page a far untrimmed clip that fires loadedmetadata after bind is released and keeps its length", async () => {
      spyLoad();
      servePreview().setAttribute("content", STUDIO_PREVIEW_CAPTURE_MODE);
      const clips = videos(mountRoot(), "0", "9");
      for (const [i, clip] of clips.entries()) {
        clip.removeAttribute("data-duration");
        clip.setAttribute("src", `far-${i}.mp4`);
      }
      const [, later] = clips as [HTMLVideoElement, HTMLVideoElement];

      await evaluateRuntime();
      expect(armed(later)).toEqual([false]);
      expect(loadsOf(later)).toEqual([0]);

      const srcWrites = new MutationObserver(() => {});
      srcWrites.observe(later, { attributeFilter: ["src"] });
      Object.defineProperty(later, "readyState", { value: 1, configurable: true });
      Object.defineProperty(later, "duration", { value: 2, configurable: true });
      later.dispatchEvent(new Event("loadedmetadata"));

      expect(later.preload).toBe("none");
      expect(loadsOf(later)).toEqual([1]);
      expect(srcWrites.takeRecords()).toHaveLength(2);
      expect(later.getAttribute("src")).toBe("far-1.mp4");
      const { resolveMediaElementDurationSeconds } = await import("./playbackRate");
      Object.defineProperty(later, "duration", { value: Number.NaN, configurable: true });
      expect(resolveMediaElementDurationSeconds(later)).toBe(2);
    });

    // fails without the fix: non-positive or non-finite metadata on a far capture clip entered the learned branch,
    // clearing mediaNearPlayhead while storing nothing in sourceLength.ts, stranding Infinity/NaN clips or poisoning
    // learned state for zero-duration clips.
    it.each([
      ["infinite", Number.POSITIVE_INFINITY],
      ["invalid NaN", Number.NaN],
      ["zero", 0],
    ])(
      "in a hidden capture page a far untrimmed clip reporting %s duration is released without poisoning learned state",
      async (_label, badDuration) => {
        spyLoad();
        servePreview().setAttribute("content", STUDIO_PREVIEW_CAPTURE_MODE);
        const clips = videos(mountRoot(), "0", "9");
        for (const [i, clip] of clips.entries()) {
          clip.removeAttribute("data-duration");
          clip.setAttribute("src", `bad-${i}.mp4`);
        }
        const [, later] = clips as [HTMLVideoElement, HTMLVideoElement];

        await evaluateRuntime();
        expect(armed(later)).toEqual([false]);
        expect(loadsOf(later)).toEqual([0]);

        const srcWrites = new MutationObserver(() => {});
        srcWrites.observe(later, { attributeFilter: ["src"] });
        Object.defineProperty(later, "readyState", { value: 1, configurable: true });
        Object.defineProperty(later, "duration", { value: badDuration, configurable: true });
        later.dispatchEvent(new Event("loadedmetadata"));

        expect(later.preload).toBe("none");
        expect(loadsOf(later)).toEqual([1]);
        expect(srcWrites.takeRecords()).toHaveLength(2);
        expect(later.getAttribute("src")).toBe("bad-1.mp4");

        // Subsequent valid metadata on the same clip must still be learned and released.
        Object.defineProperty(later, "readyState", { value: 1, configurable: true });
        Object.defineProperty(later, "duration", { value: 2, configurable: true });
        later.dispatchEvent(new Event("loadedmetadata"));
        expect(loadsOf(later)).toEqual([2]);
        const { resolveMediaElementDurationSeconds } = await import("./playbackRate");
        Object.defineProperty(later, "duration", { value: Number.NaN, configurable: true });
        expect(resolveMediaElementDurationSeconds(later)).toBe(2);
      },
    );

    // fails without the fix: the far clip's length probe set preload without recording it, so a grade undo on that
    // clip read preload as an attribute it would drop and was refused while the length loaded.
    it("a grade undo on a far clip whose length is still loading applies in place", async () => {
      spyLoad();
      servePreview();
      const clips = videos(mountRoot(), "0", "1.5", "6");
      for (const clip of clips) clip.removeAttribute("data-duration");
      const later = clips[2] as HTMLVideoElement;
      later.setAttribute("data-hf-id", "later");
      const authored = later
        .getAttributeNames()
        .map((name): [string, string] => [name, later.getAttribute(name)!]);

      await evaluateRuntime();
      expect(later.preload).toBe("metadata");
      const { isRuntimeAttribute } = await import("./runtimeAttributes");
      const { restoreInPlace } = await import("./editing/restoreAttributes");
      expect(isRuntimeAttribute(later, "preload")).toBe(true);
      const grade: [string, string] = [
        HF_COLOR_GRADING_ATTR,
        serializeHfColorGrading({ adjust: { exposure: 0.5 } }),
      ];
      const undo = {
        scopes: [{ file: null, elements: [{ key: "hf:later", attributes: [...authored, grade] }] }],
        scripted: false,
        time: 0,
      };
      expect(restoreInPlace(undo)).toBe("applied");
    });

    // fails without the fix: a preview loaded every clip with no authored length in full, so a film of hundreds ran
    // the page out of memory.
    it("in a preview a far clip with no authored length loads only its length, then gives its decoder back and keeps the length", async () => {
      spyLoad();
      servePreview();
      const clips = videos(mountRoot(), "0", "1.5", "6");
      for (const clip of clips) clip.removeAttribute("data-duration");
      const [now, soon, later] = clips as [HTMLVideoElement, HTMLVideoElement, HTMLVideoElement];
      later.setAttribute("src", "later.mp4");

      await evaluateRuntime();
      expect(armed(now, soon)).toEqual([true, true]);
      // A clip the window arms loads whole ("auto"); this one only its length.
      expect(later.preload).toBe("metadata");
      expect(loadsOf(later)).toEqual([1]);

      Object.defineProperty(later, "readyState", { value: 1, configurable: true });
      Object.defineProperty(later, "duration", { value: 2, configurable: true });
      later.dispatchEvent(new Event("loadedmetadata"));
      // Freed by a reload with its src dropped and put back, as a clip the playhead left is.
      expect(later.preload).toBe("none");
      expect(loadsOf(later)).toEqual([2]);
      expect(later.getAttribute("src")).toBe("later.mp4");

      // The released clip reports no length again; the timeline keeps the one it reported, for that src only.
      Object.defineProperty(later, "readyState", { value: 0, configurable: true });
      Object.defineProperty(later, "duration", { value: Number.NaN, configurable: true });
      const { resolveMediaElementDurationSeconds } = await import("./playbackRate");
      expect(resolveMediaElementDurationSeconds(later)).toBe(2);
      later.setAttribute("src", "other.mp4");
      expect(resolveMediaElementDurationSeconds(later)).toBeNull();
    });

    // Three takes of one file, each a picture and a sound, as an edit cut from a single source is.
    const takesOfOneFile = () => {
      const root = mountRoot();
      const take = (start: string) => {
        const pair = [timed(root, "video", start), timed(root, "audio", start)];
        for (const el of pair) el.setAttribute("src", "/source.mp4");
        return pair;
      };
      return [take("0"), take("3"), take("9")];
    };
    const inPlayerFrame = (userAgent: "safari" | "chrome") => {
      const frame = document.createElement("iframe");
      frame.setAttribute(PLAYER_FRAME_ATTR, "");
      vi.spyOn(window, "frameElement", "get").mockReturnValue(frame);
      if (userAgent === "safari") asSafari();
    };

    // Chromium and Firefox keep a paused clip's request open with its unread bytes, and every
    // request to one host shares one HTTP/2 or HTTP/3 window: with each take loaded, the window
    // fills and the next take's request is never answered.
    it.each(["safari", "chrome"] as const)(
      "in the player on %s a file keeps the take on screen and the next one loading, and frees the rest",
      async (userAgent) => {
        spyLoad();
        inPlayerFrame(userAgent);
        const [first, second, third] = takesOfOneFile();

        await evaluateRuntime();
        expect([first, second, third].map((take) => armed(...take))).toEqual([
          [true, true],
          [true, true],
          [false, false],
        ]);

        window.__player?.seek(3.5);
        const video = second![0]!;
        Object.defineProperty(video, "readyState", { value: 4, configurable: true });
        video.dispatchEvent(new Event("seeked"));
        expect([first, second, third].map((take) => armed(...take))).toEqual([
          [false, false],
          [true, true],
          [true, true],
        ]);
      },
    );

    // Four cuts of one file, one after the other on one track, the playhead in the long third.
    const cutsOfOneFile = async (
      at: number,
      userAgent: "safari" | "chrome" = "safari",
      starts = ["0", "3", "6", "12"],
      end = 15,
    ) => {
      spyLoad();
      inPlayerFrame(userAgent);
      const cuts = videos(mountRoot(), ...starts);
      for (const [i, cut] of cuts.entries()) {
        cut.setAttribute("src", "/source.mp4");
        cut.dataset.trackIndex = "0";
        cut.dataset.duration = String(Number(starts[i + 1] ?? end) - Number(starts[i]));
      }
      window.__timelines = { main: pausedTimeline(end) };
      await evaluateRuntime();
      for (const cut of cuts) if (armed(cut)[0]) setLoading(cut, 4, 1);
      window.__player?.seek(at);
      shows((cuts[2] ?? cuts[0])!);
      for (const cut of cuts) if (armed(cut)[0]) setLoading(cut, 4, 1);
      return cuts;
    };
    const setLoading = (cut: HTMLMediaElement, readyState: number, networkState: number) => {
      Object.defineProperty(cut, "readyState", { value: readyState, configurable: true });
      Object.defineProperty(cut, "networkState", { value: networkState, configurable: true });
    };
    // The next cut waits until the one on screen has its picture.
    const shows = (cut: HTMLMediaElement) => {
      Object.defineProperty(cut, "readyState", { value: 4, configurable: true });
      cut.dispatchEvent(new Event("seeked"));
    };

    // fails without the fix: it was freed the moment it left the screen, so deleting the clip after it showed black.
    it("keeps the clip before the one a paused player shows loaded, and only that one behind it", async () => {
      const cuts = await cutsOfOneFile(11.5);
      expect(armed(...cuts)).toEqual([false, true, true, true]);
      window.__player?.seek(13);
      shows(cuts[3]!);
      expect(armed(...cuts)).toEqual([false, false, true, true]);
    });

    const downloading = (el: HTMLMediaElement) => {
      setLoading(el, 1, HTMLMediaElement.NETWORK_LOADING);
      let loadedSeconds = 0;
      Object.defineProperty(el, "buffered", {
        get: () => ({ length: 1, start: () => 0, end: () => loadedSeconds }),
      });
      return (seconds: number) => {
        loadedSeconds = seconds;
        el.dispatchEvent(new Event("progress"));
      };
    };
    const clipOnScreenAndLaterOnes = async (
      userAgent: "safari" | "chrome" = "chrome",
      laterAt = "20",
    ) => {
      spyLoad();
      inPlayerFrame(userAgent);
      const root = mountRoot();
      // A sound, so that `later` is the next video.
      const clips = [
        timed(root, "video", "0"),
        timed(root, "audio", "1.5"),
        timed(root, "video", laterAt),
      ] as const;
      for (const [i, clip] of clips.entries()) clip.setAttribute("src", `/clip-${i}.mp4`);
      const [now, soon, later] = clips;
      now.setAttribute("data-duration", "20");
      const arrives = downloading(now);
      await evaluateRuntime();
      return { now, soon, later, arrives };
    };

    it("the clip on screen has the line until enough of it is there; one due within two seconds never waits", async () => {
      const { now, soon, later, arrives } = await clipOnScreenAndLaterOnes();
      expect(armed(now, soon, later)).toEqual([true, true, false]);
      arrives(0.5);
      expect(armed(later)).toEqual([false]);
      arrives(1);
      expect(armed(later)).toEqual([true]);
    });

    const playingWithALaterCut = async () => {
      vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      window.__timelines = { main: pausedTimeline(30) };
      const film = await clipOnScreenAndLaterOnes();
      setLoading(film.now, 4, HTMLMediaElement.NETWORK_LOADING);
      window.__player?.play();
      return film;
    };

    // fails without the fix: ten seconds ahead was enough, so both shared a line slower than the film.
    it("while it plays, a later cut waits until the clip on screen has its data up to its own cut", async () => {
      const { later, arrives } = await playingWithALaterCut();
      arrives(10);
      expect(armed(later)).toEqual([false]);
      arrives(20);
      expect(armed(later)).toEqual([true]);
    });

    // fails without the fix: the next clip on the track was let in when the one on screen started.
    it("a pause in the download does not let the later cut in", async () => {
      const { now, later, arrives } = await playingWithALaterCut();
      setLoading(now, 4, HTMLMediaElement.NETWORK_IDLE);
      arrives(7);
      expect(armed(later)).toEqual([false]);
    });

    it("a clip on screen that the browser stops fetching ten seconds ahead lets the later cut in", async () => {
      const { now, later, arrives } = await playingWithALaterCut();
      arrives(10);
      expect(armed(later)).toEqual([false]);
      setLoading(now, 4, HTMLMediaElement.NETWORK_IDLE);
      arrives(10);
      expect(armed(later)).toEqual([false]);
      now.dispatchEvent(new Event("suspend"));
      expect(armed(later)).toEqual([true]);
    });

    it("a clip that came to rest before its cut still holds the later cut back", async () => {
      spyLoad();
      inPlayerFrame("chrome");
      vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      const root = mountRoot();
      window.__timelines = { main: pausedTimeline(60) };
      const [first, long, later] = ["0", "10", "40"].map((start, i) => {
        const clip = timed(root, "video", start);
        clip.setAttribute("src", `/clip-${i}.mp4`);
        clip.setAttribute("data-duration", ["10", "30", "2"][i]!);
        return clip;
      }) as [HTMLVideoElement, HTMLVideoElement, HTMLVideoElement];
      const [firstArrives, longArrives] = [downloading(first), downloading(long)];
      await evaluateRuntime();
      setLoading(first, 4, HTMLMediaElement.NETWORK_LOADING);
      window.__player?.play();
      firstArrives(5);
      setLoading(long, 4, HTMLMediaElement.NETWORK_IDLE);
      longArrives(10);
      long.dispatchEvent(new Event("suspend"));
      expect(armed(later)).toEqual([false]);
      window.__player?.seek(10.1, { keepPlaying: true });
      longArrives(10);
      expect(armed(later)).toEqual([false]);
      longArrives(30);
      expect(armed(later)).toEqual([true]);
    });

    it("a music bed that came to rest far ahead before Play holds no later cut back", async () => {
      spyLoad();
      inPlayerFrame("chrome");
      vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      const root = mountRoot();
      window.__timelines = { main: pausedTimeline(300) };
      const music = timed(root, "audio", "0");
      music.setAttribute("src", "/music.mp3");
      music.setAttribute("data-duration", "300");
      const later = ["40", "80"].map((start) => {
        const clip = timed(root, "video", start);
        clip.setAttribute("src", `/clip-${start}.mp4`);
        return clip;
      })[1]!;
      const arrives = downloading(music);
      await evaluateRuntime();
      setLoading(music, 4, HTMLMediaElement.NETWORK_IDLE);
      arrives(125);
      music.dispatchEvent(new Event("suspend"));
      window.__player?.play();
      window.__player?.seek(43, { keepPlaying: true });
      music.dispatchEvent(new Event("progress"));
      expect(armed(later)).toEqual([true]);
    });

    it("four seconds before its cut a later clip loads, whatever the one on screen still lacks", async () => {
      const { later, arrives } = await playingWithALaterCut();
      arrives(17);
      expect(armed(later)).toEqual([false]);
      window.__player?.seek(16.5, { keepPlaying: true });
      expect(armed(later)).toEqual([true]);
    });

    it("a clip on screen that fails holds no later cut back", async () => {
      const { now, later, arrives } = await playingWithALaterCut();
      arrives(10);
      expect(armed(later)).toEqual([false]);
      Object.defineProperty(now, "error", { value: { code: 2 } });
      now.dispatchEvent(new Event("error"));
      expect(armed(later)).toEqual([true]);
    });

    it.each([
      ["hidden", (now: HTMLMediaElement) => now.setAttribute("data-hidden", "")],
      ["taken out of the film", (now: HTMLMediaElement) => now.remove()],
    ])("a clip that is %s while it plays holds no later cut back", async (_what, leave) => {
      const { now, later, arrives } = await playingWithALaterCut();
      arrives(10);
      expect(armed(later)).toEqual([false]);
      leave(now);
      window.__player?.seek(1, { keepPlaying: true });
      expect(armed(later)).toEqual([true]);
    });

    it.each([
      ["no file", HTMLMediaElement.NETWORK_EMPTY],
      ["only a file that failed before", HTMLMediaElement.NETWORK_NO_SOURCE],
      ["a download that rests with nothing loaded", HTMLMediaElement.NETWORK_IDLE],
    ])(
      "a clip on screen with %s holds a later cut back for four seconds only",
      async (_w, state) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const { now, later } = await playingWithALaterCut();
          if (state !== HTMLMediaElement.NETWORK_IDLE) now.removeAttribute("src");
          setLoading(now, 0, state);
          window.__player?.seek(0.5, { keepPlaying: true });
          expect(armed(later)).toEqual([false]);
          vi.advanceTimersByTime(4001);
          window.__player?.seek(1, { keepPlaying: true });
          expect(armed(later)).toEqual([true]);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("a clip at double speed needs twice its length before the later cut loads", async () => {
      const { now, later, arrives } = await playingWithALaterCut();
      now.setAttribute("data-playback-rate", "2");
      arrives(21);
      expect(armed(later)).toEqual([false]);
      arrives(40);
      expect(armed(later)).toEqual([true]);
    });

    // fails without the fix: the next clip stands before the new one in the page and was decided first.
    it("the next clip on a track waits for a clip that comes on screen in the same step", async () => {
      spyLoad();
      stubPlayback();
      inPlayerFrame("chrome");
      const clips = videos(mountRoot(), "0", "0", "60", "10", "35");
      const [now, first, next, second] = clips;
      for (const [i, clip] of clips.entries()) {
        clip.setAttribute("src", `/clip-${i}.mp4`);
        clip.dataset.duration = ["60", "10", "10", "20", "5"][i];
        clip.dataset.trackIndex = clip === now || clip === next ? "0" : "1";
      }
      window.__timelines = { main: pausedTimeline(80) };
      const nowArrives = downloading(now);
      const firstArrives = downloading(first);
      const secondArrives = downloading(second);
      await evaluateRuntime();
      window.__player?.play();
      window.__player?.seek(0.1, { keepPlaying: true });
      expect(armed(next)).toEqual([false]);
      window.__player?.seek(9.9, { keepPlaying: true });
      nowArrives(60);
      firstArrives(10);
      secondArrives(2);
      window.__player?.seek(10.05, { keepPlaying: true });
      window.__player?.seek(10.1, { keepPlaying: true });
      expect(armed(next)).toEqual([false]);
      secondArrives(20);
      window.__player?.seek(10.2, { keepPlaying: true });
      expect(armed(next)).toEqual([true]);
    });

    // fails without the fix: it was let in before the second clip on screen had been looked at.
    it("two clips that come on screen together both count before the next one loads", async () => {
      spyLoad();
      stubPlayback();
      inPlayerFrame("chrome");
      const clips = videos(mountRoot(), "0", "10", "10", "60", "35");
      const [, full, empty, next] = clips;
      for (const [i, clip] of clips.entries()) {
        clip.setAttribute("src", `/clip-${i}.mp4`);
        clip.dataset.duration = ["10", "50", "20", "10", "5"][i];
        clip.dataset.trackIndex = clip === full || clip === next ? "0" : "1";
      }
      window.__timelines = { main: pausedTimeline(80) };
      const arrives = clips.map((clip) => downloading(clip));
      await evaluateRuntime();
      window.__player?.play();
      window.__player?.seek(9.9, { keepPlaying: true });
      arrives[0](10);
      arrives[1](50);
      arrives[2](2);
      window.__player?.seek(10.05, { keepPlaying: true });
      window.__player?.seek(10.1, { keepPlaying: true });
      expect(armed(next)).toEqual([false]);
      setLoading(empty, 4, HTMLMediaElement.NETWORK_LOADING);
      arrives[2](20);
      window.__player?.seek(10.2, { keepPlaying: true });
      expect(armed(next)).toEqual([true]);
    });

    it.each([
      ["before", [0, 1, 2]],
      ["after", [0, 2, 1]],
    ] as const)(
      "a loaded clip is kept when the clip %s it on the page takes over its arm",
      async (_, order) => {
        spyLoad();
        stubPlayback();
        inPlayerFrame("chrome");
        const starts = ["0", "9.995", "60"];
        const durations = ["10", "50", "10"];
        // The clip on the other track is the nearer next one, so only its arm holds the last one.
        const clips = videos(mountRoot(), ...order.map((i) => starts[i]), "40");
        for (const [at, clip] of clips.entries()) {
          clip.setAttribute("src", `/clip-${at}.mp4`);
          clip.dataset.duration = at === 3 ? "5" : durations[order[at]];
          clip.dataset.trackIndex = at === 3 ? "1" : "0";
        }
        window.__timelines = { main: pausedTimeline(80) };
        const arrives = clips.map((clip) => downloading(clip));
        await evaluateRuntime();
        window.__player?.play();
        clips.forEach((clip, at) => {
          arrives[at](50);
          setLoading(clip, 4, HTMLMediaElement.NETWORK_IDLE);
        });
        const last = clips[order.indexOf(2)];
        for (const t of [0.1, 5, 9.98]) window.__player?.seek(t, { keepPlaying: true });
        expect(armed(last)).toEqual([true]);
        const src = vi.spyOn(last, "removeAttribute");
        const before = loads.filter((el) => el === last).length;
        window.__player?.seek(10.01, { keepPlaying: true });
        expect(armed(last)).toEqual([true]);
        expect(src).not.toHaveBeenCalledWith("src");
        expect(loads.filter((el) => el === last)).toHaveLength(before);
      },
    );

    it("a clip does not start loading on the arm of one that just left the screen", async () => {
      spyLoad();
      stubPlayback();
      inPlayerFrame("chrome");
      // The armed clip stands before its armer in the page; the clip on the other track is the nearer next one.
      const clips = videos(mountRoot(), "0", "60", "5", "40");
      const [first, last, armer, nearer] = clips;
      for (const [at, clip] of clips.entries()) {
        clip.setAttribute("src", `/clip-${at}.mp4`);
        clip.dataset.duration = ["5", "10", "5", "5"][at];
        clip.dataset.trackIndex = clip === nearer ? "1" : "0";
      }
      window.__timelines = { main: pausedTimeline(80) };
      const arrives = clips.map((clip) => downloading(clip));
      await evaluateRuntime();
      window.__player?.play();
      arrives[0](5);
      setLoading(first, 4, HTMLMediaElement.NETWORK_IDLE);
      for (const t of [0.1, 2.5, 4.9, 5.1]) window.__player?.seek(t, { keepPlaying: true });
      arrives[2](1);
      setLoading(armer, 3, HTMLMediaElement.NETWORK_LOADING);
      window.__player?.seek(9.9, { keepPlaying: true });
      expect(armed(last)).toEqual([false]);
      window.__player?.seek(10.1, { keepPlaying: true });
      expect(armed(last, nearer)).toEqual([false, true]);
    });

    it("a clip on screen that starts its download late counts again", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { now, later } = await playingWithALaterCut();
        setLoading(now, 0, HTMLMediaElement.NETWORK_IDLE);
        vi.advanceTimersByTime(4001);
        setLoading(now, 0, HTMLMediaElement.NETWORK_LOADING);
        now.dispatchEvent(new Event("loadstart"));
        window.__player?.seek(0.5, { keepPlaying: true });
        expect(armed(later)).toEqual([false]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a clip that speeds up counts with its whole ramp", async () => {
      const { now, later, arrives } = await playingWithALaterCut();
      now.setAttribute(
        "data-automation",
        JSON.stringify({
          version: 1,
          lanes: [
            {
              target: "rate",
              points: [
                { t: 0, v: 1 },
                { t: 20, v: 4 },
              ],
            },
          ],
        }),
      );
      arrives(25);
      expect(armed(later)).toEqual([false]);
      arrives(80);
      expect(armed(later)).toEqual([true]);
    });

    it("a paused film loads the later clip once the one on screen has its next second", async () => {
      const { later, arrives } = await clipOnScreenAndLaterOnes();
      arrives(10);
      expect(armed(later)).toEqual([true]);
    });

    it("enough is counted from where the clip on screen stands", async () => {
      const { now, later, arrives } = await clipOnScreenAndLaterOnes();
      Object.defineProperty(now, "currentTime", { value: 0.5, configurable: true, writable: true });
      arrives(1);
      expect(armed(later)).toEqual([false]);
      arrives(1.5);
      expect(armed(later)).toEqual([true]);
    });

    it.each(["stalled", "error"])(
      "a clip on screen that reports %s holds no later one back",
      async (type) => {
        const { now, later } = await clipOnScreenAndLaterOnes();
        expect(armed(later)).toEqual([false]);
        if (type === "error") Object.defineProperty(now, "error", { value: { code: 2 } });
        now.dispatchEvent(new Event(type));
        expect(armed(later)).toEqual([true]);
      },
    );

    it("a clip on screen whose <source> fails holds no later one back", async () => {
      const { now, later } = await clipOnScreenAndLaterOnes();
      const source = now.appendChild(document.createElement("source"));
      source.dispatchEvent(new Event("error"));
      expect(armed(later)).toEqual([true]);
    });

    it.each([
      ["taken out of the film", (now: HTMLMediaElement) => now.remove()],
      ["hidden", (now: HTMLMediaElement) => now.setAttribute("data-hidden", "")],
    ])("a clip that is %s while it loads holds no later one back", async (_what, leave) => {
      const { now, later, arrives } = await clipOnScreenAndLaterOnes();
      leave(now);
      arrives(0.5);
      expect(armed(later)).toEqual([true]);
    });

    it("a clip the playhead has left holds no later one back, though its <source> still loads", async () => {
      spyLoad();
      inPlayerFrame("chrome");
      const clips = videos(mountRoot(), "0", "20", "30");
      const [left, now, later] = clips;
      left.append(document.createElement("source"));
      now.setAttribute("src", "/clip-1.mp4");
      later.setAttribute("src", "/clip-2.mp4");
      for (const clip of clips) clip.setAttribute("data-duration", "10");
      setLoading(left, 1, HTMLMediaElement.NETWORK_LOADING);
      window.__timelines = { main: pausedTimeline(40) };
      await evaluateRuntime();
      window.__player?.seek(22);
      setLoading(now, 4, HTMLMediaElement.NETWORK_IDLE);
      shows(now);
      expect(armed(left, now, later)).toEqual([false, true, true]);
    });

    it("a clip on screen that gets nothing for four seconds holds no later one back", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { later, arrives } = await clipOnScreenAndLaterOnes();
        vi.advanceTimersByTime(3000);
        arrives(0.5);
        vi.advanceTimersByTime(3000);
        expect(armed(later)).toEqual([false]);
        vi.advanceTimersByTime(1001);
        expect(armed(later)).toEqual([true]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      [1, false],
      [2, true],
    ])("at speed %d a clip 3.5 seconds of film away is due: %s", async (speed, due) => {
      stubPlayback();
      const { later } = await clipOnScreenAndLaterOnes("chrome", "3.5");
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window.parent,
          data: {
            source: "hf-parent",
            type: "control",
            action: "set-playback-rate",
            playbackRate: speed,
          },
        }),
      );
      window.__player?.play();
      window.__player?.seek(0.1, { keepPlaying: true });
      expect(armed(later)).toEqual([due]);
    });

    it("a clip that had enough, then runs short and gets nothing, holds no later one back", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { now, later } = await clipOnScreenAndLaterOnes();
        setLoading(now, 4, HTMLMediaElement.NETWORK_IDLE);
        vi.advanceTimersByTime(4001);
        setLoading(now, 2, HTMLMediaElement.NETWORK_LOADING);
        expect(armed(later)).toEqual([false]);
        vi.advanceTimersByTime(4000);
        expect(armed(later)).toEqual([true]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([20, 60])("asks no more clips who is loading once %i of them are loaded", async (n) => {
      spyLoad();
      inPlayerFrame("chrome");
      const clips = videos(mountRoot(), ...Array.from({ length: n }, (_, i) => String(i * 2)));
      let reads = 0;
      for (const [i, clip] of clips.entries()) {
        clip.dataset.duration = "2";
        clip.setAttribute("src", `/clip-${i}.mp4`);
        Object.defineProperty(clip, "readyState", { value: 4, configurable: true });
        Object.defineProperty(clip, "networkState", {
          get: () => (reads++, 1),
          configurable: true,
        });
      }
      window.__timelines = { main: pausedTimeline(n * 2) };
      await evaluateRuntime();
      for (let i = 0; i < n; i++) window.__player?.seek(i * 2 + 0.5);
      reads = 0;
      window.__player?.seek(n + 0.5);
      expect(reads).toBeLessThanOrEqual(n);
    });

    it.each([
      ["a paused jump back", {}, HTMLMediaElement.NETWORK_LOADING],
      ["a jump back while playing", { keepPlaying: true }, HTMLMediaElement.NETWORK_LOADING],
      [
        "a jump to a clip whose file is only being asked for",
        {},
        HTMLMediaElement.NETWORK_NO_SOURCE,
      ],
    ])(
      "%s gives the line to the clip on screen, though later ones stand before it in the page",
      async (_what, how, networkState) => {
        spyLoad();
        inPlayerFrame("chrome");
        vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
        const clips = videos(mountRoot(), "20", "40", "50", "0");
        const [later, , far, now] = clips;
        for (const [i, clip] of clips.entries()) {
          clip.setAttribute("src", `/clip-${i}.mp4`);
          clip.dataset.duration = clip === now ? "14" : "5";
        }
        // Not the next clip on the track of the one on screen: that one always loads.
        later!.dataset.trackIndex = "2";
        window.__timelines = { main: pausedTimeline(55) };
        downloading(now!);
        await evaluateRuntime();
        expect(armed(later!)).toEqual([false]);
        if ("keepPlaying" in how) window.__player?.play();
        window.__player?.seek(51, how);
        setLoading(far!, 4, HTMLMediaElement.NETWORK_IDLE);
        shows(far!);
        const loading = networkState === HTMLMediaElement.NETWORK_LOADING;
        setLoading(now!, loading ? 1 : 0, networkState);
        window.__player?.seek(1, how);
        expect(armed(now!, later!)).toEqual([true, false]);
      },
    );

    it("a jump to a clip whose <source> failed before holds no later one back", async () => {
      spyLoad();
      inPlayerFrame("chrome");
      const [now, broken, later] = videos(mountRoot(), "0", "10", "40");
      for (const clip of [now, later]) clip!.setAttribute("src", "/clip.mp4");
      later!.dataset.trackIndex = "2";
      window.__timelines = { main: pausedTimeline(45) };
      downloading(now!);
      setLoading(broken!, 0, HTMLMediaElement.NETWORK_NO_SOURCE);
      await evaluateRuntime();
      setLoading(now!, 4, HTMLMediaElement.NETWORK_IDLE);
      window.__player?.seek(10.5);
      expect(armed(later!)).toEqual([true]);
    });

    it("at a cut the clip that leaves gives up its file before the one that comes asks for its own", async () => {
      const turns = vi.fn();
      vi.doMock("./mediaProxy", async (original) => ({
        ...(await original<typeof import("./mediaProxy")>()),
        decideFileTurn: turns,
      }));
      onTestFinished(() => vi.doUnmock("./mediaProxy"));
      spyLoad();
      servePreview();
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("AppleWebKit/537.36 Chrome/155.0");
      const [leaves, comes] = videos(mountRoot(), "0", "5");
      window.__timelines = { main: pausedTimeline(10) };
      await evaluateRuntime();
      window.__player?.seek(4.9);
      turns.mockClear();
      window.__player?.seek(5.1);
      const asked = turns.mock.calls.filter(([el]) => el === leaves || el === comes);
      expect(asked).toEqual([
        [leaves, false],
        [comes, true],
      ]);
    });

    it("the next clip on a track, far ahead, holds back no clip that comes before it", async () => {
      spyLoad();
      stubPlayback();
      inPlayerFrame("chrome");
      const clips = videos(mountRoot(), "0", "30", "8");
      const [now, nextOnTrack, overlay] = clips;
      for (const [i, clip] of clips.entries()) {
        clip.setAttribute("src", `/clip-${i}.mp4`);
        clip.dataset.duration = "30";
        clip.dataset.trackIndex = clip === overlay ? "1" : "0";
      }
      window.__timelines = { main: pausedTimeline(60) };
      const arrives = downloading(now);
      downloading(nextOnTrack);
      await evaluateRuntime();
      window.__player?.play();
      window.__player?.seek(0.1, { keepPlaying: true });
      expect(armed(now, nextOnTrack, overlay)).toEqual([true, false, false]);
      arrives(30);
      expect(armed(overlay)).toEqual([true]);
      window.__player?.seek(0.2, { keepPlaying: true });
      expect(armed(overlay, nextOnTrack)).toEqual([true, true]);
    });

    // fails without the fix: refused once, it was forgotten until four seconds before its cut.
    it("the next clip on a track loads as soon as the one on screen is loaded, with others between them", async () => {
      spyLoad();
      stubPlayback();
      inPlayerFrame("chrome");
      const [now, next, overlay] = videos(mountRoot(), "0", "30", "8");
      for (const [i, clip] of [now, next, overlay].entries()) {
        clip.setAttribute("src", `/clip-${i}.mp4`);
        clip.dataset.duration = clip === overlay ? "2" : "30";
        clip.dataset.trackIndex = clip === overlay ? "1" : "0";
      }
      window.__timelines = { main: pausedTimeline(60) };
      const arrives = downloading(now);
      await evaluateRuntime();
      window.__player?.play();
      window.__player?.seek(0.1, { keepPlaying: true });
      window.__player?.seek(0.2, { keepPlaying: true });
      expect(armed(next)).toEqual([false]);
      arrives(30);
      setLoading(overlay, 4, HTMLMediaElement.NETWORK_IDLE);
      window.__player?.seek(0.3, { keepPlaying: true });
      expect(armed(next)).toEqual([true]);
    });

    it("a clip that is given another file and gets nothing of it holds no later one back", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { now, later } = await clipOnScreenAndLaterOnes();
        setLoading(now, 4, HTMLMediaElement.NETWORK_IDLE);
        vi.advanceTimersByTime(5000);
        setLoading(now, 0, HTMLMediaElement.NETWORK_LOADING);
        now.dispatchEvent(new Event("emptied"));
        vi.advanceTimersByTime(3000);
        expect(armed(later)).toEqual([false]);
        vi.advanceTimersByTime(1001);
        expect(armed(later)).toEqual([true]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("Safari loads the later clips at once, as before", async () => {
      const { later } = await clipOnScreenAndLaterOnes("safari");
      expect(armed(later)).toEqual([true]);
    });

    // Safari serves one file's requests in turn, so a load for the clip before would hold up the next take.
    it("asks for the next take after a paused jump, never for a clip before that is not loaded", async () => {
      const cuts = await cutsOfOneFile(0, "safari", ["0", "3", "6", "9", "12"]);
      expect(armed(cuts[2]!)).toEqual([false]);
      const preloads = new MutationObserver(() => {});
      for (const cut of cuts) preloads.observe(cut, { attributeFilter: ["preload"] });
      window.__player?.seek(9.5);
      shows(cuts[3]!);
      const asked = preloads
        .takeRecords()
        .map(({ target }) => target as HTMLMediaElement)
        .filter((cut) => cut.preload !== "none")
        .map((cut) => cuts.indexOf(cut));
      expect([...new Set(asked)]).toEqual([3, 4]);
      expect(armed(...cuts)).toEqual([false, false, false, true, true]);
    });

    it.each([
      ["nothing", 0, 2, false],
      ["its first picture", 2, 2, false],
      ["enough to play through", 4, 2, false],
      ["its first picture, and no request open", 2, 1, true],
    ] as const)(
      "after a paused jump in Safari a clip before that has loaded %s is kept only if it holds up nobody",
      async (_what, readyState, networkState, kept) => {
        const cuts = await cutsOfOneFile(0, "safari", ["0", "3", "6", "9", "12"]);
        expect(armed(cuts[1]!)).toEqual([true]);
        setLoading(cuts[1]!, readyState, networkState);
        window.__player?.seek(7.5);
        shows(cuts[2]!);
        expect(armed(...cuts)).toEqual([false, kept, true, true, false]);
      },
    );

    it("lets go of a clip that a second jump leaves before it has loaded anything", async () => {
      const cuts = await cutsOfOneFile(0, "safari", ["0", "3", "6", "9", "12"]);
      window.__player?.seek(7.5);
      setLoading(cuts[2]!, 0, 2);
      window.__player?.seek(10.5);
      shows(cuts[3]!);
      expect(armed(...cuts)).toEqual([false, false, false, true, true]);
    });

    it.each([
      ["all", 3, 1, true],
      ["a part", 2, 1, false],
      ["all but the last bytes", 2.95, 2, false],
    ] as const)(
      "outside Safari keeps the clip before with %s of its file loaded only once no request is open",
      async (_how, loaded, networkState, kept) => {
        const cuts = await cutsOfOneFile(4, "chrome");
        Object.defineProperty(cuts[1]!, "duration", { value: 3, configurable: true });
        Object.defineProperty(cuts[1]!, "networkState", {
          value: networkState,
          configurable: true,
        });
        Object.defineProperty(cuts[1]!, "buffered", {
          value: { length: 1, start: () => 0, end: () => loaded },
          configurable: true,
        });
        window.__player?.seek(11.5);
        shows(cuts[2]!);
        expect(armed(...cuts)).toEqual([false, kept, true, true]);
      },
    );

    // As in a browser, writing src clears the error.
    const breaks = (cut: HTMLMediaElement) => {
      let error: object | null = { code: 2 };
      Object.defineProperty(cut, "readyState", { value: 0, configurable: true });
      Object.defineProperty(cut, "error", { get: () => error, configurable: true });
      const setAttribute = cut.setAttribute.bind(cut);
      cut.setAttribute = (name, value) => {
        if (name === "src") error = null;
        setAttribute(name, value);
      };
      cut.dispatchEvent(new Event("error"));
    };

    it.each([
      ["safari", "at once", []],
      ["safari", "after steps that do not ask for it", [11.6, 11.7, 11.8, 11.9]],
    ] as const)(
      "in the player on %s a jump to a clip that failed while kept asks for it again, %s",
      async (userAgent, _when, steps) => {
        const cuts = await cutsOfOneFile(4, userAgent);
        window.__player?.seek(11.5);
        shows(cuts[2]!);
        expect(armed(cuts[1]!)).toEqual([true]);
        // The player asks for a freed clip by lifting its preload from none.
        const preloads = new MutationObserver(() => {});
        preloads.observe(cuts[1]!, { attributeFilter: ["preload"] });
        const asked = () =>
          preloads.takeRecords().length > 0 && cuts[1]!.getAttribute("preload") !== "none";
        breaks(cuts[1]!);
        preloads.takeRecords();
        const askedAt = steps.filter((time) => {
          window.__player?.seek(time);
          shows(cuts[2]!);
          return asked();
        });
        expect(askedAt).toEqual([]);
        window.__player?.seek(5.9);
        expect(asked()).toBe(true);
      },
    );

    it.each(["safari", "chrome"] as const)(
      "in the player on %s a clip that failed before it was left is freed, not kept",
      async (userAgent) => {
        const cuts = await cutsOfOneFile(4, userAgent);
        breaks(cuts[1]!);
        window.__player?.seek(11.5);
        shows(cuts[2]!);
        expect(armed(cuts[1]!)).toEqual([false]);
      },
    );

    it("frees a clip that failed part way and still has its picture", async () => {
      const cuts = await cutsOfOneFile(4);
      Object.defineProperty(cuts[1]!, "error", { value: { code: 2 }, configurable: true });
      window.__player?.seek(11.5);
      shows(cuts[2]!);
      expect(armed(cuts[1]!)).toEqual([false]);
    });

    it("leaves a clip alone that fails again while a jump lands on it", async () => {
      const [before, after] = await cutsOfOneFile(4, "safari", ["0", "6"]);
      window.__player?.seek(11.5);
      shows(after!);
      expect(armed(before!)).toEqual([true]);
      breaks(before!);
      after!.remove();
      window.__player?.seek(5.9);
      await Promise.resolve();
      const requests = new MutationObserver(() => {});
      requests.observe(before!, { attributeFilter: ["src"] });
      breaks(before!);
      expect(requests.takeRecords()).toEqual([]);
      expect(before!.error).not.toBeNull();
    });

    it("keeps the clip before the last one at the end of the film", async () => {
      const cuts = await cutsOfOneFile(11);
      window.__player?.seek(15);
      shows(cuts[3]!);
      expect(armed(...cuts), "with the first, which Play goes back to").toEqual([
        true,
        false,
        true,
        true,
      ]);
    });

    it("counts a clip as left at a cut whose times do not add up exactly", async () => {
      const cuts = await cutsOfOneFile(3.3, "safari", ["0", "1.1", "3.3"], 9);
      cuts[1]!.dataset.duration = "2.2";
      window.__player?.seek(1.5);
      window.__player?.seek(3.3);
      shows(cuts[2]!);
      expect(armed(...cuts)).toEqual([false, true, true]);
    });

    it("frees the clip before the one on screen once the player plays", async () => {
      stubPlayback();
      const cuts = await cutsOfOneFile(11);
      expect(armed(cuts[1]!)).toEqual([true]);
      window.__player?.play();
      window.__player?.seek(11.2, { keepPlaying: true });
      expect(armed(...cuts)).toEqual([false, false, true, true]);
    });

    const jump = (time: number, video: HTMLMediaElement) => {
      window.__player?.seek(time);
      shows(video);
    };

    // fails without the fix on safari: the jump freed the next clip, and the next step loaded it anew.
    it.each(["safari", "chrome"] as const)(
      "in the player on %s a jump back leaves the clip that comes next alone",
      async (userAgent) => {
        spyLoad();
        inPlayerFrame(userAgent);
        const [, second, third] = takesOfOneFile();
        await evaluateRuntime();
        jump(9.5, third![0]!);
        expect(armed(...third!)).toEqual([true, true]);
        const loadsBefore = loadsOf(...third!);
        const writes = new MutationObserver(() => {});
        for (const clip of third!) writes.observe(clip, { attributeFilter: ["src", "preload"] });

        jump(3.5, second![0]!);

        expect(armed(...third!)).toEqual([true, true]);
        expect(writes.takeRecords()).toEqual([]);
        expect(loadsOf(...third!)).toEqual(loadsBefore);
      },
    );

    it("in the player a jump back fetches a next clip again whose loading failed", async () => {
      spyLoad();
      inPlayerFrame("safari");
      const [, second, third] = takesOfOneFile();
      await evaluateRuntime();
      jump(9.5, third![0]!);
      const [failed] = third!;
      Object.defineProperty(failed!, "error", { value: { code: 2 }, configurable: true });
      const requests = new MutationObserver(() => {});
      requests.observe(failed!, { attributeFilter: ["src"] });

      jump(3.5, second![0]!);

      expect(requests.takeRecords()).not.toEqual([]);
      expect([failed!.getAttribute("src"), ...armed(failed!)]).toEqual(["/source.mp4", true]);
    });

    it("fills the player's first three prefetch slots in start order even when the clips are in reverse order", async () => {
      spyLoad();
      inPlayerFrame("safari");
      const clips = videos(mountRoot(), "3.8", "2.8", "1.8", "0.8");
      for (const clip of clips) clip.src = `/${clip.dataset.start}.mp4`;

      await evaluateRuntime();
      expect(loads.map((clip) => clip.dataset.start)).toEqual(["0.8", "1.8", "2.8"]);
    });

    const ownFiles = (...starts: string[]) => {
      spyLoad();
      window.name = PLAYER_FRAME_NAME;
      const clips = videos(mountRoot(), ...starts);
      for (const clip of clips) {
        clip.setAttribute("src", `/${clip.dataset.start}.mp4`);
        clip.setAttribute("data-duration", "1.5");
      }
      return clips;
    };
    const everyClipItsOwn = ["0", "1.5", "3", "4.5", "6", "7.5", "9", "10.5"];

    it("in the player loads only clips due soon when each has a file of its own", async () => {
      const clips = ownFiles(...everyClipItsOwn);
      await evaluateRuntime();
      for (const clip of clips) clip.dispatchEvent(new Event("error"));
      expect(armed(...clips)).toEqual([true, true, true, false, false, false, false, false]);
      window.__player?.seek(2.9);
      expect(armed(...clips.slice(1))).toEqual([true, true, true, true, false, false, false]);
    });

    it("in the player on iPhone loads every clip that has a file of its own", async () => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
      );
      const clips = ownFiles(...everyClipItsOwn);
      await evaluateRuntime();
      for (const clip of clips) clip.dispatchEvent(new Event("error"));
      expect(armed(...clips)).toEqual(clips.map(() => true));
      window.__player?.seek(12.5);
      expect(armed(...clips)).toEqual(clips.map((_, index) => index === clips.length - 1));
    });

    it("in the player loads the next video however far away it is, with what starts right after it", async () => {
      const clips = ownFiles("0", "30", "30.4", "31", "60");
      await evaluateRuntime();
      for (const clip of clips) clip.dispatchEvent(new Event("error"));
      expect(armed(...clips)).toEqual([true, true, true, false, false]);
    });

    it("in the player loads only the next clip of a file two soon to come share", async () => {
      const clips = ownFiles("0", "1", "1.8");
      for (const clip of clips) clip.setAttribute("src", "/one.mp4");
      await evaluateRuntime();
      expect(armed(...clips)).toEqual([true, true, false]);
    });

    it("in the player looks twice as far ahead at double speed, and lets a loading clip go only beyond six seconds", async () => {
      const clips = ownFiles("0", "0.5", "1", "1.5", "5.5", "9");
      const settle = () => {
        for (const clip of clips) clip.dispatchEvent(new Event("error"));
      };
      const atSpeed = (playbackRate: number) => {
        const data = {
          source: "hf-parent",
          type: "control",
          action: "set-playback-rate",
          playbackRate,
        };
        window.dispatchEvent(new MessageEvent("message", { data, source: window.parent }));
      };
      await evaluateRuntime();
      settle();
      expect(armed(...clips)).toEqual([true, true, true, true, false, false]);
      atSpeed(2);
      window.__player?.seek(0.1);
      settle();
      expect(armed(...clips)).toEqual([true, true, true, true, true, false]);
      atSpeed(1);
      window.__player?.seek(0.2);
      expect(armed(...clips), "still within six").toEqual([true, true, true, true, true, false]);
    });

    // fails without the fix: every later file was asked for, three at a time, while the clip on screen still loaded.
    it("in the player sounds with a file each never keep the next video waiting", async () => {
      const clips = ownFiles("0", "30");
      const root = document.querySelector<HTMLElement>("[data-composition-id]")!;
      const sounds = ["5", "10", "15", "20"].map((start) => timed(root, "audio", start));
      for (const sound of sounds) sound.setAttribute("src", `/${sound.dataset.start}.mp3`);
      await evaluateRuntime();
      for (const el of [...clips, ...sounds]) el.dispatchEvent(new Event("error"));
      expect(armed(...clips, ...sounds)).toEqual([true, true, true, false, false, false]);
    });

    // Each of these fails without its rule: the clip was let go, or never asked for.
    it("in the player a pause keeps the next clip on the track of the one on screen", async () => {
      stubPlayback();
      const clips = ownFiles("0", "8", "20");
      clips[0]!.setAttribute("data-duration", "20");
      clips.forEach((clip, i) => clip.setAttribute("data-track-index", i === 1 ? "1" : "0"));
      await evaluateRuntime();
      const settle = () => clips.forEach((clip) => clip.dispatchEvent(new Event("error")));
      settle();
      window.__player?.play();
      settle();
      expect(armed(...clips)).toEqual([true, true, true]);
      window.__player?.pause();
      window.__player?.seek(window.__player.getTime() + 0.5);
      expect(armed(...clips)).toEqual([true, true, true]);
    });

    it("in the player a clip that never shows does not take the next one's place", async () => {
      const clips = ownFiles("0", "10", "12", "30");
      clips[1]!.setAttribute("data-hidden", "");
      await evaluateRuntime();
      for (const clip of clips) clip.dispatchEvent(new Event("error"));
      expect(armed(clips[0]!, clips[2]!, clips[3]!)).toEqual([true, true, false]);
    });

    it("in the player a clip moved near the needle loads without a jump elsewhere", async () => {
      const clips = ownFiles("0", "10", "30");
      await evaluateRuntime();
      for (const clip of clips) clip.dispatchEvent(new Event("error"));
      expect(armed(...clips)).toEqual([true, true, false]);
      clips[2]!.setAttribute("data-start", "2");
      window.__player?.seek(0);
      for (const clip of clips) clip.dispatchEvent(new Event("error"));
      expect(armed(...clips)).toEqual([true, false, true]);
    });

    it("in the player the start of the film comes next at its end, and not on the way there", async () => {
      const clips = ownFiles("0", "10", "20");
      document.querySelector("[data-composition-id]")!.setAttribute("data-duration", "21.5");
      await evaluateRuntime();
      const settle = () => clips.forEach((clip) => clip.dispatchEvent(new Event("error")));
      window.__player?.seek(20.5);
      settle();
      expect(armed(...clips)).toEqual([false, false, true]);
      window.__player?.seek(21.5);
      settle();
      expect(armed(clips[0]!, clips[1]!)).toEqual([true, false]);
      window.__player?.seek(20.5);
      expect(armed(...clips)).toEqual([false, false, true]);
    });

    it("a Studio preview in Safari loads nothing from the start of the film at its end", async () => {
      inPlayerFrame("safari");
      const clips = ownFiles("0", "10", "20");
      document.querySelector("[data-composition-id]")!.setAttribute("data-duration", "21.5");
      servePreview();
      await evaluateRuntime();
      window.__player?.seek(21.5);
      for (const clip of clips) clip.dispatchEvent(new Event("error"));
      expect(armed(clips[0]!, clips[1]!)).toEqual([false, false]);
    });

    it("in the player the clip already running where a range starts comes next at its end", async () => {
      const clips = ownFiles("0", "3", "9");
      clips.forEach((clip, i) => clip.setAttribute("data-duration", ["3", "4", "11"][i]!));
      document.querySelector("[data-composition-id]")!.setAttribute("data-duration", "30");
      await evaluateRuntime();
      const settle = () => clips.forEach((clip) => clip.dispatchEvent(new Event("error")));
      const data = {
        source: "hf-parent",
        type: "control",
        action: "set-play-range",
        startSeconds: 5,
        endSeconds: 20,
      };
      window.dispatchEvent(new MessageEvent("message", { data, source: window.parent }));
      window.__player?.seek(19);
      settle();
      expect(armed(...clips)).toEqual([false, false, true]);
      window.__player?.seek(20);
      settle();
      expect(armed(clips[0]!, clips[1]!)).toEqual([false, true]);
    });

    it("in the player a new speed counts at once, also at rest", async () => {
      const clips = ownFiles("0", "0.5", "1", "1.5", "5.5");
      await evaluateRuntime();
      const settle = () => clips.forEach((clip) => clip.dispatchEvent(new Event("error")));
      settle();
      const data = {
        source: "hf-parent",
        type: "control",
        action: "set-playback-rate",
        playbackRate: 2,
      };
      window.dispatchEvent(new MessageEvent("message", { data, source: window.parent }));
      window.__player?.seek(0);
      settle();
      expect(armed(...clips)).toEqual([true, true, true, true, true]);
    });

    it("holds back the takes after the next in a player frame the composition cannot read, as with an opaque sandbox", async () => {
      spyLoad();
      window.name = PLAYER_FRAME_NAME;
      const takes = takesOfOneFile();

      await evaluateRuntime();
      expect(takes.map((take) => armed(...take))).toEqual([
        [true, true],
        [true, true],
        [false, false],
      ]);
    });

    // An app that embeds Studio's preview re-reads the film after each edit, as the desktop app's script walks do.
    it("in Studio's preview the player's named frame changes nothing about which clips load and are freed", async () => {
      const decisions = async (frame: "named player frame" | "plain frame") => {
        const log: string[] = [];
        for (const starts of [
          ["0", "3", "9"],
          ["0", "3", "5", "9"],
        ]) {
          resetRuntimeGlobals();
          vi.restoreAllMocks();
          spyLoad();
          if (frame === "named player frame") {
            inPlayerFrame("chrome");
            window.name = PLAYER_FRAME_NAME;
          }
          servePreview();
          const root = mountRoot();
          const clips = starts.map((start) => timed(root, "audio", start));
          for (const clip of clips) clip.setAttribute("src", "/voice.wav");
          const srcWrites = new MutationObserver(() => {});
          for (const clip of clips) srcWrites.observe(clip, { attributeFilter: ["src"] });
          await evaluateRuntime();
          const step = (label: string) =>
            log.push(
              `${starts.length} clips, ${label}: preload ${clips.map((c) => c.preload)}, loads ${loadsOf(...clips)}, src writes ${srcWrites.takeRecords().map((r) => clips.indexOf(r.target as HTMLMediaElement))}`,
            );
          step("parsed");
          for (const time of [3.5, 9.2, 5.1, 0.5]) {
            window.__player?.seek(time);
            step(`seek ${time}`);
          }
        }
        return log;
      };
      const named = await decisions("named player frame");
      expect(named.some((line) => /loads (\d,)*2/.test(line))).toBe(true);
      expect(await decisions("plain frame")).toEqual(named);
    });

    it("in Studio's preview a clip 5 s ahead stays unloaded, as the look-ahead is 2 s", async () => {
      servePreview();
      const [now, soon] = videos(mountRoot(), "0", "5");

      await evaluateRuntime();
      expect(armed(now, soon)).toEqual([true, false]);
    });

    // A src set on a clip already freed left it at preload="none" with no length for the new src: out of its window,
    // the timeline lost its length until the playhead reached it.
    it("a far clip whose src is swapped after its length was learned learns the new length, then is freed again", async () => {
      spyLoad();
      servePreview();
      const clips = videos(mountRoot(), "0", "6");
      for (const clip of clips) clip.removeAttribute("data-duration");
      const later = clips[1] as HTMLVideoElement;
      later.setAttribute("src", "later.mp4");
      await evaluateRuntime();
      const metadata = (seconds: number) => {
        Object.defineProperty(later, "readyState", { value: 1, configurable: true });
        Object.defineProperty(later, "duration", { value: seconds, configurable: true });
        later.dispatchEvent(new Event("loadedmetadata"));
      };
      metadata(2);
      expect([later.preload, loadsOf(later)[0]]).toEqual(["none", 2]);

      Object.defineProperty(later, "readyState", { value: 0, configurable: true });
      Object.defineProperty(later, "duration", { value: Number.NaN, configurable: true });
      later.setAttribute("src", "other.mp4");
      window.__player?.seek(0.5);
      expect([later.preload, loadsOf(later)[0]]).toEqual(["metadata", 3]);

      metadata(3);
      expect([later.preload, loadsOf(later)[0]]).toEqual(["none", 4]);
      expect(later.getAttribute("src")).toBe("other.mp4");
      const { resolveMediaElementDurationSeconds } = await import("./playbackRate");
      Object.defineProperty(later, "duration", { value: Number.NaN, configurable: true });
      expect(resolveMediaElementDurationSeconds(later)).toBe(3);
    });

    it("loads a due clip with no authored length whole and a far one's length only, so no reload drops a duration", async () => {
      spyLoad();
      servePreview();
      const [untrimmed, later] = videos(mountRoot(), "0", "8");
      untrimmed.removeAttribute("data-duration");
      later.removeAttribute("data-duration");
      Object.defineProperty(untrimmed, "readyState", { value: 1 });
      Object.defineProperty(untrimmed, "duration", { value: 2 });

      await evaluateRuntime();
      window.__player?.seek(3.6);
      window.__player?.seek(0.5);
      window.__player?.seek(7.5);
      expect(untrimmed.preload).toBe("auto");
      expect(later.preload).toBe("metadata");
      expect(loadsOf(untrimmed, later)).toEqual([1, 1]);
    });

    it("arms a clip a far jump lands on without reloading it under the seek", async () => {
      spyLoad();
      servePreview();
      const [now, later] = videos(mountRoot(), "0", "8");

      await evaluateRuntime();
      const beforeJump = loadsOf(later)[0];
      window.__player?.seek(8.4);
      expect(armed(now, later)).toEqual([false, true]);
      expect(loadsOf(later)).toEqual([beforeJump]);
    });

    it("fetches the clips due soon three at a time, earliest first, so the clip due never queues behind them", async () => {
      spyLoad();
      servePreview();
      const [now, ...due] = videos(mountRoot(), "0", "1.5", "1.1", "1.4", "1.2", "1.3");

      await evaluateRuntime();
      expect(armed(now, ...due)).toEqual([true, true, true, true, false, false]);
      expect(loadsOf(...due)).toEqual([1, 1, 1, 0, 0]);
      due[0]!.dispatchEvent(new Event("suspend"));
      expect(armed(...due)).toEqual([true, true, true, false, false]);
      Object.defineProperty(due[0]!, "readyState", { value: 3 });
      due[0]!.dispatchEvent(new Event("canplay"));
      expect(armed(...due)).toEqual([true, true, true, true, false]);
      due[1]!.dispatchEvent(new Event("error"));
      expect(armed(...due)).toEqual([true, true, true, true, true]);
    });

    it("refreshes queued prefetch priorities after a composition timing edit", async () => {
      spyLoad();
      servePreview();
      const root = mountRoot();
      const music = timed(root, "audio", "0.5");
      music.setAttribute("data-duration", "3600");
      Object.defineProperty(music, "duration", { configurable: true, value: 3600 });
      const [first, second, third, movedEarlier] = videos(root, "0.8", "1", "1.2", "1.3");

      await evaluateRuntime();
      expect(armed(music, first, second, third, movedEarlier)).toEqual([
        true,
        true,
        true,
        false,
        false,
      ]);

      movedEarlier.setAttribute("data-start", "0.6");
      window.__player?.seek(0.01);
      await new Promise((resolve) => setTimeout(resolve, 0));
      Object.defineProperty(first, "readyState", { configurable: true, value: 3 });
      first.dispatchEvent(new Event("canplay"));

      expect(armed(movedEarlier)).toEqual([true]);
      expect(armed(third)).toEqual([false]);
    });

    it("keeps the long-track prefetch wave ordered across canplay settlements", async () => {
      spyLoad();
      servePreview();
      const root = mountRoot();
      const music = timed(root, "audio", "0.5");
      music.setAttribute("data-duration", "3600");
      Object.defineProperty(music, "duration", { configurable: true, value: 3600 });
      const waiting = Array.from({ length: 128 }, (_, index) => {
        // A deterministic shuffled window makes the priority sort exercise its comparator.
        const start = 0.1 + (((index * 197) % 509) / 509) * 1.8;
        return timed(root, "video", String(start));
      });

      const getAttribute = vi.spyOn(Element.prototype, "getAttribute");
      await evaluateRuntime();
      expect(loadsOf(music)).toEqual([1]);
      const settled = new Set<HTMLMediaElement>();
      const candidates = [music, ...waiting];
      let fillCalls = 0;
      while (settled.size < candidates.length) {
        const active = candidates.filter(
          (element) => !settled.has(element) && element.preload !== "none",
        );
        if (active.length === 0) break;
        for (const element of active) {
          settled.add(element);
          Object.defineProperty(element, "readyState", { configurable: true, value: 3 });
          element.dispatchEvent(new Event("canplay"));
          fillCalls++;
        }
      }

      // Every settled media opens one slot; priorities must not be re-read for each refill.
      const startReads = getAttribute.mock.calls.filter(([name]) => name === "data-start").length;
      expect(fillCalls).toBe(candidates.length);
      expect(startReads).toBeLessThan(waiting.length * 60);
      expect(armed(...waiting).filter(Boolean)).toHaveLength(waiting.length);
      getAttribute.mockRestore();
    }, 20_000);

    it("loads a clip due soon at preload metadata from its in-point, an audio clip too", async () => {
      spyLoad();
      servePreview();
      const root = mountRoot();
      const [now] = videos(root, "0");
      const voice = timed(root, "audio", "1");
      voice.setAttribute("data-media-start", "6");

      await evaluateRuntime();
      voice.dispatchEvent(new Event("loadedmetadata"));
      expect([now.preload, voice.preload]).toEqual(["auto", "metadata"]);
      expect(voice.currentTime).toBe(mediaElementTime(6));
    });

    it("prepares a queued split only after a prefetch slot opens", async () => {
      spyLoad();
      servePreview();
      const [now, first, second, third, queued] = videos(
        mountRoot(),
        "0",
        "1",
        "1.2",
        "1.4",
        "1.6",
      );
      for (const video of [first, second, third, queued])
        video.setAttribute("data-media-start", "6");

      await evaluateRuntime();
      expect(armed(now, first, second, third, queued)).toEqual([true, true, true, true, false]);
      queued.dispatchEvent(new Event("loadedmetadata"));
      expect(queued.currentTime).toBe(0);

      first.dispatchEvent(new Event("error"));
      queued.dispatchEvent(new Event("loadedmetadata"));
      expect(queued.preload).toBe("metadata");
      expect(queued.currentTime).toBe(mediaElementTime(6));
      expect(loadsOf(queued)).toEqual([1]);
    });

    it("frees a fully buffered clip the playhead has left, so it holds no decoder", async () => {
      spyLoad();
      servePreview();
      const [now, later] = videos(mountRoot(), "0", "9");
      Object.defineProperty(now, "duration", { value: 5 });
      Object.defineProperty(now, "buffered", {
        value: { length: 1, start: () => 0, end: () => 5 },
      });

      await evaluateRuntime();
      window.__player?.seek(7.6);
      expect(armed(now, later)).toEqual([false, true]);
      expect(loadsOf(now)).toEqual([2]);
    });

    it("keeps a fully buffered audio clip's buffer when the playhead leaves it", async () => {
      spyLoad();
      servePreview();
      const root = mountRoot();
      const now = timed(root, "audio", "0");
      const later = timed(root, "audio", "9");
      Object.defineProperty(now, "duration", { value: 5 });
      Object.defineProperty(now, "buffered", {
        value: { length: 1, start: () => 0, end: () => 5 },
      });

      await evaluateRuntime();
      window.__player?.seek(7.6);
      expect(armed(now, later)).toEqual([false, true]);
      expect(loadsOf(now)).toEqual([1]);
    });

    it("frees a clip the playhead has passed while it is still downloading, and keeps one that finished", async () => {
      spyLoad();
      servePreview();
      stubPlayback();
      const [slow, done] = videos(mountRoot(), "0", "0.5");
      Object.defineProperty(slow, "networkState", { value: 2 });
      Object.defineProperty(done, "networkState", { value: 1 });
      Object.defineProperty(done, "readyState", { value: 4 });

      await evaluateRuntime();
      window.__player?.play();
      expect(armed(slow, done)).toEqual([true, true]);
      window.__player?.seek(2.6, { keepPlaying: true });
      expect(armed(slow, done)).toEqual([false, true]);
    });

    it("keeps a passed clip released for the rest of the play instead of refetching it each pass", async () => {
      spyLoad();
      servePreview();
      stubPlayback();
      const [slow, next] = videos(mountRoot(), "0", "2");
      // A fetch is running whenever preload asks for one.
      Object.defineProperty(slow, "networkState", { get: () => (slow.preload === "auto" ? 2 : 1) });

      await evaluateRuntime();
      window.__player?.play();
      window.__player?.seek(2.05, { keepPlaying: true });
      expect(armed(slow, next)).toEqual([false, true]);
      const loadsAfterRelease = loadsOf(slow)[0];
      for (let t = 2.1; t <= 4.0; t += 0.05) {
        window.__player?.seek(t, { keepPlaying: true });
        expect(slow.preload).toBe("none");
      }
      expect(loadsOf(slow)[0]).toBe(loadsAfterRelease);
    });

    // jsdom's media elements cannot play; the runtime only needs play() to settle.
    const stubPlayback = () => {
      vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    };
    const tracks = (root: HTMLElement) => {
      stubPlayback();
      const [now, next, afterNext, otherTrack] = videos(root, "0", "4", "7", "3");
      otherTrack.setAttribute("data-track-index", "2");
      return { now, next, afterNext, otherTrack };
    };

    it("decodes an upcoming split video at its source offset before playback reaches it", async () => {
      spyLoad();
      servePreview();
      const { next } = tracks(mountRoot());
      next.setAttribute("data-media-start", "6");

      await evaluateRuntime();
      window.__player?.play();
      next.dispatchEvent(new Event("loadedmetadata"));
      expect(next.currentTime).toBe(mediaElementTime(6));
      expect(next.paused).toBe(true);
      expect(visibility(next)).toEqual(["hidden"]);
    });

    it("prepares a loaded upcoming video when the paused playhead enters its look-ahead", async () => {
      spyLoad();
      servePreview();
      const [, next] = videos(mountRoot(), "0", "5");
      next.setAttribute("data-media-start", "6");
      let readyState = 0;
      Object.defineProperty(next, "readyState", { get: () => readyState });

      await evaluateRuntime();
      readyState = 4;
      window.__player?.seek(3.5);
      expect(next.currentTime).toBe(mediaElementTime(6));
      expect(next.paused).toBe(true);
      expect(loadsOf(next)).toEqual([0]);
    });

    it("leaves a late preload callback out of a jump that already reached the video", async () => {
      spyLoad();
      servePreview();
      const [, next] = videos(mountRoot(), "0", "5");
      next.setAttribute("data-media-start", "6");

      await evaluateRuntime();
      window.__player?.seek(3.5);
      window.__player?.seek(5.5);
      expect(next.currentTime).toBe(mediaElementTime(6.5));
      next.dispatchEvent(new Event("loadedmetadata"));
      expect(next.currentTime).toBe(mediaElementTime(6.5));
    });

    it("does not rewind a loaded outgoing video while it remains in the trailing window", async () => {
      spyLoad();
      servePreview();
      const [previous] = videos(mountRoot(), "0", "2");
      previous.setAttribute("data-media-start", "6");
      Object.defineProperty(previous, "readyState", { value: 4 });

      await evaluateRuntime();
      window.__player?.seek(1.5);
      expect(previous.currentTime).toBe(mediaElementTime(7.5));
      window.__player?.seek(2.1);
      expect(previous.currentTime).toBe(mediaElementTime(7.5));
    });

    it("prepares a split again on replay when the loaded clip never leaves the window", async () => {
      spyLoad();
      servePreview();
      const [, next] = videos(mountRoot(), "0", "2");
      next.setAttribute("data-media-start", "6");
      Object.defineProperty(next, "readyState", { value: 4 });

      await evaluateRuntime();
      window.__player?.seek(3.5);
      expect(next.currentTime).toBe(mediaElementTime(7.5));
      window.__player?.seek(0);
      // Moved in the step that hides it, it could flash the picture it moves to.
      expect(next.currentTime).toBe(mediaElementTime(7.5));
      await vi.waitFor(() => expect(next.currentTime).toBe(mediaElementTime(6)));
      expect(loadsOf(next)).toEqual([0]);
    });

    it("prepares a split at once in a background tab, where no frame is drawn", async () => {
      servePreview();
      const [, next] = videos(mountRoot(), "0", "2");
      next.setAttribute("data-media-start", "6");
      Object.defineProperty(next, "readyState", { value: 4 });
      await evaluateRuntime();
      window.__player?.seek(3.5);
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      window.__player?.seek(0);
      expect(next.currentTime).toBe(mediaElementTime(6));
    });

    it("prepares a split at once when the tab goes to the background before its hiding is painted", async () => {
      servePreview();
      const [, next] = videos(mountRoot(), "0", "2");
      next.setAttribute("data-media-start", "6");
      Object.defineProperty(next, "readyState", { value: 4 });
      await evaluateRuntime();
      window.__player?.seek(3.5);
      window.__player?.seek(0);
      expect(next.currentTime).toBe(mediaElementTime(7.5));
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(next.currentTime).toBe(mediaElementTime(6));
    });

    it("arms the next clip on a clip's track when it starts playing, and nothing else", async () => {
      spyLoad();
      servePreview();
      const { next, afterNext, otherTrack } = tracks(mountRoot());

      await evaluateRuntime();
      window.__player?.play();
      expect(armed(next, afterNext, otherTrack)).toEqual([true, false, false]);
      expect(loadsOf(next, afterNext, otherTrack)).toEqual([1, 0, 0]);
    });

    it("arms nothing ahead of a paused playhead, and keeps what it armed through a pause", async () => {
      spyLoad();
      servePreview();
      const { next, afterNext } = tracks(mountRoot());

      await evaluateRuntime();
      window.__player?.seek(0.5);
      expect(armed(next)).toEqual([false]);
      window.__player?.play();
      window.__player?.pause();
      expect(armed(next, afterNext)).toEqual([true, false]);
      expect(loadsOf(next)).toEqual([1]);
    });

    it("holds a clip past the look-ahead edge a scrub crosses, and frees it once well clear", async () => {
      spyLoad();
      servePreview();
      const [, later] = videos(mountRoot(), "0", "5");

      await evaluateRuntime();
      window.__player?.seek(3.5);
      window.__player?.seek(2.5);
      window.__player?.seek(3.5);
      expect(armed(later)).toEqual([true]);
      expect(loadsOf(later)).toEqual([1]);
      window.__player?.seek(0.5);
      expect(armed(later)).toEqual([false]);
    });

    it("keeps the clip a step back across a cut returns to loaded", async () => {
      spyLoad();
      servePreview();
      const [outgoing, incoming] = videos(mountRoot(), "0", "2");

      await evaluateRuntime();
      window.__player?.seek(2.1);
      expect(armed(outgoing, incoming)).toEqual([true, true]);
      window.__player?.seek(1.9);
      expect(armed(outgoing)).toEqual([true]);
      expect(loadsOf(outgoing)).toEqual([1]);
    });

    it("arms a clip behind a playhead shuttling back before the playhead reaches it", async () => {
      spyLoad();
      servePreview();
      const [earlier, current] = videos(mountRoot(), "0", "2");
      current.setAttribute("data-duration", "6");

      await evaluateRuntime();
      window.__player?.seek(6.5);
      expect(armed(earlier)).toEqual([false]);
      let armedAt: number | undefined;
      for (let tenths = 45; tenths >= 20 && armedAt === undefined; tenths--) {
        window.__player?.seek(tenths / 10);
        if (armed(earlier)[0]) armedAt = tenths / 10;
      }
      // Within the 2 s look-ahead of its end, as a clip ahead is armed within 2 s of its start.
      expect(armedAt).toBe(4);
    });

    it("still frees a clip that ended well behind the playhead", async () => {
      spyLoad();
      servePreview();
      const [earlier, current] = videos(mountRoot(), "0", "2");
      current.setAttribute("data-duration", "6");

      await evaluateRuntime();
      window.__player?.seek(2.1);
      window.__player?.seek(5.9);
      expect(armed(earlier)).toEqual([true]);
      expect(loadsOf(earlier)).toEqual([1]);
      window.__player?.seek(6.1);
      expect(armed(earlier)).toEqual([false]);
      expect(earlier.preload).toBe("none");
      expect(loadsOf(earlier)).toEqual([2]);
    });

    it("drops an arm once the clip that set it leaves the screen, as a jump while playing does", async () => {
      spyLoad();
      servePreview();
      const { next } = tracks(mountRoot());
      window.__timelines = { main: pausedTimeline(20) };

      await evaluateRuntime();
      window.__player?.play();
      window.__player?.seek(10.5, { keepPlaying: true });
      expect(armed(next)).toEqual([false]);
    });

    it("stops holding a clip it armed once that clip has played", async () => {
      spyLoad();
      servePreview();
      const { next } = tracks(mountRoot());
      window.__timelines = { main: pausedTimeline(20) };

      await evaluateRuntime();
      window.__player?.play();
      window.__player?.seek(4.5, { keepPlaying: true });
      window.__player?.seek(10.5, { keepPlaying: true });
      expect(armed(next)).toEqual([false]);
    });

    it("arms a clip that starts exactly where the playing one ends", async () => {
      spyLoad();
      servePreview();
      stubPlayback();
      // 1.1 + 2.2 is 3.3000000000000003: back to back only within the boundary tolerance.
      const [first, second] = videos(mountRoot(), "1.1", "3.3");
      first.setAttribute("data-duration", "2.2");

      await evaluateRuntime();
      window.__player?.seek(1.2);
      window.__player?.play();
      expect(armed(second)).toEqual([true]);
    });

    it("arms the next clip only in the same host and on an authored track", async () => {
      spyLoad();
      servePreview();
      stubPlayback();
      const root = mountRoot();
      const [now] = videos(root, "0");
      const host = timed(root, "div", "0");
      host.setAttribute("data-composition-id", "inner");
      host.setAttribute("data-duration", "10");
      const [otherHost] = videos(host, "4");
      const [untracked, untrackedNext] = videos(root, "0", "4");
      for (const el of [untracked, untrackedNext]) el.removeAttribute("data-track-index");
      now.setAttribute("data-track-index", "1");

      await evaluateRuntime();
      window.__player?.play();
      expect(armed(otherHost, untrackedNext)).toEqual([false, false]);
    });

    it("arms a short nested clip whose start is already root time before it is due", async () => {
      spyLoad();
      servePreview();
      const host = timed(mountRoot(), "div", "5");
      host.setAttribute("data-composition-id", "inner");
      host.setAttribute("data-duration", "5");
      const [clip] = videos(host, "6");
      clip.setAttribute("data-hf-media-start-basis", "global");
      clip.setAttribute("data-duration", "0.4");

      await evaluateRuntime();
      window.__player?.seek(4.5);
      expect(armed(clip)).toEqual([true]);
    });

    it("keeps the clips due at the loop start loaded while the loop plays", async () => {
      spyLoad();
      servePreview();
      const { now, next, afterNext } = tracks(mountRoot());
      window.__timelines = { main: pausedTimeline(20) };

      await evaluateRuntime();
      window.__hf?.setLoopStart?.(0);
      window.__player?.play();
      window.__player?.seek(19.5, { keepPlaying: true });
      expect(armed(now, next, afterNext)).toEqual([true, true, false]);
      expect(loadsOf(now, next)).toEqual([1, 1]);
      window.__hf?.setLoopStart?.(null);
      window.__player?.seek(19.6, { keepPlaying: true });
      expect(armed(now)).toEqual([false]);
    });

    it("holds the loop start only while playing, and for a loop start that is a time", async () => {
      spyLoad();
      servePreview();
      const { now } = tracks(mountRoot());

      await evaluateRuntime();
      window.__hf?.setLoopStart?.(0);
      window.__player?.play();
      window.__player?.seek(9.5, { keepPlaying: true });
      window.__player?.pause();
      expect(armed(now)).toEqual([false]);
      window.__hf?.setLoopStart?.(-1);
      window.__player?.play();
      expect(armed(now)).toEqual([false]);
    });

    it("never arms a next clip with no authored length, so it is not reloaded", async () => {
      spyLoad();
      servePreview();
      const { next } = tracks(mountRoot());
      next.removeAttribute("data-duration");

      await evaluateRuntime();
      const atBind = loadsOf(next)[0];
      window.__player?.play();
      expect(loadsOf(next)).toEqual([atBind]);
    });

    it("keeps an armed next clip through a window pass that finds it outside the look-ahead", async () => {
      spyLoad();
      servePreview();
      const { next } = tracks(mountRoot());

      await evaluateRuntime();
      window.__player?.play();
      window.__player?.seek(0.5, { keepPlaying: true });
      expect(armed(next)).toEqual([true]);
      expect(loadsOf(next)).toEqual([1]);
    });

    it("gives each parsed clip after the first frame preload none before it can fetch", async () => {
      servePreview();
      const root = mountRoot();
      timed(root, "div", "0");
      await evaluateRuntime();
      const [first, later] = videos(root, "0", "5");
      const untrimmed = timed(root, "audio", "5");
      untrimmed.removeAttribute("data-duration");
      await Promise.resolve();
      expect([first.preload, later.preload, untrimmed.preload]).toEqual(["", "none", ""]);
    });

    it.each(["safari", "chrome"] as const)(
      "gives each parsed clip preload none in the player's frame on %s, where no clip fetches ahead of the first take",
      async (userAgent) => {
        const frame = document.createElement("iframe");
        frame.setAttribute(PLAYER_FRAME_ATTR, "");
        vi.spyOn(window, "frameElement", "get").mockReturnValue(frame);
        if (userAgent === "safari") asSafari();
        const root = mountRoot();
        timed(root, "div", "0");
        await evaluateRuntime();
        const [first, later] = videos(root, "0", "5");
        await Promise.resolve();
        expect([first.preload, later.preload]).toEqual(["", "none"]);
      },
    );

    it("leaves a frame the player did not mark loading every clip at parse", async () => {
      vi.spyOn(window, "frameElement", "get").mockReturnValue(document.createElement("iframe"));
      asSafari();
      const root = mountRoot();
      timed(root, "div", "0");
      await evaluateRuntime();
      const [first, later] = videos(root, "0", "5");
      await Promise.resolve();
      expect([first.preload, later.preload]).toEqual(["", ""]);
    });

    it("defers a clip at 0 inside a later scene, by its start in the film", async () => {
      servePreview();
      const root = mountRoot();
      const opening = timed(root, "div", "0");
      const later = timed(root, "div", "5");
      for (const scene of [opening, later]) {
        scene.setAttribute("data-composition-id", "scene");
        timed(scene, "div", "0");
      }
      await evaluateRuntime();
      const [now, due] = [timed(opening, "video", "0"), timed(later, "video", "0")];
      await Promise.resolve();
      expect([now.preload, due.preload]).toEqual(["", "none"]);
    });

    it("keeps a render loading every media element at bind", async () => {
      spyLoad();
      const [now, soon, later] = videos(mountRoot(), "0", "1.5", "5");

      await evaluateRuntime();
      window.__player?.seek(3.6);
      expect(armed(now, soon, later)).toEqual([true, true, true]);
      expect(loadsOf(now, soon, later)).toEqual([1, 1, 1]);
      const parsedLater = timed(document.body, "video", "5");
      await Promise.resolve();
      expect(parsedLater.preload).not.toBe("none");
      expect((window as { __hfMediaDeferral?: unknown }).__hfMediaDeferral).toBeUndefined();
    });
  });

  it("grades media inside a clip once the first pass shows the clip, with no seek", async () => {
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const scene = timed(mountRoot(), "div", "0");
    // Untimed: the video inherits the scene's window, so no pass writes its visibility.
    const video = document.createElement("video");
    video.setAttribute(
      HF_COLOR_GRADING_ATTR,
      serializeHfColorGrading({ adjust: { exposure: 0.5 } }),
    );
    Object.defineProperty(video, "readyState", { value: HTMLMediaElement.HAVE_CURRENT_DATA });
    Object.defineProperty(video, "videoWidth", { value: 640 });
    Object.defineProperty(video, "videoHeight", { value: 360 });
    scene.appendChild(video);

    await evaluateRuntime();

    expect(window.__renderReady).toBe(true);
    expect(getContext.mock.calls.some(([type]) => String(type).startsWith("webgl"))).toBe(true);
    getContext.mockRestore();
  });
});
