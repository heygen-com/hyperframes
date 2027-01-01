// @vitest-environment happy-dom
// fails without the fix: a reloaded page became the visible one before its host could prepare it, so an
// app that holds changed elements back showed them for a frame first.

import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  beginStudioManualEditGesture,
  endStudioManualEditGesture,
} from "../../components/editor/manualEditGesture";
import { usePlayerStore } from "../store/playerStore";
import { BEFORE_PROMOTE_MAX_MS } from "./hostStepWithin";
import {
  makeAdapterWindow,
  makeFakeIframe,
  renderTimelinePlayerHarness,
  resetPlayerStore,
} from "./timelinePlayerTestHarness";
import { SHADOW_READY_BUDGETS, SHADOW_READY_TIMEOUT_MS } from "./useShadowPreviewReload";
import type { UseTimelinePlayerOptions } from "./useTimelinePlayer";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../utils/gsapSoftReload", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/gsapSoftReload")>()),
  ensureMotionPathPluginLoaded: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  resetPlayerStore();
});

/** A live preview, a reload, and its hidden page loaded and ready to be shown. */
function readyReload(beforePreviewShown?: UseTimelinePlayerOptions["beforePreviewShown"]) {
  const harness = renderTimelinePlayerHarness({ beforePreviewShown });
  const live = makeFakeIframe(makeAdapterWindow().win);
  act(() => {
    harness.getApi().iframeRef.current = live;
    harness.getApi().onIframeLoad();
  });
  act(() => harness.getApi().refreshPlayer());
  const slot = harness.getApi().previewSlots.find((s) => s.role === "shadow")!;
  const shadow = makeFakeIframe(makeAdapterWindow().win);
  act(() => {
    harness.getApi().setShadowIframeNode(shadow);
    harness.getApi().onShadowIframeLoad(slot.gen);
    harness.getApi().onShadowReadyChange(slot.gen, true);
  });
  return { ...harness, live, shadow };
}

const shown = (api: ReturnType<typeof readyReload>) => api.getApi().iframeRef.current;

