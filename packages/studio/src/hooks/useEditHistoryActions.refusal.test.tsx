// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { StudioToast } from "../components/StudioToast";
import { useEditHistoryActions, type EditHistoryHandle } from "./useEditHistoryActions";
import { useToast } from "./useToast";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  vi.useRealTimers();
});

type Refusal = Awaited<ReturnType<EditHistoryHandle["undo"]>>;

function studio(refusal: Refusal, ...then: Refusal[]) {
  const answers = [refusal, ...then];
  const step = vi.fn(async () => (answers.length > 1 ? answers.shift()! : answers[0]!));
  const synced = vi.fn(async () => undefined);
  let actions!: ReturnType<typeof useEditHistoryActions>;
  function Harness() {
    const { toasts, showToast, replaceToast, dismissToastSlot, dismissToast } = useToast();
    actions = useEditHistoryActions({
      editHistory: { undo: step, redo: step },
      readOptionalProjectFile: async () => "",
      readProjectFile: async () => "",
      writeProjectFile: async () => undefined,
      showToast,
      replaceToast,
      dismissToastSlot,
      syncHistoryPreviewAfterApply: synced,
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
  const notices = () => [...host.querySelectorAll("[role=status]")].map((n) => n.textContent);
  return { actions: () => actions, notices, host, synced };
}

const refused = (writer: string | null): Refusal => ({
  ok: false,
  reason: "content-mismatch",
  paths: ["index.html"],
  writer,
});

it("names the one writer whose change stopped the undo", async () => {
  const { actions, notices, synced } = studio(refused("Codex"));
  await act(() => actions().undo());
  expect(notices()).toEqual(["Can't undo: Codex changed index.html."]);
  expect(synced).not.toHaveBeenCalled();
});

it("keeps the old words when no single writer is known, and gives redo its own verb", async () => {
  const { actions, notices } = studio({ ...refused(null), paths: ["index.html", "a.css"] });
  await act(() => actions().undo());
  expect(notices()).toEqual(["Can't undo: index.html, a.css changed since that edit."]);
  await act(() => actions().redo());
  expect(notices()).toEqual(["Can't redo: index.html, a.css changed since that edit."]);
});

it("shows one notice however often the step is refused, held past the old timeout until its X", async () => {
  vi.useFakeTimers();
  const { actions, notices, host } = studio(refused("Codex"));
  await act(() => actions().undo());
  await act(() => actions().undo());
  await act(() => actions().undo());
  expect(notices()).toEqual(["Can't undo: Codex changed index.html."]);

  act(() => vi.advanceTimersByTime(60_000));
  act(() => host.querySelector<HTMLElement>("[role=status]")!.click());
  expect(notices()).toHaveLength(1);

  act(() => host.querySelector<HTMLElement>("[aria-label=Dismiss]")!.click());
  expect(notices()).toEqual([]);
});

it("removes the notice when a later undo or redo succeeds", async () => {
  const done: Refusal = { ok: true, label: "Moved the title", paths: ["index.html"], files: {} };
  const { actions, notices } = studio(refused("Codex"), done);
  await act(() => actions().undo());
  expect(notices()).toEqual(["Can't undo: Codex changed index.html."]);
  await act(() => actions().redo());
  expect(notices()).toEqual(["Moved the title"]);
});
