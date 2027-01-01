import { loadedByRuntime } from "./runtimeLoad";
import { COLOR_GRADING_SOURCE_HIDDEN_ATTR } from "../colorGrading";
import { isElementVisibleThroughAncestors } from "./editingGeometry";
import { describe, afterEach, expect, it, vi } from "vitest";
import { initSandboxRuntimeModular } from "./init";
import { hideTimedClipsUntilFirstPass } from "./timedClipHide";
import { resetSeekDispatchState } from "./adapters/seek-dispatch";
import { createMockTimeline, resetRuntimeFixtureDom } from "./runtimeSeekFixture.test-helpers";
import {
  PREVIEW_SEEK_HOLD_ATTR,
  STUDIO_PREVIEW_MARK_META,
  PLAYER_FRAME_ATTR,
} from "../studioPreviewMark";
import { hasDecodedVideoFrame } from "./pausedVideoFrames";
import type {
  PausedVideoFrame,
  PausedVideoFrameProvider,
  PausedVideoFrameRequest,
} from "./pausedVideoFrames";

const COVERED = "video[data-hf-preview-video-frame]";

function decoder(video: HTMLVideoElement, initiallyReady: boolean) {
  let time = 0;
  let ready = initiallyReady ? 4 : 0;
  let seeking = false;
  const seeks: number[] = [];
  Object.defineProperties(video, {
    duration: { value: 10, configurable: true },
    videoWidth: { value: 64, configurable: true },
    videoHeight: { value: 36, configurable: true },
    readyState: { get: () => ready, configurable: true },
    networkState: { value: 2, configurable: true },
    paused: { value: true, configurable: true },
    seeking: { get: () => seeking, configurable: true },
    currentTime: {
      get: () => time,
      set: (next: number) => {
        time = next;
        seeks.push(next);
        seeking = true;
        ready = 1;
      },
      configurable: true,
    },
  });
  video.pause = vi.fn();
  video.play = vi.fn(() => Promise.resolve());
  video.load = vi.fn();
  return {
    video,
    seeks,
    metadataAt: (position: number) => {
      time = position;
      ready = 1;
      seeking = false;
    },
    presentAt: (position: number) => {
      time = position;
      ready = 4;
      seeking = false;
      video.dispatchEvent(new Event("timeupdate"));
    },
    land: () => {
      ready = 4;
      seeking = false;
      video.dispatchEvent(new Event("seeked"));
    },
    reload: () => {
      time = 0;
      ready = 1;
      seeking = false;
      video.dispatchEvent(new Event("loadedmetadata"));
    },
  };
}

function film(withImage = false, studio = true) {
  resetRuntimeFixtureDom();
  const meta = document.createElement("meta");
  meta.name = STUDIO_PREVIEW_MARK_META;
  if (studio) document.head.append(meta);
  vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  document.body.innerHTML =
    '<div data-composition-id="main" data-root="true" data-duration="10">' +
    [0, 5]
      .flatMap((start) =>
        ["plate", "matte"].map(
          (name) =>
            `<video id="${name}-${start}" style="width:64px;height:36px" data-start="${start}" data-duration="5" src="/${name}.mp4" muted></video>`,
        ),
      )
      .join("") +
    (withImage
      ? '<div data-start="8" data-duration="2"><img id="later-image" src="/later.png"></div>'
      : "") +
    "</div>";
  const videos = [...document.querySelectorAll("video")].map((v) =>
    decoder(v, v.dataset.start === "0"),
  );
  const main = createMockTimeline(10);
  window.__timelines = { main };
  if (withImage) hideTimedClipsUntilFirstPass();
  initSandboxRuntimeModular();
  for (const video of videos.slice(0, 2)) video.land();
  return { main, old: videos.slice(0, 2), next: videos.slice(2), drawImage };
}

function frameProvider(videos: ReturnType<typeof decoder>[]) {
  const clocks = new Map(
    videos.map(({ video }) => [video, Object.getOwnPropertyDescriptor(video, "currentTime")!]),
  );
  for (const { video } of videos) Reflect.deleteProperty(video, "currentTime");
  vi.spyOn(HTMLMediaElement.prototype, "currentTime", "get").mockImplementation(
    function (this: HTMLMediaElement) {
      return clocks.get(this as HTMLVideoElement)?.get?.();
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation(function (
    this: HTMLMediaElement,
    time: number,
  ) {
    clocks.get(this as HTMLVideoElement)?.set?.(time);
  });
  const pending: Array<() => void> = [];
  const provider: PausedVideoFrameProvider = {
    decode: vi.fn(
      (requests: PausedVideoFrameRequest[]) =>
        new Promise<PausedVideoFrame[]>((resolve) => {
          pending.push(() =>
            resolve(
              requests.map(({ time }) => ({
                source: document.createElement("canvas"),
                timestamp: time,
                duration: 1 / 30,
                width: 64,
                height: 36,
                release: vi.fn(),
              })),
            ),
          );
        }),
    ),
    dispose: vi.fn(),
  };
  window.__hf!.setPausedVideoFrameProvider!(provider);
  return { provider, pending };
}

it("keeps the old picture and page until both destination videos have decoded", async () => {
  const { main, old, next, drawImage } = film();
  const landed = window.__player!.seek(5.5);
  expect(window.__player!.getTime()).toBe(5.5);
  expect(main.time?.()).toBe(0);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(true);
  expect(drawImage).toHaveBeenCalledTimes(2);
  expect(document.querySelectorAll("canvas")).toHaveLength(2);
  expect(old.every(({ video }) => getComputedStyle(video).visibility === "hidden")).toBe(true);
  next[0]!.land();
  expect(main.time?.()).toBe(0);
  next[1]!.land();
  await landed;
  expect(main.time?.()).toBe(5.5);
  expect(document.querySelectorAll("canvas")).toHaveLength(0);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(false);
  expect(old.every(({ video }) => video.style.visibility === "hidden")).toBe(true);
  expect(next.every(({ video }) => video.style.visibility === "visible")).toBe(true);
});

it("keeps a held video rendered, out of the flow its still stands in", () => {
  const { video } = film().old[0]!;
  video.style.position = "relative";
  void window.__player!.seek(5.5);
  expect((video.previousElementSibling as HTMLCanvasElement).style.position).toBe("relative");
  expect(getComputedStyle(video).position).toBe("absolute");
  expect(getComputedStyle(video).display).not.toBe("none");
});

it("puts its hiding rule first in head, in a layer and plain for browsers without layers", async () => {
  const films = document.createElement("style");
  films.textContent = "@layer film { video { visibility: visible !important } }";
  const { old } = film();
  const first = window.__player!.seek(1);
  for (const { land } of old) land();
  await first;
  document.head.prepend(films);
  void window.__player!.seek(5.5);
  const [layered, plain] = document.querySelector("head style")!.textContent!.split(/(?<=\} \}) /);
  expect(plain).toMatch(/^\[data-hf-seek-video\] \{.* visibility: hidden !important; \}$/);
  expect(layered).toBe(`@layer hf-seek-hold { ${plain} }`);
  films.remove();
});

it("leaves head alone from the second hold on, since a new sheet restyles the whole page", async () => {
  const { old } = film();
  const hold = async (time: number) => {
    const landed = window.__player!.seek(time);
    expect(old[0]!.video.hasAttribute("data-hf-seek-video")).toBe(true);
    for (const { land } of old) land();
    await landed;
  };
  await hold(1);
  const changes = vi.fn();
  const observer = new MutationObserver(changes);
  observer.observe(document.head, { childList: true });
  await hold(1.5);
  observer.disconnect();
  expect(changes).not.toHaveBeenCalled();
});

it("counts a held video as not on show, also once color grading takes its picture over", () => {
  const { video } = film().old[0]!;
  expect(isElementVisibleThroughAncestors(video)).toBe(true);
  void window.__player!.seek(5.5);
  video.setAttribute(COLOR_GRADING_SOURCE_HIDDEN_ATTR, "true");
  expect(isElementVisibleThroughAncestors(video)).toBe(false);
});

it("shows a held video again before its own transition can fade it in", async () => {
  const { old } = film();
  const { video } = old[0]!;
  video.style.transition = "opacity 1s";
  const landed = window.__player!.seek(1);
  expect(video.style.getPropertyPriority("transition")).toBe("important");
  const read = window.getComputedStyle.bind(window);
  const settledAs: string[] = [];
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    const css = read(el, pseudo);
    if (el === video && css.visibility !== "hidden") settledAs.push(css.transition);
    return css;
  });
  for (const { land } of old) land();
  await landed;
  expect(settledAs[0]).toBe("none");
  expect(video.style.transition).toBe("opacity 1s");
  expect(video.style.getPropertyPriority("transition")).toBe("");
  expect(video.hasAttribute("data-hf-seek-video")).toBe(false);
});

/** As in a browser, and unlike jsdom: writing or removing `transition` drops the parts written on their own. */
function clearsLonghandsWithTheirShorthand(style: CSSStyleDeclaration) {
  const { setProperty, removeProperty } = style;
  const clear = (name: string) => {
    if (name !== "transition") return;
    for (const part of Array.from(style))
      if (part.startsWith("transition-")) removeProperty.call(style, part);
  };
  style.setProperty = (name, ...rest) => (clear(name), setProperty.call(style, name, ...rest));
  style.removeProperty = (name) => (clear(name), removeProperty.call(style, name));
}

it.each([
  "transition-duration: 2s;",
  "transition-property: opacity; transition-duration: 2s !important;",
  "transition: opacity 1s ease 0.5s;",
  "",
])("gives a held video its authored inline transition back: %s", async (authored) => {
  const { old } = film();
  const { style } = old[0]!.video;
  const written = () =>
    Array.from(style)
      .filter((name) => name.startsWith("transition"))
      .map((name) => [name, style.getPropertyValue(name), style.getPropertyPriority(name)]);
  style.cssText += authored;
  const before = written();
  clearsLonghandsWithTheirShorthand(style);
  const landed = window.__player!.seek(1);
  expect(style.getPropertyPriority("transition")).toBe("important");
  for (const { land } of old) land();
  await landed;
  expect(written()).toEqual(before);
});

it("coalesces same-clip requests and publishes complete intermediate pictures", async () => {
  const { main, next } = film();
  const landed = window.__player!.seek(5.5);
  const initialSeeks = next.map((v) => v.seeks.length);
  window.__player!.seek(6);
  window.__player!.seek(7.5);
  expect(next.map((v) => v.seeks.length)).toEqual(initialSeeks);
  for (const video of next) video.land();
  expect(main.time?.()).toBe(5.5);
  expect(window.__player!.getTime()).toBe(7.5);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(true);
  expect(next.every((v) => Math.abs(v.video.currentTime - 2.5) < 0.001)).toBe(true);
  for (const video of next) video.land();
  await landed;
  expect(main.time?.()).toBe(7.5);
});

it("supersedes a stuck run immediately when the destination uses different clips", async () => {
  const { main, old } = film();
  const landed = window.__player!.seek(6);
  window.__player!.seek(1);
  expect(old.every(({ video }) => Math.abs(video.currentTime - 1) < 0.001)).toBe(true);
  for (const video of old) video.land();
  await landed;
  expect(main.time?.()).toBe(1);
  expect(document.querySelectorAll("canvas, [data-hf-seek-video]")).toHaveLength(0);
});

it("settles a failed source without waiting for the decoder cap", async () => {
  const { main, next } = film();
  const landed = window.__player!.seek(6);
  for (const { video } of next) {
    Object.defineProperties(video, {
      error: { value: null, configurable: true },
      networkState: { value: 3, configurable: true },
    });
    const source = document.createElement("source");
    video.append(source);
    source.dispatchEvent(new Event("error"));
  }
  await landed;
  expect(main.time?.()).toBe(6);
  expect(document.querySelectorAll("canvas, [data-hf-seek-video]")).toHaveLength(0);
});

it("keeps a pending video's complete-picture hold while waiting for a later image", async () => {
  const { main, old, next } = film(true);
  const image = document.querySelector<HTMLImageElement>("#later-image")!;
  let decodeImage = () => {};
  const decode = vi.fn(() => new Promise<void>((resolve) => (decodeImage = resolve)));
  image.decode = decode;
  window.__player!.seek(6);
  const landed = window.__player!.seek(8.5);
  expect(decode).toHaveBeenCalledOnce();
  expect(window.__player!.getTime()).toBe(8.5);
  expect(main.time?.()).toBe(0);
  expect(old.every(({ video }) => getComputedStyle(video).visibility === "hidden")).toBe(true);
  expect(document.querySelectorAll("canvas")).toHaveLength(2);
  Object.defineProperty(image, "complete", { value: true, configurable: true });
  decodeImage();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const video of next) video.land();
  for (const video of next) video.land();
  await landed;
  expect(main.time?.()).toBe(8.5);
});

it("holds overlapping same-clip seeks too, and repositions a reloaded source at the requested time", async () => {
  const { main, old } = film();
  const landed = window.__player!.seek(2);
  old[0]!.reload();
  expect(old[0]!.video.currentTime).toBeCloseTo(2, 3);
  old[0]!.land();
  expect(main.time?.()).toBe(0);
  old[1]!.land();
  await landed;
  expect(main.time?.()).toBe(2);
});

