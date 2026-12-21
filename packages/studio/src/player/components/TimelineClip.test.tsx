// @vitest-environment happy-dom

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TimelineElement } from "../store/playerStore";
import { TimelineClip } from "./TimelineClip";
import { ClipFadesContext } from "./TimelineClipFades";
import { ClipPeakDescriptionContext } from "./ClipPeakTooltip";
import type { TimelineEditCapabilities } from "./timelineEditing";
import { defaultTimelineTheme, type TimelineTheme } from "./timelineTheme";
import { TOOLTIP_HOVER_DELAY_MS } from "../../components/ui/Tooltip";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  configurable: true,
  value: true,
});

afterEach(() => {
  document.body.innerHTML = "";
});

const capabilities: TimelineEditCapabilities = {
  canMove: true,
  canTrimStart: true,
  canTrimEnd: true,
  canWrite: true,
};

function renderClip({
  element,
  pps = 100,
  isSelected = false,
  hasCustomContent = true,
  isComposition = false,
  tabIndex = -1,
  theme = defaultTimelineTheme,
  children,
}: {
  element: TimelineElement;
  pps?: number;
  isSelected?: boolean;
  hasCustomContent?: boolean;
  isComposition?: boolean;
  tabIndex?: 0 | -1;
  theme?: TimelineTheme;
  children?: React.ReactNode;
}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onClick = vi.fn();

  act(() => {
    root.render(
      <TimelineClip
        el={element}
        pps={pps}
        clipY={0}
        isSelected={isSelected}
        isHovered={false}
        hasCustomContent={hasCustomContent}
        capabilities={capabilities}
        theme={theme}
        isComposition={isComposition}
        tabIndex={tabIndex}
        onHoverStart={vi.fn()}
        onHoverEnd={vi.fn()}
        onClick={onClick}
        onDoubleClick={vi.fn()}
      >
        {children ?? <div data-custom-content="true" />}
      </TimelineClip>,
    );
  });

  return { host, onClick, root };
}