describe("a host step before a reloaded preview is shown", () => {
  it("shows the new page at once when the host has no step", () => {
    const api = readyReload();
    expect(shown(api)).toBe(api.shadow);
    act(() => api.root.unmount());
  });

  it("hands the host the hidden page and shows it only once the step settles", async () => {
    let finish = () => {};
    const step = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const api = readyReload(step);
    await act(async () => await Promise.resolve());

    expect(step).toHaveBeenCalledTimes(1);
    expect(step).toHaveBeenCalledWith(api.shadow);
    expect(shown(api)).toBe(api.live);
    expect(api.getApi().previewSlots).toHaveLength(2);

    await act(async () => {
      finish();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(shown(api)).toBe(api.shadow);
    expect(api.getApi().previewSlots.map((s) => s.role)).toEqual(["live"]);
    act(() => api.root.unmount());
  });

  it("shows the new page anyway when the step fails, and says so", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const api = readyReload(() => {
      throw new Error("host broke");
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(shown(api)).toBe(api.shadow);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Preparing the new preview failed"),
      expect.any(Error),
    );
    act(() => api.root.unmount());
  });

  it("shows the new page after the time limit when the step never settles", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const api = readyReload(() => new Promise<void>(() => {}));
    await act(async () => void vi.advanceTimersByTime(BEFORE_PROMOTE_MAX_MS - 1));
    expect(shown(api)).toBe(api.live);

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(shown(api)).toBe(api.shadow);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${BEFORE_PROMOTE_MAX_MS} ms`));
    act(() => api.root.unmount());
  });

  it("does not count the host's step against the reload's time to get ready", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onPreviewReloadFailed = vi.fn();
    const step = () => new Promise<void>((resolve) => setTimeout(resolve, 200));
    const harness = renderTimelinePlayerHarness({
      beforePreviewShown: step,
      onPreviewReloadFailed,
    });
    act(() => {
      harness.getApi().iframeRef.current = makeFakeIframe(makeAdapterWindow().win);
      harness.getApi().onIframeLoad();
    });
    act(() => harness.getApi().refreshPlayer());
    act(() => void vi.advanceTimersByTime(SHADOW_READY_TIMEOUT_MS * SHADOW_READY_BUDGETS - 100));
    const slot = harness.getApi().previewSlots.find((s) => s.role === "shadow")!;
    const shadow = makeFakeIframe(makeAdapterWindow().win);
    act(() => {
      harness.getApi().setShadowIframeNode(shadow);
      harness.getApi().onShadowIframeLoad(slot.gen);
      harness.getApi().onShadowReadyChange(slot.gen, true);
    });

    await act(async () => void (await vi.advanceTimersByTimeAsync(200)));
    expect(onPreviewReloadFailed).not.toHaveBeenCalled();
    expect(harness.getApi().iframeRef.current).toBe(shadow);
    act(() => harness.root.unmount());
  });

  it("gives up on a page that starts loading again while its picture is waited for", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onPreviewReloadFailed = vi.fn();
    const harness = renderTimelinePlayerHarness({
      beforePreviewShown: async () => {},
      onPreviewReloadFailed,
    });
    act(() => {
      harness.getApi().iframeRef.current = makeFakeIframe(makeAdapterWindow().win);
      harness.getApi().onIframeLoad();
    });
    act(() => harness.getApi().refreshPlayer());
    const { gen } = harness.getApi().previewSlots.find((s) => s.role === "shadow")!;
    const shadow = makeFakeIframe(makeAdapterWindow().win);
    const painted: Array<() => void> = [];
    Object.assign(shadow.contentWindow!, {
      __hfWaitForSeekCompletion: () => new Promise<void>((resolve) => painted.push(resolve)),
    });
    await act(async () => {
      harness.getApi().setShadowIframeNode(shadow);
      harness.getApi().onShadowIframeLoad(gen);
      harness.getApi().onShadowReadyChange(gen, true);
    });
    act(() => usePlayerStore.setState({ isPlaying: true }));
    await act(async () => painted[0]());
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(painted).toHaveLength(2);

    act(() => harness.getApi().onShadowReadyChange(gen, false));
    await act(async () => painted[1]());
    const limit = SHADOW_READY_TIMEOUT_MS * SHADOW_READY_BUDGETS;
    await act(async () => void (await vi.advanceTimersByTimeAsync(limit)));
    expect(onPreviewReloadFailed).toHaveBeenCalled();
    act(() => harness.root.unmount());
  });

  it.each([
    ["with a host step", async () => {}],
    ["without a host step", undefined],
  ])("gives up on a page that starts loading again under a drag, %s", async (_name, step) => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onPreviewReloadFailed = vi.fn();
    const harness = renderTimelinePlayerHarness({
      beforePreviewShown: step,
      onPreviewReloadFailed,
    });
    const live = makeFakeIframe(makeAdapterWindow().win);
    const page = document.implementation.createHTMLDocument("live");
    const dragged = page.body.appendChild(page.createElement("div"));
    Object.defineProperty(live, "contentDocument", { value: page, configurable: true });
    act(() => {
      harness.getApi().iframeRef.current = live;
      harness.getApi().onIframeLoad();
    });
    act(() => harness.getApi().refreshPlayer());
    const { gen } = harness.getApi().previewSlots.find((s) => s.role === "shadow")!;
    const drag = beginStudioManualEditGesture(dragged, "move");
    await act(async () => {
      harness.getApi().setShadowIframeNode(makeFakeIframe(makeAdapterWindow().win));
      harness.getApi().onShadowIframeLoad(gen);
      harness.getApi().onShadowReadyChange(gen, true);
    });
    act(() => harness.getApi().onShadowReadyChange(gen, false));
    const limit = SHADOW_READY_TIMEOUT_MS * SHADOW_READY_BUDGETS;
    await act(async () => void (await vi.advanceTimersByTimeAsync(limit)));
    expect(onPreviewReloadFailed).not.toHaveBeenCalled();

    await act(async () => endStudioManualEditGesture(dragged, drag));
    await act(async () => void (await vi.advanceTimersByTimeAsync(limit)));
    expect(onPreviewReloadFailed).toHaveBeenCalled();
    act(() => harness.root.unmount());
  });

  it("gives a page its whole time again after a drag, also when its frame came back meanwhile", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onPreviewReloadFailed = vi.fn();
    const harness = renderTimelinePlayerHarness({ onPreviewReloadFailed });
    const live = makeFakeIframe(makeAdapterWindow().win);
    const page = document.implementation.createHTMLDocument("live");
    const dragged = page.body.appendChild(page.createElement("div"));
    Object.defineProperty(live, "contentDocument", { value: page, configurable: true });
    act(() => {
      harness.getApi().iframeRef.current = live;
      harness.getApi().onIframeLoad();
    });
    act(() => harness.getApi().refreshPlayer());
    const { gen } = harness.getApi().previewSlots.find((s) => s.role === "shadow")!;
    const shadow = makeFakeIframe(makeAdapterWindow().win);
    const connected = vi.spyOn(shadow, "isConnected", "get").mockReturnValue(true);
    act(() => harness.getApi().setShadowIframeNode(shadow));
    act(() => void vi.advanceTimersByTime(SHADOW_READY_TIMEOUT_MS));
    connected.mockReturnValue(false);
    act(() => void vi.advanceTimersByTime(SHADOW_READY_TIMEOUT_MS));

    const drag = beginStudioManualEditGesture(dragged, "move");
    await act(async () => {
      harness.getApi().onShadowIframeLoad(gen);
      harness.getApi().onShadowReadyChange(gen, true);
    });
    connected.mockReturnValue(true);
    act(() => harness.getApi().setShadowIframeNode(shadow));
    act(() => harness.getApi().onShadowReadyChange(gen, false));
    await act(async () => endStudioManualEditGesture(dragged, drag));

    const limit = SHADOW_READY_TIMEOUT_MS * SHADOW_READY_BUDGETS;
    await act(async () => void (await vi.advanceTimersByTimeAsync(limit - 1000)));
    expect(onPreviewReloadFailed).not.toHaveBeenCalled();
    await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
    expect(onPreviewReloadFailed).toHaveBeenCalled();
    act(() => harness.root.unmount());
  });

  it("runs one step per reload and leaves a newer reload's step alone when an older one settles", async () => {
    vi.useFakeTimers();
    const finishes: Array<() => void> = [];
    const step = vi.fn(() => new Promise<void>((resolve) => finishes.push(resolve)));
    const harness = renderTimelinePlayerHarness({ beforePreviewShown: step });
    act(() => {
      harness.getApi().iframeRef.current = makeFakeIframe(makeAdapterWindow().win);
      harness.getApi().onIframeLoad();
    });
    const readyShadow = async () => {
      act(() => harness.getApi().refreshPlayer());
      const slot = harness.getApi().previewSlots.find((s) => s.role === "shadow")!;
      const shadow = makeFakeIframe(makeAdapterWindow().win);
      act(() => {
        harness.getApi().setShadowIframeNode(shadow);
        harness.getApi().onShadowIframeLoad(slot.gen);
        harness.getApi().onShadowReadyChange(slot.gen, true);
      });
      await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
      return { gen: slot.gen, shadow };
    };
    await readyShadow();
    const second = await readyShadow();
    expect(step).toHaveBeenCalledTimes(2);

    await act(async () => {
      finishes[0]();
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      harness.getApi().onShadowReadyChange(second.gen, false);
      harness.getApi().onShadowReadyChange(second.gen, true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(step).toHaveBeenCalledTimes(2);

    await act(async () => {
      finishes[1]();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(harness.getApi().iframeRef.current).toBe(second.shadow);
    act(() => harness.root.unmount());
  });
});
