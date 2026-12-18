// @vitest-environment happy-dom

import React, { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLivePlayheadTime } from "../../hooks/useLivePlayheadTime";
import { liveTime, usePlayerStore } from "../store/playerStore";
import { PreviewSeekBar } from "./PreviewSeekBar";
import { useTimelineActiveClips } from "./useTimelineActiveClips";
import { useTimelinePlayhead } from "./useTimelinePlayhead";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
function mountNode(node: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(node));
  return { host, root };
}

beforeEach(() => {
  usePlayerStore.setState({ currentTime: 0, isPlaying: false, beatDragging: false });
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("studio 60Hz playback UI hotpath", () => {
  it("reads timeline scroll geometry before writing playhead transform on playing ticks", () => {
    const events: string[] = [];
    const scroll = document.createElement("div");
    let left = 0;
    Object.defineProperties(scroll, {
      clientWidth: {
        get: () => {
          events.push("read:clientWidth");
          return 800;
        },
      },
      scrollWidth: {
        get: () => {
          events.push("read:scrollWidth");
          return 20_000;
        },
      },
      scrollLeft: {
        get: () => {
          events.push("read:scrollLeft");
          return left;
        },
        set: (v: number) => {
          events.push("write:scrollLeft");
          left = v;
        },
      },
    });

    const playhead = document.createElement("div");
    let transformValue = "";
    Object.defineProperty(playhead, "style", {
      configurable: true,
      value: {
        get transform() {
          return transformValue;
        },
        set transform(v: string) {
          events.push("write:transform");
          transformValue = v;
        },
      },
    });

    function PlayheadHarness() {
      const scrollRef = useRef<HTMLDivElement | null>(scroll);
      const playheadRef = useRef<HTMLDivElement | null>(playhead);
      useTimelinePlayhead({
        playheadRef,
        scrollRef,
        syncScrollViewport: () => {},
        ppsRef: { current: 100 },
        durationRef: { current: 60 },
        isDragging: { current: false },
        currentTime: 0,
        zoomMode: "manual",
        zoomModeRef: { current: "manual" },
        fitPps: 20,
        fitPpsRef: { current: 20 },
        effectiveDuration: 60,
        pps: 100,
        timelineReady: true,
        elementsLength: 1,
        contentOrigin: 32,
      });
      return null;
    }

    mountNode(React.createElement(PlayheadHarness));
    usePlayerStore.setState({ isPlaying: true });

    let readAfterWriteFrames = 0;
    for (let f = 1; f <= 30; f++) {
      events.length = 0;
      act(() => liveTime.notify(8 + f / 60));
      const firstWrite = events.findIndex((e) => e.startsWith("write:"));
      const lastRead = events.findLastIndex((e) => e.startsWith("read:"));
      if (firstWrite !== -1 && lastRead > firstWrite) readAfterWriteFrames += 1;
    }

    expect(readAfterWriteFrames).toBe(0);
    expect(transformValue).toContain("translateX(");
  });

  it("skips 30Hz playback re-renders in useLivePlayheadTime when disabled", () => {
    vi.useFakeTimers();
    let disabledRenders = 0;
    let enabledRenders = 0;
    let enabledValue = 0;

    function Probe({ enabled }: { enabled: boolean }) {
      const value = useLivePlayheadTime(enabled);
      if (enabled) {
        enabledRenders += 1;
        enabledValue = value;
      } else {
        disabledRenders += 1;
      }
      return null;
    }

    mountNode(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(Probe, { enabled: false }),
        React.createElement(Probe, { enabled: true }),
      ),
    );
    act(() => usePlayerStore.setState({ isPlaying: true }));
    disabledRenders = 0;
    enabledRenders = 0;

    for (let f = 1; f <= 30; f++) {
      act(() => {
        liveTime.notify(f / 30);
        vi.advanceTimersByTime(34);
      });
    }

    expect(disabledRenders).toBe(0);
    expect(enabledRenders).toBeGreaterThanOrEqual(10);
    expect(enabledValue).toBeCloseTo(1, 3);
  });

  it("avoids rescanning clip DOM nodes on currentTime updates and updates active clips in place", () => {
    function ActiveHarness({ currentTime }: { currentTime: number }) {
      const scrollRef = useRef<HTMLDivElement>(null);
      useTimelineActiveClips({
        scrollRef,
        currentTime,
        clipStateVersion: 0,
        elementStateVersion: 0,
      });
      return React.createElement(
        "div",
        { ref: scrollRef, "data-testid": "scroll" },
        React.createElement("div", {
          "data-clip": "true",
          "data-el-id": "a",
          "data-clip-start": "0",
          "data-clip-end": "1",
        }),
        React.createElement("div", {
          "data-clip": "true",
          "data-el-id": "b",
          "data-clip-start": "1",
          "data-clip-end": "2",
        }),
      );
    }

    const { host, root } = mountNode(React.createElement(ActiveHarness, { currentTime: 0 }));
    const scroll = host.querySelector<HTMLDivElement>('[data-testid="scroll"]')!;
    const querySpy = vi.spyOn(scroll, "querySelectorAll");

    for (let i = 1; i <= 20; i++) {
      act(() => root.render(React.createElement(ActiveHarness, { currentTime: i * 0.1 })));
    }
    expect(querySpy).not.toHaveBeenCalled();

    const clipA = host.querySelector<HTMLElement>('[data-el-id="a"]')!;
    const clipB = host.querySelector<HTMLElement>('[data-el-id="b"]')!;
    expect(clipA.hasAttribute("data-active")).toBe(false);
    expect(clipB.hasAttribute("data-active")).toBe(true);

    act(() => liveTime.notify(0.5));
    expect(clipA.hasAttribute("data-active")).toBe(true);
    expect(clipB.hasAttribute("data-active")).toBe(false);
  });

  it("caches aria-valuetext in PreviewSeekBar without reading getAttribute on every 60Hz tick", () => {
    const { host } = mountNode(
      React.createElement(PreviewSeekBar, { duration: 10, disabled: false, onSeek: () => {} }),
    );
    const input = host.querySelector<HTMLInputElement>('input[type="range"]')!;
    const getAttrSpy = vi.spyOn(input, "getAttribute");
    const setAttrSpy = vi.spyOn(input, "setAttribute");

    for (let f = 1; f <= 30; f++) {
      act(() => liveTime.notify(0.1 + f * 0.01));
    }

    const ariaReads = getAttrSpy.mock.calls.filter(([name]) => name === "aria-valuetext");
    expect(ariaReads).toEqual([]);
    expect(setAttrSpy.mock.calls.length).toBeLessThanOrEqual(1);
  });
});
