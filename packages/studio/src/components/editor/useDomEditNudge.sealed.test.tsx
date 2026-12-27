// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PARITY_MODES as MODES } from "../../../tests/parityModes";
import { installReactActEnvironment, makeSelection } from "../../hooks/domSelectionTestHarness";
import { PRESS_WAIT_MAX_MS } from "./previewGestureStarts";
import { isPreviewChanging, whileScriptWrites } from "../../player/previewReloading";
import { __resetForTests } from "../../utils/canvasNudgeGate";
import {
  beginStudioPendingEdit,
  cancelNewestStudioWaitingPress,
  flushStudioPendingEdits,
  trackedStudioEdit,
} from "../../utils/studioPendingEdits";
import { CANVAS_NUDGE_COMMIT_DEBOUNCE_MS } from "./domEditNudge";
import type { WaitingPressState } from "./domEditOverlayGestures";
import type { RuntimeNudgeStep } from "./useSealedCanvasKeys";
import { UNANSWERED, type OverChannel, type Shown } from "./previewGestureStartRead";
import { usePlayerStore } from "../../player/store/playerStore";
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
  frameNudge,
  pressing = ref(null),
  onBlocked = () => {},
  iframe = document.createElement("iframe"),
  onSavingChange,
}: {
  iframe?: HTMLIFrameElement;
  onSavingChange?: (saving: boolean) => void;
  commit: () => Promise<unknown>;
  selection: ReturnType<typeof sealed>;
  flush?: { current: () => void };
  frameNudge?: { current: (step: RuntimeNudgeStep) => void };
  pressing?: { current: WaitingPressState | null };
  onBlocked?: (selection: unknown, reason?: string) => void;
}) {
  const { flushNudge, applyRuntimeNudge } = useDomEditNudge({
    selection,
    groupSelections: NONE,
    allowCanvasMovement: true,
    iframeRef: ref(iframe),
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
    onNudgeSavingChangeRef: ref(onSavingChange),
  });
  if (flush) flush.current = flushNudge;
  if (frameNudge) frameNudge.current = applyRuntimeNudge;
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

it("moves from the offset of the replacement shown by a sealed frame", async () => {
  const commit = vi.fn(async () => {});
  const selection = sealed("Dot", "e2");
  selection.element.style.translate = "50px 0px";
  askShownGestureStarts.mockResolvedValueOnce({
    shown: [
      {
        selection,
        rect: RECT,
        start: {
          layout: { width: 100, height: 50 },
          screenToOffset: null,
          gsap: null,
        },
      },
    ],
  });
  mount({ commit, selection: dot });
  act(() => arrowRight());
  await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS * 2);
  expect(commit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ handle: "e2" }),
    { x: 51, y: 0 },
    { plainTranslate: true },
  );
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

/** A script save that runs until the test lands it. */
function runningSave() {
  let land = () => {};
  const saved = whileScriptWrites(() => new Promise<void>((resolve) => (land = resolve)));
  return () =>
    act(async () => {
      land();
      await saved;
    });
}
const frames = (ms = 100) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe.each(MODES)("%s preview", (mode) => {
  beforeEach(() => void (preview.sealed = mode === "sealed"));
  afterEach(() => void (preview.sealed = true));

  const mountDot = (commit: () => Promise<unknown>) => {
    const open = document.body.appendChild(document.createElement("div"));
    mount({
      commit,
      selection: mode === "sealed" ? dot : { ...makeSelection("Dot", open), handle: "" },
    });
    return open;
  };

  // fails without the fix: the keys started on the page before the save, so its first keyframe was lost.
  it("starts keys pressed during a running save on the page it leaves, in one save", async () => {
    const answer = heldReads();
    const commit = vi.fn(async () => {});
    const land = runningSave();
    const open = mountDot(commit);

    act(() => {
      arrowRight();
      arrowRight();
    });
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS * 2);
    expect(askShownGestureStarts, "nothing is read of the old page").not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();

    await land();
    act(() => arrowRight());
    await frames();
    if (mode === "sealed") await answer(0);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    expect(commit).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { x: 3, y: 0 },
      expect.anything(),
    );
    open.remove();
  });

  it("stops waiting on a save that never lands, and moves the layer on the page shown", async () => {
    const answer = heldReads();
    const commit = vi.fn(async () => {});
    const land = runningSave();
    const open = mountDot(commit);

    act(() => arrowRight());
    await frames(PRESS_WAIT_MAX_MS - 100);
    expect(commit).not.toHaveBeenCalled();
    expect(askShownGestureStarts).not.toHaveBeenCalled();
    await frames(200);
    if (mode === "sealed") await answer(0);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    expect(commit).toHaveBeenCalledOnce();
    await land();
    open.remove();
  });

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

