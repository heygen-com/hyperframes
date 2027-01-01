// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import { bridgePlaybackAdapter, frameOrigins } from "./bridgePlayback";
import { previewFrameOpaque } from "./studioLoads";

describe("playback hot-path fast paths", () => {
  // fails without the fix: previewFrameOpaque threw SecurityError on every sealed frame.
  it("detects sandbox-sealed iframes as opaque without throwing SecurityError", () => {
    const documentReads = vi.fn(() => {
      throw new DOMException("blocked read of document", "SecurityError");
    });
    const fakeWin = new Proxy({} as Record<string, unknown>, {
      get(_target, key) {
        if (key === "postMessage") return () => {};
        return documentReads();
      },
    });
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    Object.defineProperty(iframe, "contentWindow", { value: fakeWin });

    expect(previewFrameOpaque(iframe)).toBe(true);
    expect(documentReads).not.toHaveBeenCalled();

    iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
    expect(previewFrameOpaque(iframe)).toBe(true);
    expect(documentReads).toHaveBeenCalledTimes(1);
  });

  // fails without the fix: bridgePlaybackAdapter allocated a fresh 6-closure adapter object on every animation frame.
  it("reuses one PlaybackAdapter per preview window instead of allocating on every frame", () => {
    const postMessage = vi.fn();
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    Object.defineProperty(iframe, "contentWindow", { value: { postMessage } });

    const first = bridgePlaybackAdapter(iframe);
    const second = bridgePlaybackAdapter(iframe);
    expect(first).not.toBeNull();
    expect(second).toBe(first);

    first!.play();
    expect(first!.isPlaying()).toBe(true);
    expect(second!.isPlaying()).toBe(true);
  });

  it("caches frameOrigins for unchanged attributes and invalidates when sandbox or src changes", () => {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    const opaqueFirst = frameOrigins(iframe);
    const opaqueSecond = frameOrigins(iframe);
    expect(opaqueFirst).toEqual(["null"]);
    expect(opaqueSecond).toBe(opaqueFirst);

    iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
    iframe.setAttribute("src", "https://preview.example/index.html");
    const first = frameOrigins(iframe);
    const second = frameOrigins(iframe);
    expect(first).toEqual(["https://preview.example"]);
    expect(second).toBe(first);

    iframe.setAttribute("src", "https://other.example/index.html");
    expect(frameOrigins(iframe)).toEqual(["https://other.example"]);
  });

  it("handles minimal iframe stubs without getAttribute in previewFrameOpaque", () => {
    const sameOriginStub = { contentWindow: { document: {} } } as unknown as HTMLIFrameElement;
    expect(previewFrameOpaque(sameOriginStub)).toBe(false);
  });
});
