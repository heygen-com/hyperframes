import { afterEach, expect, it, vi } from "vitest";
import { initSandboxRuntimeModular } from "./init";
import { createMockTimeline, resetRuntimeFixtureDom } from "./runtimeSeekFixture.test-helpers";

const LOAD_MS = 200;

/** Loads, plays and pauses as the HTML spec says: a new src stops the clip, and it can play once loaded. */
function loadsLikeABrowser(el: HTMLVideoElement): void {
  let paused = true;
  let network = 2;
  let ready = 4;
  let at = 0;
  let since = 0;
  let run = 0;
  const time = () => (!paused && ready > 2 ? at + (performance.now() - since) / 1000 : at);
  const moveTo = (seconds: number) => {
    at = seconds;
    since = performance.now();
  };
  const load = () => {
    const mine = ++run;
    paused = true;
    ready = 0;
    at = 0;
    network = el.getAttribute("src") ? 2 : 0;
    el.dispatchEvent(new Event("emptied"));
    if (network === 0) return;
    setTimeout(() => {
      if (mine !== run) return;
      moveTo(at);
      ready = 4;
      for (const type of ["loadedmetadata", "loadeddata", "canplay"])
        el.dispatchEvent(new Event(type));
    }, LOAD_MS);
  };
  const setAttribute = el.setAttribute.bind(el);
  Object.defineProperties(el, {
    paused: { get: () => paused },
    networkState: { get: () => network },
    readyState: { get: () => ready },
    duration: { get: () => (ready ? 20 : Number.NaN) },
    currentTime: {
      get: time,
      set: (seconds: number) => {
        moveTo(seconds);
        queueMicrotask(() => el.dispatchEvent(new Event("seeked")));
      },
    },
    buffered: { get: () => ({ length: ready ? 1 : 0, start: () => 0, end: () => 5 }) },
    load: { value: load },
    play: {
      value: () => {
        moveTo(time());
        paused = false;
        queueMicrotask(() => ready > 2 && el.dispatchEvent(new Event("playing")));
        return Promise.resolve();
      },
    },
    pause: {
      value: () => {
        moveTo(time());
        paused = true;
      },
    },
    setAttribute: {
      value: (name: string, value: string) => {
        setAttribute(name, value);
        if (name === "src") load();
      },
    },
  });
}

const video = () => document.getElementById("v") as HTMLVideoElement;
const film = () => window.__player!.getTime();
const hideScene = () => {
  document.getElementById("scene")!.style.visibility = "hidden";
};

function open(): void {
  vi.useFakeTimers();
  resetRuntimeFixtureDom();
  // The test DOM lacks these, and without them no clip ever counts as loaded.
  Object.assign(HTMLMediaElement, {
    HAVE_NOTHING: 0,
    HAVE_METADATA: 1,
    HAVE_CURRENT_DATA: 2,
    HAVE_FUTURE_DATA: 3,
    HAVE_ENOUGH_DATA: 4,
  });
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1",
  );
  const frame = document.createElement("iframe");
  frame.setAttribute("data-hf-player-frame", "");
  Object.defineProperty(window, "frameElement", { value: frame, configurable: true });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("blocked")));
  document.body.innerHTML =
    `<div data-composition-id="main" data-root="true" data-start="0" data-duration="60" data-width="1920" data-height="1080">` +
    `<div id="scene" data-start="0" data-duration="20"><video id="v" src="/m/take.mp4" data-start="0" data-duration="20" data-track-index="0"></video></div></div>`;
  loadsLikeABrowser(video());
  window.__timelines = { main: createMockTimeline(60) };
  initSandboxRuntimeModular();
}

afterEach(() => {
  window.__hfRuntimeTeardown?.();
  for (const name of ["NOTHING", "METADATA", "CURRENT_DATA", "FUTURE_DATA", "ENOUGH_DATA"])
    Reflect.deleteProperty(HTMLMediaElement, `HAVE_${name}`);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "frameElement");
  resetRuntimeFixtureDom();
});

it("keeps the sound of a partly loaded clip playing on Safari when a script hides its scene", async () => {
  open();
  window.__player!.play();
  await vi.advanceTimersByTimeAsync(1000);
  expect(film()).toBeGreaterThan(0.5);
  hideScene();
  await vi.advanceTimersByTimeAsync(1500);
  expect(film()).toBeGreaterThan(1.5);
  expect(video().getAttribute("src")).toBe("/m/take.mp4");
  expect([video().paused, video().muted]).toEqual([false, false]);
  expect(Math.abs(video().currentTime - film())).toBeLessThan(0.3);
});
