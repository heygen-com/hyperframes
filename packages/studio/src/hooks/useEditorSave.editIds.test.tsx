// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { claimIdsSeenByFlush, claimSeenByFlushAtStart } from "../utils/trackedClaim.testUtils";
import { useEditorSave } from "./useEditorSave";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.unstubAllGlobals());

it("saves the code editor from its animation frame under an edit a flush waits on", async () => {
  let frame: FrameRequestCallback | null = null;
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => ((frame = callback), 1)),
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
    let handle!: ReturnType<typeof useEditorSave>;
    function Probe() {
      handle = useEditorSave({
        editingPathRef: { current: "index.html" },
        projectIdRef: { current: "project-a" },
        readProjectFile: async () => "before",
        writeProjectFile: async () => {},
        recordEdit,
        setRefreshKey: vi.fn(),
        showToast: vi.fn(),
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
    act(() => handle.handleContentChange("after"));
    await act(async () => void (frame as FrameRequestCallback | null)?.(0));
    await act(async () => root.unmount());
  });
  expect(claimed).toHaveLength(1);
  expect(flushed).toContain(claimed[0]);
});

it("saves a code edit still waiting for its frame when a flush starts, under an id the flush names", async () => {
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  let root!: ReturnType<typeof createRoot>;
  const seen = await claimSeenByFlushAtStart(async (recordEdit) => {
    let handle!: ReturnType<typeof useEditorSave>;
    function Probe() {
      handle = useEditorSave({
        editingPathRef: { current: "index.html" },
        projectIdRef: { current: "project-a" },
        readProjectFile: async () => "before",
        writeProjectFile: async () => {},
        recordEdit,
        setRefreshKey: vi.fn(),
        showToast: vi.fn(),
      });
      return null;
    }
    root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    act(() => handle.handleContentChange("after"));
  });
  await act(async () => root.unmount());
  expect(seen.claimed).toHaveLength(1);
  expect(seen.flushed).toContain(seen.claimed?.[0]);
  expect(seen.flushWaitedForClaim).toBe(true);
});