describe("a clip that changes while a jump waits for its picture", () => {
  async function changed(change: (video: HTMLVideoElement) => void) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const made = film();
    let landed = false;
    void Promise.resolve(window.__player!.seek(6)).then(() => (landed = true));
    for (const { video } of made.next) change(video);
    await tick();
    return { ...made, landed: () => landed };
  }
  async function tick() {
    await Promise.resolve();
    const frames = vi.mocked(window.requestAnimationFrame).mock.calls.splice(0);
    for (const [frame] of frames) frame(0);
  }

  it("moved: the jump seeks to its new place and lands there", async () => {
    const { main, next, landed } = await changed((video) => (video.dataset.start = "4"));
    for (const { video } of next) expect(video.currentTime).toBeCloseTo(2, 3);
    expect(main.time?.()).toBe(0);
    for (const video of next) video.land();
    await vi.advanceTimersByTimeAsync(0);
    expect([landed(), main.time?.()]).toEqual([true, 6]);
  });

  it("trimmed away from under the needle: the jump lands without it", async () => {
    const { main, landed } = await changed((video) => (video.dataset.duration = "0.5"));
    await vi.advanceTimersByTimeAsync(0);
    expect([landed(), main.time?.()]).toEqual([true, 6]);
  });

  it("moved while iPhone still seeks it: the jump lands at its new place once that seek is done", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/26.0 Mobile Safari/604.1",
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { main, next } = film();
    for (const video of next) video.presentAt(0);
    let landed = false;
    void Promise.resolve(window.__player!.seek(6)).then(() => (landed = true));
    expect(next.map(({ video }) => video.seeking)).toEqual([true, true]);
    for (const { video } of next) video.dataset.start = "4";
    await tick();
    for (const video of next) video.land();
    for (const { video } of next) expect(video.currentTime).toBeCloseTo(2, 3);
    for (const video of next) video.land();
    await vi.advanceTimersByTimeAsync(0);
    expect([landed, main.time?.()]).toEqual([true, 6]);
  });

  it("moved away and back over and over: the jump waits no longer than one that nobody disturbs", async () => {
    const { next, landed } = await changed(() => {});
    for (let i = 0; i < 32; i++) {
      next[0]!.video.dataset.start = i % 2 ? "5" : "7";
      await tick();
      await vi.advanceTimersByTimeAsync(160);
    }
    expect(landed()).toBe(true);
  });

  it("another attribute changed: no second seek", async () => {
    const { next } = await changed((video) => (video.dataset.volume = "0.5"));
    expect(next.map(({ seeks }) => seeks.length)).toEqual([1, 1]);
  });
});

it.each([
  { timeSeconds: 2, playing: true },
  { timeSeconds: 10 - Number.EPSILON * 10, playing: false },
  { timeSeconds: 10, playing: false },
])(
  "keeps playback across a bridge jump to $timeSeconds unless at the end",
  ({ timeSeconds, playing }) => {
    vi.spyOn(performance, "now").mockReturnValue(performance.now());
    film();
    const player = window.__player!;
    player.play();
    expect(player.isPlaying()).toBe(true);

    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: {
          source: "hf-parent",
          type: "control",
          action: "seek",
          timeSeconds,
          keepPlaying: true,
        },
      }),
    );

    expect(player.getTime()).toBeCloseTo(timeSeconds);
    expect(player.isPlaying()).toBe(playing);
  },
);

it("holds a paused keepPlaying seek and normal seeks after a non-export renderSeek", async () => {
  const { main, old, next } = film();
  window.__player!.renderSeek(0.2);
  for (const video of old) video.land();
  const landed = window.__player!.seek(6, { keepPlaying: true });
  expect(main.time?.()).toBe(0.2);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(true);
  for (const video of next) video.land();
  await landed;
  expect(main.time?.()).toBe(6);
});

it("does not pause, seek or cover a video leased by another preview control", async () => {
  const { old, next } = film();
  const leased = old[0]!;
  window.__hf!.leasePausedMedia!(leased.video);
  Object.defineProperty(leased.video, "paused", { value: false, configurable: true });
  const seeks = leased.seeks.length;
  const landed = window.__player!.seek(6);
  expect(leased.video.pause).not.toHaveBeenCalled();
  expect(leased.seeks).toHaveLength(seeks);
  expect(leased.video.hasAttribute("data-hf-seek-video")).toBe(false);
  for (const video of next) video.land();
  await landed;
  expect(leased.video.pause).not.toHaveBeenCalled();
});

it("leaves host-controlled native media to the host", () => {
  const { old } = film();
  window.dispatchEvent(
    new MessageEvent("message", {
      source: window,
      data: {
        source: "hf-parent",
        type: "control",
        action: "set-native-media-sync-disabled",
        disabled: true,
      },
    }),
  );
  Object.defineProperty(old[0]!.video, "paused", { value: false, configurable: true });
  const seeks = old[0]!.seeks.length;
  window.__player!.seek(2);
  expect(old[0]!.seeks).toHaveLength(seeks);
  expect(old[0]!.video.pause).not.toHaveBeenCalled();
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(false);
});

it("leaves a grading canvas's hidden source in its layout during the hold", async () => {
  const { old, next, drawImage } = film();
  old[0]!.video.setAttribute("data-hf-color-grading-source-hidden", "true");
  old[0]!.video.style.setProperty("opacity", "0", "important");
  const landed = window.__player!.seek(6);
  expect(old[0]!.video.hasAttribute("data-hf-seek-video")).toBe(false);
  expect(drawImage).toHaveBeenCalledTimes(1);
  for (const video of next) video.land();
  await landed;
});

it.each(["play", "render", "teardown"])(
  "finishes native handoff on Play and ignores retired completions on render or teardown (%s)",
  async (action) => {
    const { main, next } = film();
    const player = window.__player!;
    const landed = player.seek(6);
    const cases = {
      play: { run: () => player.play(), before: 0, after: 6 },
      render: { run: () => player.renderSeek(2), before: 2, after: 2 },
      teardown: { run: () => window.__hfRuntimeTeardown?.(), before: 0, after: 0 },
    };
    const expected = cases[action as keyof typeof cases];
    expected.run();
    expect(main.time!()).toBe(expected.before);
    for (const video of next) video.land();
    await landed;
    expect(main.time!()).toBe(expected.after);
    expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(false);
    expect(document.querySelectorAll("canvas, [data-hf-seek-video]")).toHaveLength(0);
  },
);

it("caps a stalled decoder without leaving the picture hidden", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { main } = film();
  const landed = window.__player!.seek(6);
  await vi.advanceTimersByTimeAsync(5000);
  await landed;
  expect(main.time?.()).toBe(6);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(false);
  expect(document.querySelectorAll("canvas, [data-hf-seek-video]")).toHaveLength(0);
});

it("exposes the presented clock to animation callbacks while retaining the latest scrub destination", async () => {
  const { main, next } = film();
  const times: number[] = [];
  const original = main.totalTime!;
  main.totalTime = (time?: number) => {
    if (time !== undefined) times.push(window.__player!.getTime());
    return original(time);
  };
  const done = window.__player!.seek(5.5);
  window.__player!.seek(7.5);
  for (const video of next) video.land();
  expect(times).toContain(5.5);
  expect(window.__player!.getTime()).toBe(7.5);
  for (const video of next) video.land();
  await done;
});

it.each(["stop-media", "set-native-media-sync-disabled"])(
  "does not resume a pending playback handoff after %s",
  async (action) => {
    const { old, next } = film();
    const { pending } = frameProvider([...old, ...next]);
    const landed = window.__player!.seek(1);
    pending.shift()!();
    await landed;
    window.__player!.play();
    expect(window.__player!.isPlaying()).toBe(false);
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        data: { source: "hf-parent", type: "control", action, disabled: true },
      }),
    );
    await Promise.resolve();
    for (const video of old) video.land();
    await Promise.resolve();
    expect(window.__player!.isPlaying()).toBe(false);
  },
);

it("keeps the complete picture and buffers beyond the handoff cap until native frames are ready", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { main, old, next } = film();
  const { pending } = frameProvider([...old, ...next]);
  const landed = window.__player!.seek(1);
  pending.shift()!();
  await landed;
  for (const video of old) video.metadataAt(1);
  window.__player!.play();
  expect(old.every(({ video }) => video.preload === "auto")).toBe(true);
  await vi.advanceTimersByTimeAsync(5100);
  expect(window.__player!.isPlaying()).toBe(false);
  expect(main.time?.()).toBe(1);
  expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(2);
  window.__player!.seek(1);
  for (const video of old) video.land();
  await vi.advanceTimersByTimeAsync(0);
  expect(window.__player!.isPlaying()).toBe(true);
  expect(document.querySelectorAll(COVERED)).toHaveLength(0);
});

it("keeps a picture under each video that Play uncovers until the browser has drawn it", async () => {
  const { old, next } = film();
  const { pending } = frameProvider([...old, ...next]);
  const landed = window.__player!.seek(1);
  pending.shift()!();
  await landed;
  const steps: FrameRequestCallback[] = [];
  vi.mocked(window.requestAnimationFrame).mockImplementation((step) => steps.push(step));
  const drawn: Array<() => void> = [];
  for (const { video } of old) {
    video.requestVideoFrameCallback = vi.fn((callback) =>
      drawn.push(() => callback(0, {} as VideoFrameCallbackMetadata)),
    );
    video.cancelVideoFrameCallback = vi.fn();
  }
  window.__player!.play();
  for (const video of old) video.land();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const under = () => old.map(({ video }) => video.previousElementSibling?.tagName === "CANVAS");
  expect(window.__player!.isPlaying()).toBe(true);
  expect(document.querySelectorAll(COVERED)).toHaveLength(0);
  expect(under()).toEqual([true, true]);
  for (const callback of drawn) callback();
  for (const step of steps.splice(0)) step(0);
  expect(under()).toEqual([false, false]);
});

it("settles a stalled paused fallback while retaining the last complete picture", async () => {
  resetSeekDispatchState();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { main, old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  const initial = window.__player!.seek(1);
  pending.shift()!();
  await initial;
  vi.mocked(provider.decode).mockRejectedValueOnce(new Error("decoder unavailable"));
  const stalled = window.__player!.seek(6);
  const retargeted = window.__player!.seek(7);
  const wait = window.__hfWaitForSeekCompletion!();
  await vi.advanceTimersByTimeAsync(5100);
  await stalled;
  await retargeted;
  await wait;
  expect(main.time?.()).toBe(1);
  expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(2);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(true);
  const retry = window.__player!.seek(8);
  pending.shift()!();
  await retry;
  expect(main.time?.()).toBe(8);
  expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(2);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(false);
});

it.each([
  ["already metadata-only, idle", false, 1],
  ["ready, then metadata-only idle", true, 1],
  ["ready, then loading forever", true, 2],
  ["metadata-only, loading forever", false, 2],
] as const)(
  "bounds Play for %s while retaining its full-quality picture",
  async (_, initiallyReady, networkState) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { main, old, next } = film();
    const { pending } = frameProvider([...old, ...next]);
    const initial = window.__player!.seek(3);
    pending.shift()!();
    await initial;
    const stalled = old[0]!;
    if (initiallyReady) stalled.land();
    else stalled.metadataAt(3);
    Object.defineProperty(stalled.video, "networkState", {
      value: networkState,
      configurable: true,
    });
    window.__player!.play();
    old[1]!.land();
    await vi.advanceTimersByTimeAsync(5100);
    if (initiallyReady || networkState === 2) expect(window.__player!.isPlaying()).toBe(false);
    expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(
      window.__player!.isPlaying() ? 1 : 2,
    );
    stalled.video.dispatchEvent(new Event("progress"));
    await vi.advanceTimersByTimeAsync(4900);
    expect(window.__player!.isPlaying()).toBe(true);
    expect(main.time?.()).toBeGreaterThanOrEqual(3);
    expect(document.querySelectorAll(COVERED)).toHaveLength(1);
    const held = document.querySelector("[data-hf-preview-video-canvas]")!;
    expect([held.getAttribute("width"), held.getAttribute("height")]).toEqual(["64", "36"]);
  },
);

it("keeps every unready video picture at the hard deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { old, next } = film();
  const { pending } = frameProvider([...old, ...next]);
  const initial = window.__player!.seek(3);
  pending.shift()!();
  await initial;
  const pictures = [...document.querySelectorAll("[data-hf-preview-video-canvas]")];
  window.__player!.play();
  await vi.advanceTimersByTimeAsync(10000);
  expect(window.__player!.isPlaying()).toBe(true);
  expect([...document.querySelectorAll("[data-hf-preview-video-canvas]")]).toEqual(pictures);
  window.__player!.pause();
  pending.shift()!();
  await Promise.resolve();
  await Promise.resolve();
  window.__player!.play();
  await Promise.resolve();
  await Promise.resolve();
  expect(window.__player!.isPlaying()).toBe(true);
  expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(2);
});

it("reveals a delayed playing frame without chasing the moving clock with more seeks", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { old, next } = film();
  const { pending } = frameProvider([...old, ...next]);
  const initial = window.__player!.seek(3);
  pending.shift()!();
  await initial;
  const stalled = old[0]!;
  stalled.metadataAt(3);
  let error: { code: number } | null = { code: 4 };
  Object.defineProperty(stalled.video, "error", { configurable: true, get: () => error });
  window.__player!.play();
  old[1]!.land();
  await vi.advanceTimersByTimeAsync(0);
  error = null;
  const seeks = stalled.seeks.length;
  Object.defineProperty(stalled.video, "paused", { configurable: true, value: false });
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(50);
    stalled.land();
    if (i === 0) stalled.video.dispatchEvent(new Event("playing"));
    stalled.presentAt(3 + (i + 1) / 30);
  }
  expect(stalled.seeks).toHaveLength(seeks);
  expect(document.querySelectorAll(COVERED)).toHaveLength(0);
  expect(window.__player!.isPlaying()).toBe(true);
});

