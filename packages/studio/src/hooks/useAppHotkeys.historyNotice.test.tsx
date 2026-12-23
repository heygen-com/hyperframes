// @vitest-environment happy-dom

import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StudioToast } from "../components/StudioToast";
import { usePlayerStore } from "../player/store/playerStore";
import { useCaptionStore } from "../captions/store";
import { buildCaptionModel } from "../captions/parser";
import { registerCaptionIframe } from "../captions/components/CaptionOverlayUtils";
import type { DomEditSelection } from "../components/editor/domEditing";
import { useAppHotkeys } from "./useAppHotkeys";
import { useToast } from "./useToast";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CODEX = "Can't undo: Codex changed index.html.";

let root: Root | null = null;
const cleanups: Array<() => void> = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  act(() => root?.unmount());
  cleanups.splice(0).forEach((cleanup) => cleanup());
  usePlayerStore.getState().resetBeatHistory();
  usePlayerStore.getState().setBeatEdits(null);
  useCaptionStore.getState().reset();
  vi.useRealTimers();
});

function studio() {
  const undo = vi.fn(async () => ({
    ok: false,
    reason: "content-mismatch",
    paths: ["index.html"],
    writer: "Codex",
  }));
  let hotkeys!: ReturnType<typeof useAppHotkeys>;
  function Harness() {
    const { toasts, showToast, replaceToast, dismissToast } = useToast();
    hotkeys = useAppHotkeys({
      projectId: "film",
      handleTimelineElementsDelete: async () => undefined,
      handleTimelineElementSplit: async () => undefined,
      handleDomEditElementDelete: async () => undefined,
      domEditSelectionRef: useRef<DomEditSelection | null>(null),
      clearDomSelectionRef: useRef<() => void>(() => undefined),
      editHistory: { undo, redo: undo, state: { undo: [], redo: [] } },
      readOptionalProjectFile: async () => "",
      readProjectFile: async () => "",
      writeProjectFile: async () => undefined,
      showToast,
      replaceToast,
      syncHistoryPreviewAfterApply: async () => undefined,
      settlePendingEdits: async () => undefined,
      handleCopy: () => false,
      handlePaste: async () => undefined,
      handleCut: async () => false,
      handleDuplicate: async () => false,
      onResetKeyframes: () => false,
      onDeleteSelectedKeyframes: () => undefined,
      readOnlyPreview: false,
    });
    return toasts.map((toast) =>
      createElement(StudioToast, {
        key: toast.id,
        message: toast.message,
        tone: toast.tone,
        persists: toast.persists,
        onDismiss: () => dismissToast(toast.id),
      }),
    );
  }
  const host = document.createElement("div");
  root = createRoot(host);
  act(() => root!.render(createElement(Harness)));
  const notices = () => [...host.querySelectorAll("[role=status]")].map((n) => n.textContent);
  return { undo: () => act(() => hotkeys.handleUndo()), notices };
}

function showCaptionPreview() {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  Object.defineProperty(iframe, "offsetParent", { value: document.body });
  const unregister = registerCaptionIframe({ current: iframe });
  cleanups.push(unregister, () => iframe.remove());
}

it("removes the refusal notice when undo takes back a beat edit instead", async () => {
  const { undo, notices } = studio();
  await undo();
  expect(notices()).toEqual([CODEX]);

  usePlayerStore.getState().commitBeatEdits(null, "beat move");
  await undo();
  expect(notices()).toEqual(["Undid beat move"]);
});

it("removes the refusal notice when undo takes back a caption edit instead", async () => {
  const { undo, notices } = studio();
  await undo();
  expect(notices()).toEqual([CODEX]);

  showCaptionPreview();
  const size = { width: 1920, height: 1080, duration: 10, wordsPerGroup: 5 };
  useCaptionStore.setState({
    isEditMode: true,
    model: buildCaptionModel([], size),
    past: [buildCaptionModel([], size)],
  });
  await undo();
  expect(notices()).toEqual(["Undid caption edit"]);
});
