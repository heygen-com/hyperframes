// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../../player/store/playerStore";
import {
  holdRefreshReadsWhile,
  previewRequest,
  releaseEndedGestureHolds,
} from "../../player/lib/previewChannel";
import { resetOverlayFrameLoopForTests } from "./overlayFrameLoop";
import { sealedMotionPathHome, useMotionPathData } from "./useMotionPathData";
import {
  sealedPreviewFrame,
  type PortRequest,
} from "../../player/lib/sealedPreviewFrame.test-helpers";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const originalRaf = window.requestAnimationFrame;
let frames: Array<() => void> = [];
const runFrames = () =>
  act(() => {
    const batch = frames;
    frames = [];
    for (const frame of batch) frame();
  });

beforeEach(() => {
  window.requestAnimationFrame = ((callback: FrameRequestCallback) =>
    frames.push(() => callback(performance.now()))) as typeof window.requestAnimationFrame;
  // Armed, so the hook measures the layer before there is a path to draw.
  usePlayerStore.setState({ previewBooted: true, motionPathArmed: true });
});
afterEach(() => {
  resetOverlayFrameLoopForTests();
  window.requestAnimationFrame = originalRaf;
  usePlayerStore.setState({ previewBooted: false, motionPathArmed: false });
  document.body.innerHTML = "";
});

// fails without the fix: the hook read the layer from the frame's document, which a sealed frame keeps.
it("finds a sealed preview's layer home, so its motion path draws from the layer", async () => {
  document.body.innerHTML = `<main data-composition-id="main"><div id="box"></div></main>`;
  const box = document.getElementById("box")!;
  const layout = { offsetLeft: 100, offsetTop: 50, offsetWidth: 200, offsetHeight: 100 };
  for (const [key, value] of Object.entries(layout)) Object.defineProperty(box, key, { value });
  const iframe = sealedPreviewFrame().iframe;
  let home: unknown = null;
  function Probe() {
    const ref = useRef(iframe);
    home = useMotionPathData(ref, "#box").home;
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    act(() => root.render(createElement(Probe)));
    await vi.waitFor(() => {
      runFrames();
      expect(home).toEqual({ x: 200, y: 100, w: 200, h: 100, ax: 0, ay: 0 });
    });
  } finally {
    act(() => root.unmount());
  }
});

// fails without the fix: sealedMotionPathHome ran at "now" priority and the loop kept polling mid-drag.
it("pauses motion-path-home polling while a preview gesture is held and queues direct reads behind drafts", async () => {
  document.body.innerHTML = `<main data-composition-id="main"><div id="box"></div></main>`;
  const box = document.getElementById("box")!;
  const layout = { offsetLeft: 100, offsetTop: 50, offsetWidth: 200, offsetHeight: 100 };
  for (const [key, value] of Object.entries(layout)) Object.defineProperty(box, key, { value });
  const sent: unknown[] = [];
  const iframe = sealedPreviewFrame({
    wrapHandedOverPort(port) {
      const end = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        postMessage(request: PortRequest) {
          sent.push(request.kind);
          port.postMessage(request);
        },
        close: () => port.close(),
      };
      port.onmessage = (event) => end.onmessage?.(event);
      return end as unknown as MessagePort;
    },
  }).iframe;
  let home: unknown = null;
  function Probe() {
    const ref = useRef(iframe);
    home = useMotionPathData(ref, "#box").home;
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let dragging = false;
  try {
    act(() => root.render(createElement(Probe)));
    await vi.waitFor(() => {
      runFrames();
      expect(home).not.toBeNull();
    });
    // Flush any pre-drag MessageChannel delivery before starting the gesture.
    await sealedMotionPathHome(iframe, "#box");
    sent.length = 0;

    dragging = true;
    holdRefreshReadsWhile(() => dragging);
    for (let i = 0; i < 5; i++) {
      runFrames();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(sent.filter((k) => k === "motion-path-home")).toEqual([]);

    const direct = sealedMotionPathHome(iframe, "#box");
    const draft = previewRequest(iframe, "draft", { drafts: [] });
    await Promise.all([direct, draft]);
    expect(sent).toEqual(["draft", "motion-path-home"]);

    sent.length = 0;
    dragging = false;
    releaseEndedGestureHolds();
    await vi.waitFor(() => {
      runFrames();
      expect(sent).toContain("motion-path-home");
    });
  } finally {
    dragging = false;
    releaseEndedGestureHolds();
    act(() => root.unmount());
  }
});
