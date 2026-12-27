// @vitest-environment happy-dom

import React, { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { installPreviewKeyShield } from "../../../../core/src/runtime/editing/canvasKeys";
import { PARITY_MODES as MODES, type ParityMode } from "../../../tests/parityModes";
import { installReactActEnvironment, makeSelection } from "../../hooks/domSelectionTestHarness";
import { useAppHotkeys } from "../../hooks/useAppHotkeys";
import { watchPreviewFrame } from "../../player/lib/bridgePlayback";
import { describePreviewElements, queryPreviewElements } from "../../player/lib/previewElements";
import { keepKeyboardOutOfSealedFrame } from "../../player/lib/sealedFrameKeyboard";
import { sealedPreviewFrame } from "../../player/lib/sealedPreviewFrame.test-helpers";
import { usePlayerStore } from "../../player/store/playerStore";
import { __resetForTests } from "../../utils/canvasNudgeGate";
import type { DomEditSelection } from "./domEditing";
import { CANVAS_NUDGE_COMMIT_DEBOUNCE_MS } from "./domEditNudge";
import type { UseDomEditOverlayGesturesOptions } from "./domEditOverlayGestures";
import { keepGestureStartReadAhead } from "./gestureStartReadAhead";
import { standInFor } from "./previewSelection";
import { useDomEditNudge } from "./useDomEditNudge";
import { useSealedCanvasKeys, type CanvasDeleteHandler } from "./useSealedCanvasKeys";

installReactActEnvironment();

const FILM = `<div data-composition-id="main" data-width="1920" data-height="1080"><div id="target">box</div></div>`;
const ref = <T>(current: T) => ({ current });
const OVERLAY_RECT = { left: 320, top: 210, width: 100, height: 50, editScaleX: 1, editScaleY: 1 };

function sized<T extends Element>(element: T, [x, y, width, height]: number[]): T {
  element.getBoundingClientRect = () =>
    ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height }) as DOMRect;
  return element;
}

function trustedKey(init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, "isTrusted", { value: true });
  return event;
}

const activation = { isActive: true };
Object.defineProperty(navigator, "userActivation", { configurable: true, value: activation });

beforeEach(() => {
  activation.isActive = true;
  __resetForTests();
  usePlayerStore.getState().reset();
});

afterEach(() => {
  document.body.innerHTML = "";
});

/** A preview of FILM: sealed, its runtime serving this document, or a frame Studio reads directly. */
function previewIn(mode: ParityMode) {
  if (mode === "sealed") {
    const { iframe, frame, reload, dispose } = sealedPreviewFrame();
    sized(iframe, [20, 10, 1920, 1080]);
    watchPreviewFrame(iframe);
    onTestFinished(keepKeyboardOutOfSealedFrame(iframe));
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame as unknown as Window,
        origin: window.location.origin,
        data: { source: "hf-preview", type: "stage-size", width: 1920, height: 1080 },
      }),
    );
    return { iframe, page: document, reload, dispose };
  }
  const iframe = sized(document.createElement("iframe"), [20, 10, 1920, 1080]);
  document.body.append(iframe);
  const page = iframe.contentDocument!;
  page.body.innerHTML = FILM;
  const reload = () => {
    page.body.innerHTML = FILM;
    iframe.dispatchEvent(new Event("load"));
  };
  return { iframe, page, reload, dispose: () => {} };
}

/** The selection Studio picks for #target in the preview it shows now. */
async function pickTarget(mode: ParityMode, preview: ReturnType<typeof previewIn>) {
  const target = sized(preview.page.getElementById("target")!, [300, 200, 100, 50]);
  if (mode === "unsealed") return { ...makeSelection("target", target), handle: "" };
  const found = (await queryPreviewElements(preview.iframe, "#target"))!.matches[0]!;
  const described = (await describePreviewElements(preview.iframe, [found.handle]))![0]!;
  const standIn = standInFor(preview.iframe, described);
  return { ...makeSelection("target", standIn), id: "target", handle: found.handle };
}

