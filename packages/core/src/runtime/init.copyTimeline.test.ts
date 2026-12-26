import { afterEach, expect, it, vi } from "vitest";
// Load the runtime during collection so its initial transform does not consume the first test’s timeout.
import "./init";
import { compileTimingAttrs } from "../compiler/timingCompiler";
import { createMockTimeline, resetRuntimeFixtureDom } from "./runtimeSeekFixture.test-helpers";

afterEach(() => {
  window.__hfRuntimeTeardown?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
  resetRuntimeFixtureDom();
});

const SHOT =
  '<video id="shot" src="/shot.mp4" preload="none" data-start="3" data-duration="1.5" data-playback-rate="2" muted></video>';

async function preview(served = true, clip = SHOT) {
  resetRuntimeFixtureDom();
  const seek = await import("./adapters/seek-dispatch");
  const { initSandboxRuntimeModular } = await import("./init");
  const { setProxyDisplayScale, swapToProxy } = await import("./mediaProxy");
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("copy", { status: served ? 206 : 202 })),
  );
  document.body.innerHTML = `<meta name="hyperframes-studio-preview"><div data-composition-id="main" data-root="true" data-duration="10">${clip}</div>`;
  const video = document.querySelector("video")!;
  video.load = vi.fn();
  video.pause = vi.fn();
  vi.spyOn(video, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 180));
  window.__timelines = { main: createMockTimeline(10) };
  const send = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
  initSandboxRuntimeModular();
  setProxyDisplayScale(1);
  swapToProxy(video, null, "light", { width: 1920, height: 1080, bitDepth: 8, bitrate: 1000000 });
  await vi.advanceTimersByTimeAsync(500);
  if (served) expect(video.src).toContain("hf-proxy");
  else expect(video.hasAttribute("src")).toBe(false);
  Object.defineProperty(video, "readyState", { value: 1, configurable: true });
  video.dispatchEvent(new Event("loadedmetadata"));
  send.mockClear();
  if (clip === SHOT) video.dataset.duration = "3";
  video.removeAttribute("data-playback-rate");
  window.__player!.seek(0);
  const timeline = () =>
    send.mock.calls.map(([message]) => message).filter((message) => message.type === "timeline");
  return { video, timeline, seek, send };
}

it("reports restored timing before an off-screen copy loads while capture still waits", async () => {
  const { video, timeline, seek } = await preview();
  const capture = vi.fn();
  void seek.waitForSeekCompletion().then(capture);
  await vi.advanceTimersByTimeAsync(180);
  expect(video.preload).toBe("none");
  expect(timeline()).toContainEqual(
    expect.objectContaining({
      clips: expect.arrayContaining([
        expect.objectContaining({ id: "shot", duration: 3, playbackRate: 1 }),
      ]),
    }),
  );
  expect(capture).not.toHaveBeenCalled();
  video.dispatchEvent(new Event("loadeddata"));
  await vi.advanceTimersByTimeAsync(0);
  expect(capture).toHaveBeenCalledOnce();
});

it("a refreshed preview does not wait for the copy of a clip off screen", async () => {
  const { video } = await preview();
  const offScreen = vi.fn();
  void window.__hfWaitForSeekCompletion!({ offScreenCopies: false }).then(offScreen);
  await vi.advanceTimersByTimeAsync(100);
  expect(video.preload).toBe("none");
  expect(offScreen).toHaveBeenCalledOnce();
});

it.each([
  ["waits", 1.5],
  ["does not wait", 0.5],
])("a film that plays %s for the copy of a clip that starts at 3 s, at %s s", async (name, at) => {
  const { video } = await preview();
  window.__player!.seek(at);
  await vi.advanceTimersByTimeAsync(100);
  const shown = vi.fn();
  void window.__hfWaitForSeekCompletion!({ offScreenCopies: "due" }).then(shown);
  await vi.advanceTimersByTimeAsync(100);
  expect(shown).toHaveBeenCalledTimes(name === "waits" ? 0 : 1);
  video.dispatchEvent(new Event("loadeddata"));
  await vi.advanceTimersByTimeAsync(0);
  expect(shown).toHaveBeenCalledOnce();
});

async function fiveCuts() {
  resetRuntimeFixtureDom();
  const { initSandboxRuntimeModular } = await import("./init");
  const { setProxyDisplayScale, swapToProxy } = await import("./mediaProxy");
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => new Response("copy", { status: 206 }));
  const cuts = [2, 2.2, 2.4, 2.6, 2.8].map(
    (start, i) =>
      `<video id="cut${i}" src="/cut${i}.mp4" preload="none" data-start="${start}" data-duration="0.2" data-track-index="0" muted></video>`,
  );
  document.body.innerHTML = `<meta name="hyperframes-studio-preview"><div data-composition-id="main" data-root="true" data-duration="10">${cuts.join("")}</div>`;
  const videos = [...document.querySelectorAll("video")];
  for (const video of videos) {
    video.load = vi.fn();
    video.pause = vi.fn();
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 180));
  }
  window.__timelines = { main: createMockTimeline(10) };
  vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
  initSandboxRuntimeModular();
  setProxyDisplayScale(1);
  for (const video of videos)
    swapToProxy(video, null, "light", { width: 1920, height: 1080, bitDepth: 8, bitrate: 1000000 });
  await vi.advanceTimersByTimeAsync(500);
  return videos;
}

