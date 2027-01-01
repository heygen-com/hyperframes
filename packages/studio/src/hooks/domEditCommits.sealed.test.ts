// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
// The frame's real runtime agent, serving the opaque frame from this document.
import {
  installMarkedEditingAgent,
  offeredPort,
} from "../../../core/src/runtime/editingAgent.test-helpers";
import { openPreviewPortsForTests } from "../player/lib/previewChannel";
import { detachedFakeIframe } from "../player/hooks/timelinePlayerTestHarness";
import {
  findPreviewElementForSelection,
  resolveFoundSelection,
  resolvePreviewSelection,
} from "../components/editor/previewSelection";
import type { DomEditSelection } from "../components/editor/domEditing";
import type { PersistDomEditOperations } from "./domEditCommitTypes";
import { commitDomStyles } from "./domStyleCommit";
import { readElementCropInsets } from "../components/editor/domEditOverlayCrop";
import { applyUndoRestoreToPreview } from "../utils/gsapUndoRestore";
import { onPreviewRestoredInPlace } from "../player/sceneSwap";
import { useDomEditAttributeCommits } from "./useDomEditAttributeCommits";
import { usePlayerStore } from "../player/store/playerStore";
import { syncStoredAutomationFromFrame } from "../player/lib/automationStoreSync";
import { useDomEditTextCommits } from "./useDomEditTextCommits";
import { PARITY_MODES as MODES, type ParityMode } from "../../tests/parityModes";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const closers: Array<() => void> = [];
afterEach(() => {
  closers.splice(0).forEach((close) => close());
  document.body.innerHTML = "";
});

/** A frame Studio cannot read, whose runtime is the real editing agent over this document. */
function opaqueFrame(): HTMLIFrameElement {
  const frame: Record<string, unknown> = {};
  const iframe = detachedFakeIframe(frame);
  Object.defineProperty(iframe, "contentDocument", { value: null });
  Object.defineProperty(frame, "document", {
    get: () => {
      throw new DOMException("blocked", "SecurityError");
    },
  });
  const agent = installMarkedEditingAgent();
  closers.push(openPreviewPortsForTests(iframe, offeredPort));
  closers.push(() => agent.dispose());
  return iframe;
}

const PATH = "index.html";

/** A frame Studio reads directly, holding `markup`. */
function openFrame(markup: string): HTMLIFrameElement {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  iframe.contentDocument!.body.innerHTML = markup;
  return iframe;
}

/** `markup`'s #card selected as Studio selects it, in a preview of `mode`. */
async function cardIn(mode: ParityMode, markup: string) {
  let iframe: HTMLIFrameElement;
  if (mode === "sealed") {
    document.body.innerHTML = markup;
    iframe = opaqueFrame();
  } else iframe = openFrame(markup);
  const card = (iframe.contentDocument ?? document).getElementById("card")!;
  const found =
    mode === "sealed"
      ? await findPreviewElementForSelection(iframe, { id: "card", sourceFile: PATH }, PATH)
      : card;
  const selection = await resolveFoundSelection(iframe, found!, {
    activeCompositionPath: PATH,
    isMasterView: false,
    skipSourceProbe: true,
  });
  return { card, iframe, selection: selection! };
}

const sealedCard = (markup: string) => cardIn("sealed", markup);

/** Lets the port's request and the frame's reply land. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

function styleContext(iframe: HTMLIFrameElement, persist: PersistDomEditOperations) {
  return {
    activeCompPath: PATH,
    previewIframeRef: { current: iframe },
    persistDomEditOperations: persist,
    showToast: vi.fn(),
    versions: new Map<string, symbol>(),
  };
}

function attributeCommits(
  iframe: HTMLIFrameElement,
  selection: DomEditSelection,
  persist: PersistDomEditOperations,
) {
  let commits: ReturnType<typeof useDomEditAttributeCommits> | undefined;
  function Harness() {
    commits = useDomEditAttributeCommits({
      activeCompPath: PATH,
      previewIframeRef: { current: iframe },
      showToast: vi.fn(),
      domEditSelection: selection,
      refreshDomEditSelectionFromPreview: vi.fn(),
      persistDomEditOperations: persist,
    });
    return null;
  }
  act(() => createRoot(document.createElement("div")).render(createElement(Harness)));
  return commits!;
}

/** The property panel's own style and attribute handlers, over `selection`. */
function panelFields(
  iframe: HTMLIFrameElement,
  selection: DomEditSelection,
  persist: PersistDomEditOperations,
) {
  let fields:
    | (ReturnType<typeof useDomEditTextCommits> & ReturnType<typeof useDomEditAttributeCommits>)
    | undefined;
  function Harness() {
    const common = {
      activeCompPath: PATH,
      previewIframeRef: { current: iframe },
      showToast: vi.fn(),
      domEditSelection: selection,
      refreshDomEditSelectionFromPreview: vi.fn(),
      persistDomEditOperations: persist,
    };
    fields = {
      ...useDomEditTextCommits({
        ...common,
        reloadPreview: vi.fn(),
        applyDomSelection: vi.fn(),
        buildDomSelectionFromTarget: vi.fn(async () => null),
        resolveImportedFontAsset: () => null,
        readOnlyPreview: false,
      }),
      ...useDomEditAttributeCommits(common),
    };
    return null;
  }
  act(() => createRoot(document.createElement("div")).render(createElement(Harness)));
  return fields!;
}