// fails without the fix: the frame's own arrow keys come by this second way in, which did not wait.
it("starts keys the frame took during a running save on the page it leaves", async () => {
  const answer = heldReads();
  const commit = vi.fn(async () => {});
  const frameNudge = { current: (_: RuntimeNudgeStep) => {} };
  const land = runningSave();
  mount({ commit, selection: dot, frameNudge });
  const step = (totalDx: number) =>
    act(() =>
      frameNudge.current({
        revision: 1,
        handles: ["e1"],
        totalDx,
        totalDy: 0,
        drafts: { e1: totalDx },
        baseGsap: { e1: { x: 5, y: 0 } },
      }),
    );

  step(1);
  step(2);
  await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS * 2);
  expect(askShownGestureStarts).not.toHaveBeenCalled();
  await land();
  await frames();
  await answer(0);
  await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
  expect(commit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ handle: "e1" }),
    { x: 2, y: 0 },
    { plainTranslate: false },
  );
});

// fails without the fix: the answer was of the page the save's reload was replacing.
it("asks the frame again when a save began while it answered", async () => {
  const answer = heldReads();
  const commit = vi.fn(async () => {});
  mount({ commit, selection: dot });

  act(() => arrowRight());
  const land = runningSave();
  await answer(0);
  await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
  expect(commit).not.toHaveBeenCalled();
  await land();
  await frames();
  await answer(1);
  await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
  expect(commit).toHaveBeenCalledOnce();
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

describe("arrow keys that wait for a running save", () => {
  const waiting = async (props: Partial<React.ComponentProps<typeof Harness>> = {}) => {
    const answer = heldReads();
    const commit = vi.fn(async () => {});
    const land = runningSave();
    mount({ commit, selection: dot, ...props });
    act(() => arrowRight());
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    const finish = async () => {
      await land();
      await frames();
      if (askShownGestureStarts.mock.calls.length) await answer(0);
      await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    };
    return { commit, finish };
  };
  const movedBy = (x: number) =>
    [expect.objectContaining({ handle: "e1" }), { x, y: 0 }, { plainTranslate: false }] as const;

  // fails without the fix: any edit that saved meanwhile dropped the keys.
  it("still move the element when another edit saves meanwhile", async () => {
    const { commit, finish } = await waiting();
    await act(async () => void trackedStudioEdit(async () => {})());
    await finish();
    expect(commit).toHaveBeenCalledExactlyOnceWith(...movedBy(1));
  });

  // fails without the fix: selecting something else dropped the keys.
  it("move the element they were pressed for when another one is selected meanwhile", async () => {
    const { commit, finish } = await waiting();
    mount({ commit, selection: sealed("Square", "e2") });
    await finish();
    expect(commit).toHaveBeenCalledExactlyOnceWith(...movedBy(1));
  });

  // fails without the fix: Undo took back the edit before them, and the keys still landed.
  it("are what Undo takes back while they wait", async () => {
    const { commit, finish } = await waiting();
    expect(cancelNewestStudioWaitingPress()).toBe(true);
    expect(cancelNewestStudioWaitingPress()).toBe(false);
    await finish();
    expect(commit).not.toHaveBeenCalled();
  });

  // fails without the fix: the frame's count starts again when its keys are armed anew, and replaced the first keys.
  it("add up when the frame starts counting again", async () => {
    const frameNudge = { current: (_: RuntimeNudgeStep) => {} };
    const { commit, finish } = await waiting({ frameNudge });
    const step = (revision: number, totalDx: number) =>
      act(() =>
        frameNudge.current({
          revision,
          handles: ["e1"],
          totalDx,
          totalDy: 0,
          drafts: {},
          baseGsap: { e1: { x: 5, y: 0 } },
        }),
      );
    step(1, 1);
    step(1, 2);
    step(2, 1);
    await finish();
    expect(commit).toHaveBeenCalledExactlyOnceWith(...movedBy(4));
  });

  const nudgeStep = (revision: number, totalDx: number): RuntimeNudgeStep => ({
    revision,
    handles: ["e1"],
    totalDx,
    totalDy: 0,
    drafts: {},
    baseGsap: { e1: { x: 5, y: 0 } },
  });

  // fails without the fix: the frame counts on after Undo, so the next key brought the undone ones back.
  it("stay undone when another key follows, and the frame's keys are armed anew", async () => {
    const frameNudge = { current: (_: RuntimeNudgeStep) => {} };
    const onSavingChange = vi.fn();
    const answer = heldReads();
    const commit = vi.fn(async () => {});
    const land = runningSave();
    mount({ commit, selection: dot, frameNudge, onSavingChange });
    act(() => frameNudge.current(nudgeStep(1, 1)));
    act(() => frameNudge.current(nudgeStep(1, 3)));
    expect(cancelNewestStudioWaitingPress()).toBe(true);
    expect(onSavingChange).toHaveBeenCalledExactlyOnceWith(false);
    act(() => frameNudge.current(nudgeStep(1, 4)));
    await land();
    await frames();
    await answer(0);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    expect(commit).toHaveBeenCalledExactlyOnceWith(...movedBy(1));
  });

  // fails without the fix: the move was saved under the drag, from a place the drag had left.
  it("wait for a drag that begins while the frame answers", async () => {
    const pressing: { current: WaitingPressState | null } = { current: null };
    const answer = heldReads();
    const commit = vi.fn(async () => {});
    const land = runningSave();
    mount({ commit, selection: dot, pressing });
    act(() => arrowRight());
    await land();
    await frames();
    pressing.current = {} as WaitingPressState;
    await answer(0);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    expect(commit).not.toHaveBeenCalled();
    pressing.current = null;
    await frames();
    await answer(1);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    expect(commit).toHaveBeenCalledExactlyOnceWith(...movedBy(1));
  });

  // fails without the fix: the time in the drag counted, so nothing waited for the drag's own save.
  it("wait for the save of a drag that took longer than a save may", async () => {
    const pressing: { current: WaitingPressState | null } = { current: null };
    const answer = heldReads();
    const commit = vi.fn(async () => {});
    const land = runningSave();
    mount({ commit, selection: dot, pressing });
    act(() => arrowRight());
    pressing.current = {} as WaitingPressState;
    await land();
    await frames(PRESS_WAIT_MAX_MS + 500);
    const landDrag = runningSave();
    pressing.current = null;
    await frames(200);
    expect(isPreviewChanging()).toBe(true);
    expect(askShownGestureStarts).not.toHaveBeenCalled();
    await landDrag();
    await frames();
    await answer(0);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    expect(commit).toHaveBeenCalledExactlyOnceWith(...movedBy(1));
  });

  // fails without the fix: the element's class and index named its neighbour, which moved instead.
  it("move nothing once their element is deleted", async () => {
    preview.sealed = false;
    const iframe = document.body.appendChild(document.createElement("iframe"));
    const page = iframe.contentDocument!;
    page.body.innerHTML =
      '<div class="card" data-hf-id="hf-1"></div><div class="card" data-hf-id="hf-2"></div>';
    const card = page.querySelector<HTMLElement>(".card")!;
    const selection = {
      ...makeSelection("Card", card),
      id: undefined,
      hfId: "hf-1",
      selector: ".card",
      selectorIndex: 0,
      handle: "",
    };
    const { commit, finish } = await waiting({ selection, iframe });
    card.remove();
    await finish();
    preview.sealed = true;
    iframe.remove();
    expect(commit).not.toHaveBeenCalled();
  });

  // fails without the fix: the move was saved into the project opened meanwhile.
  it("are dropped when another project is opened", async () => {
    usePlayerStore.setState({ timelineProjectId: "a" });
    const { commit, finish } = await waiting();
    usePlayerStore.setState({ timelineProjectId: "b" });
    await finish();
    usePlayerStore.setState({ timelineProjectId: null });
    expect(commit).not.toHaveBeenCalled();
    expect(askShownGestureStarts).not.toHaveBeenCalled();
  });

  // fails without the fix: a hidden tab draws no frames, so an export waited until it was shown again.
  it("land in a hidden tab, so an export goes on", async () => {
    const noFrames = vi.spyOn(globalThis, "requestAnimationFrame").mockReturnValue(0);
    const commit = vi.fn(async () => {});
    const answer = heldReads();
    const land = runningSave();
    mount({ commit, selection: dot });
    act(() => arrowRight());
    const drained = flushStudioPendingEdits();
    await land();
    await frames(1000);
    noFrames.mockRestore();
    expect(askShownGestureStarts).toHaveBeenCalledOnce();
    await answer(0);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    expect(commit).toHaveBeenCalledExactlyOnceWith(...movedBy(1));
    await expect(drained).resolves.toMatchObject({ status: "clean" });
  });

  // fails without the fix: Undo took the keys back and left the move made after them.
  it("are not what Undo takes back when a newer move is still saving", async () => {
    const { commit, finish } = await waiting();
    const newer = beginStudioPendingEdit(() => () => {});
    expect(cancelNewestStudioWaitingPress()).toBe(false);
    act(() => arrowRight());
    expect(cancelNewestStudioWaitingPress(), "a key pressed after it is newer").toBe(true);
    newer.settle();
    await finish();
    expect(commit).not.toHaveBeenCalled();
  });

  // fails without the fix: the first element's move, started last, counted as newer than the second one's keys.
  it("are what Undo takes back after an older element's keys started saving", async () => {
    const answer = heldReads();
    const commit = vi.fn(async (_: { handle?: string }) => {});
    const onlyCommit = commit as unknown as () => Promise<unknown>;
    const land = runningSave();
    mount({ commit: onlyCommit, selection: dot });
    act(() => arrowRight());
    mount({ commit: onlyCommit, selection: sealed("Square", "e2") });
    act(() => arrowRight());
    await land();
    await frames();
    let landed = () => {};
    commit.mockImplementationOnce(() => new Promise<void>((resolve) => (landed = resolve)));
    await answer(0);
    expect(cancelNewestStudioWaitingPress()).toBe(true);
    await act(async () => landed());
    await answer(1);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    expect(commit.mock.calls.map(([{ handle }]) => handle)).toEqual(["e1"]);
  });

  // fails without the fix: a project opened while the frame answered still got the move.
  it("are dropped when another project is opened while the frame answers", async () => {
    usePlayerStore.setState({ timelineProjectId: "a" });
    const answer = heldReads();
    const commit = vi.fn(async () => {});
    mount({ commit, selection: dot });
    act(() => arrowRight());
    usePlayerStore.setState({ timelineProjectId: "b" });
    await answer(0);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    usePlayerStore.setState({ timelineProjectId: null });
    expect(commit).not.toHaveBeenCalled();
  });

  // fails without the fix: the first read's silence was reported although the move then landed.
  it("say nothing when the frame answers only the second time", async () => {
    const onBlocked = vi.fn();
    const commit = vi.fn(async () => {});
    const answer = heldReads();
    let noAnswer = (_: unknown) => {};
    askShownGestureStarts.mockImplementationOnce(() => new Promise((r) => (noAnswer = r)));
    mount({ commit, selection: dot, onBlocked });
    act(() => arrowRight());
    const land = runningSave();
    await act(async () => noAnswer(UNANSWERED));
    await land();
    await frames();
    await answer(0);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    expect(commit).toHaveBeenCalledExactlyOnceWith(...movedBy(1));
    expect(onBlocked).not.toHaveBeenCalled();
  });

  // fails without the fix: a read begun before the save made them droppable.
  it("are kept when the first key came just before the save", async () => {
    const answer = heldReads();
    const commit = vi.fn(async () => {});
    mount({ commit, selection: dot });
    act(() => arrowRight());
    const land = runningSave();
    act(() => arrowRight());
    mount({ commit, selection: sealed("Square", "e2") });
    await answer(0);
    await land();
    await frames();
    await answer(1);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
    expect(commit).toHaveBeenCalledExactlyOnceWith(...movedBy(2));
  });

  // fails without the fix: starting the first element's move dropped the second one's keys.
  it("leave the keys pressed for the next element alone", async () => {
    const answer = heldReads();
    const commit = vi.fn(async (_: { handle?: string }, _to: { x: number }) => {});
    const land = runningSave();
    mount({ commit: commit as unknown as () => Promise<unknown>, selection: dot });
    act(() => arrowRight());
    mount({
      commit: commit as unknown as () => Promise<unknown>,
      selection: sealed("Square", "e2"),
    });
    await land();
    await frames();
    act(() => arrowRight());
    act(() => arrowRight());
    await answer(0);
    await answer(1);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS * 2);
    if (askShownGestureStarts.mock.calls.length > 2) await answer(2);
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS * 2);
    expect(commit.mock.calls.map(([{ handle }, { x }]) => [handle, x])).toEqual([
      ["e1", 1],
      ["e2", 2],
    ]);
  });

  // fails without the fix: a scene swapped in the same page left the keys on the removed element.
  it("move the element the save put in place of the old one", async () => {
    preview.sealed = false;
    const iframe = document.body.appendChild(document.createElement("iframe"));
    const page = iframe.contentDocument!;
    page.body.innerHTML = '<div id="dot"></div>';
    const selection = {
      ...makeSelection("Dot", page.getElementById("dot")!),
      id: "dot",
      handle: "",
    };
    const commit = vi.fn(async (_: { element: Element }, _to: { x: number }) => {});
    const land = runningSave();
    mount({ commit: commit as unknown as () => Promise<unknown>, selection, iframe });
    act(() => arrowRight());
    page.getElementById("dot")!.outerHTML = '<div id="dot" style="translate: 50px 0px"></div>';
    await land();
    await frames(CANVAS_NUDGE_COMMIT_DEBOUNCE_MS * 2);
    preview.sealed = true;
    expect(commit).toHaveBeenCalledOnce();
    const [[{ element }, to]] = commit.mock.calls;
    expect(element.isConnected).toBe(true);
    expect(to).toEqual({ x: 51, y: 0 });
    iframe.remove();
  });
});
