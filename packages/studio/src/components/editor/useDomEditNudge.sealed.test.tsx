// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PARITY_MODES as MODES } from "../../../tests/parityModes";
import { installReactActEnvironment, makeSelection } from "../../hooks/domSelectionTestHarness";
import { __resetForTests } from "../../utils/canvasNudgeGate";
import { flushStudioPendingEdits, trackedStudioEdit } from "../../utils/studioPendingEdits";
import { CANVAS_NUDGE_COMMIT_DEBOUNCE_MS } from "./domEditNudge";
import type { WaitingPressState } from "./domEditOverlayGestures";
import type { OverChannel, Shown } from "./previewGestureStartRead";
import { useDomEditNudge } from "./useDomEditNudge";

const { askShownGestureStarts, preview } = vi.hoisted(() => ({
  askShownGestureStarts: vi.fn(),
  preview: { sealed: true },
}));
vi.mock("../../player/lib/previewChannel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../player/lib/previewChannel")>()),
  previewFrameOpaque: () => preview.sealed,
}));
vi.mock("./previewGestureStartRead", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./previewGestureStartRead")>()),
  askShownGestureStarts,
}));

installReactActEnvironment();
const ref = <T,>(current: T) => ({ current });
const RECT = { left: 0, top: 0, width: 100, height: 50, editScaleX: 1, editScaleY: 1 };
const NONE: never[] = [];
// A sealed selection's element is a stand-in, never in the page.
const sealed = (label: string, handle: string) => ({
  ...makeSelection(label, document.createElement("div")),
  handle,
});

function Harness({
  commit,
  selection,
  flush,
  pressing = ref(null),
  onBlocked = () => {},
}: {
  commit: () => Promise<unknown>;
  selection: ReturnType<typeof sealed>;
  flush?: { current: () => void };
  pressing?: { current: WaitingPressState | null };
  onBlocked?: (selection: unknown, reason?: string) => void;
}) {
  const { flushNudge } = useDomEditNudge({
    selection,
    groupSelections: NONE,
    allowCanvasMovement: true,
    iframeRef: ref(document.createElement("iframe")),
    overlayRef: ref(document.createElement("div")),
    activeCompositionPathRef: ref("index.html"),
    selectionRef: ref(selection),
    overlayRectRef: ref(RECT),
    groupOverlayItemsRef: ref([]),
    gestureRef: ref(null),
    groupGestureRef: ref(null),
    blockedMoveRef: ref(null),
    waitingPressRef: pressing,
    onManualDragStartRef: ref(() => {}),
    onBlockedMoveRef: ref(onBlocked),
    onPathOffsetCommitRef: ref(commit),
    onGroupPathOffsetCommitRef: ref(async () => {}),
  });
  if (flush) flush.current = flushNudge;
  return null;
}

const arrowRight = () =>
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }));

/** Each frame read waits until the test answers it, in any order. */
function heldReads() {
  const answers: ((read: OverChannel) => void)[] = [];
  askShownGestureStarts.mockImplementation(
    () => new Promise<OverChannel>((resolve) => answers.push(resolve)),
  );
  return async (i: number) => {
    const [, , , [selection]] = askShownGestureStarts.mock.calls[i]!;
    const shown: Shown = {
      selection,
      rect: RECT,
      start: {
        layout: { width: 100, height: 50 },
        screenToOffset: null,
        gsap: { x: 60, y: 0, moving: false },
      },
    };
    const snap = { targets: [], compositionTarget: null, gridEdges: null, snapEnabled: false };
    await act(async () => answers[i]!({ shown: [shown], snap }));
  };
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

let root: ReturnType<typeof createRoot> | null = null;
let dot = sealed("Dot", "e1");
function mount(props: React.ComponentProps<typeof Harness>) {
  root ??= createRoot(document.createElement("div"));
  act(() => root!.render(React.createElement(Harness, props)));
}
beforeEach(() => {
  vi.useFakeTimers();
  __resetForTests();
  askShownGestureStarts.mockReset();
  dot = sealed("Dot", "e1");
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.useRealTimers();
});

it("moves a sealed element GSAP animates by its tween, counting the keys pressed while the frame answered", async () => {
  const answer = heldReads();
  const commit = vi.fn(async () => {});
  mount({ commit, selection: dot });

  act(() => {
    arrowRight();
    arrowRight();
    arrowRight();
  });
  await answer(0);
  act(() => vi.advanceTimersByTime(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS));

  expect(askShownGestureStarts).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ handle: "e1" }),
    { x: 3, y: 0 },
    { plainTranslate: false },
  );
});

