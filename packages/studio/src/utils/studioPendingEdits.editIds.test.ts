// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addStudioPendingEditFlushListener,
  adoptingStudioPendingEdit,
  beginStudioPendingEdit,
  currentStudioEditIds,
  flushStudioPendingEdits,
  inCapturedStudioEdit,
  inStudioEdit,
  openStudioEdit,
  setStudioPendingEditsSettled,
  startStudioPendingEdit,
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
  });

  it("is absent when no edit is open, and an edit opened for the claim registers the id it hands out", async () => {
    expect(currentStudioEditIds()).toBeNull();
    let handedOut: string[] = [];
    let done!: () => void;
    const held = new Promise<void>((resolve) => (done = resolve));
    void openStudioEdit((ids) => {
      handedOut = ids;
      return held;
    });
    const flushing = flushStudioPendingEdits();
    done();
    expect((await flushing).editIds).toEqual(handedOut);
  });

  it("is the open edit's after an await when the function was captured inside it, and none when it was not", async () => {
    const seen: Array<string[] | null> = [];
    let opened: string[] | null = null;
    await trackedStudioEdit(async () => {
      opened = currentStudioEditIds();
      const read = inCapturedStudioEdit(currentStudioEditIds);
      await Promise.resolve();
      seen.push(currentStudioEditIds(), read());
    })();
    const outside = inCapturedStudioEdit(currentStudioEditIds);
    expect(seen).toEqual([null, opened]);
    expect(outside()).toBeNull();
  });

  it("is shared by a tracked edit started inside another, and by a scope re-entered later", async () => {
    let inner: string[] = [];
    let reentered: string[] = [];
    let outer: string[] = [];
    let done!: () => void;
    const held = new Promise<void>((resolve) => (done = resolve));
    void startStudioPendingEdit((ids) => {
      outer = ids;
      trackedStudioEdit(() => (inner = currentStudioEditIds() ?? []))();
      void held.then(() => inStudioEdit(ids, () => (reentered = currentStudioEditIds() ?? [])));
      return held;
    });
    const flushing = flushStudioPendingEdits();
    done();
    const { editIds } = await flushing;
    expect([inner, reentered]).toEqual([outer, outer]);
    expect(editIds).toEqual(outer);
  });
});

describe("a write inside an open edit that no pending promise carries", () => {
  it("is registered, so a flush names it, when the open edit returned nothing to register", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let written: string[] = [];
    trackedStudioEdit(() => {
      void openStudioEdit((editIds) => {
        written = editIds;
        return held;
      });
    })();
    const flushing = flushStudioPendingEdits();
    release();
    const { editIds } = await flushing;
    expect(written).toHaveLength(1);
    expect(editIds).toEqual(written);
  });

  it("is registered when the edit it was captured in has already settled", async () => {
    let capturedWrite!: () => Promise<string[]>;
    await trackedStudioEdit(async () => {
      capturedWrite = inCapturedStudioEdit(async () => {
        const claim = openStudioEdit((editIds) => editIds);
        await Promise.resolve();
        return claim;
      });
    })();
    const writing = capturedWrite();
    const { editIds } = await flushStudioPendingEdits();
    expect(editIds).toEqual(await writing);
  });
});

describe("a second write under an edit that is still pending", () => {
  it("is waited on by a flush when it outlives the first write", async () => {
    let finishFirst!: () => void;
    let failSecond!: () => void;
    let writeAgain!: () => Promise<void>;
    let opened: string[] = [];
    void openStudioEdit((editIds) => {
      opened = editIds;
      writeAgain = inCapturedStudioEdit(
        () => new Promise<void>((_, reject) => (failSecond = () => reject(new Error("late")))),
      );
      return new Promise<void>((resolve) => (finishFirst = resolve));
    });
    void writeAgain().catch(() => undefined);
    const flushing = flushStudioPendingEdits();
    finishFirst();
    failSecond();
    const drained = await flushing;
    expect(drained.status).toBe("failed");
    expect(drained.editIds).toEqual(opened);
  });
});

