// @vitest-environment happy-dom

import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { PARITY_MODES as MODES, type ParityMode } from "../../../tests/parityModes";
import type { PersistDomEditOperations } from "../../hooks/domEditCommitTypes";
import { installReactActEnvironment } from "../../hooks/domSelectionTestHarness";
import { useDomEditPositionPatchCommit } from "../../hooks/useDomEditPositionPatchCommit";
import { useDomGeometryCommits } from "../../hooks/useDomGeometryCommits";
import { useGsapAwareEditing } from "../../hooks/useGsapAwareEditing";
import { watchPreviewFrame } from "../../player/lib/bridgePlayback";
import { detachedFakeIframe } from "../../player/hooks/timelinePlayerTestHarness";
import { sealedPreviewFrame } from "../../player/lib/sealedPreviewFrame.test-helpers";
import { usePlayerStore } from "../../player/store/playerStore";
import type { DomEditSelection } from "./domEditing";
import type { GestureState, UseDomEditOverlayGesturesOptions } from "./domEditOverlayGestures";
import { gestureStartReadAhead, keepGestureStartReadAhead } from "./gestureStartReadAhead";
import { findSelectionElement, resolveFoundSelection } from "./previewSelection";
import { createDomEditOverlayGestureHandlers } from "./useDomEditOverlayGestures";

installReactActEnvironment();

const PATH = "index.html";
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  usePlayerStore.setState({ currentTime: 0, isPlaying: false });
});

function sized<T extends Element>(element: T, [x, y, width, height]: number[]): T {
  element.getBoundingClientRect = () =>
    ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height }) as DOMRect;
  return element;
}

const px = (value: string) => Number.parseFloat(value) || 0;
/** One axis of a CSS translate, its calc() parts summed. */
const axis = (value = "") =>
  [...value.matchAll(/-?[\d.]+px/g)].reduce((sum, [part]) => sum + Number.parseFloat(part), 0);

/** The film: #box at 300, 200, 100 x 50 in a 1920 x 1080 frame, laid out from its own inline style. */
function mountBox(page: Document) {
  page.body.innerHTML = `<div data-composition-id="main" data-width="1920" data-height="1080"><div id="box" style="position: absolute; left: 300px; top: 200px; width: 100px; height: 50px"></div></div>`;
  const box = page.getElementById("box")!;
  box.getBoundingClientRect = () => {
    const [tx = 0, ty = 0] = box.style.translate.split(/ (?![^(]*\))/).map(axis);
    const [x, y, width, height] = [300 + tx, 200 + ty, px(box.style.width), px(box.style.height)];
    return {
      x,
      y,
      width,
      height,
      left: x,
      top: y,
      right: x + width,
      bottom: y + height,
    } as DOMRect;
  };
  for (const [name, side] of [
    ["offsetWidth", "width"],
    ["offsetHeight", "height"],
  ] as const)
    Object.defineProperty(box, name, { configurable: true, get: () => px(box.style[side]) });
  usePlayerStore.setState({ currentTime: 0, isPlaying: false });
  return box;
}

/** The preview: the film's page shown at half size at 100, 50 on Studio's page, read directly or sealed. */
function previewOf(mode: ParityMode) {
  if (mode === "unsealed") {
    // Its own window, as a real frame's page has: its px are frame px, not Studio's.
    const frameWindow = new Window({ url: "http://localhost/", width: 1920, height: 1080 });
    onTestFinished(() => void frameWindow.happyDOM.close());
    const iframe = detachedFakeIframe(frameWindow as unknown as Record<string, unknown>);
    Object.defineProperty(iframe, "contentDocument", { value: frameWindow.document });
    Object.defineProperty(frameWindow, "frameElement", { value: iframe });
    document.body.append(iframe);
    const box = mountBox(frameWindow.document as unknown as Document);
    return { iframe: sized(iframe, [100, 50, 960, 540]), box };
  }
  const box = mountBox(document);
  const { iframe, frame } = sealedPreviewFrame();
  sized(iframe, [100, 50, 960, 540]);
  watchPreviewFrame(iframe);
  window.dispatchEvent(
    new MessageEvent("message", {
      source: frame as unknown as Window,
      origin: window.location.origin,
      data: { source: "hf-preview", type: "stage-size", width: 1920, height: 1080 },
    }),
  );
  return { iframe, box };
}

