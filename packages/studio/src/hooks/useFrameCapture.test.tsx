// @vitest-environment happy-dom

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveTime, usePlayerStore } from "../player";
import { usePreviewVariablesStore } from "./previewVariablesStore";
import { useFrameCapture } from "./useFrameCapture";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let renders = 0;
let capture: ReturnType<typeof useFrameCapture>;

function Harness() {
  renders += 1;
  capture = useFrameCapture({
    projectId: "p",
    activeCompPath: null,
    showToast: () => {},
    waitForPendingDomEditSaves: async () => {},
  });
  return null;
}

const shownTime = () => new URL(capture.captureFrameHref).searchParams.get("t");

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  usePlayerStore.setState({ isPlaying: false, currentTime: 2 });
  renders = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(React.createElement(Harness)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  usePreviewVariablesStore.getState().setValues(null);
});

describe("useFrameCapture", () => {
  it("captures the variable values on screen, from the link and from a click", async () => {
    const valuesIn = (href: string) => new URL(href).searchParams.get("variables");
    expect(valuesIn(capture.captureFrameHref)).toBeNull();
    const fetched: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      fetched.push(String(input));
      return new Response("no", { status: 500 });
    });
    const values = { TITLE: "After & more", BACK: "#22aa44" };
    act(() => usePreviewVariablesStore.getState().setValues(values));

    expect(valuesIn(capture.captureFrameHref)).toBe(JSON.stringify(values));
    const click = { preventDefault: () => {} } as React.MouseEvent<HTMLAnchorElement>;
    await act(async () => capture.handleCaptureFrameClick(click));
    expect(fetched.map(valuesIn)).toEqual([JSON.stringify(values)]);

    act(() => usePreviewVariablesStore.getState().setValues(null));
    expect(valuesIn(capture.captureFrameHref)).toBeNull();
  });

  it("does not re-render on playback frames", () => {
    usePlayerStore.setState({ isPlaying: true });
    const before = renders;
    act(() => {
      for (let i = 1; i <= 30; i++) liveTime.notify(2 + i / 60);
    });
    expect(renders).toBe(before);
  });

  it("points the capture at the live playhead while playing", () => {
    usePlayerStore.setState({ isPlaying: true });
    act(() => liveTime.notify(7.5));
    act(() => capture.refreshCaptureFrameTime());
    expect(shownTime()).toBe("7.500");
  });

  it("points the capture at the store time while paused", () => {
    act(() => liveTime.notify(7.5));
    usePlayerStore.setState({ isPlaying: false, currentTime: 3 });
    act(() => capture.refreshCaptureFrameTime());
    expect(shownTime()).toBe("3.000");
  });
});
