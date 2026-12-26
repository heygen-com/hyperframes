// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { runtimeProtocolMetadata } from "@hyperframes/core/runtime/protocol";
import { sealedPreviewFrame } from "../lib/sealedPreviewFrame.test-helpers";
import { usePlayerStore } from "../store/playerStore";
import { renderTimelinePlayerHarness, resetPlayerStore } from "./timelinePlayerTestHarness";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
  resetPlayerStore();
});

const store = () => usePlayerStore.getState();

/** A preview Studio cannot read into: its runtime reports the timeline, the frame's load event comes after. */
function sealedFilm() {
  const { api, root } = renderTimelinePlayerHarness();
  const { iframe, frame } = sealedPreviewFrame();
  const actions: unknown[] = [];
  const post = frame.postMessage as (message: unknown, ...rest: unknown[]) => void;
  frame.postMessage = (message: { action?: unknown }, ...rest: unknown[]) => {
    actions.push(message?.action);
    return post.call(frame, message, ...rest);
  };
  act(() => {
    api.iframeRef.current = iframe;
  });
  const clip = { id: "clip", label: "Clip", start: 0, duration: 10, track: 0, kind: "element" };
  const fromPage = (message: Record<string, unknown>) =>
    void window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        origin: "null",
        data: { source: "hf-preview", ...message, ...runtimeProtocolMetadata(30) },
      }),
    );
  const reportTimeline = async () => {
    act(report);
    await act(() => vi.waitFor(() => expect(store().elements).not.toHaveLength(0)));
  };
  const report = () =>
    fromPage({
      type: "timeline",
      clips: [clip],
      durationSeconds: 10,
      durationInFrames: 300,
    });
  const stateBeforePlay = () =>
    fromPage({ type: "state", currentTime: 0, frame: 0, isPlaying: false, playSeq: 0 });
  const lastAction = () =>
    actions.filter((action) => action === "play" || action === "pause").at(-1);
  const plays = () => actions.filter((action) => action === "play").length;
  return { api, root, report, reportTimeline, stateBeforePlay, lastAction, plays };
}

it.each([1, 2])(
  "a Play pressed on a sealed preview runs on after its load step (reports before the load: %i)",
  async (reports) => {
    const { api, root, report, reportTimeline, stateBeforePlay, lastAction, plays } = sealedFilm();
    act(() => api.togglePlay());
    await reportTimeline();
    // The first report has the player listen, the second gives it the film's length.
    if (reports === 2) act(report);
    act(stateBeforePlay); // sent before the page heard of the Play
    expect(store().isPlaying || store().playWhenReady).toBe(true);

    const before = plays();
    act(() => api.onIframeLoad());
    act(report);
    await act(() => vi.waitFor(() => expect(store().isPlaying).toBe(true)));
    await act(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    expect(store()).toMatchObject({ isPlaying: true, playWhenReady: false });
    expect(lastAction()).toBe("play");
    expect(plays() - before).toBe(1);
    act(() => root.unmount());
  },
);
