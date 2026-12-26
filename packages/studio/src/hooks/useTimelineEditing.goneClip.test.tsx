// @vitest-environment happy-dom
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