const ref = <T>(current: T) => ({ current });

/** The box selected in a `mode` preview, with Studio's overlay handlers and commits over it. */
async function selectedBox(mode: ParityMode) {
  const { iframe, box } = previewOf(mode);
  const found = await findSelectionElement(iframe, { id: "box", sourceFile: PATH }, PATH);
  const selection = (await resolveFoundSelection(iframe, found!, {
    activeCompositionPath: PATH,
    isMasterView: false,
    skipSourceProbe: true,
  }))!;
  const persist = vi.fn<PersistDomEditOperations>(async () => undefined);
  const saves: Array<Promise<unknown>> = [];
  const saving =
    <A extends unknown[]>(commit: () => (...args: A) => unknown) =>
    (...args: A) => {
      const saved = Promise.resolve(commit()(...args));
      saves.push(saved);
      return saved;
    };
  let editing: ReturnType<typeof useGsapAwareEditing> | null = null;
  function Studio() {
    const commitPositionPatchToHtml = useDomEditPositionPatchCommit({
      activeCompPath: PATH,
      previewIframeRef: { current: iframe },
      persistDomEditOperations: persist,
      showToast: vi.fn(),
    });
    const commits = useDomGeometryCommits({
      showToast: vi.fn(),
      readOnlyPreview: false,
      commitPositionPatchToHtml,
    });
    editing = useGsapAwareEditing({
      domEditSelection: selection,
      selectedGsapAnimations: [],
      gsapCommitMutation: null,
      activeCompPath: PATH,
      previewIframeRef: { current: iframe },
      showToast: vi.fn(),
      bumpGsapCache: vi.fn(),
      makeFetchFallback: () => async () => [],
      trackGsapInteractionFailure: vi.fn(),
      stageElementPositionOffset: commits.stageElementPositionOffset,
      handleDomBoxSizeCommit: commits.handleDomBoxSizeCommit,
      handleDomRotationCommit: commits.handleDomRotationCommit,
      commitPositionPatchToHtml,
      addGsapAnimation: vi.fn(async () => {}),
      convertToKeyframes: vi.fn(),
      setArcPath: vi.fn(),
      updateArcSegment: vi.fn(),
    } as unknown as Parameters<typeof useGsapAwareEditing>[0]);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  act(() => root.render(createElement(Studio)));
  const studio = () => editing!;
  const opts = {
    overlayRef: ref(sized(document.createElement("div"), [20, 10, 1200, 800])),
    iframeRef: ref(iframe),
    boxRef: ref(document.createElement("div")),
    handlesRef: ref(null),
    selectionRef: ref<DomEditSelection | null>(selection),
    hoverSelectionRef: ref(null),
    activeCompositionPathRef: ref(PATH),
    // The box on the overlay: (100 - 20) + 300 / 2, (50 - 10) + 200 / 2, at half size.
    overlayRectRef: ref({
      left: 230,
      top: 140,
      width: 50,
      height: 25,
      editScaleX: 0.5,
      editScaleY: 0.5,
    }),
    groupOverlayItemsRef: ref([]),
    gestureRef: ref<GestureState | null>(null),
    groupGestureRef: ref(null),
    blockedMoveRef: ref(null),
    waitingPressRef: ref(null),
    rafPausedRef: ref(false),
    suppressNextBoxClickRef: ref(false),
    setOverlayRect: vi.fn(),
    setGroupOverlayItems: vi.fn(),
    onBlockedMoveRef: ref(vi.fn()),
    onManualDragStartRef: ref(vi.fn()),
    onPathOffsetCommitRef: ref(saving(() => studio().handleGsapAwarePathOffsetCommit)),
    onGroupPathOffsetCommitRef: ref(vi.fn()),
    onBoxSizeCommitRef: ref(saving(() => studio().handleGsapAwareBoxSizeCommit)),
    onRotationCommitRef: ref(saving(() => studio().handleGsapAwareRotationCommit)),
    onCanvasPointerMoveRef: ref(() => Promise.resolve(null)),
    onCanvasMouseDown: () => {},
    snapGuidesRef: ref(null),
  } as unknown as UseDomEditOverlayGesturesOptions;
  if (mode === "sealed") {
    onTestFinished(keepGestureStartReadAhead(opts));
    await vi.waitFor(() =>
      expect(gestureStartReadAhead(opts, iframe, [selection], false)).not.toBeNull(),
    );
  }
  const handlers = createDomEditOverlayGestureHandlers(opts);
  /** Presses at `from`, moves to `to` and lets go there, all in Studio page px, then waits for the save. */
  const gesture = async (
    kind: "drag" | "resize" | "rotate",
    from: [number, number],
    to: [number, number],
    extra?: { resizeHandle: string },
  ) => {
    act(() => void handlers.startGesture(kind, pointer(...from), extra as never));
    await vi.waitFor(() => expect(opts.gestureRef.current).not.toBeNull());
    act(() => handlers.onPointerMove(pointer(...to)));
    act(() => handlers.onPointerUp(pointer(...to)));
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    await act(() => Promise.all(saves));
  };
  const saved = () =>
    persist.mock.calls.flatMap(([, operations]) =>
      (operations as Array<{ property?: string; value?: unknown }>).map((op) => [
        op.property,
        op.value,
      ]),
    );
  return { box, gesture, saved };
}

function pointer(clientX: number, clientY: number) {
  return {
    clientX,
    clientY,
    pointerId: 1,
    button: 0,
    buttons: 1,
    altKey: false,
    shiftKey: false,
    preventDefault() {},
    stopPropagation() {},
    currentTarget: { setPointerCapture() {} },
  } as unknown as React.PointerEvent<HTMLDivElement>;
}

// The box's centre on Studio's page: 100 + (300 + 50) / 2, 50 + (200 + 25) / 2.
const CENTRE: [number, number] = [275, 162.5];

describe.each(MODES)("handle drags in a %s preview", (mode) => {
  it("lands a move drag where it was dropped", async () => {
    const { box, gesture, saved } = await selectedBox(mode);

    await gesture("drag", CENTRE, [CENTRE[0] + 20, CENTRE[1] + 10]);

    await vi.waitFor(() => expect(box.getBoundingClientRect()).toMatchObject({ x: 340, y: 220 }));
    expect(saved()).toContainEqual(["translate", "40px 20px"]);
  });

  // Studio page px, each drop on the box's 2:1 diagonal: a resize keeps the aspect, so the corner meets the pointer.
  it.each([
    { handle: "se", from: [300, 175], to: [320, 185], lands: { right: 440, bottom: 270 } },
    { handle: "nw", from: [250, 150], to: [240, 145], lands: { left: 280, top: 190 } },
    { handle: "ne", from: [300, 150], to: [320, 140], lands: { right: 440, top: 180 } },
    { handle: "sw", from: [250, 175], to: [240, 180], lands: { left: 280, bottom: 260 } },
  ] as const)("lands a resize from its $handle handle where it was dropped", async (drop) => {
    const { box, gesture } = await selectedBox(mode);

    await gesture("resize", [...drop.from], [...drop.to], { resizeHandle: drop.handle });

    await vi.waitFor(() => expect(box.getBoundingClientRect()).toMatchObject(drop.lands));
  });

  it("saves the size and offset a corner resize drew", async () => {
    const { gesture, saved } = await selectedBox(mode);

    await gesture("resize", [300, 175], [320, 185], { resizeHandle: "se" });

    expect(saved()).toEqual(
      expect.arrayContaining([
        ["width", "180px"],
        ["height", "90px"],
        ["translate", "-40px -20px"],
      ]),
    );
  });

  it("lands a turn of the rotate handle where it was dropped", async () => {
    const { box, gesture, saved } = await selectedBox(mode);

    await gesture("rotate", [CENTRE[0], CENTRE[1] - 40], [CENTRE[0] + 40, CENTRE[1]]);

    await vi.waitFor(() => expect(box.style.rotate).toBe("90deg"));
    expect(saved()).toEqual([["rotate", "90deg"]]);
  });
});
