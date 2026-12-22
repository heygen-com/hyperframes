// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { StudioFileConflictError } from "../utils/studioSaveDiagnostics";
import { beginStudioPendingEdit, flushStudioPendingEdits } from "../utils/studioPendingEdits";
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
      void beginStudioPendingEdit(null).save(() => Promise.reject(refusal), {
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
});
