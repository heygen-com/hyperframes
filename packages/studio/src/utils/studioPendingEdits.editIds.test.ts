// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  addStudioPendingEditFlushListener,
  adoptingStudioPendingEdit,
  beginStudioPendingEdit,
  currentStudioEditIds,
  flushStudioPendingEdits,
  trackedStudioEdit,
  type StudioEditInFlight,
} from "./studioPendingEdits";

describe("a pending edit's id", () => {
  it("is one per edit, and the same when that edit writes again", () => {
    const edit = beginStudioPendingEdit(null);
    const adopted: { inFlight: StudioEditInFlight | null } = { inFlight: null };
    const firstTry = edit.adopt(() => {
      adopted.inFlight = adoptingStudioPendingEdit();
      return currentStudioEditIds();
    });
    const retry = adopted.inFlight?.within(() => currentStudioEditIds());
    const other = trackedStudioEdit(() => currentStudioEditIds())();
    edit.settle();

    expect(firstTry).toHaveLength(1);
    expect(retry).toEqual(firstTry);
    expect(other).toHaveLength(1);
    expect(other).not.toEqual(firstTry);
    expect(currentStudioEditIds()).toEqual([]);
  });
});

describe("the ids a flush returns", () => {
  it("are the edits pending at the call and the ones it starts, not edits begun after it", async () => {
    let saveOpen!: () => void;
    let openId: string[] = [];
    void trackedStudioEdit(() => {
      openId = currentStudioEditIds();
      return new Promise<void>((resolve) => (saveOpen = resolve));
    })();
    let startedId: string[] = [];
    const stopListening = addStudioPendingEditFlushListener(async () => {
      startedId = currentStudioEditIds();
    });

    const flushing = flushStudioPendingEdits();
    stopListening();
    let laterId: string[] = [];
    let saveLater!: () => void;
    void trackedStudioEdit(() => {
      laterId = currentStudioEditIds();
      return new Promise<void>((resolve) => (saveLater = resolve));
    })();
    saveOpen();
    saveLater();
    const { editIds } = await flushing;

    expect([openId, startedId, laterId].map((ids) => ids.length)).toEqual([1, 1, 1]);
    expect([...editIds].sort()).toEqual([...openId, ...startedId].sort());
    expect(editIds).not.toContain(laterId[0]);
  });
});
