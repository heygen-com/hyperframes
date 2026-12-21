// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { BoardFrame } from "./storyboardBoard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(
  window as unknown as { happyDOM: { settings: { disableIframePageLoading: boolean } } }
).happyDOM.settings.disableIframePageLoading = true;
vi.mock("../../utils/studioTelemetry", () => ({ trackStudioEvent: vi.fn() }));
vi.mock("../../utils/studioApiFetch", () => ({
  studioApiFetch: async () => ({ ok: false, json: async () => ({}) }),
}));
vi.mock("../../contexts/StudioContext", () => ({
  useStudioShellContext: () => ({ showToast: vi.fn() }),
}));

const { StoryboardBoardView } = await import("./StoryboardBoardView");

const frame = (number: string): BoardFrame => ({
  number,
  title: `Frame ${number} title`,
  act: "One",
  time: "",
  still: "",
  words: "",
});

afterEach(() => {
  document.body.innerHTML = "";
});

it("leaves the arrow keys to an open dialog while a frame is open", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <StoryboardBoardView
        projectId="demo"
        board={{
          path: "storyboard.html",
          revision: 0,
          appeared: false,
          read: { state: "read", frames: [frame("1"), frame("2")] },
        }}
        onShowInPreview={() => undefined}
      />,
    ),
  );
  act(() => document.querySelector<HTMLButtonElement>('[aria-label^="Frame 1:"]')!.click());
  const position = () => host.textContent?.match(/(\d) \/ 2/)?.[1];
  const arrowRight = () =>
    act(
      () =>
        void document.body.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
        ),
    );
  const dialog = document.body.appendChild(document.createElement("dialog"));
  dialog.showModal();
  try {
    expect(position()).toBe("1");
    arrowRight();
    expect(position()).toBe("1");
    dialog.remove();
    arrowRight();
    expect(position()).toBe("2");
  } finally {
    dialog.remove();
    act(() => root.unmount());
  }
});
