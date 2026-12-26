// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { DomEditSelection } from "../components/editor/domEditing";
import { afterSealedDraw } from "../player/lib/previewElements";
import { claimIdsSeenByEarlyFlush, UUID_PATTERN } from "../utils/trackedClaim.testUtils";
import { trackedStudioEdit } from "../utils/studioPendingEdits";
import { useInlineTextEdit, type InlineTextEditControls } from "./useInlineTextEdit";
import { jsonResponse, requestUrl } from "./fetchStubTestUtils";
import { mountReactHarness } from "./domSelectionTestHarness";
import { useDomEditPersist } from "./useDomEditPersist";
import { useDomEditTextCommits } from "./useDomEditTextCommits";
import type { RecordEditInput } from "../utils/studioFileHistory";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const SOURCE = '<div data-hf-id="hf-card" id="card">Old</div>';
const PATCHED = '<div data-hf-id="hf-card" id="card">New</div>';

function stubServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = requestUrl(input);
      if (url.includes("/api/projects/p1/files/")) return jsonResponse({ content: SOURCE });
      if (url.includes("/file-mutations/patch-element/")) {
        return jsonResponse({ changed: true, content: PATCHED, path: "index.html", version: "v2" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }),
  );
}

const closers: Array<() => void> = [];
afterEach(() => {
  closers.splice(0).forEach((close) => close());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function selectionOf(element: HTMLElement): DomEditSelection {
  return {
    element,
    hfId: "hf-card",
    selector: '[data-hf-id="hf-card"]',
    selectorIndex: 0,
    sourceFile: "index.html",
    compositionPath: "index.html",
    label: "Card",
    textFields: [],
  } as unknown as DomEditSelection;
}

function mountInlineEdit(onCommit: Parameters<typeof useInlineTextEdit>[0]["onCommit"]) {
  const controls: { current: InlineTextEditControls | null } = { current: null };
  function Probe() {
    controls.current = useInlineTextEdit({ onCommit, onPause: vi.fn() });
    return null;
  }
  const root = mountReactHarness(<Probe />);
  closers.push(() => act(() => root.unmount()));
  return () => controls.current!;
}

function mount(recordEdit: (entry: RecordEditInput) => Promise<void>) {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  const doc = iframe.contentDocument!;
  doc.body.innerHTML = SOURCE;
  const element = doc.getElementById("card") as HTMLElement;
  const captured: {
    persist: ReturnType<typeof useDomEditPersist> | null;
    text: ReturnType<typeof useDomEditTextCommits> | null;
  } = { persist: null, text: null };
  function Probe() {
    const persist = useDomEditPersist({
      activeCompPath: "index.html",
      previewIframeRef: { current: iframe },
      showToast: vi.fn(),
      queueDomEditSave: (save) => save(),
      writeProjectFile: vi.fn(async () => {}),
      editHistory: { recordEdit },
      projectIdRef: { current: "p1" },
      reloadPreview: vi.fn(),
      forceReloadSdkSession: vi.fn(),
    });
    captured.persist = persist;
    captured.text = useDomEditTextCommits({
      activeCompPath: "index.html",
      previewIframeRef: { current: iframe },
      showToast: vi.fn(),
      domEditSelection: null,
      applyDomSelection: vi.fn(),
      refreshDomEditSelectionFromPreview: vi.fn(),
      buildDomSelectionFromTarget: vi.fn(async (target) => selectionOf(target as HTMLElement)),
      persistDomEditOperations: persist,
      resolveImportedFontAsset: () => null,
      reloadPreview: vi.fn(),
      readOnlyPreview: false,
    });
    return null;
  }
  const root = mountReactHarness(<Probe />);
  closers.push(() => act(() => root.unmount()));
  return { element, persist: captured.persist!, text: captured.text! };
}

it("a text commit that writes after its awaits claims the id of the edit it started in", async () => {
  stubServer();
  const { claimed, flushed } = await claimIdsSeenByEarlyFlush(async (recordEdit) => {
    const { element, text } = mount(recordEdit);
    element.innerHTML = "New";
    await trackedStudioEdit(() =>
      text.handleDomRichTextCommit({ element, html: "New", previousHtml: "Old" }),
    )();
  });
  expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
  expect(flushed).toEqual(claimed);
});

it("a save that starts after a sealed frame's draw claims the id of the edit it started in", async () => {
  stubServer();
  const { claimed, flushed } = await claimIdsSeenByEarlyFlush(async (recordEdit) => {
    const { element, persist } = mount(recordEdit);
    let draw!: (drawn: boolean) => void;
    const drawn = new Promise<boolean>((resolve) => (draw = resolve));
    const saving = trackedStudioEdit(() =>
      afterSealedDraw({ drawn }, (drew) =>
        persist(
          selectionOf(element),
          [{ type: "text-content", property: "textContent", value: "New" }],
          {
            label: "Edit text",
            skipRefresh: drew,
          },
        ),
      ),
    )();
    draw(true);
    await saving;
  });
  expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
  expect(flushed).toEqual(claimed);
});

it("a typed text edit wired to the real commit claims the id its commit registered", async () => {
  stubServer();
  const { claimed, flushed } = await claimIdsSeenByEarlyFlush(async (recordEdit) => {
    const { element, text } = mount(recordEdit);
    const edit = mountInlineEdit(text.handleDomRichTextCommit);
    act(() => void edit().start(element));
    element.innerHTML = "New";
    act(() => edit().commit());
  });
  expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
  expect(flushed).toEqual(claimed);
});
