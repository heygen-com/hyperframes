// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ContextMenu } from "./AssetContextMenu";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
});

it("keeps the rename field open on the Escape that cancels an IME conversion", () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root.render(
      <ContextMenu
        x={0}
        y={0}
        asset="assets/bgm.mp3"
        onClose={vi.fn()}
        onCopy={vi.fn()}
        onRename={vi.fn()}
      />,
    ),
  );
  const renameItem = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent === "Rename",
  );
  act(() => renameItem!.click());
  const field = () => document.querySelector("input");
  const pressEscape = (init: KeyboardEventInit) =>
    act(() => {
      field()!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, ...init }),
      );
    });

  pressEscape({ isComposing: true });
  expect(field()).not.toBeNull();
  pressEscape({});
  expect(field()).toBeNull();

  act(() => root.unmount());
});