describe("TimelineClip", () => {
  it("hands its content the clip's fades, and none to a clip the mixer does not hear", () => {
    const seen: unknown[] = [];
    function Probe() {
      seen.push(React.useContext(ClipFadesContext));
      return null;
    }
    const render = (element: TimelineElement) => {
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      act(() => {
        root.render(
          <TimelineClip
            el={element}
            pps={100}
            clipY={0}
            isSelected={false}
            isHovered={false}
            hasCustomContent
            capabilities={capabilities}
            isComposition={false}
            onHoverStart={vi.fn()}
            onHoverEnd={vi.fn()}
            onClick={vi.fn()}
            onDoubleClick={vi.fn()}
          >
            <Probe />
          </TimelineClip>,
        );
      });
      act(() => root.unmount());
    };
    render({ id: "music", tag: "audio", start: 0, duration: 4, track: 0, fadeIn: 1, fadeOut: 0.5 });
    render({ id: "title", tag: "div", start: 0, duration: 4, track: 0, fadeIn: 1 });
    expect(seen).toEqual([{ fadeIn: 1, fadeOut: 0.5, duration: 4 }, null]);
  });

  it("gives both halves of a link group the same label colour, and unlinked clips none", () => {
    const colorOf = (element: TimelineElement) => {
      const { host, root } = renderClip({ element });
      const clip = host.querySelector<HTMLElement>(".timeline-clip");
      const color = clip?.getAttribute("data-link-color") ?? null;
      expect(clip?.style.getPropertyValue("--clip-link-color") || null).toBe(color);
      act(() => root.unmount());
      return color;
    };
    const base = { start: 0, duration: 2, track: 0 };
    const video = colorOf({ id: "v", tag: "video", link: "lk-3", ...base });
    expect(video).not.toBeNull();
    expect(colorOf({ id: "a", tag: "audio", link: "lk-3", ...base })).toBe(video);
    expect(colorOf({ id: "b", tag: "audio", link: "lk-4", ...base })).not.toBe(video);
    expect(colorOf({ id: "c", tag: "audio", ...base })).toBeNull();
  });

  it("renders the clip label above custom content without showing default timecode", () => {
    const { host, root } = renderClip({
      element: { id: "hero", label: "Hero", tag: "div", start: 1, duration: 1, track: 0 },
    });

    expect(host.querySelector(".timeline-clip__name")?.textContent).toBe("Hero");
    expect(host.querySelector(".timeline-clip__timecode")).toBeNull();

    act(() => root.unmount());
  });

  it("names a speed-changed clip like Premiere: [150%] for a constant rate, [ramp] for a lane", () => {
    const fast = renderClip({
      element: {
        id: "a",
        label: "Hero",
        tag: "video",
        start: 0,
        duration: 2,
        track: 0,
        playbackRate: 1.5,
      },
    });
    expect(fast.host.querySelector(".timeline-clip__name")?.textContent).toBe("Hero [150%]");
    act(() => fast.root.unmount());
    const automation = JSON.stringify({
      version: 1,
      lanes: [
        {
          target: "rate",
          points: [
            { t: 0, v: 0.5 },
            { t: 1, v: 1 },
          ],
        },
      ],
    });
    const ramp = renderClip({
      element: {
        id: "b",
        label: "Hero",
        tag: "video",
        start: 0,
        duration: 2,
        track: 0,
        automation,
      },
    });
    expect(ramp.host.querySelector(".timeline-clip__name")?.textContent).toBe("Hero [ramp]");
    act(() => ramp.root.unmount());
  });

  it("keeps the name band under 60px even when the clip is selected", () => {
    const { host, root } = renderClip({
      element: { id: "fx", label: "FX", tag: "div", start: 0, duration: 1, track: 0 },
      pps: 59,
      isSelected: true,
    });

    expect(host.querySelector(".timeline-clip__name")?.textContent).toBe("FX");
    expect(host.querySelector(".timeline-clip__timecode")).toBeNull();
    expect(host.querySelector(".timeline-clip")?.getAttribute("data-ladder")).toBe("picture");

    act(() => root.unmount());
  });

  it("keeps the label at 60px and fills one frame under 24px", () => {
    const labeled = renderClip({
      element: { id: "wide", label: "City", tag: "video", start: 0, duration: 1, track: 0 },
      pps: 200,
    });
    expect(labeled.host.querySelector(".timeline-clip__name")?.textContent).toBe("City");
    expect(labeled.host.querySelector(".timeline-clip")?.getAttribute("data-ladder")).toBe(
      "labeled",
    );
    expect(labeled.host.querySelector<HTMLElement>(".timeline-clip")?.style.borderRadius).toBe(
      "var(--timeline-clip-radius)",
    );
    act(() => labeled.root.unmount());

    const frame = renderClip({
      element: { id: "sliver", label: "City", tag: "img", start: 0, duration: 1, track: 0 },
      pps: 23,
      isSelected: true,
    });
    expect(frame.host.querySelector(".timeline-clip__name")?.textContent).toBe("City");
    expect(frame.host.querySelector(".timeline-clip")?.getAttribute("data-ladder")).toBe("frame");
    act(() => frame.root.unmount());
  });

  it("gives audio clips the pill radius", () => {
    const { host, root } = renderClip({
      element: { id: "vo", label: "Voice", tag: "audio", start: 0, duration: 2, track: 1 },
      pps: 100,
    });
    expect(host.querySelector<HTMLElement>(".timeline-clip")?.style.borderRadius).toBe(
      "var(--timeline-clip-audio-radius)",
    );
    act(() => root.unmount());
  });

  it("marks hidden clips for active-state suppression", () => {
    const { host, root } = renderClip({
      element: {
        id: "hidden",
        label: "Hidden",
        tag: "div",
        start: 0,
        duration: 1,
        track: 0,
        hidden: true,
      },
    });

    expect(host.querySelector(".timeline-clip")?.getAttribute("data-clip-hidden")).toBe("true");

    act(() => root.unmount());
  });

  it("applies selected styling when rendered as selected", () => {
    const { host, root } = renderClip({
      element: { id: "selected", label: "Selected", tag: "div", start: 0, duration: 1, track: 0 },
      isSelected: true,
    });

    expect(host.querySelector(".timeline-clip")?.classList.contains("is-selected")).toBe(true);

    act(() => root.unmount());
  });

  it("passes clip and handle theme tokens to the rendered elements", () => {
    const theme: TimelineTheme = {
      ...defaultTimelineTheme,
      clipBackground: "var(--test-clip-bg)",
      clipBackgroundActive: "var(--test-clip-bg-active)",
      clipBackgroundHover: "var(--test-clip-bg-hover)",
      clipBackgroundDragging: "var(--test-clip-bg-dragging)",
      clipBorder: "var(--test-clip-border)",
      clipBorderHover: "var(--test-clip-border-hover)",
      clipBorderActive: "var(--test-clip-border-active)",
      handleColor: "var(--test-handle)",
    };
    const { host, root } = renderClip({
      element: { id: "themed", label: "Themed", tag: "div", start: 0, duration: 1, track: 0 },
      isSelected: true,
      theme,
    });
    const clip = host.querySelector<HTMLElement>(".timeline-clip")!;
    expect(clip.style.getPropertyValue("--clip-bg")).toBe("var(--test-clip-bg)");
    expect(clip.style.getPropertyValue("--clip-border-active")).toBe(
      "var(--test-clip-border-active)",
    );
    expect(clip.style.getPropertyValue("--clip-handle")).toBe("var(--test-handle)");
    expect(clip.querySelector<HTMLElement>(".timeline-clip__handle-bar")?.style.background).toBe(
      "var(--clip-handle)",
    );
    act(() => root.unmount());
  });

  it("keeps default token references off the properties they resolve", () => {
    const { host, root } = renderClip({
      element: {
        id: "default-theme",
        label: "Default",
        tag: "div",
        start: 0,
        duration: 1,
        track: 0,
      },
      isSelected: true,
    });
    const clip = host.querySelector<HTMLElement>(".timeline-clip")!;
    expect(clip.style.getPropertyValue("--clip-bg")).toBe("var(--timeline-clip-bg)");
    expect(clip.style.getPropertyValue("--clip-bg")).not.toBe("var(--clip-bg)");
    expect(clip.style.getPropertyValue("--clip-handle")).toBe("var(--timeline-handle)");
    act(() => root.unmount());
  });

  it("is a roving native button with explicit selection semantics", () => {
    const { host, onClick, root } = renderClip({
      element: { id: "hero", label: "Hero", tag: "div", start: 1, duration: 2, track: 0 },
      isSelected: true,
    });
    const clip = host.querySelector<HTMLButtonElement>(".timeline-clip")!;
    expect(clip.type).toBe("button");
    expect(clip.tabIndex).toBe(-1);
    expect(clip.getAttribute("aria-pressed")).toBe("true");
    act(() => clip.click());
    expect(onClick).toHaveBeenCalledOnce();
    act(() => root.unmount());
  });

  function setScrollMetrics(el: Element, scrollWidth: number, clientWidth: number) {
    Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth });
    Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth });
  }

  it("shows the full label in the shared tooltip when truncated on hover and focus, and none when it fits", async () => {
    vi.useFakeTimers();
    try {
      const longClip = renderClip({
        element: {
          id: "long",
          label: "Very Long Timeline Clip Title That Does Not Fit",
          tag: "div",
          start: 1,
          duration: 2,
          track: 0,
        },
        tabIndex: 0,
      });
      const clipButton = longClip.host.querySelector<HTMLButtonElement>(".timeline-clip")!;
      // Remains a direct child of its container (no wrapper span breaking TimelineLanes sibling selectors).
      expect(clipButton.parentElement).toBe(longClip.host);
      const longName = longClip.host.querySelector(".timeline-clip__name")!;
      setScrollMetrics(longName, 220, 80);

      act(() => {
        clipButton.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      });
      // Respects the shared hover delay before opening.
      act(() => {
        vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS - 1);
      });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      const tooltip = document.querySelector('[role="tooltip"]');
      expect(tooltip?.textContent).toBe(
        "Very Long Timeline Clip Title That Does Not Fit • 1.0s to 3.0s",
      );
      expect(clipButton.getAttribute("aria-describedby")).toBe(tooltip?.id);
      expect(clipButton.hasAttribute("title")).toBe(false);

      // Pressing or leaving closes the tooltip and restores the native title.
      act(() => {
        clipButton.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(clipButton.getAttribute("title")).toBe(
        "Very Long Timeline Clip Title That Does Not Fit • 1.0s to 3.0s",
      );

      // Focus opens immediately and blur closes.
      await act(async () => clipButton.focus());
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
        "Very Long Timeline Clip Title That Does Not Fit • 1.0s to 3.0s",
      );
      act(() => clipButton.blur());
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      act(() => longClip.root.unmount());

      // Short label that fits never opens the shared tooltip.
      const shortClip = renderClip({
        element: { id: "short", label: "Intro", tag: "div", start: 0, duration: 2, track: 0 },
        tabIndex: 0,
      });
      const shortButton = shortClip.host.querySelector<HTMLButtonElement>(".timeline-clip")!;
      const shortName = shortClip.host.querySelector(".timeline-clip__name")!;
      setScrollMetrics(shortName, 40, 80);

      await act(async () => {
        shortButton.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
        vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS + 50);
      });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      await act(async () => shortButton.focus());
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(shortButton.getAttribute("title")).toBe("Intro • 0.0s to 2.0s");
      act(() => shortClip.root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the composition name and double-click hint when a composition clip label is cut off", async () => {
    const { host, root } = renderClip({
      element: {
        id: "comp",
        label: "Long Subcomposition Title",
        compositionSrc: "compositions/sub.html",
        tag: "div",
        start: 0,
        duration: 2,
        track: 0,
      },
      isComposition: true,
      tabIndex: 0,
    });
    const clipButton = host.querySelector<HTMLButtonElement>(".timeline-clip")!;
    setScrollMetrics(host.querySelector(".timeline-clip__name")!, 180, 60);

    await act(async () => clipButton.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      "Long Subcomposition Title • Double-click to open",
    );
    act(() => root.unmount());
  });

  it("shows truncated label on audio clips while keeping peak warnings higher priority", async () => {
    function PeakSetter({ detail }: { detail: string | null }) {
      const setDetail = React.useContext(ClipPeakDescriptionContext);
      React.useEffect(() => {
        setDetail?.(detail);
      }, [detail, setDetail]);
      return null;
    }

    const { host, root } = renderClip({
      element: {
        id: "aud",
        label: "Long Background Narration Track",
        tag: "audio",
        start: 0,
        duration: 2,
        track: 1,
      },
      tabIndex: 0,
      children: <PeakSetter detail={null} />,
    });
    const clipButton = host.querySelector<HTMLButtonElement>(".timeline-clip")!;
    setScrollMetrics(host.querySelector(".timeline-clip__label")!, 200, 70);

    await act(async () => clipButton.focus());
    await vi.waitFor(() =>
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
        "Long Background Narration Track • 0.0s to 2.0s",
      ),
    );

    act(() => {
      root.render(
        <TimelineClip
          el={{
            id: "aud",
            label: "Long Background Narration Track",
            tag: "audio",
            start: 0,
            duration: 2,
            track: 1,
          }}
          pps={100}
          clipY={0}
          isSelected={false}
          isHovered={false}
          hasCustomContent
          capabilities={capabilities}
          isComposition={false}
          tabIndex={0}
          onHoverStart={vi.fn()}
          onHoverEnd={vi.fn()}
          onClick={vi.fn()}
          onDoubleClick={vi.fn()}
        >
          <PeakSetter detail="Peaks −0.2 dBFS at this volume; export lowers the whole mix" />
        </TimelineClip>,
      );
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
        "Peaks −0.2 dBFS at this volume; export lowers the whole mix",
      ),
    );
    act(() => root.unmount());
  });

  it("leaves Space for playback after a pointer click and preserves keyboard focus", () => {
    const { host, root } = renderClip({
      element: { id: "first", tag: "div", start: 0, duration: 2, track: 0 },
      tabIndex: 0,
    });
    const clip = host.querySelector<HTMLButtonElement>(".timeline-clip")!;
    try {
      act(() => {
        clip.focus();
        clip.click();
      });
      expect(document.activeElement).toBe(clip);
      act(() => {
        const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
        clip.dispatchEvent(press);
        expect(press.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(document.body);
        clip.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      });
      expect(document.activeElement).toBe(document.body);
    } finally {
      act(() => root.unmount());
    }
  });

  it("does not open the tooltip on pointerdown followed by non-keyboard focus", async () => {
    const { host, root } = renderClip({
      element: {
        id: "drag-clip",
        label: "Long Clip Title That Should Not Flash On Click",
        tag: "div",
        start: 0,
        duration: 2,
        track: 0,
      },
      tabIndex: 0,
    });
    const clipButton = host.querySelector<HTMLButtonElement>(".timeline-clip")!;
    setScrollMetrics(host.querySelector(".timeline-clip__name")!, 220, 80);

    const protoMatches = HTMLElement.prototype.matches;
    const matchesSpy = vi.spyOn(clipButton, "matches").mockImplementation(function (
      this: HTMLButtonElement,
      selector: string,
    ) {
      if (selector === ":focus-visible") return false;
      return protoMatches.call(this, selector);
    });

    act(() => {
      clipButton.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      clipButton.focus();
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(clipButton.getAttribute("title")).toBe(
      "Long Clip Title That Should Not Flash On Click • 0.0s to 2.0s",
    );

    matchesSpy.mockRestore();
    act(() => clipButton.blur());
    await act(async () => clipButton.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      "Long Clip Title That Should Not Flash On Click • 0.0s to 2.0s",
    );
    act(() => root.unmount());
  });

  it("dismisses the controlled tooltip when pressing Escape on both video and audio clips", async () => {
    const videoClip = renderClip({
      element: {
        id: "esc-video",
        label: "Long Video Clip Dismissed By Escape",
        tag: "video",
        start: 0,
        duration: 2,
        track: 0,
      },
      tabIndex: 0,
    });
    const videoButton = videoClip.host.querySelector<HTMLButtonElement>(".timeline-clip")!;
    setScrollMetrics(videoClip.host.querySelector(".timeline-clip__name")!, 220, 80);

    await act(async () => videoButton.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      "Long Video Clip Dismissed By Escape • 0.0s to 2.0s",
    );

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(videoButton.getAttribute("aria-describedby")).toBeNull();
    expect(videoButton.getAttribute("title")).toBe(
      "Long Video Clip Dismissed By Escape • 0.0s to 2.0s",
    );
    act(() => videoClip.root.unmount());

    const audioClip = renderClip({
      element: {
        id: "esc-audio",
        label: "Long Audio Clip Dismissed By Escape",
        tag: "audio",
        start: 0,
        duration: 2,
        track: 1,
      },
      tabIndex: 0,
    });
    const audioButton = audioClip.host.querySelector<HTMLButtonElement>(".timeline-clip")!;
    setScrollMetrics(audioClip.host.querySelector(".timeline-clip__label")!, 220, 80);

    await act(async () => audioButton.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      "Long Audio Clip Dismissed By Escape • 0.0s to 2.0s",
    );

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(audioButton.getAttribute("aria-describedby")).toBeNull();
    act(() => audioClip.root.unmount());
  });

  it("clears the pending hover timer when unmounted before the hover delay fires", () => {
    vi.useFakeTimers();
    try {
      const { host, root } = renderClip({
        element: {
          id: "unmount-timer",
          label: "Long Clip Unmounted Mid Hover",
          tag: "div",
          start: 0,
          duration: 2,
          track: 0,
        },
        tabIndex: 0,
      });
      const clipButton = host.querySelector<HTMLButtonElement>(".timeline-clip")!;
      setScrollMetrics(host.querySelector(".timeline-clip__name")!, 220, 80);

      act(() => {
        clipButton.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      });
      expect(vi.getTimerCount()).toBe(1);

      act(() => root.unmount());
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