/** Studio's canvas keys as the editor mounts them: nudge, sealed canvas keys and app shortcuts. */
function mountCanvasKeys(
  iframeRef: { current: HTMLIFrameElement },
  first: DomEditSelection,
  onDelete: CanvasDeleteHandler,
  onCommit: (...args: unknown[]) => Promise<void>,
) {
  const overlay = sized(document.createElement("div"), [20, 10, 1920, 1080]);
  document.body.append(overlay);
  const selectionRef = ref<DomEditSelection | null>(first);
  const nudgeOpts = {
    iframeRef,
    overlayRef: ref(overlay),
    activeCompositionPathRef: ref(null),
    selectionRef,
    overlayRectRef: ref(OVERLAY_RECT),
    groupOverlayItemsRef: ref([]),
    gestureRef: ref(null),
    groupGestureRef: ref(null),
    blockedMoveRef: ref(null),
    waitingPressRef: ref(null),
    onManualDragStartRef: ref(vi.fn()),
    onBlockedMoveRef: ref(vi.fn()),
    onPathOffsetCommitRef: ref(onCommit),
    onGroupPathOffsetCommitRef: ref(async () => {}),
  } as const;
  onTestFinished(
    keepGestureStartReadAhead({
      ...nudgeOpts,
      rafPausedRef: ref(false),
    } as unknown as UseDomEditOverlayGesturesOptions),
  );
  let show: (selection: DomEditSelection) => void = () => {};

  function Harness() {
    const [selection, setSelection] = React.useState(first);
    show = (next) => {
      selectionRef.current = next;
      setSelection(next);
    };
    const onNudgeSavingChangeRef = useRef<((saving: boolean) => void) | undefined>(undefined);
    const { applyRuntimeNudge } = useDomEditNudge({
      ...(nudgeOpts as unknown as Parameters<typeof useDomEditNudge>[0]),
      selection,
      groupSelections: [],
      allowCanvasMovement: true,
      onNudgeSavingChangeRef,
    });
    useSealedCanvasKeys({
      iframeRef,
      overlayRef: nudgeOpts.overlayRef,
      selection,
      groupSelections: [],
      allowCanvasMovement: true,
      readOnly: false,
      inlineTextEditing: false,
      holdsPress: () => false,
      onDeleteSelection: onDelete,
      applyRuntimeNudge,
      onNudgeSavingChangeRef,
    });
    useAppHotkeys({
      handleTimelineElementsDelete: vi.fn(async () => undefined),
      handleTimelineElementSplit: vi.fn(async () => undefined),
      handleDomEditElementDelete: async () => {
        if (selectionRef.current) await onDelete(selectionRef.current);
      },
      domEditSelectionRef: selectionRef,
      clearDomSelectionRef: ref(() => undefined),
      editHistory: { undo: vi.fn(), redo: vi.fn(), state: { undo: [], redo: [] } },
      readOptionalProjectFile: vi.fn(async () => ""),
      readProjectFile: vi.fn(async () => ""),
      writeProjectFile: vi.fn(async () => undefined),
      showToast: vi.fn(),
      replaceToast: vi.fn(),
      syncHistoryPreviewAfterApply: vi.fn(async () => undefined),
      settlePendingEdits: vi.fn(async () => undefined),
      handleCopy: () => false,
      handlePaste: () => false,
      handleCut: () => false,
      handleDuplicate: async () => false,
      onGroupSelection: vi.fn(),
      onUngroupSelection: vi.fn(),
      onToggleRecording: vi.fn(),
      onResetKeyframes: () => false,
      onDeleteSelectedKeyframes: vi.fn(),
      readOnlyPreview: false,
      onAfterUndoRedo: vi.fn(),
    } as unknown as Parameters<typeof useAppHotkeys>[0]);
    return null;
  }

  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(React.createElement(Harness)));
  onTestFinished(() => act(() => root.unmount()));
  const clickCanvas = () =>
    act(() => {
      overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
  return { clickCanvas, show: (next: DomEditSelection) => act(() => show(next)) };
}

/** The sealed frame's own window as its key shield hears it: keys pressed in it never reach Studio's listeners. */
const frameWindow = Object.assign(new EventTarget(), {
  origin: "null",
  document,
}) as unknown as Window;

/** Installs the frame's key shield, as its runtime does at each load. */
function shieldFrame() {
  onTestFinished(installPreviewKeyShield(frameWindow, {} as Window));
}

/** Presses a key where it lands (the sealed frame clicked into, or Studio over an open one) until `took`. */
async function pressUntil(mode: ParityMode, init: KeyboardEventInit, took: () => boolean) {
  await vi.waitFor(() => {
    (mode === "sealed" ? frameWindow : window).dispatchEvent(trustedKey(init));
    expect(took()).toBe(true);
  });
}

describe.each(MODES)("a selected layer's canvas keys in a %s preview", (mode) => {
  const reloads = {
    "in place": (shown: ReturnType<typeof previewIn>) => {
      shown.reload();
      return shown;
    },
    "into a new frame": (
      shown: ReturnType<typeof previewIn>,
      iframeRef: { current: HTMLIFrameElement },
    ) => {
      const next = previewIn(mode);
      shown.iframe.remove();
      shown.dispose();
      iframeRef.current = next.iframe;
      return next;
    },
  };

  async function reloadedCanvas(reload: keyof typeof reloads) {
    if (mode === "sealed") document.body.innerHTML = FILM;
    document.body.tabIndex = -1;
    document.body.focus();
    const first = previewIn(mode);
    if (mode === "sealed") shieldFrame();
    const iframeRef = { current: first.iframe };
    const deleted = vi.fn<CanvasDeleteHandler>(async (_selection, options) =>
      options?.onSettled?.(true),
    );
    const committed = vi.fn(async (..._args: unknown[]) => {});
    const canvas = mountCanvasKeys(iframeRef, await pickTarget(mode, first), deleted, committed);
    canvas.clickCanvas();

    const shown = reloads[reload](first, iframeRef);
    if (mode === "sealed") shieldFrame();
    canvas.show(await pickTarget(mode, shown));
    canvas.clickCanvas();
    return { deleted, committed, shown };
  }

  it.each(Object.keys(reloads) as Array<keyof typeof reloads>)(
    "deletes the layer once per Delete after the preview reloads %s",
    async (reload) => {
      const { deleted } = await reloadedCanvas(reload);

      await pressUntil(
        mode,
        { key: "Delete", code: "Delete" },
        () => deleted.mock.calls.length > 0,
      );

      expect(deleted.mock.calls.map(([selection]) => selection.id)).toEqual(["target"]);
    },
  );

  it.each(Object.keys(reloads) as Array<keyof typeof reloads>)(
    "nudges the layer one step per arrow after the preview reloads %s",
    async (reload) => {
      const { committed, shown } = await reloadedCanvas(reload);
      const target = shown.page.getElementById("target")!;

      await pressUntil(
        mode,
        { key: "ArrowRight", code: "ArrowRight" },
        () => target.style.getPropertyValue("translate") !== "",
      );
      await vi.waitFor(() => expect(committed).toHaveBeenCalled(), {
        timeout: CANVAS_NUDGE_COMMIT_DEBOUNCE_MS + 2_000,
      });

      expect(
        committed.mock.calls.map(([selection, delta]) => [
          (selection as DomEditSelection).id,
          delta,
        ]),
      ).toEqual([["target", { x: 1, y: 0 }]]);
    },
  );
});