it.each([1500, 2500].flatMap((lateMs) => [25, 40, 100, 600].map((seekMs) => ({ lateMs, seekMs }))))(
  "aligns a recovered picture once after $lateMs ms with $seekMs ms seek latency",
  async ({ lateMs, seekMs }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { old, next } = film();
    const { pending } = frameProvider([...old, ...next]);
    const initial = window.__player!.seek(1);
    pending.shift()!();
    await initial;
    const stalled = old[0]!;
    stalled.metadataAt(1);
    let error: { code: number } | null = { code: 4 };
    Object.defineProperty(stalled.video, "error", { configurable: true, get: () => error });
    window.__player!.play();
    old[1]!.land();
    await vi.advanceTimersByTimeAsync(0);
    error = null;
    const seeks = stalled.seeks.length;
    for (let elapsed = 0; elapsed < lateMs; elapsed += 25) {
      await vi.advanceTimersByTimeAsync(25);
      window.__player!.getTime();
    }
    expect(window.__player!.getTime()).toBeCloseTo(1 + lateMs / 1000, 2);
    Object.defineProperty(stalled.video, "paused", { configurable: true, value: false });
    stalled.land();
    stalled.video.dispatchEvent(new Event("playing"));
    stalled.presentAt(1 + 1 / 30);
    expect(stalled.seeks).toHaveLength(seeks + 1);
    const target = window.__player!.getTime();
    expect(stalled.seeks.at(-1)).toBeCloseTo(target, 2);
    expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(1);
    for (let elapsed = 0; elapsed < seekMs; elapsed += 25) {
      await vi.advanceTimersByTimeAsync(Math.min(25, seekMs - elapsed));
      window.__player!.getTime();
    }
    expect(window.__player!.getTime() - target).toBeCloseTo(seekMs / 1000, 2);
    stalled.land();
    stalled.presentAt(target + 1 / 30);
    expect(document.querySelectorAll(COVERED)).toHaveLength(0);
    expect(stalled.seeks).toHaveLength(seeks + 1);
    expect(Math.abs(stalled.video.currentTime - window.__player!.getTime())).toBeLessThan(
      Math.max(0.1, seekMs / 1000),
    );
    expect(window.__player!.isPlaying()).toBe(true);
  },
);

it("keeps a paused recovery covered until its static target seek lands", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { old, next } = film();
  const { pending } = frameProvider([...old, ...next]);
  const initial = window.__player!.seek(3);
  pending.shift()!();
  await initial;
  const stalled = old[0]!;
  stalled.metadataAt(3);
  let error: { code: number } | null = { code: 4 };
  Object.defineProperty(stalled.video, "error", { configurable: true, get: () => error });
  window.__player!.play();
  old[1]!.land();
  await vi.advanceTimersByTimeAsync(500);
  expect(window.__player!.isPlaying()).toBe(true);
  window.__hf!.setPausedVideoFrameProvider!(null);
  window.__player!.pause();
  const picture = document.querySelector("[data-hf-preview-video-canvas]");
  expect(picture).not.toBeNull();
  error = null;
  stalled.metadataAt(3);
  stalled.land();
  expect(stalled.video.previousElementSibling).toBe(picture);
  expect(stalled.video.currentTime).toBeCloseTo(3.5, 2);
  stalled.land();
  expect(document.querySelectorAll(COVERED)).toHaveLength(0);
});

it("publishes a late native recovery after a paused fallback wait has settled", async () => {
  resetSeekDispatchState();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { main, old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  const initial = window.__player!.seek(1);
  pending.shift()!();
  await initial;
  vi.mocked(provider.decode).mockRejectedValueOnce(new Error("decoder unavailable"));
  const stalled = window.__player!.seek(6);
  await vi.advanceTimersByTimeAsync(5100);
  await stalled;
  expect(main.time?.()).toBe(1);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(true);
  expect(window.__player!.getTime()).toBe(1);
  const priorSeeks = old[0]!.seeks.length;
  const destinationSeeks = next.map((video) => video.seeks.length);
  old[0]!.reload();
  expect(old[0]!.seeks.length).toBeGreaterThan(priorSeeks);
  expect(next.map((video) => video.seeks.length)).toEqual(destinationSeeks);
  for (const video of next) video.land();
  await Promise.resolve();
  expect(main.time?.()).toBe(6);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(false);
  expect(document.querySelectorAll("canvas, [data-hf-seek-video]")).toHaveLength(0);
});

it("keeps a hold-only snapshot visible while Play awaits decoder suspension", async () => {
  const { next, old } = film();
  const { provider } = frameProvider([...old, ...next]);
  let suspended = () => {};
  provider.suspend = () =>
    new Promise<void>((resolve) => {
      suspended = resolve;
    });
  const seek = window.__player!.seek(6);
  const pictures = [...document.querySelectorAll("canvas")];
  expect(pictures).toHaveLength(2);
  window.__player!.play();
  await seek;
  expect([...document.querySelectorAll("canvas")]).toEqual(pictures);
  suspended();
  await Promise.resolve();
  for (const video of next) video.land();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(window.__player!.isPlaying()).toBe(true);
  expect(document.querySelectorAll("canvas, [data-hf-seek-video]")).toHaveLength(0);
});

it("resumes a pending Play after its frame provider is replaced", async () => {
  const { old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  const initial = window.__player!.seek(1);
  pending.shift()!();
  await initial;
  window.__player!.play();
  window.__hf!.setPausedVideoFrameProvider!({ decode: provider.decode, dispose: vi.fn() });
  pending.shift()!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const video of old) video.land();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(window.__player!.isPlaying()).toBe(true);
  expect(document.querySelectorAll(COVERED)).toHaveLength(0);
});

it("cancels the hard Play deadline when Pause restores provider ownership", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { old, next } = film();
  const { pending } = frameProvider([...old, ...next]);
  const initial = window.__player!.seek(3);
  pending.shift()!();
  await initial;
  window.__player!.play();
  await vi.advanceTimersByTimeAsync(9000);
  window.__player!.pause();
  pending.shift()!();
  await vi.advanceTimersByTimeAsync(20000);
  expect(window.__player!.isPlaying()).toBe(false);
  expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(2);
});

it("bounds a deferred decoder release and ignores its late completion", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  let released = () => {};
  provider.suspend = () =>
    new Promise<void>((resolve) => {
      released = resolve;
    });
  const initial = window.__player!.seek(3);
  pending.shift()!();
  await initial;
  window.__player!.play();
  await vi.advanceTimersByTimeAsync(10000);
  expect(window.__player!.isPlaying()).toBe(true);
  const pictures = [...document.querySelectorAll("[data-hf-preview-video-canvas]")];
  expect(pictures).toHaveLength(2);
  released();
  await Promise.resolve();
  await Promise.resolve();
  expect(window.__player!.isPlaying()).toBe(true);
  expect([...document.querySelectorAll("[data-hf-preview-video-canvas]")]).toEqual(pictures);
});

it("ignores decoder release after Pause cancels a pending Play", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  let released = () => {};
  provider.suspend = () =>
    new Promise<void>((resolve) => {
      released = resolve;
    });
  const initial = window.__player!.seek(3);
  pending.shift()!();
  await initial;
  window.__player!.play();
  await vi.advanceTimersByTimeAsync(9000);
  window.__player!.pause();
  pending.shift()!();
  await Promise.resolve();
  await Promise.resolve();
  const pictures = [...document.querySelectorAll("[data-hf-preview-video-canvas]")];
  const seeks = old.map((video) => video.seeks.length);
  released();
  await Promise.resolve();
  await Promise.resolve();
  expect(old.map((video) => video.seeks.length)).toEqual(seeks);
  await vi.advanceTimersByTimeAsync(1000);
  expect(window.__player!.isPlaying()).toBe(false);
  expect([...document.querySelectorAll("[data-hf-preview-video-canvas]")]).toEqual(pictures);
});

it("does not wait for a video frame from an audio-only video element", async () => {
  const { main, next } = film();
  for (const { video } of next)
    Object.defineProperties(video, {
      readyState: { value: 1, configurable: true },
      videoWidth: { value: 0, configurable: true },
      error: { value: null, configurable: true },
    });
  expect(window.__player!.seek(6)).toBeUndefined();
  expect(main.time?.()).toBe(6);
  window.__player!.play();
  expect(window.__player!.isPlaying()).toBe(true);
});

it("waits for paused decoder suspension before preparing native playback", async () => {
  const { old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  let releaseDecoders = () => {};
  provider.suspend = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        releaseDecoders = resolve;
      }),
  );
  const initial = window.__player!.seek(1);
  pending.shift()!();
  await initial;
  const seeks = old.map((v) => v.seeks.length);
  window.__player!.play();
  expect(provider.suspend).toHaveBeenCalledOnce();
  expect(old.map((v) => v.seeks.length)).toEqual(seeks);
  expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(2);
  releaseDecoders();
  await Promise.resolve();
  for (const video of old) video.land();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(window.__player!.isPlaying()).toBe(true);
});

