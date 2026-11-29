// @vitest-environment happy-dom

import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeProtocolMetadata } from "@hyperframes/core/runtime/protocol";
import { PARITY_MODES as MODES, type ParityMode } from "../../../tests/parityModes";
import { useAppHotkeys } from "../../hooks/useAppHotkeys";
import { useDomEditPreviewSync } from "../../hooks/useDomEditPreviewSync";
import { useLivePreviewIframe } from "../../hooks/useLivePreviewIframe";
import { sealedPreviewFrame } from "../lib/sealedPreviewFrame.test-helpers";
import { usePlayerStore } from "../store/playerStore";
import {
  makeAdapterWindow,
  makeFakeIframe,
  paintShadow,
  resetPlayerStore,
} from "./timelinePlayerTestHarness";
import { useTimelinePlayer } from "./useTimelinePlayer";

vi.mock("../../utils/studioTelemetry", () => ({ trackStudioEvent: vi.fn() }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  closers.splice(0).forEach((close) => close());
  vi.unstubAllGlobals();
  focus.on = null;
  document.body.innerHTML = "";
  resetPlayerStore();
});

/** Which preview the user last clicked into: a browser sends their keys to that frame. */
const focus: { on: HTMLIFrameElement | null } = { on: null };
Object.defineProperty(document, "activeElement", {
  configurable: true,
  get: () => focus.on ?? document.body,
});

/** A preview the timeline player shows: one Studio reads, or a sealed one it drives over the bridge. */
function playablePreview(mode: ParityMode) {
  if (mode === "sealed") {
    const { iframe, frame, reload } = sealedPreviewFrame();
    document.body.append(iframe);
    const actions: unknown[] = [];
    const post = frame.postMessage as (message: unknown, ...rest: unknown[]) => void;
    frame.postMessage = (message: { action?: unknown }, ...rest: unknown[]) => {
      actions.push(message?.action);
      return post.call(frame, message, ...rest);
    };
    vi.spyOn(iframe, "blur").mockImplementation(() => {
      if (focus.on === iframe) focus.on = null;
    });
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
    return {
      iframe,
      // Studio cannot listen inside a sealed frame: a key pressed there reaches nothing of Studio's.
      frameKeys: new EventTarget(),
      played: () => actions.filter((action) => action === "play").length,
      reload,
      reportTimeline,
    };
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
    iframe.dispatchEvent(new Event("load"));
  };
  return {
    iframe,
    get frameKeys() {
      return shown.frameWindow as EventTarget;
    },
    played: () => shown.adapter.play.mock.calls.length,
    reload,
    reportTimeline: () => {},
  };
}

type Preview = ReturnType<typeof playablePreview>;
type Player = ReturnType<typeof useTimelinePlayer>;

const APP_HOTKEYS = {
  domEditSelectionRef: { current: null },
  clearDomSelectionRef: { current: () => undefined },
  editHistory: { undo: vi.fn(), redo: vi.fn(), state: { undo: [], redo: [] } },
  readOptionalProjectFile: vi.fn(async () => ""),
  readProjectFile: vi.fn(async () => ""),
  writeProjectFile: vi.fn(async () => undefined),
  showToast: vi.fn(),
  settlePendingEdits: vi.fn(async () => undefined),
  readOnlyPreview: false,
} as unknown as Parameters<typeof useAppHotkeys>[0];

/** Studio's player, its app shortcuts and the preview sync that re-runs them on every load, over `host`. */
function mountStudio(host: HTMLIFrameElement) {
  let player: Player | null = null;
  function Studio() {
    player = useTimelinePlayer();
    const hotkeys = useAppHotkeys(APP_HOTKEYS);
    useDomEditPreviewSync({
      previewIframe: useLivePreviewIframe(host),
      captionEditMode: false,
      domEditSelectionRef: useRef(null),
      domEditSelection: null,
      refreshDomEditSelectionFromPreview: async () => {},
      refreshPreviewDocumentVersion: () => {},
      syncPreviewHotkeys: hotkeys.syncPreviewHotkeys,
      applyStudioManualEditsToPreviewRef: useRef(async () => {}),
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  act(() => root.render(createElement(Studio)));
  const getApi = () => player!;
  act(() => {
    getApi().iframeRef.current = host;
    getApi().onIframeLoad();
  });
  return getApi;
}

/** The user clicks into the preview, which blurs Studio's window, then presses Space where focus ended up. */
async function clickThenSpace(mode: ParityMode, shown: Preview) {
  focus.on = shown.iframe;
  act(() => void window.dispatchEvent(new Event("blur")));
  if (mode === "sealed") await vi.waitFor(() => expect(focus.on).toBeNull());
  const space = new KeyboardEvent("keydown", { key: " ", code: "Space", cancelable: true });
  act(() => void (focus.on ? shown.frameKeys : window).dispatchEvent(space));
}

describe.each(MODES)("playback keys in a %s preview", (mode) => {
  it("play once per Space after the preview reloads in place", async () => {
    const preview = playablePreview(mode);
    const getApi = mountStudio(preview.iframe);

    preview.reload();
    act(() => getApi().onIframeLoad());
    act(() => usePlayerStore.setState({ timelineReady: true }));
    await clickThenSpace(mode, preview);

    expect(preview.played()).toBe(1);
    expect(usePlayerStore.getState().isPlaying).toBe(true);
  });

  it("play once per Space after the preview reloads into a new frame", async () => {
    const first = playablePreview(mode);
    const getApi = mountStudio(first.iframe);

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
    await paintShadow(getApi, next.iframe);
    act(() => next.reportTimeline());
    await vi.waitFor(() => expect(getApi().iframeRef.current).toBe(next.iframe));
    act(() => usePlayerStore.setState({ timelineReady: true }));
    await clickThenSpace(mode, next);

    expect(next.played()).toBe(1);
    expect(first.played()).toBe(0);
    expect(usePlayerStore.getState().isPlaying).toBe(true);
  });
});
