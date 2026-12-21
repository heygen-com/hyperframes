// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useToast } from "./useToast";

const cleanup: Array<() => unknown> = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  vi.unstubAllGlobals();
});

async function toaster() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let hook!: ReturnType<typeof useToast>;
  function Harness() {
    hook = useToast();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Harness)));
  cleanup.push(() => act(() => root.unmount()));
  return () => hook;
}

it("shows a repeated error once, and a different error beside it", async () => {
  const hook = await toaster();
  act(() => {
    hook().showToast("Undo failed: busy", "error");
    hook().showToast("Undo failed: busy", "error");
    hook().showToast("Redo failed: busy", "error");
    hook().showToast("Undo failed: busy", "error");
  });
  expect(hook().toasts.map((toast) => toast.message)).toEqual([
    "Redo failed: busy",
    "Undo failed: busy",
  ]);

  act(() => hook().dismissToast(hook().toasts[1]!.id));
  expect(hook().toasts.map((toast) => toast.message)).toEqual(["Redo failed: busy"]);
});

it("dismisses every toast saying a message and leaves the others", async () => {
  const hook = await toaster();
  act(() => {
    hook().showToast("Another app is using the history", "error");
    hook().showToast("Redo failed: busy", "error");
  });
  act(() => hook().dismissToastsSaying("Another app is using the history"));
  expect(hook().toasts.map((toast) => toast.message)).toEqual(["Redo failed: busy"]);
});

it("keeps one toast per slot, held past the auto-dismiss time until dismissed", async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const hook = await toaster();
  act(() => {
    hook().showToast("Saved", "info");
    hook().replaceToast("refusal", "Can't undo: Codex changed index.html.");
    hook().replaceToast("refusal", "Can't redo: Codex changed index.html.");
  });
  expect(hook().toasts.map((toast) => [toast.message, toast.persists])).toEqual([
    ["Saved", false],
    ["Can't redo: Codex changed index.html.", true],
  ]);

  act(() => vi.advanceTimersByTime(60_000));
  expect(hook().toasts.map((toast) => toast.message)).toEqual([
    "Can't redo: Codex changed index.html.",
  ]);
  act(() => hook().dismissToast(hook().toasts[0]!.id));
  expect(hook().toasts).toEqual([]);
});

it("keeps a slotted toast through more than the cap of later toasts, until its slot is dismissed", async () => {
  const hook = await toaster();
  act(() => {
    hook().replaceToast("refusal", "Can't undo: Codex changed index.html.");
    for (const n of [1, 2, 3, 4]) hook().showToast(`Step ${n}`, "info");
  });
  expect(hook().toasts.map((toast) => toast.message)).toEqual([
    "Can't undo: Codex changed index.html.",
    "Step 2",
    "Step 3",
    "Step 4",
  ]);
  act(() => hook().replaceToast("refusal", null));
  expect(hook().toasts.map((toast) => toast.message)).toEqual(["Step 2", "Step 3", "Step 4"]);
});