it("restores paused ownership when Pause cancels an unfinished decoder suspension", async () => {
  const { old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  let releaseDecoders = () => {};
  provider.suspend = () =>
    new Promise<void>((resolve) => {
      releaseDecoders = resolve;
    });
  const initial = window.__player!.seek(1);
  pending.shift()!();
  await initial;
  window.__player!.play();
  window.__player!.pause();
  expect(pending).toHaveLength(1);
  pending.shift()!();
  releaseDecoders();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(window.__player!.isPlaying()).toBe(false);
  expect(
    old.every(({ video }) => Object.hasOwn(video, "currentTime") && video.currentTime === 1),
  ).toBe(true);
});

it("warms the restart destination before Play when paused at the end", async () => {
  const { main, old, next } = film();
  const { pending } = frameProvider([...old, ...next]);
  const landed = window.__player!.seek(10, { settled: true });
  pending.shift()!();
  await landed;
  expect(main.time?.()).toBe(10);
  for (const video of old) video.metadataAt(0);
  const seeks = old.map((v) => v.seeks.length);
  window.__player!.play();
  expect(old.map((v) => v.seeks.length)).toEqual(seeks.map((n) => n + 1));
  expect(window.__player!.isPlaying()).toBe(false);
  for (const video of old) video.land();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(window.__player!.isPlaying()).toBe(true);
  expect(window.__player!.getTime()).toBeLessThan(1);
  expect(old.every(({ video }) => video.style.visibility === "visible")).toBe(true);
});

it("retains a complete paused picture while replacing or removing its frame provider", async () => {
  const { main, old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  const initial = window.__player!.seek(1);
  pending.shift()!();
  await initial;
  const replacement = { decode: provider.decode, dispose: vi.fn() };
  window.__hf!.setPausedVideoFrameProvider!(replacement);
  expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(2);
  pending.shift()!();
  await Promise.resolve();
  await Promise.resolve();
  expect(main.time?.()).toBe(1);
  window.__hf!.setPausedVideoFrameProvider!(null);
  expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(2);
  for (const video of old) video.land();
  await Promise.resolve();
  expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(0);
});

it("retains an in-flight destination when the host replaces its frame provider", async () => {
  const { main, old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  const first = window.__player!.seek(6);
  const picture = document.querySelector("[data-hf-preview-video-canvas]");
  expect(picture).not.toBeNull();
  const replacement = { decode: provider.decode, dispose: vi.fn() };
  window.__hf!.setPausedVideoFrameProvider!(replacement);
  expect(document.querySelector("[data-hf-preview-video-canvas]")).toBe(picture);
  expect(provider.dispose).toHaveBeenCalledTimes(1);
  expect(window.__player!.getTime()).toBe(6);
  pending.shift()!();
  pending.shift()!();
  await first;
  await Promise.resolve();
  expect(main.time?.()).toBe(6);
});

it("loads original source metadata before publishing provider frames used by intrinsic-size effects", async () => {
  const { main, old, next } = film();
  const { pending } = frameProvider([...old, ...next]);
  for (const { video } of next)
    Object.defineProperty(video, "videoWidth", { value: 0, configurable: true });
  const landed = window.__player!.seek(6);
  pending.shift()!();
  await Promise.resolve();
  expect(main.time?.()).toBe(0);
  for (const { video } of next) {
    Object.defineProperty(video, "videoWidth", { value: 64, configurable: true });
    video.dispatchEvent(new Event("loadedmetadata"));
  }
  await landed;
  expect(main.time?.()).toBe(6);
});

it("refines the paused frame once after input settles, then warms native playback", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  const landed = window.__player!.seek(1);
  pending.shift()!();
  await landed;
  await vi.advanceTimersByTimeAsync(120);
  expect(provider.decode).toHaveBeenCalledTimes(2);
  expect(vi.mocked(provider.decode).mock.calls[1]![0].every((request) => request.settled)).toBe(
    true,
  );
  pending.shift()!();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(120);
  expect(old.every(({ video }) => !Object.hasOwn(video, "currentTime"))).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(provider.decode).toHaveBeenCalledTimes(2);
  expect(window.__player!.isPlaying()).toBe(false);
});

it("asks its frame provider and the video for the same last picture at the end of the film", async () => {
  const { old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  const landed = window.__player!.seek(10, { settled: true });
  const asked = vi.mocked(provider.decode).mock.calls[0]![0].map(({ time }) => time);
  pending.shift()!();
  await landed;
  const lastFrame = 5 - 1 / 30;
  expect(asked).toEqual([expect.closeTo(lastFrame, 9), expect.closeTo(lastFrame, 9)]);
  await vi.waitFor(() => expect(next.every(({ seeks }) => seeks.length > 0)).toBe(true));
  for (const { seeks } of next) expect(seeks.at(-1)).toBeCloseTo(lastFrame, 4);
});

it("decodes frame-step seeks at settled quality immediately without a second refinement", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  const landed = window.__player!.seek(1, { settled: true });
  expect(vi.mocked(provider.decode).mock.calls[0]![0].every((request) => request.settled)).toBe(
    true,
  );
  pending.shift()!();
  await landed;
  await vi.advanceTimersByTimeAsync(1000);
  expect(provider.decode).toHaveBeenCalledTimes(1);
  expect(window.__player!.isPlaying()).toBe(false);
});

it("notifies video-driven effects on the committed clock before animation redraw", async () => {
  const proto = HTMLVideoElement.prototype;
  const request = Object.getOwnPropertyDescriptor(proto, "requestVideoFrameCallback");
  const cancel = Object.getOwnPropertyDescriptor(proto, "cancelVideoFrameCallback");
  Object.defineProperties(proto, {
    requestVideoFrameCallback: { value: vi.fn(() => 1), configurable: true, writable: true },
    cancelVideoFrameCallback: { value: vi.fn(), configurable: true, writable: true },
  });
  try {
    const { main, old, next } = film();
    const { pending } = frameProvider([...old, ...next]);
    const notifications: number[] = [];
    old[0]!.video.requestVideoFrameCallback(() => notifications.push(window.__player!.getTime()));
    const original = main.totalTime!;
    main.totalTime = (time?: number) => {
      if (time === 1) expect(notifications).toEqual([1]);
      return original(time);
    };
    const landed = window.__player!.seek(1);
    pending.shift()!();
    await landed;
    expect(notifications).toEqual([1]);
  } finally {
    if (request) Object.defineProperty(proto, "requestVideoFrameCallback", request);
    else Reflect.deleteProperty(proto, "requestVideoFrameCallback");
    if (cancel) Object.defineProperty(proto, "cancelVideoFrameCallback", cancel);
    else Reflect.deleteProperty(proto, "cancelVideoFrameCallback");
  }
});

afterEach(() => {
  window.__hfRuntimeTeardown?.();
  document.querySelector(`meta[name="${STUDIO_PREVIEW_MARK_META}"]`)?.remove();
  for (const style of document.querySelectorAll(
    "style[data-hf-skip-hidden-images], style[data-hf-hidden-clip-contents]",
  ))
    style.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetRuntimeFixtureDom();
});

it("releases a native hold when stop-media cancels its first provider seek", async () => {
  const { old, next } = film();
  const { pending } = frameProvider([...old, ...next]);
  const seek = window.__player!.seek(3);
  expect(document.querySelectorAll("canvas[data-hf-preview-video-canvas]")).toHaveLength(2);
  window.dispatchEvent(
    new MessageEvent("message", {
      source: window,
      data: { source: "hf-parent", type: "control", action: "stop-media" },
    }),
  );
  await seek;
  expect(document.querySelectorAll("canvas[data-hf-preview-video-canvas]")).toHaveLength(0);
  pending.shift()!();
  await Promise.resolve();
  expect(document.querySelectorAll("canvas[data-hf-preview-video-canvas]")).toHaveLength(0);
});

it("keeps the native-only complete picture when Play interrupts an unresolved scrub", async () => {
  const { main, next } = film();
  const seek = window.__player!.seek(6);
  const pictures = [...document.querySelectorAll("canvas")];
  expect(pictures).toHaveLength(2);
  window.__player!.play();
  await seek;
  expect(main.time?.()).toBe(0);
  expect(pictures.every((picture) => picture.isConnected)).toBe(true);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(true);
  next[0]!.land();
  expect(main.time?.()).toBe(0);
  next[1]!.land();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(main.time?.()).toBe(6);
  expect(window.__player!.isPlaying()).toBe(true);
  expect(window.__player!.getTime()).toBeGreaterThanOrEqual(6);
  expect(document.querySelectorAll("canvas")).toHaveLength(0);
});

it("wakes an idle iOS video at metadata for a paused seek to the last frame", async () => {
  const { next } = safariPlayerFilm(true);
  const idle = next[0]!;
  const loading = next[1]!;
  vi.mocked(idle.video.load).mockImplementation(() => {
    expect(loadedByRuntime(idle.video)).toBe(true);
  });
  for (const clip of next) clip.metadataAt(0);
  Object.defineProperty(idle.video, "networkState", { value: 1 });
  const seek = window.__player!.seek(10);
  expect(idle.seeks).toEqual([]);
  expect(idle.video.load).toHaveBeenCalledTimes(1);
  expect(loadedByRuntime(idle.video)).toBe(false);
  expect(loading.video.load).not.toHaveBeenCalled();
  Object.defineProperty(loading.video, "networkState", { value: 1 });
  loading.video.dispatchEvent(new Event("suspend"));
  expect(loading.video.load).toHaveBeenCalledTimes(1);
  idle.reload();
  idle.video.dispatchEvent(new Event("suspend"));
  expect(idle.video.load).toHaveBeenCalledTimes(1);
  idle.video.src = "/replacement.mp4";
  idle.reload();
  idle.video.dispatchEvent(new Event("suspend"));
  expect(idle.video.load).toHaveBeenCalledTimes(2);
  for (const clip of next) {
    clip.presentAt(0);
    clip.video.dispatchEvent(new Event("loadeddata"));
    expect(clip.seeks.at(-1)).toBeCloseTo(5 - 1 / 30, 4);
    clip.land();
  }
  await seek;
  expect(window.__player!.getTime()).toBe(10);
});

it("wakes an idle iOS video for a paused seek also when the page calls it ready", async () => {
  const { next } = safariPlayerFilm(true);
  for (const { video, metadataAt } of next) {
    metadataAt(0);
    Object.defineProperty(video, "networkState", { value: 1 });
    Object.assign(video, { browserReadyState: 1 });
    Object.defineProperty(video, "readyState", { value: 4, configurable: true });
  }
  void window.__player!.seek(10);
  for (const { video, seeks } of next) {
    expect(seeks).toEqual([]);
    expect(video.load).toHaveBeenCalledTimes(1);
  }
});

it("holds a paused jump on iOS for clips still loading, also when the page calls them ready", async () => {
  const { next } = safariPlayerFilm(true);
  for (const { video, reload } of next) {
    reload();
    Object.assign(video, { browserReadyState: 0 });
    Object.defineProperty(video, "readyState", { value: 4, configurable: true });
    Object.defineProperty(video, "videoWidth", { value: 0, configurable: true });
  }
  let landed = false;
  void window.__player!.seek(10).then(() => (landed = true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(landed).toBe(false);
  for (const { video, seeks } of next) {
    Object.assign(video, { browserReadyState: 1 });
    Object.defineProperty(video, "videoWidth", { value: 640, configurable: true });
    Object.defineProperty(video, "networkState", { value: 1, configurable: true });
    video.dispatchEvent(new Event("loadedmetadata"));
    expect(video.load).toHaveBeenCalledTimes(1);
    expect(seeks).toEqual([]);
  }
});

it("lands a paused jump when the browser has the picture, though the page calls the video not ready", async () => {
  const { next } = film();
  let landed = false;
  void window.__player!.seek(10).then(() => (landed = true));
  for (const clip of next) {
    clip.land();
    Object.assign(clip.video, { browserReadyState: 4 });
    Object.defineProperty(clip.video, "readyState", { value: 1, configurable: true });
  }
  await vi.waitFor(() => expect(landed).toBe(true), { timeout: 500 });
});

it("stops waking idle iOS videos when a load handler switches clips", async () => {
  const { old, next, main } = safariPlayerFilm(true);
  for (const clip of next) {
    clip.metadataAt(0);
    Object.defineProperty(clip.video, "networkState", { value: 1 });
  }
  vi.mocked(next[0]!.video.load).mockImplementationOnce(() => {
    void window.__player!.seek(1);
  });
  const seek = window.__player!.seek(10);
  expect(next[0]!.video.load).toHaveBeenCalledTimes(1);
  expect(next[1]!.video.load).not.toHaveBeenCalled();
  for (const clip of old) clip.land();
  await seek;
  expect(main.time?.()).toBe(1);
});

it.each(["landed", "seeking", "waiting"])(
  "uses the latest iOS target when returning to a clip with the first seek %s",
  async (arrival) => {
    const { old, next } = safariPlayerFilm(true);
    const idle = next[0]!;
    idle.metadataAt(0);
    Object.defineProperty(idle.video, "networkState", { value: 1 });
    const first = window.__player!.seek(10);
    expect(idle.video.load).toHaveBeenCalledTimes(1);
    const back = window.__player!.seek(1);
    for (const clip of old) clip.land();
    await Promise.all([first, back]);
    expect(window.__player!.getTime()).toBe(1);
    idle.video.dispatchEvent(new Event("suspend"));
    expect(idle.video.load).toHaveBeenCalledTimes(1);
    const deliver = () => {
      idle.presentAt(0);
      idle.video.dispatchEvent(new Event("loadeddata"));
    };
    if (arrival !== "waiting") {
      deliver();
      if (arrival === "landed") idle.land();
      expect(window.__player!.getTime()).toBe(1);
    }
    const latest = window.__player!.seek(7);
    next[1]!.presentAt(0);
    next[1]!.video.dispatchEvent(new Event("loadeddata"));
    if (arrival === "waiting") deliver();
    if (arrival === "seeking") idle.land();
    expect(idle.seeks.at(-1)).toBeCloseTo(2);
    for (const clip of next) clip.land();
    await latest;
    expect(window.__player!.getTime()).toBe(7);
  },
);

function safariPlayerFilm(ios = false) {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    (ios ? "iPhone " : "") + "AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15",
  );
  const frame = document.createElement("iframe");
  frame.setAttribute(PLAYER_FRAME_ATTR, "");
  vi.spyOn(window, "frameElement", "get").mockReturnValue(frame);
  return film(false, false);
}

it("keeps pending-seek Play synchronous in an unmarked Safari player frame", () => {
  const { main, next } = safariPlayerFilm();
  void window.__player!.seek(6);
  expect(main.time?.()).toBe(0);
  window.__player!.play();
  expect(main.time?.()).toBe(6);
  expect(next.some(({ video }) => vi.mocked(video.play).mock.calls.length > 0)).toBe(true);
});

it.each([
  [
    "Chrome",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
  ],
  ["Firefox", "Mozilla/5.0 (X11; Linux x86_64; rv:160.0) Gecko/20100101 Firefox/160.0"],
])(
  "moves the playhead at once on a paused seek in a %s player frame, with no picture held",
  (_, userAgent) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    const frame = document.createElement("iframe");
    frame.setAttribute(PLAYER_FRAME_ATTR, "");
    vi.spyOn(window, "frameElement", "get").mockReturnValue(frame);
    const { main } = film(false, false);
    void window.__player!.seek(6);
    expect(main.time?.()).toBe(6);
    expect(document.querySelectorAll("canvas")).toHaveLength(0);
    expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(false);
  },
);

function playerAtSecondClip() {
  const frame = document.createElement("iframe");
  frame.setAttribute(PLAYER_FRAME_ATTR, "");
  vi.spyOn(window, "frameElement", "get").mockReturnValue(frame);
  const { main, old, next } = film(false, false);
  void window.__player!.seek(6);
  for (const video of next) video.land();
  for (const video of old) video.metadataAt(3);
  return { main, old, next };
}

it("holds the picture when a standalone player returns to a released video", async () => {
  const { main, old } = playerAtSecondClip();
  const returned = window.__player!.seek(0);
  expect(main.time?.()).toBe(6);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(true);
  old[0]!.land();
  expect(main.time?.()).toBe(6);
  old[1]!.land();
  await returned;
  expect(main.time?.()).toBe(0);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(false);
});

it("holds a returning picture when Play immediately follows seek", async () => {
  const { main, old } = playerAtSecondClip();
  void window.__player!.seek(0);
  window.__player!.play();
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(true);
  expect(main.time?.()).toBe(6);
  for (const video of old) video.land();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(false);
  expect(window.__player!.isPlaying()).toBe(true);
  expect(main.time?.()).toBe(0);
});

it("holds the picture when reversing a pending return seek", async () => {
  const { main, old, next } = playerAtSecondClip();
  void window.__player!.seek(0);
  for (const video of next) video.metadataAt(3);
  const reversed = window.__player!.seek(6);
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(true);
  expect(main.time?.()).toBe(6);
  for (const video of old) video.land();
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(true);
  for (const video of next) video.land();
  await reversed;
  expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(false);
  expect(window.__player!.isPlaying()).toBe(false);
  expect(main.time?.()).toBe(6);
});

it("retains an explicit unmarked provider handoff before its first picture", async () => {
  const { main, old, next } = safariPlayerFilm();
  for (const video of old) video.metadataAt(0);
  const { pending } = frameProvider([...old, ...next]);
  const seeking = window.__player!.seek(6);
  window.__player!.play();
  expect(main.time?.()).toBe(0);
  expect(window.__player!.isPlaying()).toBe(false);
  for (const video of next) video.land();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(window.__player!.isPlaying()).toBe(true);
  pending.shift()!();
  await seeking;
  expect(main.time?.()).toBe(6);
});

it("forwards drag vs commit seekMode and quantized display maxWidth through paused frame asks", async () => {
  const { old, next } = film();
  const { provider, pending } = frameProvider([...old, ...next]);
  const decodeSpy = vi.spyOn(provider, "decode");

  // Bridge set-display-scale sets the runtime's display scale for maxWidth quantization.
  Object.defineProperty(document.documentElement, "clientWidth", {
    value: 1920,
    configurable: true,
  });
  Object.defineProperty(document.documentElement, "clientHeight", {
    value: 1080,
    configurable: true,
  });
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { source: "hf-parent", type: "control", action: "set-display-scale", scale: 0.5 },
      source: window.parent,
    }),
  );

  // Unsealed drag seek ({ settled: false }) forwards seekMode: "drag" and quantized maxWidth.
  const dragSeek = window.__player!.seek(1, { settled: false });
  expect(decodeSpy).toHaveBeenCalledTimes(1);
  expect(decodeSpy.mock.calls[0]![0][0]).toMatchObject({
    seekMode: "drag",
    maxWidth: 1024,
  });
  pending.shift()!();
  await dragSeek;

  // Unsealed settled release ({ settled: true }) forwards seekMode: "commit".
  const commitSeek = window.__player!.seek(1.5, { settled: true });
  expect(decodeSpy).toHaveBeenCalledTimes(2);
  expect(decodeSpy.mock.calls[1]![0][0]).toMatchObject({
    seekMode: "commit",
    maxWidth: 1024,
  });
  pending.shift()!();
  await commitSeek;

  // Sealed bridge postMessage seek with seekMode: "drag" forwards seekMode: "drag",
  // and a commit seek supersedes an in-flight drag instead of coalescing into drag.
  window.dispatchEvent(
    new MessageEvent("message", {
      data: {
        source: "hf-parent",
        type: "control",
        action: "seek",
        timeSeconds: 2,
        seekMode: "drag",
      },
      source: window.parent,
    }),
  );
  expect(decodeSpy).toHaveBeenCalledTimes(3);
  expect(decodeSpy.mock.calls[2]![0][0]).toMatchObject({ seekMode: "drag" });

  window.dispatchEvent(
    new MessageEvent("message", {
      data: {
        source: "hf-parent",
        type: "control",
        action: "seek",
        timeSeconds: 2.2,
        seekMode: "commit",
      },
      source: window.parent,
    }),
  );
  expect(decodeSpy).toHaveBeenCalledTimes(4);
  expect(decodeSpy.mock.calls[3]![0][0]).toMatchObject({ seekMode: "commit" });
  pending.pop()!();
});