/** A save that lands only when the test calls `land`. */
function heldSave() {
  const lands: Array<() => void> = [];
  const persist = vi.fn<PersistDomEditOperations>(
    () => new Promise<undefined>((resolve) => lands.push(() => resolve(undefined))),
  );
  return { persist, land: () => lands.splice(0).forEach((resolve) => resolve()) };
}

describe.each(MODES)("the property panel's typed fields in a %s preview", (mode) => {
  it("draws typed style fields before the save lands, and saves them without a reload", async () => {
    const { card, iframe, selection } = await cardIn(mode, `<div id="card">Hi</div>`);
    const { persist, land } = heldSave();
    const fields = panelFields(iframe, selection, persist);
    const saves = Promise.all([
      fields.handleDomStyleCommit("opacity", "0.5"),
      fields.handleDomStyleCommit("color", "rgb(0, 128, 0)"),
    ]);
    await settle();
    expect([card.style.opacity, card.style.color]).toEqual(["0.5", "rgb(0, 128, 0)"]);
    land();
    const outcomes = await act(() => saves);
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true]);
    expect(persist.mock.calls.map((call) => call[2]?.skipRefresh)).toEqual([true, true]);
  });

  it("draws typed data, HTML, timing and batch attribute fields before the save lands", async () => {
    const { card, iframe, selection } = await cardIn(
      mode,
      `<div id="card" data-volume="1" data-start="0" data-duration="2">Hi</div>`,
    );
    const { persist, land } = heldSave();
    const fields = panelFields(iframe, selection, persist);
    const saves = act(() =>
      Promise.all([
        fields.handleDomAttributeCommit("mood", "calm"),
        fields.handleDomAttributeQuietCommit("volume", "0.25"),
        fields.handleDomHtmlAttributeCommit("title", "Card"),
        fields.handleDomAttributesCommit(selection, { start: "3", duration: "4" }),
        fields.handleDomAttributeBatchCommit(
          selection,
          [{ type: "attribute", property: "speed", value: "2" }],
          { label: "Edit speed" },
        ),
      ]),
    );
    await settle();
    expect({ ...card.dataset, title: card.getAttribute("title") }).toEqual({
      speed: "2",
      mood: "calm",
      volume: "0.25",
      start: "3",
      duration: "4",
      title: "Card",
    });
    land();
    await saves;
    expect(persist).toHaveBeenCalledTimes(5);
  });

  it.each(["original", null])("restores %s after a dial release fails", async (saved) => {
    const { card, iframe, selection } = await cardIn(
      mode,
      `<audio id="card"${saved ? ` data-fx-chain="${saved}"` : ""}></audio>`,
    );
    const persist = vi.fn<PersistDomEditOperations>(async () => {
      throw new Error("disk full");
    });
    const fields = attributeCommits(iframe, selection, persist);
    const attr = "data-fx-chain";
    for (const move of ["first", "last"]) {
      await act(() =>
        fields.handleDomAttributeLiveCommit(attr, move, undefined, { previewOnly: true }),
      );
      await vi.waitFor(() => expect(card.getAttribute(attr)).toBe(move));
    }
    expect(persist).not.toHaveBeenCalled();
    await act(() => fields.handleDomAttributeQuietCommit(attr, "last"));
    expect(persist).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(card.getAttribute(attr)).toBe(saved));
  });

  it.each([true, false])("keeps a newer drag over an earlier release (saved %s)", async (saved) => {
    const { card, iframe, selection } = await cardIn(
      mode,
      '<audio id="card" data-fx-chain="original"></audio>',
    );
    let finish = () => {};
    const persist = vi
      .fn<PersistDomEditOperations>()
      .mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve, reject) => {
            finish = () => (saved ? resolve(undefined) : reject(new Error("disk full")));
          }),
      )
      .mockRejectedValueOnce(new Error("disk full"));
    const fields = attributeCommits(iframe, selection, persist);
    const attr = "data-fx-chain";
    const move = (value: string) =>
      fields.handleDomAttributeLiveCommit(attr, value, undefined, { previewOnly: true });
    await move("first");
    const first = fields.handleDomAttributeQuietCommit(attr, "first");
    await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
    const second = move("second");
    finish();
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(card.getAttribute(attr)).toBe("second"));
    await fields.handleDomAttributeQuietCommit(attr, "second");
    await vi.waitFor(() => expect(card.getAttribute(attr)).toBe(saved ? "first" : "original"));
  });

  it("puts typed style and attribute fields back when their saves fail", async () => {
    const { card, iframe, selection } = await cardIn(
      mode,
      `<div id="card" style="color: red" title="original" data-start="1" data-duration="2">Hi</div>`,
    );
    const persist = vi.fn<PersistDomEditOperations>(async () => {
      throw new Error("disk full");
    });
    const fields = panelFields(iframe, selection, persist);
    await act(() =>
      Promise.all([
        fields.handleDomStyleCommit("color", "blue"),
        fields.handleDomHtmlAttributeCommit("title", "Card"),
        fields.handleDomAttributesCommit(selection, { start: "3", duration: "4" }),
      ]),
    );
    await settle();
    expect([card.style.color, card.title, card.dataset.start, card.dataset.duration]).toEqual([
      "red",
      "original",
      "1",
      "2",
    ]);
  });

  it("never puts a field back over a newer value that saved", async () => {
    const { card, iframe, selection } = await cardIn(
      mode,
      `<div id="card" title="original">Hi</div>`,
    );
    let fail = (_error: Error) => {};
    const persist = vi
      .fn<PersistDomEditOperations>(async () => undefined)
      .mockImplementationOnce(() => new Promise<never>((_resolve, reject) => (fail = reject)));
    const fields = panelFields(iframe, selection, persist);
    const first = act(() => fields.handleDomHtmlAttributeCommit("title", "first"));
    await settle();
    await act(() => fields.handleDomHtmlAttributeCommit("title", "second"));
    await settle();
    fail(new Error("disk full"));
    await first;
    await settle();
    expect(card.getAttribute("title")).toBe("second");
  });
});

