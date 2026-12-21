// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { DomEditSelection } from "../components/editor/domEditing";
import { afterSealedDraw } from "../player/lib/previewElements";
import { claimIdsSeenByFlush, UUID_PATTERN } from "../utils/trackedClaim.testUtils";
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

it("a text commit's claim carries an id the flush names, though it writes after its awaits", async () => {
  stubServer();
  const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
    const { element, text } = mount(recordEdit);
    element.innerHTML = "New";
    await act(async () => {
      await text.handleDomRichTextCommit({ element, html: "New", previousHtml: "Old" });
    });
  });
  expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
  expect(flushed).toContain(claimed[0]);
});

it("a save that starts after a sealed frame's draw wait claims an id the flush names", async () => {
  stubServer();
  const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
    const { element, persist } = mount(recordEdit);
    await act(async () => {
      await afterSealedDraw({ drawn: Promise.resolve(true) }, (drawn) =>
        persist(
          selectionOf(element),
          [{ type: "text-content", property: "textContent", value: "New" }],
          {
            label: "Edit text",
            skipRefresh: drawn,
          },
        ),
      );
    });
  });
  expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
  expect(flushed).toContain(claimed[0]);
});
