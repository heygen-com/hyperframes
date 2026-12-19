// @vitest-environment happy-dom

import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { findPreviewElementForSelection, standInFor } from "../components/editor/previewSelection";
import { useTimelineStackingSync } from "../player/components/useTimelineStackingSync";
import { sealedPreviewFrame } from "../player/lib/sealedPreviewFrame.test-helpers";
import { usePlayerStore, type TimelineElement } from "../player/store/playerStore";
import type { DomEditPatchBatch } from "./domEditCommitTypes";
import { mountReactHarness } from "./domSelectionTestHarness";
import { makeLifecycleOpsParams } from "./elementLifecycleOpsTestUtils";
import type { TimelineZIndexReorderCommit } from "./useTimelineEditingTypes";
import { useElementLifecycleOps } from "./useElementLifecycleOps";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const unmounts: Array<() => void> = [];
afterEach(() => {
  unmounts.splice(0).forEach((unmount) => act(unmount));
  document.body.innerHTML = "";
  usePlayerStore.getState().setElements([]);
});

const PAGE = `<div data-composition-id="main">
  <div id="back" style="position: static; z-index: 1"></div><div id="front" style="position: absolute; z-index: 2"></div>
</div>`;

const clip = (id: string, track: number, zIndex: number): TimelineElement => ({
  id,
  key: id,
  domId: id,
  label: id,
  tag: "div",
  start: 0,
  duration: 5,
  track,
  zIndex,
  sourceFile: "index.html",
});

function stackingSync(iframe: HTMLIFrameElement, commit: TimelineZIndexReorderCommit) {
  let sync!: ReturnType<typeof useTimelineStackingSync>;
  function Harness() {
    sync = useTimelineStackingSync({
      expandedElementsRef: { current: [clip("back", 1, 1), clip("front", 0, 2)] },
      previewIframeRef: { current: iframe },
      onZIndexReorder: commit,
    });
    return null;
  }
  const root = mountReactHarness(createElement(Harness));
  unmounts.push(() => root.unmount());
  return () => sync;
}

it("reads a sealed clip's z-index from the frame's stylesheet", async () => {
  document.body.innerHTML = `<style>#back { z-index: 10 }</style>${PAGE.replace("z-index: 1", "")}`;
  const sync = stackingSync(sealedPreviewFrame().iframe, vi.fn());
  await expect(sync().readClipZIndex({ ...clip("back", 1, 1), zIndex: undefined })).resolves.toBe(
    10,
  );
  await expect(sync().readClipZIndex(clip("gone", 1, 1))).resolves.toBeNaN();
});

it("reads the z-index an earlier gesture drew, not the one the drag started from", async () => {
  document.body.innerHTML = PAGE;
  const sync = stackingSync(sealedPreviewFrame().iframe, vi.fn());
  document.getElementById("back")!.style.zIndex = "11";
  await expect(sync().readClipZIndex(clip("back", 1, 1))).resolves.toBe(11);
});

it("saves the restack of a lane drag in a sealed preview", async () => {
  document.body.innerHTML = PAGE;
  const commit = vi.fn<TimelineZIndexReorderCommit>(async () => undefined);
  const sync = stackingSync(sealedPreviewFrame().iframe, commit);
  await act(() => sync().applyStackingPatches([{ key: "back", zIndex: 3 }], "clip-lane-move:1"));
  expect(commit).toHaveBeenCalledOnce();
  expect(commit.mock.calls[0]).toMatchObject([
    [{ zIndex: 3, id: "back", sourceFile: "index.html", key: "back" }],
    "clip-lane-move:1",
  ]);
});

function reorderCommit(save: (batches: DomEditPatchBatch[]) => boolean) {
  let commit!: TimelineZIndexReorderCommit;
  function Harness() {
    commit = useElementLifecycleOps(
      makeLifecycleOpsParams({
        commitDomEditPatchBatches: async (batches) => {
          const durable = save(batches);
          return { durable, allMatched: durable, changed: durable };
        },
      }),
    ).handleDomZIndexReorderCommit;
    return null;
  }
  const root = mountReactHarness(createElement(Harness));
  unmounts.push(() => root.unmount());
  return (...args: Parameters<TimelineZIndexReorderCommit>) => commit(...args);
}

