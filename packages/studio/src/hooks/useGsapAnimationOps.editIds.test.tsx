// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { DomEditSelection } from "../components/editor/domEditingTypes";
import { openStudioEdit, trackedStudioEdit } from "../utils/studioPendingEdits";
import { claimIdsSeenByEarlyFlush, UUID_PATTERN } from "../utils/trackedClaim.testUtils";
import { useGsapAnimationOps } from "./useGsapAnimationOps";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../utils/studioTelemetry", () => ({ trackStudioEvent: vi.fn() }));
vi.mock("../components/editor/manualEditingAvailability", () => ({
  STUDIO_SDK_CUTOVER_ENABLED: false,
  STUDIO_SDK_RESOLVER_SHADOW_ENABLED: false,
}));

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

const selection = { id: "box", selector: "#box" } as DomEditSelection;

it("a delete whose SDK write declines claims the id of the edit it started in", async () => {
  const { claimed, flushed } = await claimIdsSeenByEarlyFlush(async (recordEdit) => {
    const commit = async () =>
      recordEdit({ label: "Delete GSAP", files: {}, editIds: openStudioEdit((ids) => ids) });
    let ops!: ReturnType<typeof useGsapAnimationOps>;
    function Probe() {
      ops = useGsapAnimationOps({
        projectIdRef: { current: "project" },
        activeCompPath: "index.html",
        commitMutation: commit as never,
        commitMutationSafely: commit as never,
        showToast: vi.fn(),
        sdkSession: {} as never,
        sdkDeps: {} as never,
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    cleanup = () => act(() => root.unmount());
    await trackedStudioEdit(() => ops.deleteAllForSelector(selection, ".card"))();
  });
  expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
  expect(flushed).toEqual(claimed);
});
