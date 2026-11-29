// @vitest-environment happy-dom

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeHfColorGrading } from "@hyperframes/core/color-grading";
import { installReactActEnvironment } from "../../hooks/domSelectionTestHarness";
import type { DomEditSelection } from "./domEditing";
import { useColorGradingController } from "./useColorGradingController";
import { sealedPreviewFrame } from "../../player/lib/sealedPreviewFrame.test-helpers";
import { usePreviewIframeStore } from "../../player/store/previewIframeStore";
import { runtimeProtocolMetadata } from "@hyperframes/core/runtime/protocol";
import { PARITY_MODES as MODES, type ParityMode } from "../../../tests/parityModes";

installReactActEnvironment();

const closers: Array<() => void> = [];
afterEach(() => {
  closers.splice(0).forEach((close) => close());
  delete (window as { __hf?: unknown }).__hf;
  usePreviewIframeStore.setState({ iframe: null });
  document.body.innerHTML = "";
});

/** The frame's colour grading runtime, on the window the agent serves. */
function installFrameGrading(frameWindow: object = window, page = "") {
  const stopPlayback = vi.fn();
  const grading = {
    getStatus: vi.fn(() => ({ state: "active", message: "Shader active" })),
    renderPreviews: vi.fn(async (_target: unknown, candidates: Array<{ id: string }>) => ({
      width: 160,
      height: 90,
      images: candidates.map(({ id }) => ({
        id,
        dataUrl:
          id === "neutral"
            ? "https://example.com/x.png"
            : `data:image/png;base64,${page ? `${page}-${id}` : id}`,
      })),
    })),
    startPreviewPlayback: vi.fn(() => stopPlayback),
  };
  Object.assign(frameWindow, { __hf: { colorGrading: grading } });
  return { grading, stopPlayback };
}

const element = {
  element: document.createElement("video"),
  id: "s1-bg",
  hfId: "hf-bg",
  selector: "#s1-bg",
  selectorIndex: 0,
  tagName: "video",
  sourceFile: "index.html",
  dataAttributes: {},
} as unknown as DomEditSelection;
const target = { id: "s1-bg", hfId: "hf-bg", selector: "#s1-bg", selectorIndex: 0 };

function renderController(
  iframe: HTMLIFrameElement,
  previewIframeRef = { current: iframe },
  onSetAttributeQuiet = vi.fn(),
) {
  let latest: ReturnType<typeof useColorGradingController> | undefined;
  function Host() {
    latest = useColorGradingController({
      projectId: "proj",
      element,
      previewIframeRef,
      onSetAttributeQuiet,
    });
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(React.createElement(Host)));
  closers.unshift(() => act(() => root.unmount()));
  return () => {
    if (!latest) throw new Error("hook did not render");
    return latest;
  };
}

// Each poll flushes React's queued updates first; a check inside one act would never see them.
const settle = (check: () => void) =>
  vi.waitFor(
    async () => {
      await act(async () => {});
      check();
    },
    { timeout: 3_000 },
  );

describe("grade preview sealed", () => {
  it("reads the frame's grading status over the editing port", async () => {
    const { grading } = installFrameGrading();
    const state = renderController(sealedPreviewFrame().iframe);

    await settle(() =>
      expect(state().runtimeStatus).toEqual({ state: "active", message: "Shader active" }),
    );
    expect(grading.getStatus).toHaveBeenCalledWith(target);
  });

  it("draws preset cards the frame renders, and drops any that are not image data", async () => {
    const { grading } = installFrameGrading();
    const state = renderController(sealedPreviewFrame().iframe);

    act(() => state().requestPresetPreviews());
    await settle(() => expect(state().presetPreviews.images["bright-pop"]).toBeDefined());

    const [renderedFor, candidates, options] = grading.renderPreviews.mock.calls[0]!;
    expect(renderedFor).toEqual(target);
    expect(candidates).toHaveLength(18);
    expect(options).toMatchObject({ maxDimension: 160 });
    expect(state().presetPreviews).toMatchObject({ width: 160, height: 90 });
    expect(state().presetPreviews.images["bright-pop"]).toBe("data:image/png;base64,bright-pop");
    expect(state().presetPreviews.images.neutral).toBeUndefined();
  });

  it("draws no preset card from a frame batch longer than the cards asked for, or with a gap", async () => {
    for (const reshape of [
      (images: unknown[]) => [...images, images[0]],
      (images: unknown[]) => {
        delete images[1];
        return images;
      },
    ]) {
      const { grading } = installFrameGrading();
      const honest = grading.renderPreviews.getMockImplementation()!;
      grading.renderPreviews.mockImplementation(async (...args) => {
        const batch = await honest(...args);
        return { ...batch, images: reshape(batch.images) };
      });
      const state = renderController(sealedPreviewFrame().iframe);

      act(() => state().requestPresetPreviews());
      // A second request starts only after the first reply was handled.
      await settle(() => expect(grading.renderPreviews.mock.calls.length).toBeGreaterThan(1));
      expect(state().presetPreviews.images).toEqual({});
      closers.splice(0).forEach((close) => close());
    }
  });

  it("plays the hovered card in the frame and stops it when the hover ends", async () => {
    const { grading, stopPlayback } = installFrameGrading();
    const state = renderController(sealedPreviewFrame().iframe);
    const look = normalizeHfColorGrading({ preset: "bright-pop", intensity: 1 })!;

    act(() =>
      state().previewColorGrading(look, { animatedPreview: { kind: "presets", id: "bright-pop" } }),
    );
    await settle(() => expect(grading.renderPreviews).toHaveBeenCalled());
    expect(grading.startPreviewPlayback).toHaveBeenCalledWith(target);
    expect(grading.renderPreviews.mock.calls[0]![2]).toEqual({
      maxDimension: 160,
      useMediaTime: true,
    });
    await settle(() =>
      expect(state().presetPreviews.images["bright-pop"]).toBe("data:image/png;base64,bright-pop"),
    );

    act(() => state().previewColorGrading(null));
    await settle(() => expect(stopPlayback).toHaveBeenCalledTimes(1));
  });

  it("captures a graded frame from the frame", async () => {
    installFrameGrading();
    const state = renderController(sealedPreviewFrame().iframe);

    const frame = await act(() => state().captureGradedFrame());
    expect(frame).toEqual({ dataUrl: "data:image/png;base64,capture", width: 160, height: 90 });
  });
});

