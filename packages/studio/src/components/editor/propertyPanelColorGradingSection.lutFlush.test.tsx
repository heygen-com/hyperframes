// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openStudioEdit } from "../../utils/studioPendingEdits";
import { claimSeenByFlushAtStart } from "../../utils/trackedClaim.testUtils";
import type { DomEditSelection } from "./domEditing";
import { ColorGradingSection } from "./propertyPanelColorGradingSection";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

function videoClip(id: string, dataAttributes: Record<string, string>): DomEditSelection {
  return {
    element: document.createElement("video"),
    id,
    selector: `#${id}`,
    label: "Clip",
    tagName: "video",
    sourceFile: "index.html",
    compositionPath: "index.html",
    dataAttributes,
  } as unknown as DomEditSelection;
}

it("saves a LUT Strength drag that a flush commits under an id the flush names and waits on", async () => {
  let claim: (editIds: string[]) => Promise<void> = async () => {};
  const onSetAttributeQuiet = vi.fn(() => claim(openStudioEdit((ids) => ids)));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (element: DomEditSelection) =>
    act(() =>
      root.render(
        <ColorGradingSection
          projectId="project"
          element={element}
          assets={[]}
          onSetAttributeQuiet={onSetAttributeQuiet}
        />,
      ),
    );
  render(videoClip("plain", {}));
  const lut = JSON.stringify({ lut: { src: "assets/luts/custom.cube", intensity: 1 } });
  render(videoClip("looked", { "color-grading": lut }));
  const lutToggle = Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Custom LUT"),
  );
  act(() => lutToggle?.click());
  const slider = Array.from(host.querySelectorAll<HTMLInputElement>('input[type="range"]')).find(
    (input) => input.parentElement?.parentElement?.textContent?.includes("LUT Strength"),
  );
  if (!slider)
    throw new Error(`expected the LUT Strength slider: ${host.textContent?.slice(0, 400)}`);
  const { claimed, flushed, flushWaitedForClaim } = await claimSeenByFlushAtStart(
    async (recordEdit) => {
      claim = (editIds) => recordEdit({ label: "Grade", files: {}, editIds });
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          slider,
          "40",
        );
        slider.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
  );
  expect(claimed).toHaveLength(1);
  expect(flushed).toContain(claimed?.[0]);
  expect(flushWaitedForClaim).toBe(true);
  act(() => root.unmount());
});
