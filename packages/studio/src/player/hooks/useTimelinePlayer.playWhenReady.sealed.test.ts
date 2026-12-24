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
  const reportTimeline = async () => {
    act(report);
    await act(() => vi.waitFor(() => expect(store().elements).not.toHaveLength(0)));
  };
  const report = () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        origin: "null",
        data: {
          source: "hf-preview",
          type: "timeline",
          clips: [clip],
          durationSeconds: 10,
          durationInFrames: 300,
          ...runtimeProtocolMetadata(30),
        },
      }),
    );
  };
  const lastAction = () =>
    actions.filter((action) => action === "play" || action === "pause").at(-1);
  return { api, root, report, reportTimeline, lastAction };
}

it("a sealed preview that reports its timeline before its load keeps a Play pressed meanwhile", async () => {
  const { api, root, report, reportTimeline, lastAction } = sealedFilm();
  act(() => api.togglePlay());
  await reportTimeline();
  expect(store().timelineReady, "the load step still has to rewind it").toBe(false);

  act(() => api.onIframeLoad());
  await act(() => vi.waitFor(() => expect(store().timelineReady).toBe(true)));
  expect(store(), "the player has not heard the length yet").toMatchObject({ playWhenReady: true });
  act(report);
  await act(() => vi.waitFor(() => expect(store().isPlaying).toBe(true)));
  await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
  expect(store()).toMatchObject({ isPlaying: true, playWhenReady: false });
  expect(lastAction()).toBe("play");
  act(() => root.unmount());
});

it("a sealed frame that opens another composition waits for that one's load step too", async () => {
  const { api, root, report, reportTimeline } = sealedFilm();
  await reportTimeline();
  act(() => api.onIframeLoad());
  await act(() => vi.waitFor(() => expect(store().timelineReady).toBe(true)));

  act(() => api.resetPreviewSlots());
  act(() => usePlayerStore.setState({ elements: [] })); // so the next report is seen to land
  act(report); // the player listens to the new page from here
  await reportTimeline();
  expect(store().timelineReady).toBe(false);
  act(() => root.unmount());
});
