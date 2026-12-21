// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushStudioPendingEdits, openStudioEdit } from "../../utils/studioPendingEdits";
import { claimSeenByFlushAtStart } from "../../utils/trackedClaim.testUtils";
import type { RecordEditInput } from "../../utils/studioFileHistory";
import { makeSlideshowNotesController, SlideshowPanel } from "./SlideshowPanel";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../contexts/FileManagerContext", () => ({
  useFileManagerContext: () => ({ editingFile: null }),
}));
vi.mock("../../contexts/DomEditContext", () => ({
  useDomEditSelectionContext: () => ({ domEditSelection: null }),
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

it("saves notes still waiting on their idle delay when a flush starts, under an id the flush names", async () => {
  let record: (entry: RecordEditInput) => Promise<void> = async () => {};
  const persistNotes = () =>
    record({ label: "Edit notes", files: {}, editIds: openStudioEdit((ids) => ids) });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root.render(
      <SlideshowPanel
        scenes={[{ id: "s1", label: "One", start: 0, duration: 1 }]}
        onPersist={async () => {}}
        onPersistNotes={persistNotes}
      />,
    ),
  );
  act(() => document.querySelector<HTMLElement>('[role="button"][aria-pressed]')?.click());
  const notes = document.querySelector("textarea")!;
  const seen = await claimSeenByFlushAtStart(async (recordEdit) => {
    record = recordEdit;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        notes,
        "Say hello",
      );
      notes.dispatchEvent(new Event("input", { bubbles: true }));
    });
  });
  act(() => root.unmount());
  expect(seen.claimed).toHaveLength(1);
  expect(seen.flushed).toContain(seen.claimed?.[0]);
  expect(seen.flushWaitedForClaim).toBe(true);
});

const NOTES = { slides: [{ sceneId: "s1", notes: "typed" }] };

it("keeps typed notes pending until their save lands when the save flushes the notes again", async () => {
  const ctrl = makeSlideshowNotesController();
  let land!: () => void;
  ctrl.schedule(
    NOTES,
    () => {
      ctrl.flush();
      return new Promise<void>((resolve) => (land = resolve));
    },
    450,
  );
  await vi.advanceTimersByTimeAsync(450);
  const order: string[] = [];
  const flushing = flushStudioPendingEdits().then(() => order.push("flushed"));
  await vi.advanceTimersByTimeAsync(0);
  order.push("saved");
  land();
  await flushing;
  expect(order).toEqual(["saved", "flushed"]);
});

it.each([
  ["cancelled", (ctrl: ReturnType<typeof makeSlideshowNotesController>) => ctrl.cancel()],
  [
    "merged into a discrete edit",
    (ctrl: ReturnType<typeof makeSlideshowNotesController>) => ctrl.mergeIntoDiscrete(NOTES),
  ],
])("lets a flush end without saving typed notes that were %s", async (_, end) => {
  const ctrl = makeSlideshowNotesController();
  const persist = vi.fn(async () => {});
  ctrl.schedule(NOTES, persist, 450);
  end(ctrl);
  await expect(flushStudioPendingEdits()).resolves.toMatchObject({ status: "clean" });
  expect(persist).not.toHaveBeenCalled();
});