describe("an edit registered twice", () => {
  it("settles once when a tracked edit returns the promise openStudioEdit registered", async () => {
    const settled = vi.fn();
    setStudioPendingEditsSettled(settled);
    await trackedStudioEdit(() => openStudioEdit(async () => Promise.resolve()))();
    await Promise.resolve();
    setStudioPendingEditsSettled(null);
    expect(settled).toHaveBeenCalledTimes(1);
  });
});

describe("the ids a flush returns", () => {
  it("are the edits pending at the call and the ones it starts, not edits begun after it", async () => {
    let saveOpen!: () => void;
    let openId: string[] = [];
    void trackedStudioEdit(() => {
      openId = currentStudioEditIds() ?? [];
      return new Promise<void>((resolve) => (saveOpen = resolve));
    })();
    let startedId: string[] = [];
    const stopListening = addStudioPendingEditFlushListener(async () => {
      startedId = currentStudioEditIds() ?? [];
    });

    const flushing = flushStudioPendingEdits();
    stopListening();
    let laterId: string[] = [];
    let saveLater!: () => void;
    void trackedStudioEdit(() => {
      laterId = currentStudioEditIds() ?? [];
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

describe("a flush that crosses a focused field's blur", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps the id of an earlier edit that finishes during blur", async () => {
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    let begun: string[] = [];
    void startStudioPendingEdit((ids) => {
      begun = ids;
      return Promise.resolve();
    });
    const flushing = flushStudioPendingEdits();
    await vi.advanceTimersByTimeAsync(0);
    field.remove();
    expect(begun).toHaveLength(1);
    expect((await flushing).editIds).toEqual(begun);
  });

  it("names an edit the blur's follow-up work begins while the flush waits for it", async () => {
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    let begun: string[] = [];
    let save!: () => void;
    field.addEventListener("blur", () => {
      void Promise.resolve().then(() =>
        trackedStudioEdit(() => {
          begun = currentStudioEditIds() ?? [];
          return new Promise<void>((resolve) => (save = resolve));
        })(),
      );
    });
    const flushing = flushStudioPendingEdits();
    await vi.advanceTimersByTimeAsync(0);
    save();
    const { editIds } = await flushing;
    field.remove();
    expect(begun).toHaveLength(1);
    expect(editIds).toContain(begun[0]);
  });
});

describe("a flush started inside an edit", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits for the older edit alone when the caller is already registered", async () => {
    const older = beginStudioPendingEdit(null);
    const caller = beginStudioPendingEdit(null);
    const drained = vi.fn();
    const flushing = inStudioEdit(caller.editIds, () => flushStudioPendingEdits()).then(drained);
    await vi.advanceTimersByTimeAsync(0);
    const before = drained.mock.calls.length;
    older.settle();
    await vi.advanceTimersByTimeAsync(0);
    const after = drained.mock.calls.length;
    caller.settle();
    await flushing;
    expect(before).toBe(0);
    expect(after).toBe(1);
    expect(drained).toHaveBeenCalledWith(expect.objectContaining({ editIds: older.editIds }));
  });

  it("ends without waiting for that edit or naming it, while an older edit is still saving", async () => {
    const order: string[] = [];
    let release!: () => void;
    let inner!: ReturnType<typeof flushStudioPendingEdits>;
    let opened: string[] = [];
    void trackedStudioEdit(() => new Promise<void>((resolve) => setTimeout(resolve, 5)))();
    const outer = openStudioEdit((editIds) => {
      opened = editIds;
      inner = flushStudioPendingEdits();
      return new Promise<void>((resolve) => (release = resolve));
    });
    const innerIds = inner.then(({ editIds }) => (order.push("flush"), editIds));
    setTimeout(() => (order.push("edit saved"), release()), 10);
    await vi.advanceTimersByTimeAsync(10);
    await outer;
    expect(order).toEqual(["flush", "edit saved"]);
    expect(await innerIds).not.toContain(opened[0]);
  });
});