function pausedIOSFilm(opaque = false) {
  const film = safariPlayerFilm(true);
  const context = document.createElement("canvas").getContext("2d")!;
  context.getImageData = vi.fn(
    () => ({ data: [0, 0, 0, opaque ? 255 : 0] }) as unknown as ImageData,
  );
  for (const { video } of [...film.old, ...film.next]) video.style.position = "absolute";
  let sequence = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.mocked(window.requestAnimationFrame).mockImplementation((fn) => {
    frames.set(++sequence, fn);
    return sequence;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  const awaitingPaint = new Map<number, () => void>();
  for (const { video } of film.next) {
    video.requestVideoFrameCallback = (report) => {
      awaitingPaint.set(++sequence, () => report(0, {} as VideoFrameCallbackMetadata));
      return sequence;
    };
    video.cancelVideoFrameCallback = (id) => void awaitingPaint.delete(id);
  }
  const reportPainted = () => {
    for (const [id, report] of [...awaitingPaint]) {
      awaitingPaint.delete(id);
      report();
    }
  };
  const tick = () => {
    for (const id of [...frames.keys()]) {
      const fn = frames.get(id);
      frames.delete(id);
      fn?.(performance.now());
    }
  };
  const paint = () => {
    reportPainted();
    for (let i = 0; i < 3; i++) tick();
  };
  return { ...film, paint, tick, reportPainted };
}

function pauseFilm(old: ReturnType<typeof pausedIOSFilm>["old"], paint: () => void) {
  window.__player!.play();
  window.__player!.pause();
  old.forEach((v) => v.land());
  paint();
}

function pixelFilm() {
  const film = pausedIOSFilm();
  const pixels = new WeakMap<HTMLCanvasElement, number | undefined>();
  let blank = false;
  let unreadable = false;
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(
    function (this: HTMLCanvasElement) {
      return {
        drawImage: (source: HTMLCanvasElement | HTMLVideoElement) =>
          pixels.set(
            this,
            source instanceof HTMLVideoElement
              ? blank
                ? undefined
                : source.currentTime
              : pixels.get(source),
          ),
        getImageData: () => {
          if (unreadable) throw new DOMException("tainted", "SecurityError");
          return { data: [0, 0, 0, pixels.get(this) === undefined ? 0 : 255] };
        },
      } as unknown as CanvasRenderingContext2D;
    },
  );
  return {
    ...film,
    failRead: () => {
      unreadable = true;
    },
    blank: (value: boolean) => {
      blank = value;
    },
    pixel: (video: HTMLVideoElement) =>
      pixels.get(video.previousElementSibling as HTMLCanvasElement),
  };
}

it.each(["blank", "readback", "transparent"])(
  "recovers from delayed %s failure without another seek",
  async (failure) => {
    const { old, paint, tick, pixel, blank, failRead } = pixelFilm();
    pauseFilm(old, paint);
    const video = old[0]!.video;
    const previous = pixel(video);
    const first = window.__player!.seek(0.1);
    old.forEach((v) => v.land());
    await first;
    if (failure !== "readback") blank(true);
    else failRead();
    tick();
    tick();
    expect(pixel(video)).toBe(previous);
    blank(failure === "transparent");
    tick();
    if (failure === "transparent") expect(pixel(video)).toBeUndefined();
    else expect(pixel(video)).toBeCloseTo(0.1);
  },
);

it("retries a readable empty backing on an intermediate iOS landing", async () => {
  const { old, paint, pixel, blank } = pixelFilm();
  blank(true);
  pauseFilm(old, paint);
  const first = window.__player!.seek(0.1);
  const next = window.__player!.seek(0.2);
  for (const { video } of old) expect(pixel(video)).toBeUndefined();
  blank(false);
  old.forEach((v) => v.land());
  for (const { video } of old) expect(pixel(video)).toBeCloseTo(0.1);
  old.forEach((v) => v.land());
  await Promise.all([first, next]);
  paint();
  for (const { video } of old) expect(pixel(video)).toBeCloseTo(0.2);
});

it.each([true, false])("handles exchanged backing sizes (grow first %s)", async (grow) => {
  const { old, paint } = pausedIOSFilm(true);
  const size = (first: boolean) =>
    old.forEach(({ video }, i) =>
      Object.defineProperties(video, {
        videoWidth: { value: 4096, configurable: true },
        videoHeight: { value: first === (i === 0) ? 2048 : 6144, configurable: true },
      }),
    );
  size(grow);
  pauseFilm(old, paint);
  const step = window.__player!.seek(0.1);
  size(!grow);
  old.forEach((v) => v.land());
  await step;
  paint();
  for (const { video } of old)
    expect((video.previousElementSibling as HTMLCanvasElement)?.height).toBe(video.videoHeight);
});

it.each(["seek", "pause"])(
  "keeps a single picture behind each paused iOS video after %s",
  async (action) => {
    const { old, next, drawImage, paint } = pausedIOSFilm();
    if (action === "seek") {
      next.forEach((v) => v.presentAt(0));
      const landed = window.__player!.seek(6);
      next.forEach((v) => v.land());
      await landed;
    } else {
      window.__player!.play();
      window.__player!.pause();
      old.forEach((v) => v.land());
    }
    drawImage.mockClear();
    paint();
    expect(drawImage).toHaveBeenCalledTimes(2);
    for (const { video } of action === "seek" ? next : old) {
      expect(video.previousElementSibling).toBeInstanceOf(HTMLCanvasElement);
      expect(getComputedStyle(video).visibility).not.toBe("hidden");
    }
    document.dispatchEvent(new Event("visibilitychange"));
    expect(document.querySelectorAll("canvas")).toHaveLength(2);
    window.__player!.play();
    expect(document.querySelectorAll("canvas")).toHaveLength(0);
  },
);

it.each(["stop-media", "set-native-media-sync-disabled"])(
  "retires a pending iOS picture when the parent cancels with %s",
  async (action) => {
    const { old, paint, drawImage } = pausedIOSFilm();
    pauseFilm(old, paint);
    const step = window.__player!.seek(0.1);
    expect(document.querySelectorAll("canvas")).toHaveLength(2);
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { source: "hf-parent", type: "control", action, disabled: true },
      }),
    );
    await step;
    drawImage.mockClear();
    old.forEach((v) => v.land());
    paint();
    expect(drawImage).not.toHaveBeenCalled();
    expect(document.querySelectorAll("canvas")).toHaveLength(0);
  },
);

it("keeps watching a paused iOS picture after a slow step times out", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { old, paint, drawImage } = pausedIOSFilm();
  pauseFilm(old, paint);
  const step = window.__player!.seek(0.1);
  await vi.advanceTimersByTimeAsync(5100);
  await step;
  expect(document.querySelectorAll("canvas")).toHaveLength(2);
  old.forEach(({ video }) => video.dispatchEvent(new Event("seeking")));
  expect(document.querySelectorAll("canvas")).toHaveLength(2);
  const drawn: [HTMLVideoElement, number][] = [];
  drawImage.mockImplementation((video: HTMLVideoElement) => drawn.push([video, video.currentTime]));
  old.forEach((v) => v.land());
  paint();
  expect(drawn).toEqual(old.map(({ video }) => [video, expect.closeTo(0.1, 3)]));
  expect(document.querySelectorAll("canvas")).toHaveLength(2);
});

it.each(["transparent", "tainted"])("keeps the native layer for a %s WebKit picture", (kind) => {
  const { old, paint } = pausedIOSFilm();
  pauseFilm(old, paint);
  if (kind === "tainted") {
    const context = document.createElement("canvas").getContext("2d")!;
    vi.mocked(context.getImageData).mockImplementation(() => {
      throw new DOMException("tainted", "SecurityError");
    });
  }
  void window.__player!.seek(0.1);
  expect(old[0]!.video.hasAttribute("data-hf-seek-video")).toBe(false);
  expect(getComputedStyle(old[0]!.video).visibility).not.toBe("hidden");
});

it.each([
  [false, false],
  [true, false],
  [true, true],
])(
  "follows a paused iOS move until removal (pending %s, verified %s)",
  async (pending, verified) => {
    const { old, paint } = pausedIOSFilm(verified);
    pauseFilm(old, paint);
    const video = old[0]!.video;
    const picture = video.previousElementSibling as HTMLCanvasElement;
    const parent = document.createElement("div");
    video.after(parent);
    const step = window.__player!.seek(0.1);
    parent.append(video);
    if (pending) {
      await Promise.resolve();
      expect(video.previousElementSibling).toBe(picture);
    }
    old.forEach((v) => v.land());
    await step;
    paint();
    expect(video.previousElementSibling).toBe(picture);
    video.remove();
    await Promise.resolve();
    expect(picture.isConnected).toBe(false);
    expect(picture.width).toBe(0);
  },
);

it.each([false, true, "retry"])(
  "retires late iOS recovery if stop-media follows timeout (landed %s)",
  async (landed) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { old, paint, tick, drawImage } = pausedIOSFilm(true);
    pauseFilm(old, paint);
    const step = window.__player!.seek(0.1);
    await vi.advanceTimersByTimeAsync(5100);
    await step;
    if (landed) old.forEach((v) => v.land());
    if (landed === "retry") {
      drawImage.mockImplementation(() => {
        throw new Error("failed capture");
      });
      tick();
      tick();
    }
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { source: "hf-parent", type: "control", action: "stop-media" },
      }),
    );
    drawImage.mockClear();
    old.forEach((v) => v.land());
    paint();
    expect(drawImage).not.toHaveBeenCalled();
    expect(document.querySelectorAll("canvas")).toHaveLength(0);
  },
);

it("refreshes both verified iOS pictures when no staging surface fits", async () => {
  const { old, paint, drawImage } = pausedIOSFilm(true);
  for (const { video } of old)
    Object.defineProperties(video, {
      videoWidth: { value: 4096, configurable: true },
      videoHeight: { value: 4096, configurable: true },
    });
  pauseFilm(old, paint);
  const first = window.__player!.seek(0.1);
  for (const { video } of old) expect(video.hasAttribute("data-hf-seek-video")).toBe(true);
  old.forEach((v) => v.land());
  await first;
  drawImage.mockClear();
  paint();
  for (const { video } of old) expect(drawImage).toHaveBeenCalledWith(video, 0, 0);
  const next = window.__player!.seek(0.2);
  for (const { video } of old) expect(video.hasAttribute("data-hf-seek-video")).toBe(true);
  old.forEach((v) => v.land());
  await next;
});

it("retires verified iOS pictures before the first paint of a partly transparent frame", async () => {
  const { old, paint, tick } = pausedIOSFilm(true);
  pauseFilm(old, paint);
  const first = window.__player!.seek(0.1);
  old.forEach((v) => v.land());
  await first;
  const context = document.createElement("canvas").getContext("2d")!;
  vi.mocked(context.getImageData).mockImplementation(
    () => ({ data: [0, 0, 0, 255, 0, 0, 0, 0] }) as unknown as ImageData,
  );
  tick();
  expect(document.querySelectorAll("canvas")).toHaveLength(0);
  for (const { video } of old) expect(video.hasAttribute("data-hf-seek-video")).toBe(false);
});

it("recovers an empty cached iOS picture once the video becomes readable", async () => {
  const { old, paint } = pausedIOSFilm(true);
  pauseFilm(old, paint);
  const video = old[0]!.video;
  const picture = video.previousElementSibling as HTMLCanvasElement;
  vi.mocked(picture.getContext("2d")!.getImageData).mockReturnValueOnce({
    data: [0, 0, 0, 0],
  } as unknown as ImageData);
  const step = window.__player!.seek(0.1);
  expect(video.hasAttribute("data-hf-seek-video")).toBe(true);
  expect(video.previousElementSibling).toBe(picture);
  old.forEach((v) => v.land());
  await step;
});

it("keeps verified pixels through a blank WebKit draw on a rapid step", async () => {
  const { old, paint, drawImage } = pausedIOSFilm(true);
  pauseFilm(old, paint);
  const video = old[0]!.video;
  const picture = video.previousElementSibling as HTMLCanvasElement;
  const step = window.__player!.seek(0.1);
  old.forEach((v) => v.land());
  await step;
  const context = picture.getContext("2d")!;
  const overwrite = vi.fn();
  Object.defineProperty(picture, "getContext", {
    value: () => ({
      ...context,
      drawImage: overwrite,
    }),
  });
  vi.mocked(context.getImageData).mockImplementation(
    (_x, _y, w) =>
      ({
        data: [
          0,
          0,
          0,
          w === 8 && drawImage.mock.lastCall?.[0] instanceof HTMLVideoElement ? 255 : 0,
        ],
      }) as unknown as ImageData,
  );
  drawImage.mockClear();
  const next = window.__player!.seek(0.2);
  expect(drawImage).toHaveBeenCalledWith(video, 0, 0);
  expect(overwrite).not.toHaveBeenCalled();
  expect(video.previousElementSibling).toBe(picture);
  expect(video.hasAttribute("data-hf-seek-video")).toBe(false);
  old.forEach((v) => v.land());
  await next;
});

