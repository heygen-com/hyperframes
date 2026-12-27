// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import type { TimelineElement } from "../store/playerStore";
import { flushStudioPendingEdits, openStudioEdit } from "../../utils/studioPendingEdits";
import { commitDraggedClipMove } from "./timelineClipDragCommit";
import type { DraggedClipState } from "./useTimelineClipDrag";

const clip = (id: string, track: number, zIndex: number): TimelineElement => ({
  id,
  key: id,
  tag: "video",
  start: 0,
  duration: 10,
  track,
  zIndex,
  domId: id,
});

function dragIntoNewTrack(element: TimelineElement): DraggedClipState {
  return {
    element,
    originClientX: 0,
    originClientY: 0,
    originScrollLeft: 0,
    originScrollTop: 0,
    pointerClientX: 0,
    pointerClientY: 0,
    pointerOffsetX: 0,
    pointerOffsetY: 0,
    previewStart: 0,
    previewTrack: 1,
    insertRow: 0,
    snapTime: null,
    snapType: null,
    started: true,
  };
}

it("claims a drag into the new-track zone, lane and z writes alike, only under the ids a flush started at once names", async () => {
  const claims: string[][] = [];
  const claim = async () => void claims.push(openStudioEdit((ids) => ids));
  const elements = [clip("a", 1, 1), clip("b", 0, 5)];
  commitDraggedClipMove(dragIntoNewTrack(elements[0]!), {
    elements,
    trackOrder: [0, 1],
    updateElement: vi.fn(),
    onMoveElement: vi.fn(),
    onMoveElements: claim,
    readZIndex: async (element) => element.zIndex ?? 0,
    onStackingPatches: claim,
  });
  const { editIds } = await flushStudioPendingEdits();
  expect(claims).toHaveLength(2);
  for (const ids of claims) expect(editIds).toEqual(expect.arrayContaining(ids));
});

// fails without the fix: the refused move settled as saved, so an export went on without it.
it("a flush says a refused clip move failed", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const refusal = new Error("write failed");
  const elements = [clip("a", 1, 1), clip("b", 0, 5)];
  commitDraggedClipMove(dragIntoNewTrack(elements[0]!), {
    elements,
    trackOrder: [0, 1],
    updateElement: vi.fn(),
    onMoveElement: vi.fn(),
    onMoveElements: () => Promise.reject(refusal),
  });
  await expect(flushStudioPendingEdits()).resolves.toMatchObject({
    status: "failed",
    error: refusal,
  });
  logged.mockRestore();
});
