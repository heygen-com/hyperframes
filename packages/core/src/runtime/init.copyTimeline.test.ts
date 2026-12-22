import { afterEach, expect, it, vi } from "vitest";
import { registerSeekCompletion, waitForSeekCompletion } from "./adapters/seek-dispatch";
import { initSandboxRuntimeModular } from "./init";
import { setProxyDisplayScale, swapToProxy } from "./mediaProxy";
import { createMockTimeline, resetRuntimeFixtureDom } from "./runtimeSeekFixture.test-helpers";

afterEach(() => {
  window.__hfRuntimeTeardown?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetRuntimeFixtureDom();
});

async function preview(served = true) {
  resetRuntimeFixtureDom();
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("copy", { status: served ? 206 : 202 })),
  );
  document.body.innerHTML =
    '<meta name="hyperframes-studio-preview"><div data-composition-id="main" data-root="true" data-duration="10"><video id="shot" src="/shot.mp4" preload="none" data-start="3" data-duration="1.5" data-playback-rate="2" muted></video></div>';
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
  video.dataset.duration = "3";
  video.removeAttribute("data-playback-rate");
  window.__player!.seek(0);
  const timeline = () =>
    send.mock.calls.map(([message]) => message).filter((message) => message.type === "timeline");
  return { video, timeline };
}

it("reports restored timing before an off-screen copy loads while capture still waits", async () => {
  const { video, timeline } = await preview();
  const capture = vi.fn();
  void waitForSeekCompletion().then(capture);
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
  const { video, timeline } = await preview(false);
  let finish = () => {};
  registerSeekCompletion(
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
  const { video, timeline } = await preview(false);
  window.__player!.seek(4);
  await vi.advanceTimersByTimeAsync(100);
  expect(timeline()).toHaveLength(0);
  video.remove();
  await vi.advanceTimersByTimeAsync(80);
  expect(timeline()).toHaveLength(1);
  await expect(waitForSeekCompletion({ timeoutMs: 0 })).rejects.toThrow("video-frame");
});
