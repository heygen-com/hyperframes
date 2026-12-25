// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { saveHold, trackedStudioEdit } from "../utils/studioPendingEdits";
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

it("a dropped file holds no preview while it uploads and its length is read, only while its clip is saved", async () => {
  const page = '<main data-composition-id="scene" data-duration="10"></main>';
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ content: page })),
  );
  const upload = Promise.withResolvers<string[]>();
  const save = Promise.withResolvers<void>();
  const writeProjectFile = vi.fn(() => save.promise);
  let fileDrop!: ReturnType<typeof useTimelineAssetDropOps>["handleTimelineFileDrop"];
  function Harness() {
    fileDrop = useTimelineAssetDropOps({
      projectIdRef: { current: "project" },
      activeCompPath: "index.html",
      timelineElements: [],
      showToast: vi.fn(),
      writeProjectFile,
      recordEdit: vi.fn(),
      reloadPreview: vi.fn(),
      uploadProjectFiles: () => upload.promise,
    }).handleTimelineFileDrop;
    return null;
  }
  mountReactHarness(<Harness />);
  const holdsPreview = () => saveHold({ current: null }, 1, false) !== null;
  const files = [new File(["one"], "one.mp4")];
  const media = vi.spyOn(document, "createElement");
  const dropped = trackedStudioEdit(() => fileDrop(files, { start: 1, track: 0 }))();
  expect(holdsPreview()).toBe(false);
  upload.resolve(["one.mp4"]);
  await vi.waitFor(() => expect(media).toHaveBeenCalledWith("video"));
  expect(holdsPreview()).toBe(false);
  const video = media.mock.results.find(({ value }) => value instanceof HTMLVideoElement)!.value;
  video.dispatchEvent(new Event("loadedmetadata"));
  await vi.waitFor(() => expect(writeProjectFile).toHaveBeenCalled());
  expect(holdsPreview()).toBe(true);
  save.resolve();
  await act(async () => void (await dropped));
  expect(holdsPreview()).toBe(false);
});
