// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { OffCanvasRect } from "./OffCanvasIndicators";

let tick: () => void = () => {};
let answerRead: (read: unknown) => void = () => {};

vi.mock("../../player/lib/previewChannel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../player/lib/previewChannel")>()),
  previewFrameOpaque: () => true,
}));
vi.mock("./previewOffCanvas", () => ({
  measurePreviewOffCanvas: vi.fn(() => new Promise((resolve) => (answerRead = resolve))),
}));
vi.mock("./overlayFrameLoop", () => ({
  requestOverlayFrames: () => {},
  subscribeOverlayFrame: (frame: () => void) => {
    tick = frame;
    return () => {};
  },
}));

const { usePlayerStore } = await import("../../player/store/playerStore");
const { startOffCanvasIndicatorRefresh } = await import("./offCanvasIndicatorRefresh");

afterEach(() => usePlayerStore.setState({ isPlaying: false }));

it("drops a sealed read that lands after Play started, so no outline from before Play is drawn", async () => {
  const setRects = vi.fn<(rects: OffCanvasRect[]) => void>();
  const ref = <T>(current: T) => ({ current });
  const stop = startOffCanvasIndicatorRefresh({
    iframeRef: ref(document.createElement("iframe")),
    overlayRef: ref(document.createElement("div")),
    compRectRef: ref({ left: 0, top: 0, width: 100, height: 100 }),
    activeCompositionPathRef: ref<string | null>(null),
    dirtyRef: ref(true),
    sigRef: ref(""),
    observerRef: ref<MutationObserver | null>(null),
    observedDocRef: ref<Document | null>(null),
    elementsRef: ref(new Map<string, HTMLElement>()),
    setRects,
  });
  try {
    tick();
    usePlayerStore.setState({ isPlaying: true });
    const rect = { key: "a", left: -10, top: 0, width: 50, height: 20, angle: 0 };
    answerRead({ rects: [rect], elements: new Map() });
    await Promise.resolve();
    await Promise.resolve();
    expect(setRects).not.toHaveBeenCalledWith([rect]);
  } finally {
    stop();
  }
});
