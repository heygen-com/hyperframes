// @vitest-environment happy-dom

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "../store/playerStore";
import { announcePreviewPromoted } from "../sceneSwap";
import { usePreviewQualityForwarding } from "./usePreviewQualityForwarding";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  usePlayerStore.getState().setPreviewQuality(1);
  usePlayerStore.getState().setPreviewCopiesCanRetry?.(false);
  usePlayerStore.getState().setPreviewCopies(null);
});

function mount(frame: { postMessage: (message: unknown) => void } | null) {
  const iframeRef = {
    current: frame ? ({ contentWindow: frame } as unknown as HTMLIFrameElement) : null,
  };
  function Probe() {
    usePreviewQualityForwarding(iframeRef);
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(React.createElement(Probe)));
  return root;
}

const actions = (postMessage: ReturnType<typeof vi.fn>) =>
  postMessage.mock.calls.map(([message]) => (message as { action: string }).action);

describe("usePreviewQualityForwarding", () => {
  it("sends the level when it changes, and each retry, to the preview", () => {
    const postMessage = vi.fn();
    mount({ postMessage });

    act(() => usePlayerStore.getState().setPreviewQuality(0.5));
    expect(postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "set-preview-quality", level: 0.5 }),
      "*",
    );

    const before = postMessage.mock.calls.length;
    act(() => usePlayerStore.getState().retryPreviewCopies());
    expect(actions(postMessage).slice(before)).toEqual(["retry-preview-copies"]);
  });

  it("asks the preview for its facts each time they are requested", () => {
    const postMessage = vi.fn();
    mount({ postMessage });
    const before = postMessage.mock.calls.length;

    act(() => usePlayerStore.getState().requestPreviewFacts());
    expect(actions(postMessage).slice(before)).toEqual(["request-preview-facts"]);
  });

  it("does nothing while there is no preview", () => {
    mount(null);
    expect(() => act(() => usePlayerStore.getState().setPreviewQuality(0.25))).not.toThrow();
  });

  // fails without the fix: previewCopiesCanRetry did not exist and was not forwarded with preview quality.
  it("defaults previewCopiesCanRetry to false and forwards capability changes", () => {
    const postMessage = vi.fn();
    expect(usePlayerStore.getState().previewCopiesCanRetry).toBe(false);
    mount({ postMessage });

    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "set-preview-quality",
        level: 1,
        canRetryCopies: false,
      }),
      "*",
    );

    act(() => usePlayerStore.getState().setPreviewCopiesCanRetry(true));
    expect(postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "set-preview-quality",
        level: 1,
        canRetryCopies: true,
      }),
      "*",
    );
  });

  // fails without the fix: shadow promotion swapped iframeRef without replaying level or canRetryCopies.
  it("replays preview quality and Retry capability on shadow promotion and ignores unrelated iframes", () => {
    const firstPost = vi.fn();
    const promotedPost = vi.fn();
    const otherPost = vi.fn();
    const firstFrame = {
      contentWindow: { postMessage: firstPost },
      ownerDocument: document,
    } as unknown as HTMLIFrameElement;
    const promotedFrame = {
      contentWindow: { postMessage: promotedPost },
      ownerDocument: document,
    } as unknown as HTMLIFrameElement;
    const otherFrame = {
      contentWindow: { postMessage: otherPost },
      ownerDocument: document,
    } as unknown as HTMLIFrameElement;

    const iframeRef: { current: HTMLIFrameElement | null } = { current: firstFrame };
    usePlayerStore.getState().setPreviewQuality(0.5);
    usePlayerStore.getState().setPreviewCopiesCanRetry(true);
    usePlayerStore.getState().setPreviewCopies({
      total: 1,
      ready: 0,
      failed: 1,
      progress: 0,
      error: "failed",
    });

    function Probe() {
      usePreviewQualityForwarding(iframeRef);
      return null;
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => root.render(React.createElement(Probe)));

    // Unrelated iframe promotion is ignored.
    act(() => announcePreviewPromoted({ retired: null, live: otherFrame }));
    expect(otherPost).not.toHaveBeenCalled();

    // Promoting our shadow iframe clears stale copies and replays quality + capability even when unchanged.
    iframeRef.current = promotedFrame;
    act(() => announcePreviewPromoted({ retired: firstFrame, live: promotedFrame }));
    expect(usePlayerStore.getState().previewCopies).toBeNull();
    expect(promotedPost).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "set-preview-quality",
        level: 0.5,
        canRetryCopies: true,
      }),
      "*",
    );
  });
});
