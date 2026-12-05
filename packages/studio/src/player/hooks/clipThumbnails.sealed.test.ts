// @vitest-environment happy-dom

import { act, createElement, isValidElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectRuntimeTimelinePayload } from "../../../../core/src/runtime/timeline";
import { PARITY_MODES as MODES, type ParityMode } from "../../../tests/parityModes";
import { useRenderClipContent } from "../../hooks/useRenderClipContent";
import { sealedPreviewFrame } from "../lib/sealedPreviewFrame.test-helpers";
import { usePlayerStore, type TimelineElement } from "../store/playerStore";
import { useTimelineSyncCallbacks } from "./useTimelineSyncCallbacks";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = `${window.location.origin}/api/projects/demo/preview/`;
const FILM = `
  <div data-composition-id="main" data-composition-file="index.html" data-width="1920" data-height="1080" data-duration="10">
    <video id="intro" class="clip" src="media/intro.mp4" muted data-start="0" data-duration="2" data-track-index="0"></video>
    <img id="logo" class="clip" src="media/logo.png" data-start="2" data-duration="2" data-track-index="1">
    <div id="scene" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="4" data-duration="2" data-track-index="2"></div>
    <div id="broll" data-composition-id="broll" data-start="6" data-duration="2" data-track-index="3"><video src="media/broll.mp4" muted></video></div>
    <div class="card clip" data-start="8" data-duration="1" data-track-index="4"></div>
    <div class="card clip" data-start="9" data-duration="1" data-track-index="5"></div>
  </div>`;

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  usePlayerStore.getState().reset();
});

/** FILM in `page`, as the preview serves it. */
function serve(page: Document) {
  page.head.innerHTML = `<base href="${BASE}">`;
  page.body.innerHTML = FILM;
}

/** The runtime's clip manifest for FILM, and a preview of it Studio reads directly or a sealed one. */
function previewIn(mode: ParityMode) {
  serve(document);
  const manifest = collectRuntimeTimelinePayload({ canonicalFps: 30 });
  if (mode === "sealed") return { manifest, iframe: sealedPreviewFrame().iframe };
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  serve(iframe.contentDocument!);
  return { manifest, iframe };
}

async function timelineOf(mode: ParityMode): Promise<TimelineElement[]> {
  const { manifest, iframe } = previewIn(mode);
  const sync = (els: TimelineElement[]) => usePlayerStore.getState().setElements(els);
  let callbacks: ReturnType<typeof useTimelineSyncCallbacks> | undefined;
  function Harness() {
    callbacks = useTimelineSyncCallbacks({
      iframeRef: { current: iframe },
      probeIntervalRef: { current: undefined },
      pendingSeekRef: { current: null },
      isRefreshingRef: { current: false },
      getAdapter: () => null,
      syncTimelineElements: sync,
      setDuration: () => {},
      setCurrentTime: () => {},
      requestTimelineReady: () => {},
      setIsPlaying: () => {},
      attachIframeShortcutListeners: () => {},
      applyPreviewAudioState: () => {},
      onAdapterReady: (_iframe, _context, commit) => commit(),
    });
    return null;
  }
  act(() => createRoot(document.createElement("div")).render(createElement(Harness)));
  callbacks!.processTimelineMessage(manifest);
  await vi.waitFor(() => expect(usePlayerStore.getState().elements).toHaveLength(6));
  return usePlayerStore.getState().elements;
}

/** What a timeline clip's thumbnail fetches. */
function thumbnailOf(node: ReactNode): unknown {
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if ("thumbnail" in props) return thumbnailOf(props.thumbnail as ReactNode);
  if ("children" in props && !("previewUrl" in props))
    return thumbnailOf(props.children as ReactNode);
  const { videoSrc, imageSrc, previewUrl, selector, selectorIndex, seekTime } = props;
  return { videoSrc, imageSrc, previewUrl, selector, selectorIndex, seekTime };
}

function filmstrips(elements: TimelineElement[], activePreviewUrl: string | null) {
  let render: ReturnType<typeof useRenderClipContent> | undefined;
  function Harness() {
    render = useRenderClipContent({
      projectIdRef: { current: "demo" },
      compIdToSrc: new Map(),
      activePreviewUrl,
      effectiveTimelineDuration: 10,
    });
    return null;
  }
  act(() => createRoot(document.createElement("div")).render(createElement(Harness)));
  return elements.map((element) => thumbnailOf(render!(element, { clip: "", label: "" })));
}

const PREVIEW = "/api/projects/demo/preview";
const SCENE = `${PREVIEW}/comp/compositions/scene.html`;

describe.each(MODES)("timeline thumbnails in a %s preview", (mode) => {
  it("ask each clip for its own frames", async () => {
    expect(filmstrips(await timelineOf(mode), null)).toEqual([
      { videoSrc: `${PREVIEW}/media/intro.mp4` },
      { imageSrc: `${PREVIEW}/media/logo.png` },
      { previewUrl: SCENE, seekTime: 1 },
      { videoSrc: `${PREVIEW}/media/broll.mp4` },
      { previewUrl: PREVIEW, selector: ".card", selectorIndex: 0, seekTime: 8 },
      { previewUrl: PREVIEW, selector: ".card", selectorIndex: 1, seekTime: 9 },
    ]);
  });

  it("ask a clip for its frames in the scene that is open", async () => {
    const strips = filmstrips(await timelineOf(mode), SCENE);

    expect(strips.slice(4)).toEqual([
      { previewUrl: SCENE, selector: ".card", selectorIndex: 0, seekTime: 8 },
      { previewUrl: SCENE, selector: ".card", selectorIndex: 1, seekTime: 9 },
    ]);
  });
});