it("retires a hidden or translucent backing before an iOS step can paint", async () => {
  const { old, paint } = pausedIOSFilm();
  pauseFilm(old, paint);
  const pictures = old.map(({ video }) => video.previousElementSibling as HTMLCanvasElement);
  old[0]!.video.style.visibility = "hidden";
  old[1]!.video.style.opacity = "0.4";
  const step = window.__player!.seek(0.1);
  for (const picture of pictures) expect(picture.isConnected).toBe(false);
  old.forEach((v) => v.land());
  await step;
});

it("retires an external seek even when a paused iOS video moves in the same task", async () => {
  const { old, paint } = pausedIOSFilm();
  pauseFilm(old, paint);
  const video = old[0]!.video;
  const picture = video.previousElementSibling as HTMLCanvasElement;
  const parent = document.createElement("div");
  video.after(parent);
  video.currentTime = 0.5;
  parent.append(video);
  await Promise.resolve();
  video.dispatchEvent(new Event("seeking"));
  expect(picture.isConnected).toBe(false);
});

it("leaves a verified foreign picture intact if readback becomes unavailable", async () => {
  const { old, paint, drawImage } = pausedIOSFilm(true);
  const video = old[0]!.video;
  Object.defineProperty(video, "currentSrc", {
    configurable: true,
    value: "https://other.example/clip.mp4",
  });
  video.crossOrigin = "anonymous";
  pauseFilm(old, paint);
  const picture = video.previousElementSibling;
  const first = window.__player!.seek(0.1);
  old.forEach((v) => v.land());
  await first;
  video.removeAttribute("crossorigin");
  drawImage.mockClear();
  const next = window.__player!.seek(0.2);
  expect(drawImage).not.toHaveBeenCalledWith(video, 0, 0);
  expect(video.previousElementSibling).toBe(picture);
  expect(video.hasAttribute("data-hf-seek-video")).toBe(false);
  old.forEach((v) => v.land());
  await next;
});

it("restores a detached borrowed iOS picture during a step", async () => {
  const { old, paint } = pausedIOSFilm(true);
  pauseFilm(old, paint);
  const video = old[0]!.video;
  const picture = video.previousElementSibling!;
  const step = window.__player!.seek(0.1);
  expect(video.hasAttribute("data-hf-seek-video")).toBe(true);
  picture.remove();
  await Promise.resolve();
  expect(video.previousElementSibling).toBe(picture);
  old.forEach((v) => v.land());
  await step;
  expect(video.hasAttribute("data-hf-seek-video")).toBe(false);
});

it.each([true, false])(
  "keeps verified pixels through a failed iOS resolution change (rapid %s)",
  async (rapid) => {
    const { old, paint, drawImage } = pausedIOSFilm(true);
    pauseFilm(old, paint);
    const video = old[0]!.video;
    const picture = video.previousElementSibling as HTMLCanvasElement;
    const step = window.__player!.seek(0.1);
    video.style.objectFit = "contain";
    Object.defineProperties(video, {
      videoWidth: { value: 36, configurable: true },
      videoHeight: { value: 64, configurable: true },
    });
    old.forEach((v) => v.land());
    await step;
    drawImage.mockImplementation((el: unknown) => {
      if (el === video) throw new Error("no pixels");
    });
    if (!rapid) paint();
    expect(picture.style.visibility).toBe("hidden");
    const next = window.__player!.seek(0.2);
    expect(picture.isConnected).toBe(true);
    expect(picture.width).toBe(64);
    expect(video.hasAttribute("data-hf-seek-video")).toBe(false);
    drawImage.mockReset();
    old.forEach((v) => v.land());
    await next;
    paint();
    const replacement = video.previousElementSibling as HTMLCanvasElement;
    expect([replacement.width, replacement.height]).toEqual([36, 64]);
    expect(replacement.style.objectFit).toBe("contain");
    expect(replacement.style.visibility).not.toBe("hidden");
    expect(picture.width).toBe(0);
  },
);

it("repositions a paused iOS picture after a sibling arrives during a step", async () => {
  const { old, paint, drawImage } = pausedIOSFilm(true);
  pauseFilm(old, paint);
  const video = old[0]!.video;
  const picture = video.previousElementSibling;
  const step = window.__player!.seek(0.1);
  video.before(document.createElement("span"));
  await Promise.resolve();
  old.forEach((v) => v.land());
  await step;
  expect(video.previousElementSibling).toBe(picture);
  drawImage.mockClear();
  paint();
  expect(drawImage).toHaveBeenCalledWith(video, 0, 0);
});

it("keeps the verified seek hold if the outgoing iOS video unloads", async () => {
  const { old, next, paint } = pausedIOSFilm(true);
  pauseFilm(old, paint);
  next.forEach((v) => v.presentAt(0));
  const cut = window.__player!.seek(6);
  expect(document.querySelectorAll("canvas")).toHaveLength(2);
  old.forEach((v) => v.video.dispatchEvent(new Event("emptied")));
  expect(document.querySelectorAll("canvas")).toHaveLength(2);
  next.forEach((v) => v.land());
  await cut;
  expect(document.querySelectorAll("canvas")).toHaveLength(2);
  paint();
  for (const { video } of old)
    expect(video.previousElementSibling).not.toBeInstanceOf(HTMLCanvasElement);
});

describe("in WebKit, which reports a seek before it paints, a cut on iOS", () => {
  const pictureOf = ({ video }: { video: HTMLVideoElement }) =>
    video.previousElementSibling instanceof HTMLCanvasElement;
  const cutToNext = async (oldPosition = "absolute") => {
    const shown = pausedIOSFilm(true);
    for (const { video } of shown.old) video.style.position = oldPosition;
    pauseFilm(shown.old, shown.paint);
    shown.next.forEach((v) => v.presentAt(0));
    const cut = window.__player!.seek(6);
    shown.next.forEach((v) => v.land());
    await cut;
    return shown;
  };

  // fails without the fix: the old picture went as soon as the new clip had landed, and the screen was black.
  it("keeps the old picture until every new clip has painted", async () => {
    const { old, next, tick, reportPainted } = await cutToNext();
    for (const { video } of next) expect(video.style.visibility).toBe("visible");
    for (let i = 0; i < 4; i++) tick();
    expect(old.map(pictureOf)).toEqual([true, true]);
    expect(old.map(({ video }) => video.hasAttribute("data-hf-seek-video"))).toEqual([
      false,
      false,
    ]);
    reportPainted();
    tick();
    expect(old.map(pictureOf)).toEqual([false, false]);
  });

  it("pins every old picture where it stood when its video is part of the page's flow", async () => {
    const placeWhileBothAreHeld = (px: number) =>
      function (this: HTMLElement) {
        const held = document.querySelectorAll("[data-hf-seek-video]").length;
        return this instanceof HTMLCanvasElement && held === 2 ? px : px + 5;
      };
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(
      placeWhileBothAreHeld(40),
    );
    vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(
      placeWhileBothAreHeld(20),
    );
    const { old } = await cutToNext("relative");
    for (const { video } of old) {
      const { position, top, left } = (video.previousElementSibling as HTMLCanvasElement).style;
      expect([position, top, left]).toEqual(["absolute", "40px", "20px"]);
    }
  });

  const playOverCut = async (nextClip: "loaded" | "without data") => {
    let nowMs = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    const { clips, rafs } = playerLoopFilm(
      "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/26.0 Mobile Safari/604.1",
    );
    const [old, next] = [clips[0]!, clips[1]!];
    const painted: (() => void)[] = [];
    next.video.requestVideoFrameCallback = (report) =>
      painted.push(() => report(nowMs, {} as VideoFrameCallbackMetadata));
    void window.__player!.seek(2.98);
    old.land();
    window.__player!.play();
    await Promise.resolve();
    old.land();
    if (nextClip === "loaded") next.presentAt(0);
    const step = () => {
      nowMs += 16;
      for (const cb of rafs.splice(0)) cb(nowMs);
    };
    for (let i = 0; i < 8 && next.video.style.visibility !== "visible"; i++) step();
    expect(next.video.style.visibility).toBe("visible");
    expect(pictureOf(old)).toBe(true);
    return {
      old,
      next,
      step,
      reportPainted: () => painted.splice(0).forEach((report) => report()),
    };
  };

  // fails without the fix: Play over a cut hid the old clip before the next one had painted.
  it("keeps the old picture in Play over the cut too", async () => {
    const { old, step, reportPainted } = await playOverCut("loaded");
    reportPainted();
    step();
    expect(pictureOf(old)).toBe(false);
  });

  it("keeps the old picture while the new clip has no data, then 250 ms at most", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { old, next } = await playOverCut("without data");
    await vi.advanceTimersByTimeAsync(3000);
    expect(pictureOf(old)).toBe(true);
    next.presentAt(0);
    next.video.dispatchEvent(new Event("loadeddata"));
    expect(
      next.seeks.at(-1),
      "one seek, so Safari never shows its first picture again",
    ).toBeLessThan(0.001);
    await vi.advanceTimersByTimeAsync(1000);
    expect(pictureOf(old), "the seek has not landed").toBe(true);
    next.land();
    await vi.advanceTimersByTimeAsync(249);
    expect(pictureOf(old)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(pictureOf(old)).toBe(false);
  });

  it("lets go of the old picture 250 ms after the new clip fails to load", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { old, next } = await playOverCut("without data");
    Object.defineProperty(next.video, "error", { value: { code: 4 }, configurable: true });
    next.video.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(249);
    expect(pictureOf(old)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(pictureOf(old)).toBe(false);
  });

  it("keeps the old picture as long as the film waits, and 250 ms once it runs on without the clip", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { old, step } = await playOverCut("without data");
    const cutAt = window.__player!.getTime();
    await vi.advanceTimersByTimeAsync(9000);
    expect(pictureOf(old)).toBe(true);
    for (let i = 0; i < 700 && window.__player!.getTime() <= cutAt; i++) step();
    expect(window.__player!.getTime()).toBeGreaterThan(cutAt);
    await vi.advanceTimersByTimeAsync(249);
    expect(pictureOf(old)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(pictureOf(old)).toBe(false);
  });

  it("lets go of the old picture 8 s into a pause when the new clip never loads", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { old } = await playOverCut("without data");
    window.__player!.pause();
    await vi.advanceTimersByTimeAsync(7999);
    expect(pictureOf(old)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(pictureOf(old)).toBe(false);
  });

  it("lets go of the old picture after 250 ms when a new clip never reports", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { old } = await cutToNext();
    await vi.advanceTimersByTimeAsync(249);
    expect(old.map(pictureOf)).toEqual([true, true]);
    await vi.advanceTimersByTimeAsync(1);
    expect(old.map(pictureOf)).toEqual([false, false]);
  });

  it("drops the old picture at once when the next jump lands", async () => {
    const { old, next } = await cutToNext();
    const step = window.__player!.seek(6.5);
    next.forEach((v) => v.land());
    await step;
    expect(old.map(pictureOf)).toEqual([false, false]);
  });
});

it("skips readback for foreign iOS videos without crossorigin", async () => {
  const { old, paint, drawImage } = pausedIOSFilm(true);
  for (const { video } of old)
    Object.defineProperty(video, "currentSrc", {
      configurable: true,
      value: "https://other.example/clip.mp4",
    });
  pauseFilm(old, paint);
  const context = document.createElement("canvas").getContext("2d")!;
  vi.mocked(context.getImageData).mockClear();
  const picture = old[0]!.video.previousElementSibling;
  drawImage.mockClear();
  const step = window.__player!.seek(0.1);
  const next = window.__player!.seek(0.2);
  old.forEach((v) => v.land());
  expect(old[0]!.video.previousElementSibling).toBe(picture);
  expect(drawImage).not.toHaveBeenCalled();
  expect(context.getImageData).not.toHaveBeenCalled();
  for (const { video } of old) expect(video.hasAttribute("data-hf-seek-video")).toBe(false);
  old.forEach((v) => v.land());
  await Promise.all([step, next]);
  paint();
  expect(drawImage).toHaveBeenCalledTimes(2);
  expect(context.getImageData).not.toHaveBeenCalled();
});

it.each([true, false])(
  "retries a failed iOS redraw and hides native video only on success (%s)",
  async (recovers) => {
    const { old, paint, tick, drawImage } = pausedIOSFilm(true);
    pauseFilm(old, paint);
    const step = window.__player!.seek(0.1);
    old.forEach((v) => v.land());
    await step;
    tick();
    drawImage.mockImplementationOnce(() => {
      throw new Error("no frame");
    });
    tick();
    drawImage.mockClear();
    if (!recovers)
      drawImage.mockImplementationOnce(() => {
        throw new Error("still no frame");
      });
    const next = window.__player!.seek(0.2);
    expect(drawImage).toHaveBeenCalledWith(old[0]!.video, 0, 0);
    expect(old[0]!.video.hasAttribute("data-hf-seek-video")).toBe(recovers);
    expect(old[1]!.video.hasAttribute("data-hf-seek-video")).toBe(true);
    old.forEach((v) => v.land());
    await next;
  },
);

