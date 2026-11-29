// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeProtocolMetadata } from "@hyperframes/core/runtime/protocol";
import { PARITY_MODES as MODES, type ParityMode } from "../../../tests/parityModes";
import { sealedPreviewFrame } from "../lib/sealedPreviewFrame.test-helpers";
import { usePlayerStore } from "../store/playerStore";
import {
  makeAdapterWindow,
  makeFakeIframe,
  paintShadow,
  renderTimelinePlayerHarness,
  resetPlayerStore,
} from "./timelinePlayerTestHarness";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
  resetPlayerStore();
});

/** A preview the timeline player shows: one Studio reads, or a sealed one it drives over the bridge. */
function playablePreview(mode: ParityMode) {
  if (mode === "sealed") {
    const { iframe, frame, reload } = sealedPreviewFrame();
    const actions: unknown[] = [];
    const post = frame.postMessage as (message: unknown, ...rest: unknown[]) => void;
    frame.postMessage = (message: { action?: unknown }, ...rest: unknown[]) => {
      actions.push(message?.action);
      return post.call(frame, message, ...rest);
    };
    const played = () => actions.filter((action) => action === "play").length;
    const reportTimeline = () =>
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          origin: "null",
          data: {
            source: "hf-preview",
            type: "timeline",
            clips: [],
            durationSeconds: 10,
            durationInFrames: 300,
            ...runtimeProtocolMetadata(30),
          },
        }),
      );
    return { iframe, keys: window as EventTarget, played, reload, reportTimeline };
  }
  const page = () => {
    const { adapter, win } = makeAdapterWindow();
    const { addEventListener: _add, removeEventListener: _remove, ...rest } = win;
    return { adapter, frameWindow: Object.assign(new EventTarget(), rest) };
  };
  let shown = page();
  const iframe = makeFakeIframe(shown.frameWindow);
  iframe.src = "http://localhost/api/projects/demo/preview";
  const reload = () => {
    shown = page();
    Object.defineProperty(iframe, "contentWindow", {
      value: shown.frameWindow,
      configurable: true,
    });
  };
  return {
    iframe,
    get keys() {
      return shown.frameWindow as EventTarget;
    },
    played: () => shown.adapter.play.mock.calls.length,
    reload,
    reportTimeline: () => {},
  };
}

describe.each(MODES)("playback keys in a %s preview", (mode) => {
  it("play once per Space after the preview reloads in place", async () => {
    const preview = playablePreview(mode);
    const { getApi, root } = renderTimelinePlayerHarness();
    act(() => {
      getApi().iframeRef.current = preview.iframe;
      getApi().onIframeLoad();
    });

    preview.reload();
    act(() => getApi().onIframeLoad());
    act(() => usePlayerStore.setState({ timelineReady: true }));
    const space = new KeyboardEvent("keydown", { key: " ", code: "Space", cancelable: true });
    act(() => void preview.keys.dispatchEvent(space));

    expect(preview.played()).toBe(1);
    act(() => root.unmount());
  });

  it("play once per Space after the preview reloads into a new frame", async () => {
    const first = playablePreview(mode);
    const { getApi, root } = renderTimelinePlayerHarness();
    act(() => {
      getApi().iframeRef.current = first.iframe;
      getApi().onIframeLoad();
    });

    const next = playablePreview(mode);
    // A scene swap that cannot fetch falls back to loading the whole film into a new frame.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("offline");
      }),
    );
    act(() => getApi().refreshPlayer());
    await vi.waitFor(() =>
      expect(getApi().previewSlots.some((slot) => slot.role === "shadow")).toBe(true),
    );
    vi.unstubAllGlobals();
    await paintShadow(getApi, next.iframe);
    act(() => next.reportTimeline());
    await vi.waitFor(() => expect(getApi().iframeRef.current).toBe(next.iframe));
    act(() => usePlayerStore.setState({ timelineReady: true }));
    const space = new KeyboardEvent("keydown", { key: " ", code: "Space", cancelable: true });
    act(() => void next.keys.dispatchEvent(space));

    expect(next.played()).toBe(1);
    expect(first.played()).toBe(0);
    act(() => root.unmount());
  });
});