async function restackBack(save: (batches: DomEditPatchBatch[]) => boolean) {
  const iframe = sealedPreviewFrame().iframe;
  const found = await findPreviewElementForSelection(
    iframe,
    { id: "back", sourceFile: "index.html" },
    "index.html",
  );
  const element = standInFor(iframe, found!);
  const commit = reorderCommit(save);
  await act(() => commit([{ element, zIndex: 3, id: "back", sourceFile: "index.html" }]));
}

it("draws a sealed restack in the frame and saves the position it needs", async () => {
  document.body.innerHTML = PAGE;
  const saved: DomEditPatchBatch[][] = [];
  await restackBack((batches) => (saved.push(batches), true));
  const back = document.getElementById("back")!;
  await vi.waitFor(() => expect(back.style.zIndex).toBe("3"));
  expect(back.style.position).toBe("relative");
  expect(saved).toHaveLength(1);
  expect(saved[0]![0]!.patches[0]!.operations).toEqual([
    { type: "inline-style", property: "z-index", value: "3" },
    { type: "inline-style", property: "position", value: "relative" },
  ]);
});

it("puts a sealed restack back when its save fails", async () => {
  document.body.innerHTML = PAGE;
  const back = document.getElementById("back")!;
  const drawn: string[] = [];
  const watch = new MutationObserver(() => drawn.push(back.style.zIndex));
  watch.observe(back, { attributeFilter: ["style"] });
  await restackBack(() => false);
  await vi.waitFor(() => expect([...new Set(drawn)]).toEqual(["3", "1"]));
  expect(back.getAttribute("style")).toBe("position: static; z-index: 1;");
  watch.disconnect();
});

it("reads and restacks a scene's host in a sealed preview, each of two uses of one scene by its own host", async () => {
  const host = (hfId: string, z: number) =>
    `<div data-hf-id="${hfId}" data-composition-id="morning" data-composition-src="compositions/morning.html" data-composition-file="compositions/morning.html" style="position: absolute; z-index: ${z}"></div>`;
  document.body.innerHTML = `<div data-composition-id="main">${host("hf-a", 4)}${host("hf-b", 7)}</div>`;
  const scene = (hfId: string): TimelineElement => ({
    ...clip("morning", 0, 0),
    key: `index.html#${hfId}`,
    hfId,
    domId: undefined,
    kind: "composition",
    compositionSrc: "compositions/morning.html",
  });
  const commit = vi.fn<TimelineZIndexReorderCommit>(async () => undefined);
  const iframe = sealedPreviewFrame().iframe;
  let sync!: ReturnType<typeof useTimelineStackingSync>;
  function Harness() {
    sync = useTimelineStackingSync({
      expandedElementsRef: { current: [scene("hf-a"), scene("hf-b")] },
      previewIframeRef: { current: iframe },
      onZIndexReorder: commit,
    });
    return null;
  }
  const root = mountReactHarness(createElement(Harness));
  unmounts.push(() => root.unmount());

  await expect(sync.readClipZIndex(scene("hf-a"))).resolves.toBe(4);
  await expect(sync.readClipZIndex(scene("hf-b"))).resolves.toBe(7);
  await act(() =>
    sync.applyStackingPatches([{ key: "index.html#hf-b", zIndex: 8 }], "clip-lane-move:2"),
  );
  expect(commit).toHaveBeenCalledOnce();
  expect(commit.mock.calls[0]![0]).toMatchObject([
    { zIndex: 8, key: "index.html#hf-b", sourceFile: "index.html" },
  ]);
  expect(commit.mock.calls[0]![0][0]!.element.getAttribute("data-hf-id")).toBe("hf-b");
});