it("holds both paused iOS videos through a retarget and refreshes their position", async () => {
  const { old, paint, tick, drawImage } = pausedIOSFilm(true);
  old[0]!.video.style.position = "relative";
  const draws: number[] = [];
  drawImage.mockImplementation((v: HTMLVideoElement) => draws.push(v.currentTime));
  pauseFilm(old, paint);
  const video = old[0]!.video;
  const picture = video.previousElementSibling as HTMLCanvasElement;
  const released: string[] = [];
  const remove = video.removeAttribute.bind(video);
  vi.spyOn(video, "removeAttribute").mockImplementation((name) => {
    if (name === "data-hf-seek-video") released.push(picture.style.position);
    remove(name);
  });
  const first = window.__player!.seek(0.1);
  const second = window.__player!.seek(0.2);
  old.forEach((v) => v.land());
  expect(released).toEqual(["absolute"]);
  old.forEach((v) => v.video.dispatchEvent(new Event("seeking")));
  tick();
  expect(draws).toContainEqual(expect.closeTo(0.1, 3));
  expect((video.previousElementSibling as HTMLCanvasElement).style.position).toBe("relative");
  expect(picture.isConnected).toBe(true);
  old[0]!.land();
  tick();
  expect(video.hasAttribute("data-hf-seek-video")).toBe(true);
  video.style.position = "absolute";
  video.style.left = "84px";
  old[1]!.land();
  await Promise.all([first, second]);
  expect(video.hasAttribute("data-hf-seek-video")).toBe(false);
  expect(video.previousElementSibling).toBe(picture);
  expect(picture.style.left).toBe("84px");
  video.style.left = "96px";
  paint();
  expect(picture.style.left).toBe("96px");
});

it("replaces transparent pixels instead of accumulating paused iOS frames", async () => {
  const { old, paint, drawImage } = pausedIOSFilm();
  pauseFilm(old, paint);
  const context = document.createElement("canvas").getContext("2d")!;
  const step = window.__player!.seek(0.1);
  old.forEach((v) => v.land());
  await step;
  const modes: GlobalCompositeOperation[] = [];
  drawImage.mockImplementation(() => modes.push(context.globalCompositeOperation));
  paint();
  expect(modes).toEqual(["copy", "copy"]);
});

it("keeps a picture on every paint through paused iOS steps in both directions", async () => {
  const { old, next, paint, tick, pixel } = pixelFilm();
  pauseFilm(old, paint);
  let expected = old[0]!.video.currentTime;
  const check = () => {
    for (const { video } of old) {
      const picture = video.previousElementSibling as HTMLCanvasElement;
      expect(picture).toBeInstanceOf(HTMLCanvasElement);
      expect(pixel(video)).toBeCloseTo(expected);
    }
  };
  for (const time of [0.1, 0.2, 0.1]) {
    const step = window.__player!.seek(time);
    old.forEach(({ video }) => video.dispatchEvent(new Event("seeking")));
    tick();
    check();
    old.forEach((v) => v.land());
    await step;

    check();
    for (let i = 0; i < 3; i++) {
      if (i === 1) expected = old[0]!.video.currentTime;
      tick();
      check();
    }

    expect(document.querySelectorAll("canvas")).toHaveLength(2);
  }
  next.forEach((v) => v.presentAt(0));
  const cut = window.__player!.seek(6);
  next.forEach((v) => v.land());
  await cut;
  paint();
  for (const { video } of old)
    expect(video.previousElementSibling).not.toBeInstanceOf(HTMLCanvasElement);
});

it.each(["seeking", "emptied", "error", "removal"])(
  "releases the paused iOS picture on %s",
  async (event) => {
    const { old, paint } = pausedIOSFilm();
    window.__player!.play();
    window.__player!.pause();
    old.forEach((v) => v.land());
    paint();
    const picture = old[0]!.video.previousElementSibling as HTMLCanvasElement;
    expect(picture.width).toBe(64);
    if (event === "removal") old[0]!.video.remove();
    else old[0]!.video.dispatchEvent(new Event(event));
    await Promise.resolve();
    expect(picture.isConnected).toBe(false);
    expect(picture.width).toBe(0);
  },
);

it("does not double a blended or translucent iOS video on pause", () => {
  const { old, paint } = pausedIOSFilm();
  old[0]!.video.style.mixBlendMode = "multiply";
  old[1]!.video.style.opacity = "0.5";
  window.__player!.play();
  window.__player!.pause();
  old.forEach((v) => v.land());
  paint();
  expect(document.querySelectorAll("canvas")).toHaveLength(0);
});

it("keeps the opaque video alone when the other has alpha", () => {
  const { old, paint } = pausedIOSFilm();
  vi.stubGlobal("__HF_MEDIA_SOURCE_FACTS__", {
    "/matte.mp4": { width: 64, height: 36, bitDepth: 8, bitrate: 10000, hasAlpha: true },
  });
  try {
    window.__player!.play();
    window.__player!.pause();
    old.forEach((v) => v.land());
    paint();
    expect(old[0]!.video.previousElementSibling).toBeInstanceOf(HTMLCanvasElement);
    expect(old[1]!.video.previousElementSibling).not.toBeInstanceOf(HTMLCanvasElement);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("skips a static iOS video sharing a grid cell with a caption on pause", () => {
  const { old, paint } = pausedIOSFilm();
  const video = old[0]!.video;
  video.parentElement!.style.display = "grid";
  video.style.position = "static";
  video.style.gridArea = "1 / 1";
  const caption = document.createElement("span");
  caption.textContent = "Caption";
  caption.style.gridArea = "1 / 1";
  video.after(caption);
  window.__player!.play();
  window.__player!.pause();
  old.forEach((v) => v.land());
  paint();
  expect(video.previousElementSibling).not.toBeInstanceOf(HTMLCanvasElement);
});

it("keeps the final iOS picture when a host tick ends playback", () => {
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const { next, paint } = pausedIOSFilm();
  window.__player!.play();
  for (let i = 0; i < 40; i++) {
    now += 250;
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { source: "hf-parent", type: "control", action: "tick" },
      }),
    );
  }
  expect(window.__player!.isPlaying()).toBe(false);
  next.forEach((v) => v.land());
  paint();
  for (const { video } of next)
    expect(video.previousElementSibling).toBeInstanceOf(HTMLCanvasElement);
});

const chromiumPlayerLoopFilm = (setupDom?: (clips: ReturnType<typeof decoder>[]) => void) =>
  playerLoopFilm(
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36",
    setupDom,
  );

function playerLoopFilm(
  userAgent: string,
  setupDom?: (clips: ReturnType<typeof decoder>[]) => void,
) {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
  const frame = document.createElement("iframe");
  frame.setAttribute(PLAYER_FRAME_ATTR, "");
  vi.spyOn(window, "frameElement", "get").mockReturnValue(frame);
  resetRuntimeFixtureDom();
  const rafs: FrameRequestCallback[] = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    rafs.push(cb);
    return rafs.length;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  const decoded = new WeakSet<HTMLVideoElement>();
  const tainted = new WeakSet<HTMLVideoElement>();
  const alphaOf = new WeakMap<HTMLVideoElement, number>();
  const pictureOf = new WeakMap<HTMLCanvasElement, HTMLVideoElement>();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    function (this: HTMLCanvasElement) {
      return {
        drawImage: vi.fn((source: CanvasImageSource) => {
          const video = source instanceof HTMLCanvasElement ? pictureOf.get(source) : source;
          if (video instanceof HTMLVideoElement) pictureOf.set(this, video);
        }),
        clearRect: vi.fn(),
        getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
          const drawn = pictureOf.get(this);
          if (drawn && tainted.has(drawn)) {
            throw new DOMException("tainted", "SecurityError");
          }
          const data = new Uint8ClampedArray(w * h * 4);
          if (drawn && decoded.has(drawn)) {
            for (let i = 3; i < data.length; i += 4) data[i] = alphaOf.get(drawn) ?? 255;
          }
          return { data };
        }),
      } as unknown as CanvasRenderingContext2D;
    },
  );
  document.body.innerHTML =
    '<div data-composition-id="main" data-root="true" data-duration="8">' +
    '<video id="bg-0" style="position:absolute;inset:0;width:64px;height:36px" data-start="0" data-duration="3" src="/bg.mp4" muted></video>' +
    '<video id="bg-1" style="position:absolute;inset:0;width:64px;height:36px" data-start="3" data-duration="3" src="/bg.mp4" muted></video>' +
    '<video id="bg-2" style="position:absolute;inset:0;width:64px;height:36px" data-start="6" data-duration="2" src="/bg.mp4" muted></video>' +
    "</div>";
  const clips = [...document.querySelectorAll("video")].map((v, i) => {
    const d = decoder(v, i === 0);
    Object.defineProperty(v, "duration", { value: 3, configurable: true });
    Object.defineProperty(v, "webkitDecodedFrameCount", { get: () => (decoded.has(v) ? 1 : 0) });
    if (i === 0) decoded.add(v);
    return d;
  });
  const main = createMockTimeline(8);
  window.__timelines = { main };
  setupDom?.(clips);
  initSandboxRuntimeModular();
  clips[0]!.land();
  const stepRaf = () => {
    const batch = rafs.splice(0);
    for (const cb of batch) cb(performance.now());
  };
  return { main, clips, decoded, tainted, alphaOf, rafs, stepRaf };
}

/** Shows bg-1 once, returns to bg-0, then cuts back to bg-1. */
async function cutBackToSecondClip(film: ReturnType<typeof chromiumPlayerLoopFilm>) {
  const { clips, decoded, stepRaf } = film;
  void window.__player!.seek(4);
  decoded.add(clips[1]!.video);
  clips[1]!.land();
  const back = window.__player!.seek(1);
  clips[0]!.land();
  await back;
  for (let i = 0; i < 8; i++) stepRaf();
  const cut = window.__player!.seek(4);
  clips[1]!.land();
  await cut;
  return clips[1]!.video.previousElementSibling as HTMLCanvasElement | null;
}

it("keeps an unheld visible tail video loaded while a loop return loads the first clip", async () => {
  const { main, clips, decoded } = chromiumPlayerLoopFilm();
  // Establish bg-0, bg-1, bg-2 as shown, ending on bg-2 at t=7.4.
  void window.__player!.seek(7.4);
  decoded.add(clips[2]!.video);
  clips[2]!.land();
  // Simulate stopAtEnd dropping bg-2 to readyState 1 (seeking to 2.0) right before loop wrap to 0,
  // while bg-0 was released and needs to reload.
  clips[2]!.video.currentTime = 2;
  clips[0]!.metadataAt(0);
  const bg2Emptied = vi.fn();
  const origRemoveAttr = clips[2]!.video.removeAttribute.bind(clips[2]!.video);
  vi.spyOn(clips[2]!.video, "removeAttribute").mockImplementation((name) => {
    if (name === "src") bg2Emptied();
    return origRemoveAttr(name);
  });

  const wrapped = window.__player!.seek(0);
  // bg-2 could not be snapshotted (readyState 1), so it must NOT be emptied while bg-0 is still loading.
  expect(clips[2]!.video.hasAttribute("data-hf-seek-video")).toBe(false);
  expect(clips[2]!.video.style.visibility).toBe("visible");
  expect(bg2Emptied).not.toHaveBeenCalled();
  expect(main.time?.()).toBe(7.4);

  decoded.add(clips[0]!.video);
  clips[0]!.land();
  await wrapped;
  expect(main.time?.()).toBe(0);
  expect(clips[0]!.video.style.visibility).toBe("visible");
  expect(clips[2]!.video.style.visibility).toBe("hidden");
});

it.each(["same-origin", "opaque-origin"] as const)(
  "waits for Chromium to decode frame 0 before committing a metadata-prefetched return (%s)",
  async (origin) => {
    const { main, clips, decoded, tainted, stepRaf } = chromiumPlayerLoopFilm();
    // Visit bg-1 once so it is a returning video, then move back to bg-0 at 2.967.
    void window.__player!.seek(4);
    decoded.add(clips[1]!.video);
    clips[1]!.land();
    const back = window.__player!.seek(3 - 1 / 30);
    decoded.add(clips[0]!.video);
    clips[0]!.land();
    await back;

    // Simulate Chromium prefetchMedia(preload="metadata") reaching readyState 4 at ct=0 BEFORE decoding pixels.
    decoded.delete(clips[1]!.video);
    clips[1]!.video.preload = "metadata";
    clips[1]!.presentAt(0);
    expect(clips[1]!.video.readyState).toBe(4);
    expect(clips[1]!.video.seeking).toBe(false);

    const cut = window.__player!.seek(3);
    // Must hold bg-0 and upgrade bg-1 to preload="auto" instead of committing empty pixels.
    expect(main.time?.()).toBeCloseTo(3 - 1 / 30, 3);
    expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(true);
    expect(clips[1]!.video.preload).toBe("auto");

    stepRaf();
    expect(main.time?.()).toBeCloseTo(3 - 1 / 30, 3);

    if (origin === "opaque-origin") tainted.add(clips[1]!.video);
    else decoded.add(clips[1]!.video);
    stepRaf();
    await cut;
    expect(main.time?.()).toBe(3);
    expect(document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)).toBe(false);
    expect(clips[1]!.video.style.visibility).toBe("visible");
  },
);

it("backs a newly revealed opaque Chromium video with its decoded frame until compositor frames settle", async () => {
  const { clips, decoded, stepRaf } = chromiumPlayerLoopFilm();
  // Visit bg-1, return to bg-0, then cut to bg-1.
  void window.__player!.seek(4);
  decoded.add(clips[1]!.video);
  clips[1]!.land();
  const back = window.__player!.seek(1);
  decoded.add(clips[0]!.video);
  clips[0]!.land();
  await back;
  for (let i = 0; i < 8; i++) stepRaf();

  const cut = window.__player!.seek(4);
  decoded.add(clips[1]!.video);
  clips[1]!.land();
  await cut;

  const backing = clips[1]!.video.previousElementSibling as HTMLCanvasElement | null;
  expect(backing).toBeInstanceOf(HTMLCanvasElement);
  expect(backing?.hasAttribute("data-hf-preview-video-canvas")).toBe(true);
  expect(backing?.width).toBe(64);
  expect(clips[1]!.video.style.visibility).toBe("visible");

  // Stays behind the newly revealed video across the first compositor frames, then frees cleanly.
  stepRaf();
  expect(backing?.isConnected).toBe(true);
  for (let i = 0; i < 8; i++) stepRaf();
  expect(backing?.isConnected).toBe(false);
  expect(backing?.width).toBe(0);
});

