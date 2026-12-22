// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { beginStudioPendingEdit, flushStudioPendingEdits } from "../utils/studioPendingEdits";

const coordinator = vi.hoisted(() => ({
  options: null as unknown as { drainPendingChanges: () => Promise<unknown> },
}));
vi.mock("./useExternalFileChangeCoordinator", () => ({
  useExternalFileChangeCoordinator: (options: typeof coordinator.options) =>
    void (coordinator.options = options),
}));
const { useStudioExternalFileChanges } = await import("./useStudioExternalFileChanges");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mount(drainPendingDomEditSaves: () => Promise<unknown>) {
  const options = {
    projectId: "p",
    activeCompPath: "index.html",
    masterCompPath: null,
    pendingTimelineEditPathRef: { current: new Set<string>() },
    fileManager: { editingFile: null, flushPendingSourceSave: async () => ({ status: "clean" }) },
    previewPersistence: { drainPendingDomEditSaves, resetDomEditSaveQueueBreaker: () => {} },
    reloadPreview: () => {},
  } as unknown as Parameters<typeof useStudioExternalFileChanges>[0];
  const Host = () => (useStudioExternalFileChanges(options), null);
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Host />));
  return root;
}

it("a refused gesture, already put back, does not hold an outside file change; a lost value or text does", async () => {
  const root = mount(flushStudioPendingEdits);
  const refused = beginStudioPendingEdit(() => () => {});
  const drained = coordinator.options.drainPendingChanges();
  void refused.save(() => Promise.reject(new Error("disk full")), { onRefused: () => {} });
  await expect(drained).resolves.toEqual({ status: "clean" });

  const value = beginStudioPendingEdit(null);
  const unsaved = new Error("disk full");
  const withValue = coordinator.options.drainPendingChanges();
  void value.save(() => Promise.reject(unsaved), { onRefused: () => {} });
  await expect(withValue).resolves.toMatchObject({ status: "failed", error: unsaved });
  act(() => root.unmount());

  const lost = { status: "failed", error: new Error("typed text lost") };
  const other = mount(async () => lost);
  await expect(coordinator.options.drainPendingChanges()).resolves.toBe(lost);
  act(() => other.unmount());
});
