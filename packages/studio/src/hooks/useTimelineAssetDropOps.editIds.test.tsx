// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { trackedStudioEdit } from "../utils/studioPendingEdits";
import { claimIdsSeenByEarlyFlush, UUID_PATTERN } from "../utils/trackedClaim.testUtils";
import type { RecordEditInput } from "../utils/studioFileHistory";
import { mountReactHarness } from "./domSelectionTestHarness";
import { useTimelineAssetDropOps } from "./useTimelineAssetDropOps";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("a file drop claims the id of the edit it started in, though each clip is written after the upload", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        content:
          '<main data-composition-id="scene" data-duration="10" data-width="1920" data-height="1080"></main>',
      }),
    }),
  );
  const { claimed, flushed } = await claimIdsSeenByEarlyFlush(async (recordEdit) => {
    let fileDrop!: ReturnType<typeof useTimelineAssetDropOps>["handleTimelineFileDrop"];
    function Harness() {
      fileDrop = useTimelineAssetDropOps({
        projectIdRef: { current: "project" },
        activeCompPath: "index.html",
        timelineElements: [],
        showToast: vi.fn(),
        writeProjectFile: vi.fn().mockResolvedValue(undefined),
        recordEdit: (entry: RecordEditInput) => recordEdit(entry),
        reloadPreview: vi.fn(),
        uploadProjectFiles: vi.fn().mockResolvedValue(["one.png"]),
      }).handleTimelineFileDrop;
      return null;
    }
    mountReactHarness(<Harness />);
    await act(async () => {
      await trackedStudioEdit(() =>
        fileDrop([new File(["one"], "one.png")], { start: 1, track: 0 }),
      )();
    });
  });
  expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
  expect(flushed).toEqual(claimed);
});