it("a film that plays waits for the copies of all clips due soon, those in line to load too", async () => {
  const videos = await fiveCuts();
  window.__player!.seek(1.5);
  await vi.advanceTimersByTimeAsync(100);
  expect(videos.filter((video) => video.preload === "none")).toHaveLength(2);

  const shown = vi.fn();
  void window.__hfWaitForSeekCompletion!({ offScreenCopies: "due" }).then(shown);
  for (const video of videos) {
    await vi.advanceTimersByTimeAsync(50);
    expect(shown).not.toHaveBeenCalled();
    Object.defineProperty(video, "readyState", { value: 2, configurable: true });
    video.dispatchEvent(new Event("loadeddata"));
  }
  await vi.advanceTimersByTimeAsync(50);
  expect(shown).toHaveBeenCalledOnce();
});

it("a film that plays does not wait for the copies of clips that just ended", async () => {
  await fiveCuts();
  window.__player!.seek(3.5);
  await vi.advanceTimersByTimeAsync(100);
  const shown = vi.fn();
  void window.__hfWaitForSeekCompletion!({ offScreenCopies: "due" }).then(shown);
  await vi.advanceTimersByTimeAsync(100);
  expect(shown).toHaveBeenCalledOnce();
});

it("a refreshed preview waits until the copy of a clip off screen is served", async () => {
  const { video } = await preview(false);
  const refreshed = vi.fn();
  void window.__hfWaitForSeekCompletion!({ offScreenCopies: false }).then(refreshed);
  await vi.advanceTimersByTimeAsync(100);
  expect(refreshed).not.toHaveBeenCalled();
  vi.stubGlobal("fetch", async () => new Response("copy", { status: 206 }));
  await vi.advanceTimersByTimeAsync(3000);
  expect(video.src).toContain("hf-proxy");
  expect(refreshed).toHaveBeenCalledOnce();
});

it("releases the timeline when a later seek leaves the waiting clip", async () => {
  const { timeline } = await preview(false);
  window.__player!.seek(4);
  await vi.advanceTimersByTimeAsync(100);
  expect(timeline()).toHaveLength(0);
  window.__player!.seek(0);
  await vi.advanceTimersByTimeAsync(80);
  expect(timeline()).toHaveLength(1);
});

it("rechecks the picture at the terminal frame after another hold settles", async () => {
  const { video, timeline, seek } = await preview(false);
  let finish = () => {};
  seek.registerSeekCompletion(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
    "vfx",
  );
  await vi.advanceTimersByTimeAsync(100);
  expect(timeline()).toHaveLength(0);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  video.dataset.start = "7";
  window.__player!.seek(10);
  await vi.advanceTimersByTimeAsync(80);
  expect(timeline()).toHaveLength(0);
  video.dispatchEvent(new Event("loadeddata"));
  await vi.advanceTimersByTimeAsync(80);
  expect(timeline()).toHaveLength(1);
});

it("releases a waiting post when the clip moves away without a seek", async () => {
  const { video, timeline } = await preview(false);
  window.__player!.seek(4);
  await vi.advanceTimersByTimeAsync(100);
  expect(timeline()).toHaveLength(0);
  video.dataset.start = "6";
  await vi.advanceTimersByTimeAsync(80);
  expect(timeline()).toHaveLength(1);
});

it("drops a removed copy from a waiting timeline without dropping the capture barrier", async () => {
  const { video, timeline, seek } = await preview(false);
  window.__player!.seek(4);
  await vi.advanceTimersByTimeAsync(100);
  expect(timeline()).toHaveLength(0);
  video.remove();
  await vi.advanceTimersByTimeAsync(80);
  expect(timeline()).toHaveLength(1);
  await expect(seek.waitForSeekCompletion({ timeoutMs: 0 })).rejects.toThrow("video-frame");
});

it("waits at the first snapped frame and leaves the clip at its snapped end", async () => {
  const { video, timeline } = await preview(false);
  video.dataset.start = "3.00001";
  window.__player!.seek(3);
  await vi.advanceTimersByTimeAsync(100);
  expect(video.style.visibility).toBe("visible");
  expect(timeline()).toHaveLength(0);
  window.__player!.seek(6);
  await vi.advanceTimersByTimeAsync(100);
  expect(video.style.visibility).toBe("hidden");
  expect(timeline()).toHaveLength(1);
});

it("releases at the exclusive snapped end", async () => {
  const { video, timeline } = await preview(false);
  video.dataset.duration = "3.00001";
  window.__player!.seek(6);
  await vi.advanceTimersByTimeAsync(80);
  expect(video.style.visibility).toBe("hidden");
  expect(timeline()).toHaveLength(1);
});

it("uses the authored end when a video is trimmed without a duration", async () => {
  const { video, timeline } = await preview(false);
  delete video.dataset.duration;
  video.dataset.end = "4";
  window.__player!.seek(4);
  await vi.advanceTimersByTimeAsync(100);
  expect(video.style.visibility).toBe("hidden");
  expect(timeline()).toHaveLength(1);
});

