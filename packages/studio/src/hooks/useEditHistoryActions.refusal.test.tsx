// @vitest-environment happy-dom

import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StudioToast } from "../components/StudioToast";
import { useEditHistoryActions, type EditHistoryHandle } from "./useEditHistoryActions";
import { useToast } from "./useToast";
import { beginStudioPendingEdit, setStudioWaitingPressCancel } from "../utils/studioPendingEdits";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  act(() => root?.unmount());
  setStudioWaitingPressCancel(null);
  vi.useRealTimers();
});

type Answer = Awaited<ReturnType<EditHistoryHandle["undo"]>>;

function studio(answers: Array<Answer | Promise<Answer>>, { slotted = true } = {}) {
  const step = vi.fn(async () => answers.shift() ?? done);
  let actions!: ReturnType<typeof useEditHistoryActions>;
  let openProject!: (id: string) => void;
  function Harness() {
    const [projectId, setProjectId] = useState("film");
    openProject = setProjectId;
    const { toasts, showToast, replaceToast, dismissToast, dismissToastsSaying } = useToast();
    actions = useEditHistoryActions({
      projectId,
      editHistory: { undo: step, redo: step },
      readOptionalProjectFile: async () => "",
      readProjectFile: async () => "",
      writeProjectFile: async () => undefined,
      showToast,
      replaceToast: slotted ? replaceToast : undefined,
      dismissToastsSaying,
      syncHistoryPreviewAfterApply: async () => undefined,
      waitForPendingDomEditSaves: async () => undefined,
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
  const notices = () =>
    [...host.querySelectorAll("[role=status], [role=alert]")].map((n) => n.textContent);
  return {
    actions: () => actions,
    notices,
    host,
    step,
    openProject: (id: string) => act(() => openProject(id)),
  };
}

const refused = (writer: string | null): Answer => ({
  ok: false,
  reason: "content-mismatch",
  paths: ["index.html"],
  writer,
});
const done: Answer = { ok: true, label: "Moved the title", paths: ["index.html"], files: {} };
const held: Answer = {
  ok: false,
  reason: "held-elsewhere",
  message: "Another app is using this project's history.",
};
const CODEX = "Can't undo: Codex changed index.html.";

function later() {
  let answer!: (value: Answer) => void;
  const promise = new Promise<Answer>((resolve) => (answer = resolve));
  return { promise, answer };
}

it("names the one writer whose change stopped the undo", async () => {
  const { actions, notices } = studio([refused("Codex")]);
  await act(() => actions().undo());
  expect(notices()).toEqual([CODEX]);
});

it("keeps the old words when no single writer is known, and gives redo its own verb", async () => {
  const twoFiles = { ...refused(null), paths: ["index.html", "a.css"] };
  const { actions, notices } = studio([twoFiles, twoFiles]);
  await act(() => actions().undo());
  expect(notices()).toEqual(["Can't undo: index.html, a.css changed since that edit."]);
  await act(() => actions().redo());
  expect(notices()).toEqual(["Can't redo: index.html, a.css changed since that edit."]);
});

it("shows one notice however often the step is refused, held past the old timeout until its X", async () => {
  const { actions, notices, host } = studio([refused("Codex"), refused("Codex"), refused("Codex")]);
  await act(() => actions().undo());
  await act(() => actions().undo());
  await act(() => actions().undo());
  expect(notices()).toEqual([CODEX]);

  act(() => vi.advanceTimersByTime(60_000));
  act(() => host.querySelector<HTMLElement>("[role=status]")!.click());
  expect(notices()).toHaveLength(1);

  act(() => host.querySelector<HTMLElement>("[aria-label=Dismiss]")!.click());
  expect(notices()).toEqual([]);
});

it("removes the notice when a later undo or redo succeeds", async () => {
  const { actions, notices } = studio([refused("Codex"), done]);
  await act(() => actions().undo());
  expect(notices()).toEqual([CODEX]);
  await act(() => actions().redo());
  expect(notices()).toEqual(["Moved the title"]);
});

it("shows and clears the notice through plain toasts in a host without a toast slot", async () => {
  const { actions, notices } = studio([refused("Codex"), done], { slotted: false });
  await act(() => actions().undo());
  expect(notices()).toEqual([CODEX]);
  await act(() => actions().redo());
  expect(notices()).toEqual(["Moved the title"]);
});

it("keeps a refusal when an older step's success arrives after it", async () => {
  const slow = later();
  const { actions, notices, step } = studio([slow.promise, refused("Codex")]);
  let older!: Promise<void>;
  await act(async () => void (older = actions().undo()));
  expect(step).toHaveBeenCalledTimes(1);
  await act(() => actions().undo());
  expect(notices()).toEqual([CODEX]);

  slow.answer(done);
  await act(() => older);
  expect(notices()).toEqual([CODEX, "Moved the title"]);
});

it("drops the notice, and any refusal still on its way, when another project opens", async () => {
  const slow = later();
  const { actions, notices, openProject } = studio([refused("Codex"), slow.promise]);
  await act(() => actions().undo());
  let inFlight!: Promise<void>;
  await act(async () => void (inFlight = actions().undo()));
  openProject("other");
  expect(notices()).toEqual([]);

  slow.answer(refused("Codex"));
  await act(() => inFlight);
  expect(notices()).toEqual([]);
});

it("shows a held history and a changed file in one notice, the newest refusal winning", async () => {
  const { actions, notices, host } = studio([held, refused("Codex"), held, done]);
  await act(() => actions().undo());
  expect(notices()).toEqual(["Another app is using this project's history."]);
  expect(host.querySelector("[role=alert]")).not.toBeNull();
  await act(() => actions().undo());
  expect(notices()).toEqual([CODEX]);
  await act(() => actions().undo());
  expect(notices()).toEqual(["Another app is using this project's history."]);
  await act(() => actions().undo());
  expect(notices()).toEqual(["Moved the title"]);
});

it("removes the notice when the undo takes back an edit that had not finished saving", async () => {
  const { actions, notices, step } = studio([refused("Codex")]);
  await act(() => actions().undo());
  const saving = beginStudioPendingEdit(() => () => {});
  const undone = actions().undo();
  saving.settle();
  await act(() => undone);
  expect(step).toHaveBeenCalledTimes(1);
  expect(notices()).toEqual([]);
});

it("removes the notice when the undo takes back a canvas press still waiting to run", async () => {
  const { actions, notices, step } = studio([refused("Codex")]);
  await act(() => actions().undo());
  setStudioWaitingPressCancel(() => (setStudioWaitingPressCancel(null), true));
  await act(() => actions().undo());
  expect(step).toHaveBeenCalledTimes(1);
  expect(notices()).toEqual([]);
});
