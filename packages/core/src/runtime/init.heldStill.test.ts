import { afterEach, expect, it, vi } from "vitest";
import { initSandboxRuntimeModular } from "./init";
import { maybeProxyProactively, setProxyDisplayScale } from "./mediaProxy";
import { resetCopyReporting } from "./previewCopies";
import { createMockTimeline, resetRuntimeFixtureDom } from "./runtimeSeekFixture.test-helpers";

const HEAVY = { width: 3840, height: 2160, bitDepth: 8, bitrate: 10_000_000 };

afterEach(() => {
  resetCopyReporting();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetRuntimeFixtureDom();
  delete (window as { __HF_MEDIA_SOURCE_FACTS__?: unknown }).__HF_MEDIA_SOURCE_FACTS__;
});

// fails without the fix: the runtime's pass never asked, so a paused seek onto a held clip showed nothing until
// the copy's next poll.
it("puts its still up on a paused seek into its window, through the runtime's own pass", async () => {
  resetRuntimeFixtureDom();
  vi.useFakeTimers();
  vi.spyOn(window, "parent", "get").mockReturnValue({} as Window);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      String(url).includes("hf-proxy")
        ? new Response(null, { status: 202, headers: { "Retry-After": "2" } })
        : new Response("x", { status: 206 }),
    ),
  );
  window.__HF_MEDIA_SOURCE_FACTS__ = { "/video.mp4": HEAVY };
  Object.defineProperty(document.documentElement, "clientWidth", {
    configurable: true,
    value: 1920,
  });
  Object.defineProperty(document.documentElement, "clientHeight", {
    configurable: true,
    value: 1080,
  });
  vi.spyOn(window, "devicePixelRatio", "get").mockReturnValue(1);
  setProxyDisplayScale(1);

  const el = document.createElement("video");
  el.src = "/video.mp4";
  el.load = vi.fn();
  el.canPlayType = vi.fn(() => "probably") as unknown as HTMLVideoElement["canPlayType"];
  el.getBoundingClientRect = () => ({ width: 1920, height: 1080 }) as DOMRect;
  const root = document.createElement("div");
  Object.assign(root.dataset, { compositionId: "main", root: "true", duration: "10" });
  Object.assign(el.dataset, { start: "0", duration: "10", mediaStart: "4" });
  document.body.append(root);
  root.append(el);

  maybeProxyProactively(el);
  await vi.advanceTimersByTimeAsync(0);

  window.__timelines = { main: createMockTimeline(10) };
  initSandboxRuntimeModular();
  expect(el.hasAttribute("poster")).toBe(false);
  window.__player!.seek(1);
  expect(
    new URL(el.getAttribute("poster")!, document.baseURI).searchParams.get("hf-proxy-still"),
  ).toBe("5.0");
});
