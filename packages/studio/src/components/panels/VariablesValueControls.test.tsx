// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PreviewValueControl } from "./VariablesValueControls";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

it("a text value stays in edit through the Enter that confirms an IME conversion", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onCommit = vi.fn();
  await act(async () =>
    root.render(
      <PreviewValueControl
        decl={{ id: "title", type: "string", label: "Title", default: "" }}
        value=""
        onCommit={onCommit}
      />,
    ),
  );
  const input = host.querySelector("input")!;
  const type = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const pressEnter = (init: KeyboardEventInit) =>
    act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...init }));
    });
  try {
    input.focus();
    await type("今日は");
    await pressEnter({ isComposing: true });
    expect(document.activeElement).toBe(input);
    expect(onCommit).not.toHaveBeenCalled();
    await type("今日はいい天気");
    await pressEnter({});
    expect(onCommit.mock.calls).toEqual([["今日はいい天気"]]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