describe.each(MODES)("%s preview", (mode) => {
  beforeEach(() => void (preview.sealed = mode === "sealed"));
  afterEach(() => void (preview.sealed = true));

  it("moves a layer by one step per arrow pressed, in one save", async () => {
    const answer = heldReads();
    const commit = vi.fn(async () => {});
    const open = document.body.appendChild(document.createElement("div"));
    mount({
      commit,
      selection: mode === "sealed" ? dot : { ...makeSelection("Dot", open), handle: "" },
    });

    act(() => {
      arrowRight();
      arrowRight();
      arrowRight();
    });
    if (mode === "sealed") await answer(0);
    act(() => vi.advanceTimersByTime(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS));

    expect(commit).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { x: 3, y: 0 },
      expect.anything(),
    );
    expect(askShownGestureStarts).toHaveBeenCalledTimes(mode === "sealed" ? 1 : 0);
    open.remove();
  });
});

// fails without the fix: the flush handed the edit queue the read's promise, and the late nudge then waited on it.
it("lets another edit save while a sealed nudge waits on its frame, and drops that nudge", async () => {
  const answer = heldReads();
  const commit = vi.fn(async () => {});
  mount({ commit, selection: dot });
  let otherSaved = false;
  const other = trackedStudioEdit(async () => void (otherSaved = true), { afterOlderSaves: true });

  act(() => arrowRight());
  act(() => void other());
  await answer(0);
  let drained = false;
  void flushStudioPendingEdits().then(() => (drained = true));
  await settle();
  act(() => vi.advanceTimersByTime(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS));
  await settle();

  expect(otherSaved).toBe(true);
  expect(drained).toBe(true);
  expect(commit).not.toHaveBeenCalled();
});

// fails without the fix: the flush dropped the keys, so an export or a log out right after a nudge lost it for good.
it("a flush saves a sealed nudge still waiting on its frame, keys pressed meanwhile included", async () => {
  const answer = heldReads();
  let land = () => {};
  const commit = vi.fn(() => new Promise<void>((resolve) => (land = resolve)));
  mount({ commit, selection: dot });

  act(() => arrowRight());
  let drained: string | null = null;
  void flushStudioPendingEdits().then(({ status }) => (drained = status));
  await settle();
  act(() => arrowRight());
  expect(commit).not.toHaveBeenCalled();
  await answer(0);
  await settle();
  expect(commit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ handle: "e1" }),
    { x: 2, y: 0 },
    { plainTranslate: false },
  );
  expect(drained).toBeNull();
  await act(async () => land());
  await settle();
  expect(drained).toBe("clean");
});

// fails without the fix: the flush answered clean as the first save landed, with the second nudge still starting.
it("a flush also saves a sealed nudge begun while it was saving another", async () => {
  const answer = heldReads();
  const lands: (() => void)[] = [];
  const commit = vi.fn(() => new Promise<void>((resolve) => lands.push(resolve)));
  mount({ commit, selection: dot });

  act(() => arrowRight());
  await answer(0);
  let drained: string | null = null;
  void flushStudioPendingEdits().then(({ status }) => (drained = status));
  await settle();
  act(() => arrowRight());
  await act(async () => lands[0]!());
  await settle();
  expect(drained).toBeNull();
  await answer(1);
  await settle();
  await act(async () => lands[1]!());
  await settle();
  expect(commit).toHaveBeenCalledTimes(2);
  expect(drained).toBe("clean");
});

// fails without the fix: the flush blurred the field first, and saving what was typed dropped the nudge.
it("a flush saves a sealed nudge still starting and the field typed in after it", async () => {
  const answer = heldReads();
  const commit = vi.fn(async () => {});
  const typed = vi.fn(async () => {});
  mount({ commit, selection: dot });
  const field = document.body.appendChild(document.createElement("input"));
  field.addEventListener("blur", () => void trackedStudioEdit(typed)());

  act(() => arrowRight());
  field.focus();
  let drained: string | null = null;
  void flushStudioPendingEdits().then(({ status }) => (drained = status));
  await answer(0);
  await act(async () => void vi.advanceTimersByTime(1));
  await settle();
  expect(commit).toHaveBeenCalledOnce();
  expect(typed).toHaveBeenCalledOnce();
  expect(drained).toBe("clean");
  field.remove();
});