it("keeps a revealed Chromium video backing across immediate Play handoff until a frame presents", async () => {
  // The decoder stays at frame zero until the test presents its first frame.
  vi.spyOn(performance, "now").mockReturnValue(performance.now());
  const { clips, decoded, stepRaf } = chromiumPlayerLoopFilm();
  void window.__player!.seek(7.4);
  decoded.add(clips[2]!.video);
  clips[2]!.land();
  for (let i = 0; i < 8; i++) stepRaf();

  let presentCb: (() => void) | undefined;
  Object.defineProperty(clips[0]!.video, "requestVideoFrameCallback", {
    configurable: true,
    value: vi.fn((cb: () => void) => {
      presentCb = cb;
      return 1;
    }),
  });
  Object.defineProperty(clips[0]!.video, "cancelVideoFrameCallback", {
    configurable: true,
    value: vi.fn(),
  });

  clips[0]!.metadataAt(0);
  void window.__player!.seek(0);
  window.__player!.play();
  decoded.add(clips[0]!.video);
  clips[0]!.land();
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(window.__player!.isPlaying()).toBe(true);
  const backing = clips[0]!.video.previousElementSibling as HTMLCanvasElement | null;
  expect(backing).toBeInstanceOf(HTMLCanvasElement);
  expect(backing?.isConnected).toBe(true);

  presentCb?.();
  stepRaf();
  expect(backing?.isConnected).toBe(false);
  expect(backing?.width).toBe(0);
});

it("caps the Chromium decode wait so a clip that never decodes still settles", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { main, clips, decoded } = chromiumPlayerLoopFilm();
  void window.__player!.seek(4);
  decoded.add(clips[1]!.video);
  clips[1]!.land();
  const back = window.__player!.seek(3 - 1 / 30);
  decoded.add(clips[0]!.video);
  clips[0]!.land();
  await back;

  decoded.delete(clips[1]!.video);
  clips[1]!.video.preload = "metadata";
  clips[1]!.presentAt(0);
  const cut = window.__player!.seek(3);
  expect(main.time?.()).toBeCloseTo(3 - 1 / 30, 3);
  await vi.advanceTimersByTimeAsync(250);
  await cut;
  expect(main.time?.()).toBe(3);
  expect(clips[1]!.video.style.visibility).toBe("visible");
});

it.each(["seeking", "emptied", "error", "translucent"] as const)(
  "releases the Chromium reveal backing immediately on %s",
  async (trigger) => {
    const { clips, decoded, stepRaf } = chromiumPlayerLoopFilm();
    void window.__player!.seek(4);
    decoded.add(clips[1]!.video);
    clips[1]!.land();
    const back = window.__player!.seek(1);
    decoded.add(clips[0]!.video);
    clips[0]!.land();
    await back;
    for (let i = 0; i < 8; i++) stepRaf();

    const cut = window.__player!.seek(4);
    decoded.add(clips[1]!.video);
    clips[1]!.land();
    await cut;
    const backing = clips[1]!.video.previousElementSibling as HTMLCanvasElement;
    expect(backing).toBeInstanceOf(HTMLCanvasElement);
    if (trigger === "translucent") {
      clips[1]!.video.style.opacity = "0.5";
      stepRaf();
    } else {
      clips[1]!.video.dispatchEvent(new Event(trigger));
    }
    expect(backing.isConnected).toBe(false);
    expect(backing.width).toBe(0);
  },
);

it.each(["out-point", "fade-out"] as const)(
  "releases Chromium reveal backing synchronously on the playback tick (%s)",
  async (trigger) => {
    let nowMs = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    const { main, clips, decoded, rafs, stepRaf } = chromiumPlayerLoopFilm();
    const startAt = trigger === "fade-out" ? 2.5 : 2.98;
    if (trigger === "fade-out") {
      const origTotalTime = main.totalTime!.bind(main);
      main.totalTime = vi.fn((t?: number, suppressEvents?: boolean) => {
        const result = origTotalTime(t, suppressEvents);
        if (t !== undefined) clips[0]!.video.style.opacity = t >= 2.52 ? "0.5" : "1";
        return result;
      });
    }
    void window.__player!.seek(4);
    decoded.add(clips[1]!.video);
    clips[1]!.land();
    for (let i = 0; i < 8; i++) stepRaf();

    clips[0]!.metadataAt(startAt);
    void window.__player!.seek(startAt);
    window.__player!.play();
    decoded.add(clips[0]!.video);
    clips[0]!.land();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(window.__player!.isPlaying()).toBe(true);
    const backing = clips[0]!.video.previousElementSibling as HTMLCanvasElement;
    expect(backing).toBeInstanceOf(HTMLCanvasElement);
    expect(backing.isConnected).toBe(true);

    // Run revealBacking's step() ahead of transportTick in the same vsync.
    nowMs += 50;
    const batch = rafs.splice(0);
    for (const cb of [...batch].reverse()) cb(nowMs);

    if (trigger === "fade-out") {
      expect(getComputedStyle(clips[0]!.video).visibility).toBe("visible");
      expect(clips[0]!.video.style.opacity).toBe("0.5");
    } else {
      expect(getComputedStyle(clips[0]!.video).visibility).toBe("hidden");
    }
    expect(backing.isConnected).toBe(false);
    expect(backing.width).toBe(0);
  },
);

it("skips Chromium reveal backing when a revealed video is still seeking", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { clips, decoded, stepRaf } = chromiumPlayerLoopFilm();
  void window.__player!.seek(4);
  decoded.add(clips[1]!.video);
  clips[1]!.land();
  const back = window.__player!.seek(1);
  decoded.add(clips[0]!.video);
  clips[0]!.land();
  await back;
  for (let i = 0; i < 8; i++) stepRaf();

  // Keep bg-1 seeking with its previous decoded frame until the seek deadline forces commit.
  Object.defineProperty(clips[1]!.video, "readyState", { value: 4, configurable: true });
  Object.defineProperty(clips[1]!.video, "seeking", { value: true, configurable: true });
  decoded.add(clips[1]!.video);
  const cut = window.__player!.seek(4);
  await vi.advanceTimersByTimeAsync(5000);
  await cut;

  expect(document.querySelectorAll("[data-hf-preview-video-canvas]")).toHaveLength(0);
});

it("moves at once when the only returning video sits in a hidden wrapper", () => {
  const wrap = document.createElement("div");
  const { main, clips, decoded } = chromiumPlayerLoopFilm((all) => {
    all[0]!.video.dataset.duration = "8";
    all[0]!.video.before(wrap);
    wrap.append(all[0]!.video);
    all[1]!.video.remove();
    all[2]!.video.remove();
  });
  decoded.add(clips[0]!.video);
  wrap.style.display = "none";
  void window.__player!.seek(6);
  expect(main.time?.()).toBe(6);
});

it("does not wait on a decoded frame that is fully transparent", async () => {
  const film = chromiumPlayerLoopFilm();
  film.alphaOf.set(film.clips[1]!.video, 0);
  await cutBackToSecondClip(film);
  expect(film.main.time?.()).toBe(4);
});

it.each([
  ["a translucent clip", (f, v) => f.alphaOf.set(v, 128), false],
  ["an unreadable WebM", (f, v) => (f.tainted.add(v), (v.src = "/bg.webm")), false],
  ["an unreadable MP4", (f, v) => f.tainted.add(v), true],
  ["a drop shadow", (_f, v) => (v.style.filter = "drop-shadow(0 0 4px black)"), false],
  [
    "a mask",
    (_f, v) => v.style.setProperty("mask-image", "linear-gradient(black, transparent)"),
    false,
  ],
  ["an opaque clip", () => {}, true],
] as [
  string,
  (film: ReturnType<typeof chromiumPlayerLoopFilm>, video: HTMLVideoElement) => void,
  boolean,
][])(
  "puts a Chromium reveal backing only behind an opaque picture (%s)",
  async (_, set, backed) => {
    const film = chromiumPlayerLoopFilm();
    set(film, film.clips[1]!.video);
    const before = await cutBackToSecondClip(film);
    expect(before?.hasAttribute("data-hf-preview-video-canvas")).toBe(backed);
  },
);

it.each(["teardown", "stop", "render", "the next seek", "the time cap"] as const)(
  "frees a Chromium reveal backing on %s",
  async (exit) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const film = chromiumPlayerLoopFilm();
    const backing = (await cutBackToSecondClip(film))!;
    expect(backing.width).toBe(64);
    if (exit === "teardown") window.__hfRuntimeTeardown!();
    if (exit === "stop")
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { source: "hf-parent", type: "control", action: "stop-media" },
          source: window.parent,
        }),
      );
    if (exit === "render") window.__player!.renderSeek(4);
    if (exit === "the next seek") void window.__player!.seek(1);
    if (exit === "the time cap") await vi.advanceTimersByTimeAsync(250);
    expect(backing.isConnected).toBe(false);
    expect(backing.width).toBe(0);
  },
);

it("draws no second box shadow behind a revealed video", async () => {
  const film = chromiumPlayerLoopFilm();
  film.clips[1]!.video.style.boxShadow = "0 0 20px black";
  const backing = await cutBackToSecondClip(film);
  expect(backing?.style.boxShadow).toBe("none");
  film.stepRaf();
  expect(backing?.style.boxShadow).toBe("none");
});

it("does not say the film ended while a loop's jump back waits for its picture", async () => {
  const { clips, decoded } = chromiumPlayerLoopFilm();
  const back = window.__player!.seek(8);
  decoded.add(clips[2]!.video);
  clips[2]!.land();
  await back;
  const post = vi.spyOn(window.parent, "postMessage");
  const states = () =>
    post.mock.calls
      .map(([message]) => message as { type?: string; currentTime?: number; ended?: boolean })
      .filter(({ type }) => type === "state");
  clips[0]!.metadataAt(0);
  const wrapped = window.__player!.seek(0);
  expect(states().at(-1)).toMatchObject({ currentTime: 0, ended: false });
  window.__player!.play();
  expect(states().at(-1)).toMatchObject({ currentTime: 0, ended: false });
  clips[0]!.land();
  await wrapped;
});

it("backs a video that playback itself cuts back to", async () => {
  let nowMs = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  const { clips, decoded, rafs } = chromiumPlayerLoopFilm();
  void window.__player!.seek(4);
  decoded.add(clips[1]!.video);
  clips[1]!.land();
  void window.__player!.seek(2.98);
  clips[0]!.land();
  window.__player!.play();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(window.__player!.isPlaying()).toBe(true);
  clips[1]!.presentAt(0);
  nowMs += 50;
  for (const cb of rafs.splice(0)) cb(nowMs);
  expect(clips[1]!.video.style.visibility).toBe("visible");
  expect(clips[1]!.video.previousElementSibling?.hasAttribute("data-hf-preview-video-canvas")).toBe(
    true,
  );
});

it("keeps one clip's backing when playback reveals another a moment later", async () => {
  let nowMs = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  const { clips, decoded, rafs } = chromiumPlayerLoopFilm((all) => {
    all[2]!.video.dataset.start = "3.04";
  });
  void window.__player!.seek(4);
  for (const { video, land } of clips.slice(1)) {
    decoded.add(video);
    land();
  }
  void window.__player!.seek(2.98);
  clips[0]!.land();
  window.__player!.play();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const { presentAt } of clips.slice(1)) presentAt(0);
  const step = () => {
    nowMs += 16;
    for (const cb of rafs.splice(0)) cb(nowMs);
  };
  for (let i = 0; i < 8 && clips[2]!.video.style.visibility !== "visible"; i++) step();
  expect(clips[2]!.video.style.visibility).toBe("visible");
  for (const { video } of clips.slice(1))
    expect(video.previousElementSibling?.hasAttribute("data-hf-preview-video-canvas")).toBe(true);
});

it("reads the decoded-frame count only in Chromium", () => {
  const { clips } = chromiumPlayerLoopFilm();
  const { video } = clips[1]!;
  clips[1]!.presentAt(0);
  expect(hasDecodedVideoFrame(video)).toBe(false);
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
  );
  expect(hasDecodedVideoFrame(video)).toBe(true);
});

it("resets the Chromium decode-wait cap when a returning video reloads mid-wait", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { main, clips, decoded, stepRaf } = chromiumPlayerLoopFilm();
  void window.__player!.seek(4);
  decoded.add(clips[1]!.video);
  clips[1]!.land();
  const back = window.__player!.seek(3 - 1 / 30);
  decoded.add(clips[0]!.video);
  clips[0]!.land();
  await back;

  decoded.delete(clips[1]!.video);
  clips[1]!.video.preload = "metadata";
  clips[1]!.presentAt(0);
  const cut = window.__player!.seek(3);
  expect(main.time?.()).toBeCloseTo(3 - 1 / 30, 3);

  await vi.advanceTimersByTimeAsync(150);
  // The video reloads and is back, still undecoded, before the first wait's 250 ms are up.
  clips[1]!.reload();
  await vi.advanceTimersByTimeAsync(50);
  clips[1]!.land();
  await vi.advanceTimersByTimeAsync(100);
  expect(main.time?.()).toBeCloseTo(3 - 1 / 30, 3);

  decoded.add(clips[1]!.video);
  stepRaf();
  await cut;
  expect(main.time?.()).toBe(3);
});