describe("DOM edit commits in a sealed preview", () => {
  // fails without the fix: a sealed crop's release drew the press-time crop until the save's resync.
  it("shows a sealed style commit on the selection at once, before the save lands", async () => {
    const { iframe, selection } = await sealedCard(`<div id="card">Hi</div>`);
    let land = () => {};
    const persist = vi.fn<PersistDomEditOperations>(
      () => new Promise<undefined>((resolve) => (land = () => resolve(undefined))),
    );
    const saved = commitDomStyles(styleContext(iframe, persist), selection, {
      "clip-path": "inset(0px 40px 0px 0px)",
      opacity: "0.5",
    });
    await settle();
    expect(persist).toHaveBeenCalled();
    expect(readElementCropInsets(selection.element)).toMatchObject({ right: 40 });
    expect(selection.element.style.opacity).toBe("0.5");
    land();
    await saved;
  });

  it("puts the selection's own style back exactly when a sealed save fails", async () => {
    const { iframe, selection } = await sealedCard(
      `<div id="card" style="clip-path: inset(10px)">Hi</div>`,
    );
    const before = selection.element.getAttribute("style");
    const persist = vi.fn<PersistDomEditOperations>(async () => {
      throw new Error("disk full");
    });
    await commitDomStyles(styleContext(iframe, persist), selection, {
      "clip-path": "inset(20px)",
    });
    await settle();
    expect(selection.element.getAttribute("style")).toBe(before);
    expect(readElementCropInsets(selection.element)).toMatchObject({ top: 10, right: 10 });
  });

  // fails without the fix: an in-place undo never re-read the selection, which kept drawing the undone crop.
  it("shows the undone crop on the selection after a sealed undo restores it in place", async () => {
    const page = (clip: string) =>
      `<div data-composition-id="main"><div id="card" data-hf-id="card" style="clip-path: ${clip}">Hi</div></div>`;
    const { card, iframe, selection } = await sealedCard(page("inset(10px)"));
    const persist = vi.fn<PersistDomEditOperations>(async () => undefined);
    await commitDomStyles(styleContext(iframe, persist), selection, { "clip-path": "inset(20px)" });
    await settle();
    expect(readElementCropInsets(selection.element)).toMatchObject({ top: 20 });

    Object.assign(window, { __player: { seek: () => {} } });
    closers.push(() => Reflect.deleteProperty(window, "__player"));
    const reReadSelection = async () => {
      const found = await findPreviewElementForSelection(
        iframe,
        { id: "card", sourceFile: PATH },
        PATH,
      );
      await resolvePreviewSelection(iframe, found!, {
        activeCompositionPath: PATH,
        isMasterView: false,
        skipSourceProbe: true,
      });
    };
    const html = (clip: string) => `<html><body>${page(clip)}</body></html>`;
    const files = { [PATH]: { previous: html("inset(20px)"), restored: html("inset(10px)") } };
    const reload = vi.fn();
    closers.push(onPreviewRestoredInPlace(iframe, () => void reReadSelection()));
    const strategy = applyUndoRestoreToPreview(iframe, PATH, files, 0, reload);
    await settle();
    await settle();

    expect(strategy).toBe("soft");
    expect(reload).not.toHaveBeenCalled();
    expect(card.style.clipPath).toBe("inset(10px)");
    expect(readElementCropInsets(selection.element)).toMatchObject({ top: 10 });
  });

  it("reloads a sealed frame for a font change, which it cannot load from Studio", async () => {
    const { iframe, selection } = await sealedCard(`<div id="card">Hi</div>`);
    const persist = vi.fn<PersistDomEditOperations>(async () => undefined);
    await commitDomStyles(styleContext(iframe, persist), selection, { "font-family": "Inter" });
    expect(persist.mock.calls[0]?.[2]).toMatchObject({ skipRefresh: false });
  });

  it("reloads when the frame no longer has the element to draw on", async () => {
    const { card, iframe, selection } = await sealedCard(`<div id="card">Hi</div>`);
    card.remove();
    const persist = vi.fn<PersistDomEditOperations>(async () => undefined);
    await commitDomStyles(styleContext(iframe, persist), selection, { opacity: "0.5" });
    expect(persist.mock.calls[0]?.[2]).toMatchObject({ skipRefresh: false });
  });

  it("reloads when the frame refuses the edit", async () => {
    const { card, iframe, selection } = await sealedCard(`<div id="card">Hi</div>`);
    const persist = vi.fn<PersistDomEditOperations>(async () => undefined);
    const tooLong = `"${"x".repeat(200_001)}"`;
    await commitDomStyles(styleContext(iframe, persist), selection, {
      "font-feature-settings": tooLong,
    });
    expect(persist.mock.calls[0]?.[2]).toMatchObject({ skipRefresh: false });
    expect(card.style.fontFeatureSettings).toBe("");
  });

  it("records a sealed automation save in the timeline's store", async () => {
    const { iframe, selection } = await sealedCard(`<audio id="card" data-volume="1"></audio>`);
    const clip = { id: "card", key: "card", tag: "audio", start: 0, duration: 4, track: 1 };
    usePlayerStore.setState({ elements: [{ ...clip, domId: "card", volume: 1 }] });
    const commits = attributeCommits(
      iframe,
      selection,
      vi.fn(async () => undefined),
    );
    await act(() => commits.handleDomAttributeQuietCommit("volume", "0.25"));
    await vi.waitFor(() => expect(usePlayerStore.getState().elements[0]?.volume).toBe(0.25));
    usePlayerStore.getState().reset();
  });

  it("drops a sealed lane read when the frame loads before it answers", async () => {
    const { iframe } = await sealedCard(`<audio id="card" data-volume="0.25"></audio>`);
    const clip = { id: "card", key: "card", tag: "audio", start: 0, duration: 4, track: 1 };
    usePlayerStore.setState({ elements: [{ ...clip, domId: "card", volume: 1 }] });
    syncStoredAutomationFromFrame(iframe);
    iframe.dispatchEvent(new Event("load"));
    await settle();
    expect(usePlayerStore.getState().elements[0]?.volume).toBe(1);
    syncStoredAutomationFromFrame(iframe);
    await vi.waitFor(() => expect(usePlayerStore.getState().elements[0]?.volume).toBe(0.25));
    usePlayerStore.getState().reset();
  });
});
