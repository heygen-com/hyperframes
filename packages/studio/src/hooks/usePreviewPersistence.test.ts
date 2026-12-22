// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { StudioFileConflictError } from "../utils/studioSaveDiagnostics";
import { beginStudioPendingEdit, flushStudioPendingEdits } from "../utils/studioPendingEdits";
import { createDomEditSaveQueue } from "../utils/domEditSaveQueue";
import { drainStudioSaveQueues } from "./usePreviewPersistence";

describe("drainStudioSaveQueues", () => {
  it("does not erase a pending-field conflict with a clean DOM queue", async () => {
    const conflict = new StudioFileConflictError({
      filePath: "index.html",
      currentVersion: "v2",
      currentContent: "external",
      attemptedContent: "studio",
    });
    const waitForDomQueue = vi.fn(async () => ({ status: "clean" as const }));

    await expect(
      drainStudioSaveQueues(
        async () => ({ status: "conflict" as const, error: conflict }),
        waitForDomQueue,
      ),
    ).resolves.toEqual({ status: "conflict", error: conflict });
    expect(waitForDomQueue).not.toHaveBeenCalled();
  });

  it("a refused gesture still waits for the DOM queue, whose own failure comes first", async () => {
    const refusal = new Error("disk full");
    const typed = new Error("typed text lost");
    const refusedGesture = () => {
      const drained = flushStudioPendingEdits();
      void beginStudioPendingEdit(() => () => {}).save(() => Promise.reject(refusal), {
        onRefused: () => {},
      });
      return drained;
    };
    await expect(
      drainStudioSaveQueues(refusedGesture, async () => ({ status: "clean" as const })),
    ).resolves.toMatchObject({ status: "failed", error: refusal });
    await expect(
      drainStudioSaveQueues(refusedGesture, async () => ({
        status: "failed" as const,
        error: typed,
      })),
    ).resolves.toEqual({ status: "failed", error: typed });
  });

  const withQueue = () => {
    const queue = createDomEditSaveQueue();
    const save = (error: Error) => queue.enqueue(() => Promise.reject(error));
    const move = (error: Error) =>
      beginStudioPendingEdit(() => () => {}).save(() => save(error), { onRefused: () => {} });
    return {
      save,
      move,
      drain: () => drainStudioSaveQueues(flushStudioPendingEdits, queue.waitForIdle),
    };
  };

  it("a refused move is told once, then no longer holds an export", async () => {
    const { move, drain } = withQueue();
    const refusal = new Error("disk full");
    void move(refusal).catch(() => {});
    await expect(drain()).resolves.toMatchObject({ status: "failed", error: refusal });
    await expect(drain()).resolves.toMatchObject({ status: "clean" });
  });

  it("text lost before a refused move, or a paused queue, still holds an export", async () => {
    const lost = withQueue();
    const typed = new Error("typed text lost");
    await lost.save(typed).catch(() => {});
    await lost.move(new Error("disk full")).catch(() => {});
    await expect(lost.drain()).resolves.toMatchObject({ status: "failed", error: typed });

    const paused = withQueue();
    for (let i = 0; i < 5; i++) await paused.move(new Error("disk full")).catch(() => {});
    await expect(paused.drain()).resolves.toMatchObject({ status: "failed" });
  });
});
