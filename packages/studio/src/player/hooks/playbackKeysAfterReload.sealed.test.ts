// @vitest-environment happy-dom

import { Window } from "happy-dom";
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
      pressInFrame: (_key: KeyboardEventInit) => {},
      played: () => actions.filter((action) => action === "play").length,
      reload,
      reportTimeline,
    };
  }
  // Its own window, as a real frame's page has: a key there reaches Studio only through what Studio attaches.
  const page = () => {
    const { adapter } = makeAdapterWindow();
    const frameWindow = Object.assign(new Window({ url: "http://localhost/" }), {
      __player: adapter,
    });
    closers.push(() => void frameWindow.happyDOM.close());
    return { adapter, frameWindow };
  };
  let shown = page();
  const iframe = makeFakeIframe(shown.frameWindow as unknown as Record<string, unknown>);
  iframe.src = "http://localhost/api/projects/demo/preview";
  const showPage = () => {
    for (const [name, value] of [
      ["contentWindow", shown.frameWindow],
      ["contentDocument", shown.frameWindow.document],
    ] as const)
      Object.defineProperty(iframe, name, { value, configurable: true });
  };
  showPage();
  const reload = () => {
    shown = page();
    showPage();
    iframe.dispatchEvent(new Event("load"));
  };
  return {
    iframe,
    pressInFrame: (key: KeyboardEventInit) => {
      const { document: page, KeyboardEvent: FrameKeyboardEvent } = shown.frameWindow;
      page.body.dispatchEvent(new FrameKeyboardEvent("keydown", key));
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
  replaceToast: vi.fn(),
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
  // The reclaim each preview sync queues lands before the click, so only the click's own handling can move focus.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  focus.on = shown.iframe;
  act(() => void window.dispatchEvent(new Event("blur")));
  if (mode === "sealed") await vi.waitFor(() => expect(focus.on).toBeNull());
  const init = { key: " ", code: "Space", cancelable: true, bubbles: true };
  act(() =>
    focus.on
      ? shown.pressInFrame(init)
      : void window.dispatchEvent(new KeyboardEvent("keydown", init)),
  );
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
