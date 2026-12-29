import { describe, expect, it, vi } from "vitest";
import { isLottieAnimationLoaded, previewAssetsUnloaded } from "./lottieReadiness.js";

function docWithMedia(media: Partial<HTMLMediaElement> & { preloadAttr?: string | null }) {
  const el = {
    error: null,
    networkState: 1,
    readyState: 0,
    preload: media.preloadAttr ?? "",
    getAttribute: (name: string) => (name === "preload" ? (media.preloadAttr ?? null) : null),
    ...media,
  };
  return {
    querySelectorAll: () => [el],
  } as unknown as Document;
}

describe("isLottieAnimationLoaded", () => {
  it("does not block on unknown shapes", () => {
    expect(isLottieAnimationLoaded(null)).toBe(true);
    expect(isLottieAnimationLoaded("not-an-animation")).toBe(true);
  });

  it("supports lottie-web isLoaded", () => {
    expect(isLottieAnimationLoaded({ isLoaded: true })).toBe(true);
    expect(isLottieAnimationLoaded({ isLoaded: false })).toBe(false);
  });

  it("supports dotLottie totalFrames readiness", () => {
    expect(isLottieAnimationLoaded({ totalFrames: 12 })).toBe(true);
    expect(isLottieAnimationLoaded({ totalFrames: 0 })).toBe(false);
  });
});

describe("previewAssetsUnloaded", () => {
  it.each([
    ["iPhone", 1],
    ["Macintosh", 5],
  ] as const)("stops waiting at idle metadata on %s until Play", (userAgent, maxTouchPoints) => {
    vi.stubGlobal("navigator", { userAgent, maxTouchPoints });
    try {
      const stopped = { preloadAttr: "auto", paused: true, networkState: 1, readyState: 1 };
      const waits = (overrides = {}) =>
        previewAssetsUnloaded(docWithMedia({ ...stopped, ...overrides }), undefined);
      expect(waits()).toBe(false);
      expect(waits({ readyState: 0 })).toBe(true);
      expect(waits({ networkState: 2 })).toBe(true);
      expect(waits({ paused: false })).toBe(true);
      expect(previewAssetsUnloaded(docWithMedia(stopped), [{ isLoaded: false }])).toBe(true);
      vi.stubGlobal("navigator", { userAgent: "Macintosh", maxTouchPoints: 0 });
      expect(waits()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("waits for active media that is still buffering", () => {
    expect(
      previewAssetsUnloaded(docWithMedia({ preloadAttr: "auto", readyState: 1 }), undefined),
    ).toBe(true);
    expect(
      previewAssetsUnloaded(docWithMedia({ preloadAttr: null, readyState: 0 }), undefined),
    ).toBe(true);
  });

  // fails without the fix: Studio sets off-first-frame videos to preload="none" or "metadata",
  // which stay below HAVE_FUTURE_DATA while paused and hold the asset overlay up for 10s.
  it("does not wait for media deferred with preload none or metadata", () => {
    expect(
      previewAssetsUnloaded(docWithMedia({ preloadAttr: "none", readyState: 0 }), undefined),
    ).toBe(false);
    expect(
      previewAssetsUnloaded(docWithMedia({ preloadAttr: "metadata", readyState: 1 }), undefined),
    ).toBe(false);
  });
});
