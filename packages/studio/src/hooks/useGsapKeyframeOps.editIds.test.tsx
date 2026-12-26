// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { DomEditSelection } from "../components/editor/domEditingTypes";
import { openStudioEdit, trackedStudioEdit } from "../utils/studioPendingEdits";
import { claimIdsSeenByEarlyFlush, UUID_PATTERN } from "../utils/trackedClaim.testUtils";
import { useGsapKeyframeOps } from "./useGsapKeyframeOps";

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

it("removing every keyframe after a declined SDK write claims the id of the edit it started in", async () => {
  const { claimed, flushed } = await claimIdsSeenByEarlyFlush(async (recordEdit) => {
    const commit = async () =>
      recordEdit({ label: "Remove keyframes", files: {}, editIds: openStudioEdit((ids) => ids) });
    let ops!: ReturnType<typeof useGsapKeyframeOps>;
    function Probe() {
      ops = useGsapKeyframeOps({
        activeCompPath: "index.html",
        commitMutation: commit as never,
        commitMutationSafely: commit as never,
        trackGsapSaveFailure: vi.fn(),
        sdkSession: {} as never,
        sdkDeps: {} as never,
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    cleanup = () => act(() => root.unmount());
    await trackedStudioEdit(() => ops.removeAllKeyframes(selection, "tw-1"))();
  });
  expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
  expect(flushed).toEqual(claimed);
});
