// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { claimIdsSeenByFlush } from "../utils/trackedClaim.testUtils";
import { useSlideshowPersist } from "./useSlideshowPersist";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../components/editor/manualEditingAvailability", () => ({
  STUDIO_SDK_CUTOVER_ENABLED: true,
  STUDIO_SDK_RESOLVER_SHADOW_ENABLED: false,
}));
vi.mock("../utils/studioTelemetry", () => ({ trackStudioEvent: vi.fn() }));

it("saves a slideshow manifest under an edit a flush waits on, after reading the file", async () => {
  const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
    let persist!: ReturnType<typeof useSlideshowPersist>;
    function Probe() {
      persist = useSlideshowPersist({
        sdkSession: {} as never,
        activeCompPath: "index.html",
        readProjectFile: async () => "<html><body></body></html>",
        writeProjectFile: async () => {},
        recordEdit,
        reloadPreview: () => {},
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(React.createElement(Probe)));
    await persist({ slides: [{ sceneId: "a" }] });
    act(() => root.unmount());
  });
  expect(claimed).toHaveLength(1);
  expect(flushed).toContain(claimed[0]);
});