function gradedFrame(mode: ParityMode, page = "first") {
  if (mode === "sealed") {
    const { iframe, frame, reload, dispose } = sealedPreviewFrame();
    return {
      iframe,
      frameWindow: frame,
      host: window,
      reload,
      dispose,
      ...installFrameGrading(window, page),
    };
  }
  const iframe = document.body.appendChild(document.createElement("iframe"));
  const frameWindow = iframe.contentWindow!;
  const reload = () => void iframe.dispatchEvent(new Event("load"));
  return {
    iframe,
    frameWindow,
    host: frameWindow,
    reload,
    dispose: () => {},
    ...installFrameGrading(frameWindow, page),
  };
}

function gradesSentTo(frameWindow: { postMessage?: unknown }) {
  const grades: unknown[] = [];
  const send = frameWindow.postMessage as (message: unknown, ...rest: unknown[]) => void;
  frameWindow.postMessage = (
    message: { action?: string; grading?: unknown },
    ...rest: unknown[]
  ) => {
    if (message?.action === "set-color-grading") grades.push(message.grading);
    return send.call(frameWindow, message, ...rest);
  };
  return grades;
}

const ready = { source: "hf-preview", type: "ready", ...runtimeProtocolMetadata(30) };
const brighter = normalizeHfColorGrading({ adjust: { exposure: 1.5 } })!;

describe.each(MODES)("grading on a %s preview after a reload", (mode) => {
  const reloads = {
    "in place": (shown: ReturnType<typeof gradedFrame>) => {
      shown.reload();
      return { ...shown, ...installFrameGrading(shown.host, "reloaded") };
    },
    "into a new frame": (
      shown: ReturnType<typeof gradedFrame>,
      previewIframeRef: { current: HTMLIFrameElement },
    ) => {
      const next = gradedFrame(mode, "reloaded");
      shown.iframe.remove();
      shown.dispose();
      previewIframeRef.current = next.iframe;
      act(() => usePreviewIframeStore.setState({ iframe: next.iframe }));
      return next;
    },
  };

  it.each(Object.keys(reloads) as Array<keyof typeof reloads>)(
    "sends a grade still saving, and reads the shader status and preset cards again, after a reload %s",
    async (reload) => {
      const first = gradedFrame(mode);
      const previewIframeRef = { current: first.iframe };
      usePreviewIframeStore.setState({ iframe: first.iframe });
      const state = renderController(first.iframe, previewIframeRef, vi.fn());
      await settle(() => expect(state().runtimeStatus.state).toBe("active"));
      act(() => state().commitColorGrading(brighter));

      const shown = reloads[reload](first, previewIframeRef);
      shown.grading.getStatus.mockReturnValue({ state: "active", message: "Reloaded" });
      const grades = gradesSentTo(shown.frameWindow);
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", { data: ready, source: shown.frameWindow as Window }),
        );
      });

      await settle(() => expect(grades.at(-1)).toMatchObject({ adjust: { exposure: 1.5 } }));
      await settle(() => expect(state().runtimeStatus.message).toBe("Reloaded"));
      act(() => state().requestPresetPreviews());
      await settle(() =>
        expect(state().presetPreviews.images["bright-pop"]).toBe(
          "data:image/png;base64,reloaded-bright-pop",
        ),
      );
    },
  );

  it.each(Object.keys(reloads) as Array<keyof typeof reloads>)(
    "plays a hovered card and captures a graded frame in the preview, after a reload %s",
    async (reload) => {
      const first = gradedFrame(mode);
      const previewIframeRef = { current: first.iframe };
      usePreviewIframeStore.setState({ iframe: first.iframe });
      const state = renderController(first.iframe, previewIframeRef, vi.fn());
      await settle(() => expect(state().runtimeStatus.state).toBe("active"));

      const shown = reloads[reload](first, previewIframeRef);
      const look = normalizeHfColorGrading({ preset: "bright-pop", intensity: 1 })!;
      act(() =>
        state().previewColorGrading(look, {
          animatedPreview: { kind: "presets", id: "bright-pop" },
        }),
      );
      await settle(() => expect(shown.grading.startPreviewPlayback).toHaveBeenCalledWith(target));
      await settle(() =>
        expect(state().presetPreviews.images["bright-pop"]).toBe(
          "data:image/png;base64,reloaded-bright-pop",
        ),
      );
      act(() => state().previewColorGrading(null));
      await settle(() => expect(shown.stopPlayback).toHaveBeenCalledTimes(1));

      const frame = await act(() => state().captureGradedFrame());
      expect(frame).toEqual({
        dataUrl: "data:image/png;base64,reloaded-capture",
        width: 160,
        height: 90,
      });
    },
  );
});