it("keeps a visible video with an unknown end waiting", async () => {
  const { video, timeline } = await preview(false);
  delete video.dataset.duration;
  window.__player!.seek(4);
  await vi.advanceTimersByTimeAsync(100);
  expect(timeline()).toHaveLength(0);
});

it("releases a copy inside an inactive timed ancestor", async () => {
  const { video, timeline } = await preview(false);
  const parent = document.createElement("div");
  parent.dataset.start = "0";
  parent.dataset.duration = "2";
  video.replaceWith(parent);
  parent.append(video);
  window.__player!.seek(4);
  await vi.advanceTimersByTimeAsync(100);
  expect(timeline()).toHaveLength(1);
});

it("publishes during continuous seeks away from a waiting copy", async () => {
  const { timeline } = await preview(false);
  window.__player!.seek(4);
  await vi.advanceTimersByTimeAsync(100);
  expect(timeline()).toHaveLength(0);
  for (let i = 0; i < 60; i++) {
    window.__player!.seek(i / 30);
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(timeline()).toHaveLength(1);
});

it("posts at the first frame task after the visible copy deadline during six seconds of scrubbing", async () => {
  const { send } = await preview(false);
  vi.stubGlobal("__HF_MEDIA_SOURCE_FACTS__", {
    "/shot.mp4": { width: 1920, height: 1080, bitDepth: 10, bitrate: 1000000 },
  });
  let firstPost: number | undefined;
  send.mockImplementation((message) => {
    if (message.type === "timeline") firstPost ??= performance.now();
  });
  // A seek at 5008 ms falls between the first frame after the 5 s cap and its timer task.
  await vi.advanceTimersByTimeAsync(8);
  for (let i = 0; i < 600; i++) {
    window.__player!.seek(i % 2 === 0 ? 4 : 4.1);
    await vi.advanceTimersByTimeAsync(10);
  }
  expect(firstPost).toBe(5009);
});

it("a film that plays does not wait for the copy of a clip that left the page", async () => {
  const { video } = await preview();
  window.__player!.seek(1.5);
  await vi.advanceTimersByTimeAsync(100);
  video.remove();
  const shown = vi.fn();
  void window.__hfWaitForSeekCompletion!({ offScreenCopies: "due" }).then(shown);
  await vi.advanceTimersByTimeAsync(100);
  expect(shown).toHaveBeenCalledOnce();
});

const BOXES = {
  "a timed box": '<div data-start="3" data-duration="3">VIDEO</div>',
  "a scene": '<div data-composition-id="scene" data-start="3" data-duration="3">VIDEO</div>',
  "a box without a length": '<div data-start="3">VIDEO</div>',
  "a box in a timed box":
    '<div data-start="3" data-duration="3"><div data-start="0" data-duration="9">VIDEO</div></div>',
};
const VIDEOS = {
  "as written": (html: string) => html,
  "as Studio serves it": (html: string) => compileTimingAttrs(html).html,
  "with sound, as Studio serves it": (html: string) =>
    compileTimingAttrs(html.replace(" muted", "")).html,
};

it.each(
  Object.entries(BOXES).flatMap(([box, html]) =>
    Object.entries(VIDEOS).map(([video, serve]) => ({ box, html, video, serve })),
  ),
)("waits for the copy of a video that starts with $box due soon ($video)", async (film) => {
  const untimed = '<video id="shot" src="/shot.mp4" preload="none" muted></video>';
  for (const [at, waits] of [
    [0.5, false],
    [1.5, true],
  ] as const) {
    const { video } = await preview(true, film.serve(film.html.replace("VIDEO", untimed)));
    window.__player!.seek(at);
    await vi.advanceTimersByTimeAsync(100);
    const shown = vi.fn();
    void window.__hfWaitForSeekCompletion!({ offScreenCopies: "due" }).then(shown);
    await vi.advanceTimersByTimeAsync(100);
    expect(shown.mock.calls.length === 0, `at ${at}`).toBe(waits);
    video.dispatchEvent(new Event("loadeddata"));
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toHaveBeenCalledOnce();
    window.__hfRuntimeTeardown?.();
  }
});

it.each([
  { length: 3.2, preload: "none", waits: false },
  { length: 9, preload: "auto", waits: true },
])(
  "waits for a $length s video in a box due soon only when it loads",
  async ({ length, preload, waits }) => {
    const { video } = await preview(
      true,
      `<div data-start="3" data-duration="3"><video id="shot" src="/shot.mp4" data-start="0" data-duration="${length}" preload="none" muted></video></div>`,
    );
    window.__player!.seek(1.5);
    await vi.advanceTimersByTimeAsync(100);
    const shown = vi.fn();
    void window.__hfWaitForSeekCompletion!({ offScreenCopies: "due" }).then(shown);
    await vi.advanceTimersByTimeAsync(100);
    expect(video.preload).toBe(preload);
    expect(shown).toHaveBeenCalledTimes(waits ? 0 : 1);
  },
);
