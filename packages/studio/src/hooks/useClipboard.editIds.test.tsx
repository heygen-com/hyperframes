// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../player/store/playerStore";
import { claimIdsSeenByFlush } from "../utils/trackedClaim.testUtils";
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

async function mountClipboard(recordEdit: Parameters<typeof useClipboard>[0]["recordEdit"]) {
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
