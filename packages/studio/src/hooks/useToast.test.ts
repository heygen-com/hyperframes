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