it("undo's flush doesn't wait for a sealed nudge still starting", async () => {
  heldReads();
  const commit = vi.fn(async () => {});
  mount({ commit, selection: dot });

  act(() => arrowRight());
  let drained: string | null = null;
  void flushStudioPendingEdits({ onlyCurrent: true }).then(({ status }) => (drained = status));
  await settle();
  expect(drained).toBe("clean");
  expect(commit).not.toHaveBeenCalled();
});

it("a flush doesn't wait for a sealed nudge a drag has since dropped", async () => {
  heldReads();
  const commit = vi.fn(async () => {});
  const flush = { current: () => {} };
  mount({ commit, selection: dot, flush });

  act(() => arrowRight());
  let drained: string | null = null;
  void flushStudioPendingEdits().then(({ status }) => (drained = status));
  await settle();
  expect(drained).toBeNull();
  act(() => flush.current());
  await settle();
  expect(drained).toBe("clean");
  expect(commit).not.toHaveBeenCalled();
});

// fails without the fix: the old element's read stayed open, so the new selection's arrow moved the old element.
it("moves the newly selected element, not the one still waiting on its frame", async () => {
  const answer = heldReads();
  const commit = vi.fn(async () => {});
  mount({ commit, selection: dot });

  act(() => arrowRight());
  mount({ commit, selection: sealed("Ring", "e2") });
  act(() => arrowRight());
  await answer(0);
  await answer(1);
  act(() => vi.advanceTimersByTime(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS));

  expect(commit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ handle: "e2" }),
    { x: 1, y: 0 },
    { plainTranslate: false },
  );
});

// fails without the fix: the frame's late answer started and saved the nudge under the drag that had begun.
it("drops a sealed nudge still waiting on its frame when a drag takes the element", async () => {
  const answer = heldReads();
  const commit = vi.fn(async () => {});
  const flush = { current: () => {} };
  mount({ commit, selection: dot, flush });

  act(() => arrowRight());
  act(() => flush.current());
  await answer(0);
  act(() => vi.advanceTimersByTime(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS));
  act(() => arrowRight());
  await answer(1);
  act(() => vi.advanceTimersByTime(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS));

  expect(commit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ handle: "e1" }),
    { x: 1, y: 0 },
    { plainTranslate: false },
  );
});

// fails without the fix: an arrow during a press still waiting on its frame started a nudge the drag then ran under.
it("asks the frame nothing for an arrow pressed while a canvas press waits, and nudges once it ends", async () => {
  const answer = heldReads();
  const commit = vi.fn(async () => {});
  const pressing = { current: {} as WaitingPressState | null };
  mount({ commit, selection: dot, pressing });

  act(() => arrowRight());
  expect(askShownGestureStarts).not.toHaveBeenCalled();

  pressing.current = null;
  act(() => arrowRight());
  await answer(0);
  act(() => vi.advanceTimersByTime(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS));
  expect(commit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ handle: "e1" }),
    { x: 1, y: 0 },
    { plainTranslate: false },
  );
});

// fails without the fix: a nudge the frame never answered was dropped without a word.
it("says the preview didn't answer when a sealed nudge's read never does", async () => {
  askShownGestureStarts.mockResolvedValue("unanswered");
  const onBlocked = vi.fn();
  mount({ commit: vi.fn(async () => {}), selection: dot, onBlocked });
  act(() => void arrowRight());
  await settle();
  expect(onBlocked).toHaveBeenCalledWith(
    expect.objectContaining({ handle: "e1" }),
    "The preview didn't answer, so Studio can't move this layer. Try again.",
  );
});

// fails without the fix: the refused nudge settled as saved, so an export went on without it.
it("a flush says a refused nudge failed, and a later one is clean again", async () => {
  const answer = heldReads();
  const refusal = new Error("disk full");
  const commit = vi.fn(async () => {});
  commit.mockRejectedValueOnce(refusal);
  mount({ commit, selection: dot });

  act(() => arrowRight());
  await answer(0);
  let drained: unknown;
  await act(async () => void (drained = await flushStudioPendingEdits()));
  expect(drained).toMatchObject({ status: "failed", error: refusal });
  await expect(flushStudioPendingEdits()).resolves.toMatchObject({ status: "clean" });
});
