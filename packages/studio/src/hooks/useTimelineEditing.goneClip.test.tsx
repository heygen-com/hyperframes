// @vitest-environment happy-dom
import { persistMoveEdits } from "../player/components/timelineClipDragCommit";
import { persistTimelineMoveEditsAtomically } from "./timelineMoveAdapter";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { usePlayerStore, type TimelineElement } from "../player";
import { flushStudioPendingEdits } from "../utils/studioPendingEdits";
import { installReactActEnvironment, mountReactHarness } from "./domSelectionTestHarness";
import { jsonResponse, requestUrl } from "./fetchStubTestUtils";
import { useTimelineEditing } from "./useTimelineEditing";

installReactActEnvironment();

function clip(id: string, start: number): TimelineElement {
  return {
    id,
    domId: id,
    hfId: id,
    tag: "div",
    start,
    duration: 2,
    track: 0,
    sourceFile: "index.html",
  };
}

const first = clip("Opening", 0);
const gone = clip("Copy", 2);
const last = clip("Ending", 4);
const source = [first, last]
  .map(
    ({ id, start }) =>
      `<div id="${id}" data-hf-id="${id}" data-track-index="0" data-start="${start}" data-duration="2"></div>`,
  )
  .join("\n");

afterEach(() => {
  usePlayerStore.getState().reset();
  vi.unstubAllGlobals();
});

function mount() {
  const write = vi.fn().mockResolvedValue(undefined);
  const record = vi.fn().mockResolvedValue(undefined);
  const toast = vi.fn();
  const store = usePlayerStore.getState();
  store.setRippleEditEnabled(true);
  store.setDuration(6);
  store.setElements([first, gone, last]);
  store.setSelectedElementId(gone.id);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url.includes("/remove-elements/"))
        return jsonResponse({ changed: false, content: source });
      if (url.includes("/gsap-mutation-capabilities"))
        return jsonResponse({ atomicOwnershipPairs: true });
      if (url.includes("/gsap-mutations"))
        return jsonResponse({ mutated: false, scriptText: null, before: source, after: source });
      return jsonResponse({ content: source });
    }),
  );
  let hook!: ReturnType<typeof useTimelineEditing>;
  function Harness() {
    hook = useTimelineEditing({
      projectId: "film",
      activeCompPath: "index.html",
      timelineElements: usePlayerStore.getState().elements,
      showToast: toast,
      writeProjectFile: write,
      recordEdit: record,
      reloadPreview: vi.fn(),
      previewIframeRef: { current: null },
      pendingTimelineEditPathRef: { current: new Set<string>() },
      uploadProjectFiles: vi.fn(),
    });
    return null;
  }
  const root = mountReactHarness(<Harness />);
  return { hook, write, record, toast, root };
}

it("lets Export and a waiting writer through when Delete left no gap", async () => {
  const { hook, write, record, toast, root } = mount();
  await act(async () => {
    const deleting = hook.handleTimelineElementsDelete([gone]);
    const exporting = flushStudioPendingEdits();
    const writing = flushStudioPendingEdits({ onlyCurrent: true });
    await deleting;
    for (const result of await Promise.all([exporting, writing])) {
      expect(result.editIds.length).toBeGreaterThan(0);
      expect(result.status).toBe("clean");
    }
  });
  const { elements, selectedElementId } = usePlayerStore.getState();
  expect(elements).toEqual([first, last]);
  expect(selectedElementId).toBeNull();
  for (const fn of [write, record, toast]) expect(fn).not.toHaveBeenCalled();
  act(() => root.unmount());
});

it("saves the following trim at the clip's real start", async () => {
  const { hook, write, toast, root } = mount();
  await act(async () => {
    const deleting = hook.handleTimelineElementsDelete([gone]);
    const shifted = usePlayerStore.getState().elements.find((e) => e.id === last.id)!;
    expect(shifted.start).toBe(2);
    const trimming = hook.handleTimelineElementResize(shifted, {
      start: shifted.start,
      duration: 1,
    });
    await Promise.all([deleting, trimming]);
  });
  expect(write).toHaveBeenCalledTimes(1);
  const doc = new DOMParser().parseFromString(write.mock.calls[0]![1], "text/html");
  const end = doc.getElementById(last.id)!;
  expect([end.dataset.start, end.dataset.duration]).toEqual(["4", "1"]);
  expect(toast).not.toHaveBeenCalled();
  act(() => root.unmount());
});

it.each(["single", "group", "drop then trim", "refused vertical", "refused horizontal"])(
  "keeps the intended start after a %s drag",
  async (kind) => {
    const { hook, write, root } = mount();
    const refused = kind.startsWith("refused");
    if (refused) write.mockRejectedValueOnce(new Error("Move refused"));
    const drop = kind === "drop then trim" || kind === "refused horizontal";
    await act(async () => {
      const deleting = hook.handleTimelineElementsDelete([gone]);
      const { elements, updateElement } = usePlayerStore.getState();
      const shifted = elements.find((e) => e.id === last.id)!;
      const moving = persistMoveEdits(
        [{ element: shifted, updates: { start: drop ? 5 : shifted.start, track: 1 } }],
        {
          elements,
          updateElement,
          trackOrder: [0, 1],
          onMoveElement: hook.handleTimelineElementMove,
          onMoveElements:
            kind === "single"
              ? undefined
              : (edits, key) =>
                  persistTimelineMoveEditsAtomically(edits, key, "lane-reorder", hook),
        },
      );
      const moved = usePlayerStore.getState().elements.find((e) => e.id === last.id)!;
      const trim =
        !refused &&
        drop &&
        hook.handleTimelineElementResize(moved, { start: moved.start, duration: 1 });
      const [, saved] = await Promise.all([deleting, moving, trim]);
      expect(saved).toBe(!refused);
    });
    const starts = write.mock.calls.map(
      ([, html]) =>
        new DOMParser().parseFromString(html, "text/html").getElementById(last.id)!.dataset.start,
    );
    if (refused) {
      expect(starts).toEqual([drop ? "5" : "4"]);
      const current = usePlayerStore.getState().elements.find((e) => e.id === last.id)!;
      expect([current.start, current.track, current.authoredTrack]).toEqual([4, 0, undefined]);
      act(() => root.unmount());
      return;
    }
    expect(starts).toEqual(drop ? ["5", "5"] : ["4"]);
    expect(usePlayerStore.getState().elements.find((e) => e.id === last.id)?.start).toBe(
      drop ? 5 : 4,
    );
    act(() => root.unmount());
  },
);
