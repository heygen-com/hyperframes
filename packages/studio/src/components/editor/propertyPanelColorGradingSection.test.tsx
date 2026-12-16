// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { normalizeHfColorGrading } from "@hyperframes/core/color-grading";
import type { DomEditSelection } from "./domEditing";
import { ColorGradingSection } from "./propertyPanelColorGradingSection";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const commitCompare = vi.fn();
vi.mock("./propertyPanelColorGradingControls", () => ({ ColorGradingControls: () => null }));
vi.mock("./useColorGradingController", () => ({
  useColorGradingController: () => {
    const grading = normalizeHfColorGrading("neutral")!;
    return {
      grading: { ...grading, adjust: { ...grading.adjust, contrast: 0.2 } },
      compareEnabled: false,
      applyScope: "source-file",
      applyBusy: false,
      runtimeStatus: { state: "active", message: "Shader active" },
      mediaMetadata: null,
      commitColorGrading: vi.fn(),
      commitCompare,
      setApplyScope: vi.fn(),
      applyToScope: vi.fn(),
      resetGrading: vi.fn(),
    };
  },
}));

afterEach(() => {
  document.body.innerHTML = "";
  commitCompare.mockClear();
});

function holdToCompare() {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() =>
    root.render(
      <ColorGradingSection
        projectId="project"
        element={{} as DomEditSelection}
        assets={[]}
        onSetAttributeQuiet={vi.fn()}
      />,
    ),
  );
  const button = host.querySelector<HTMLButtonElement>('[aria-label="Hold to show original"]');
  if (!button) throw new Error("expected a compare button");
  act(() => button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
  expect(commitCompare).toHaveBeenCalledExactlyOnceWith(true);
  return root;
}

// fails without the fix: a sealed preview taking the keyboard blurred the window and ended the hold.
it("keeps a hold when focus moves into a frame on the page, and ends it when the window goes", () => {
  const frame = document.body
    .appendChild(document.createElement("div"))
    .attachShadow({ mode: "open" })
    .appendChild(document.createElement("iframe"));
  const root = holdToCompare();
  act(() => {
    frame.focus();
    window.dispatchEvent(new Event("blur"));
  });
  expect(commitCompare).toHaveBeenCalledTimes(1);
  act(() => frame.blur());
  act(() => window.dispatchEvent(new Event("blur")));
  expect(commitCompare).toHaveBeenNthCalledWith(2, false);
  act(() => root.unmount());
});
