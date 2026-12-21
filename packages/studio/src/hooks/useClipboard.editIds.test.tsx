// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../player/store/playerStore";
import {
  flushStudioPendingEdits,
  openStudioEdit,
  trackedStudioEdit,
} from "../utils/studioPendingEdits";
import type { RecordEditInput } from "../utils/studioFileHistory";
import { claimIdsSeenByFlush, claimSeenByFlushAtStart } from "../utils/trackedClaim.testUtils";
import { makeSelection } from "./domSelectionTestHarness";
import { useClipboard } from "./useClipboard";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CARD =
  '<div id="card" class="clip" data-start="0" data-duration="2" data-track-index="0">Card</div>';
const FILE = `<!doctype html><html><body><div id="root" data-composition-id="root" data-start="0" data-duration="10">${CARD}</div></body></html>`;

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  usePlayerStore.getState().reset();
});

type ClipboardOptions = Parameters<typeof useClipboard>[0];

async function mountClipboard(
  recordEdit: ClipboardOptions["recordEdit"],
  overrides: Partial<ClipboardOptions> = {},
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ content: FILE })),
  );
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  const doc = iframe.contentDocument!;
  doc.body.innerHTML = `<div id="root" data-composition-id="root">${CARD}</div>`;
  const card = doc.getElementById("card")!;
  let clipboard!: ReturnType<typeof useClipboard>;
  function Probe() {
    clipboard = useClipboard({
      projectId: "demo",
      activeCompPath: "index.html",
      domEditSelectionRef: { current: makeSelection("card", card) },
      showToast: vi.fn(),
      writeProjectFile: async () => {},
      recordEdit,
      reloadPreview: vi.fn(),
      handleTimelineElementsDelete: async () => {},
      handleDomEditElementDelete: async () => {},
      previewIframeRef: { current: iframe },
      waitForPendingDomEditSaves: async () => {},
      ...overrides,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  return { clipboard: () => clipboard, unmount: () => act(async () => root.unmount()) };
}

it("pastes an element under an edit a flush waits on", async () => {
  const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
    const mounted = await mountClipboard(recordEdit);
    await act(async () => void mounted.clipboard().handleCopy());
    await act(async () => mounted.clipboard().handlePaste());
    await mounted.unmount();
  });
  expect(claimed).toHaveLength(1);
  expect(flushed).toContain(claimed[0]);
});

it("duplicates a clip under an edit a flush waits on", async () => {
  usePlayerStore.getState().setElements([
    {
      id: "card",
      domId: "card",
      tag: "div",
      start: 0,
      duration: 2,
      track: 0,
      sourceFile: "index.html",
    },
  ]);
  usePlayerStore.getState().setSelectedElementId("card");
  const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
    const mounted = await mountClipboard(recordEdit);
    await act(async () => void (await mounted.clipboard().handleDuplicate()));
    await mounted.unmount();
  });
  expect(claimed).toHaveLength(1);
  expect(flushed).toContain(claimed[0]);
});

function selectCardClip() {
  usePlayerStore.getState().setElements([
    {
      id: "card",
      domId: "card",
      tag: "div",
      start: 0,
      duration: 2,
      track: 0,
      sourceFile: "index.html",
    },
  ]);
  usePlayerStore.getState().setSelectedElementId("card");
}

async function pressedThenFlushed(
  press: (clipboard: ReturnType<typeof useClipboard>) => Promise<unknown>,
  overrides: (
    record: (entry: RecordEditInput) => Promise<void>,
  ) => Partial<ClipboardOptions> = () => ({}),
) {
  let record: (entry: RecordEditInput) => Promise<void> = async () => {};
  const forward = (entry: RecordEditInput) => record(entry);
  const mounted = await mountClipboard(forward, {
    waitForPendingDomEditSaves: () => flushStudioPendingEdits().then(() => undefined),
    ...overrides(forward),
  });
  await act(async () => void (await mounted.clipboard().handleCopy()));
  const seen = await claimSeenByFlushAtStart((recordEdit) => {
    record = recordEdit;
    return press(mounted.clipboard());
  });
  await mounted.unmount();
  return seen;
}

it.each([
  ["a paste", (clipboard: ReturnType<typeof useClipboard>) => clipboard.handlePaste()],
  ["a duplicate", (clipboard: ReturnType<typeof useClipboard>) => clipboard.handleDuplicate()],
])("names %s pressed just before a flush, and the flush waits for its claim", async (_, press) => {
  selectCardClip();
  const { claimed, flushed, flushWaitedForClaim } = await pressedThenFlushed(press);
  expect(claimed).toHaveLength(1);
  expect(flushed).toContain(claimed?.[0]);
  expect(flushWaitedForClaim).toBe(true);
});

it("names a cut pressed just before a flush, and the flush waits for the delete's claim", async () => {
  const { claimed, flushed, flushWaitedForClaim } = await pressedThenFlushed(
    (clipboard) => clipboard.handleCut(),
    (recordEdit) => ({
      handleDomEditElementDelete: async () =>
        recordEdit({ label: "Delete", files: {}, editIds: openStudioEdit((ids) => ids) }),
    }),
  );
  expect(claimed).toHaveLength(1);
  expect(flushed).toContain(claimed?.[0]);
  expect(flushWaitedForClaim).toBe(true);
});

it("pastes when pressed while the copy is still waiting on an older save", async () => {
  const recordEdit = vi.fn(async () => {});
  const mounted = await mountClipboard(recordEdit, {
    waitForPendingDomEditSaves: () =>
      flushStudioPendingEdits({ onlyCurrent: true }).then(() => undefined),
  });
  let saveOlder!: () => void;
  void trackedStudioEdit(() => new Promise<void>((resolve) => (saveOlder = resolve)))();
  await act(async () => {
    const copied = mounted.clipboard().handleCopy();
    const pasted = mounted.clipboard().handlePaste();
    saveOlder();
    await pasted;
    expect(copied).toBe(true);
  });
  await mounted.unmount();
  expect(recordEdit).toHaveBeenCalledTimes(1);
});
