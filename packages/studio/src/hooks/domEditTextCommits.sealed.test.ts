// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
// The frame's real runtime agent, serving the opaque frame from this document.
import {
  installMarkedEditingAgent,
  offeredPort,
} from "../../../core/src/runtime/editingAgent.test-helpers";
import { whileScriptWrites } from "../player/previewReloading";
import { openPreviewPortsForTests } from "../player/lib/previewChannel";
import { detachedFakeIframe } from "../player/hooks/timelinePlayerTestHarness";
import {
  findPreviewElementForSelection,
  resolveFoundSelection,
} from "../components/editor/previewSelection";
import { patchElementInHtml } from "@hyperframes/studio-server/source-mutation";
import type { DomEditSelection } from "../components/editor/domEditing";
import type { PersistDomEditOperations } from "./domEditCommitTypes";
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
  return { card, iframe, selection: await selectCard(iframe, mode) };
}

async function selectCard(iframe: HTMLIFrameElement, mode: ParityMode) {
  const found =
    mode === "sealed"
      ? await findPreviewElementForSelection(iframe, { id: "card", sourceFile: PATH }, PATH)
      : iframe.contentDocument!.getElementById("card");
  const selection = await resolveFoundSelection(iframe, found!, {
    activeCompositionPath: PATH,
    isMasterView: false,
    skipSourceProbe: true,
  });
  return selection!;
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

function textCommits(
  iframe: HTMLIFrameElement,
  selection: DomEditSelection,
  persist: PersistDomEditOperations,
  reselect?: () => Promise<DomEditSelection>,
) {
  const refresh = vi.fn();
  const showToast = vi.fn();
  let commits: ReturnType<typeof useDomEditTextCommits> | undefined;
  function Harness() {
    commits = useDomEditTextCommits({
      activeCompPath: PATH,
      previewIframeRef: { current: iframe },
      showToast,
      reloadPreview: vi.fn(),
      domEditSelection: selection,
      applyDomSelection: vi.fn(),
      refreshDomEditSelectionFromPreview: refresh,
      buildDomSelectionFromTarget: vi.fn(async () => reselect?.() ?? null),
      persistDomEditOperations: persist,
      resolveImportedFontAsset: () => null,
      readOnlyPreview: false,
    });
    return null;
  }
  act(() => createRoot(document.createElement("div")).render(createElement(Harness)));
  return { commits: commits!, refresh, showToast };
}

describe.each(MODES)("text edits in a %s preview", (mode) => {
  it.each([
    ["alone", "blue", "sky", ""],
    ["beside a script the preview does not hold", "ha", "ha", "<script>1</script>"],
    ["beside a comment that holds a closing tag", "ha", "ha", "<!-- </h2> -->"],
  ])("keeps both halves of a word split %s through the next panel edit", async (...given) => {
    const [, first, second, beside] = given;
    const page = `<!DOCTYPE html><html><body><h2 id="card">Hello <span class="k">${first}${second}</span>${beside} world</h2></body></html>`;
    let file = patchElementInHtml(page, { id: "card" }, [
      { type: "attribute", property: "seen", value: "1" },
    ]).html;
    const line = () => /<h2[^>]*>(.*)<\/h2>/s.exec(file)![1]!;
    const shown = /<h2.*<\/h2>/s.exec(file)![0].replace(beside, "");
    const { card, iframe, selection } = await cardIn(mode, shown);
    const persist = vi.fn<PersistDomEditOperations>(async (_selection, operations, options) => {
      const saved = patchElementInHtml(file, { id: "card" }, operations);
      if (!saved.matched) throw new Error("not matched");
      file = saved.html;
      options?.onWritten?.(file);
      return undefined;
    });
    const { commits } = textCommits(iframe, selection, persist, () => selectCard(iframe, mode));
    const [, open] = /(<span[^>]*>)/.exec(card.innerHTML)!;
    const split = card.innerHTML.replace(first + second, `${first}</span><br>${open}${second}`);
    await act(() =>
      commits.handleDomRichTextCommit({
        element: selection.element,
        html: split,
        previousHtml: card.innerHTML,
        openedOn: selection,
      }),
    );
    await settle();

    const next = await selectCard(iframe, mode);
    await act(() => commits.handleDomTextCommitForSelection(next, "Yo ", next.textFields[0]!.key));
    await settle();
    expect(line().replace(/ data-hf-[a-z-]+="[^"]*"/g, "")).toBe(
      `Yo <span class="k">${first}</span><br><span class="k">${second}</span>${beside} world`,
    );
    expect(card.textContent).toContain(`${first}${second}`);
  });

  const copies = '<span data-hf-text-key="title">A</span><span data-hf-text-key="title">B</span>';
  it.each([
    ["Hello <span>big</span> <span>bold</span> <span>world</span>", [1, 2], "Hello   world"],
    [copies + '<span data-hf-text-key="title">C</span>', [0, 1], "C"],
    [copies + "C<span>D</span>E", [0, 1, 2], "DE"],
    ["A<span>B</span>C<span>D</span>E", [1, 2], "ADE"],
    ["A<span>B</span>C<span>D</span>E", [1, 0], "CDE"],
    ["A<span>B</span>C", [1, 2], "A"],
  ] as const)("removes layers from %s at %j and keeps %s", async (line, remove, expected) => {
    let file = patchElementInHtml(`<h2 id="card">${line}</h2>`, { id: "card" }, [
      { type: "attribute", property: "seen", value: "1" },
    ]).html;
    const { card, iframe, selection } = await cardIn(mode, file);
    const persist: PersistDomEditOperations = async (_, operations, options) => {
      file = patchElementInHtml(file, { id: "card" }, operations).html;
      options?.onWritten?.(file);
      return undefined;
    };
    const { commits } = textCommits(iframe, selection, persist, () => selectCard(iframe, mode));
    await act(async () => {
      await Promise.all(
        remove.map((index) => commits.handleDomRemoveTextField(selection.textFields[index]!.key)),
      );
    });

    expect(
      new DOMParser().parseFromString(file, "text/html").getElementById("card")?.textContent,
    ).toBe(expected);
    expect(card.textContent).toBe(expected);
  });

  it.each(["remove", "style", "edit"] as const)(
    "refuses a stale %s after a script write between saves",
    async (action) => {
      let file = patchElementInHtml(
        `<h2 id="card">${copies}<span data-hf-text-key="title">C</span></h2>`,
        { id: "card" },
        [{ type: "attribute", property: "seen", value: "1" }],
      ).html;
      const { card, iframe, selection } = await cardIn(mode, file);
      const persist = vi.fn<PersistDomEditOperations>(async (_, operations, options) => {
        file = patchElementInHtml(file, { id: "card" }, operations).html;
        options?.onWritten?.(file);
        return undefined;
      });
      const { commits, showToast } = textCommits(iframe, selection, persist, () =>
        whileScriptWrites(() => selectCard(iframe, mode)),
      );
      const key = selection.textFields[1]!.key;
      await act(async () => {
        const first = commits.handleDomRemoveTextField(selection.textFields[0]!.key);
        const second =
          action === "remove"
            ? commits.handleDomRemoveTextField(key)
            : action === "style"
              ? commits.handleDomTextFieldStyleCommit(key, "color", "red")
              : commits.handleDomTextCommit("new", key);
        await Promise.all([first, second]);
      });
      expect(card.textContent).toBe("BC");
      expect(
        new DOMParser().parseFromString(file, "text/html").getElementById("card")?.textContent,
      ).toBe("BC");
      expect(persist).toHaveBeenCalledTimes(1);
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining("Couldn't save"), "error");

      const fresh = await selectCard(iframe, mode);
      const outcome = await act(() =>
        commits.handleDomTextCommitForSelection(fresh, "next", fresh.textFields[0]!.key),
      );
      expect(outcome.ok).toBe(true);
      expect(card.textContent).toBe("nextC");
    },
  );

  it.each([
    ["an already removed layer", "A<span>B</span>", 1, "A"],
    [
      "a second selection made before removal",
      copies + '<span data-hf-text-key="title">C</span>',
      0,
      "BC",
    ],
  ] as const)("declines a queued edit targeting %s", async (_, line, remove, expected) => {
    let file = patchElementInHtml(`<h2 id="card">${line}</h2>`, { id: "card" }, [
      { type: "attribute", property: "seen", value: "1" },
    ]).html;
    const { card, iframe, selection } = await cardIn(mode, file);
    const persist = vi.fn<PersistDomEditOperations>(async (_, operations) => {
      file = patchElementInHtml(file, { id: "card" }, operations).html;
      return undefined;
    });
    const { commits, showToast } = textCommits(iframe, selection, persist, () =>
      selectCard(iframe, mode),
    );
    const edit = remove === 1 ? selection : await selectCard(iframe, mode);
    const outcome = await act(async () => {
      const [, result] = await Promise.all([
        commits.handleDomRemoveTextField(selection.textFields[remove]!.key),
        commits.handleDomTextCommitForSelection(edit, "new", edit.textFields[1]!.key),
      ]);
      return result;
    });
    expect(card.textContent).toBe(expected);
    expect(
      new DOMParser().parseFromString(file, "text/html").getElementById("card")?.textContent,
    ).toBe(expected);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ ok: false, reason: "preview-stale" });
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("Couldn't save"), "error");
  });

  it("keeps the separator after removing a layer and replacing the preceding text", async () => {
    let file = patchElementInHtml(
      '<h2 id="card">A<span>B</span> <span>C</span></h2>',
      { id: "card" },
      [{ type: "attribute", property: "seen", value: "1" }],
    ).html;
    const { card, iframe, selection } = await cardIn(mode, file);
    const persist: PersistDomEditOperations = async (_, operations) => {
      file = patchElementInHtml(file, { id: "card" }, operations).html;
      return undefined;
    };
    const { commits } = textCommits(iframe, selection, persist, () => selectCard(iframe, mode));
    await act(async () => {
      await Promise.all([
        commits.handleDomRemoveTextField(selection.textFields[1]!.key),
        commits.handleDomTextCommit("X", selection.textFields[0]!.key),
      ]);
    });
    expect(card.textContent).toBe("X C");
    expect(
      new DOMParser().parseFromString(file, "text/html").getElementById("card")?.textContent,
    ).toBe("X C");
  });

  it.each([
    "<span>A</span><span>B</span><span>C</span>",
    copies + '<span data-hf-text-key="title">C</span>',
  ])("appends a text layer when its anchor was just removed from %s", async (line) => {
    let file = `<h2 id="card">${line}</h2>`;
    const { card, iframe, selection } = await cardIn(mode, file);
    const persist: PersistDomEditOperations = async (_, operations) => {
      file = patchElementInHtml(file, { id: "card" }, operations).html;
      return undefined;
    };
    const { commits, showToast } = textCommits(iframe, selection, persist, () =>
      selectCard(iframe, mode),
    );
    const key = selection.textFields[1]!.key;
    const [, added] = await act(() =>
      Promise.all([commits.handleDomRemoveTextField(key), commits.handleDomAddTextField(key)]),
    );
    const saved = () =>
      new DOMParser().parseFromString(file, "text/html").getElementById("card")?.textContent;
    expect([card.textContent, saved()]).toEqual(["ACNew text", "ACNew text"]);
    expect(added).toBeTruthy();
    await act(() => commits.handleDomTextCommit("D", added!));
    expect([card.textContent, saved()]).toEqual(["ACD", "ACD"]);
    expect(showToast).not.toHaveBeenCalled();
  });

  it("keeps a queued edit to a known layer when a new layer lands beside it", async () => {
    let file = '<h2 id="card"><span data-hf-id="a">One</span> <span data-hf-id="b">Two</span></h2>';
    const { card, iframe, selection } = await cardIn(mode, file);
    const edit = await selectCard(iframe, mode);
    const persist: PersistDomEditOperations = async (_, operations) => {
      file = patchElementInHtml(file, { id: "card" }, operations).html;
      return undefined;
    };
    const { commits, showToast } = textCommits(iframe, selection, persist, () =>
      selectCard(iframe, mode),
    );
    await act(async () => {
      await Promise.all([
        commits.handleDomAddTextField(selection.textFields[1]!.key),
        commits.handleDomTextCommitForSelection(edit, "Blue", edit.textFields[0]!.key),
      ]);
    });
    expect(card.textContent).toBe("Blue TwoNew text");
    expect(
      new DOMParser().parseFromString(file, "text/html").getElementById("card")?.textContent,
    ).toBe("Blue TwoNew text");
    expect(showToast).not.toHaveBeenCalled();
  });

  it("gives a selection the text fields of its element", async () => {
    const { selection } = await cardIn(
      mode,
      `<div id="card"><span>First</span><span style="color: red">Second</span></div>`,
    );
    expect(selection.textFields.map((field) => [field.source, field.value])).toEqual([
      ["child", "First"],
      ["child", "Second"],
    ]);
    expect(selection.textFields[1]!.computedStyles.color).toMatch(/red|255, 0, 0/);
  });

  it("draws a text commit on the card and saves it without a reload", async () => {
    const { card, iframe, selection } = await cardIn(mode, `<h1 id="card">Old</h1>`);
    const persist = vi.fn<PersistDomEditOperations>(async () => undefined);
    const { commits, refresh } = textCommits(iframe, selection, persist);
    const outcome = await act(() => commits.handleDomTextCommitForSelection(selection, "New <b>"));
    await settle();
    expect(outcome.ok).toBe(true);
    expect(card.textContent).toBe("New <b>");
    expect(persist.mock.calls[0]?.[2]).toMatchObject({ skipRefresh: true });
    // An unsealed selection is re-read from the page by buildDomSelectionFromTarget instead.
    if (mode === "sealed") expect(refresh).toHaveBeenCalledWith(selection);
  });

  it("draws a field commit and puts the text back when the save fails", async () => {
    const { card, iframe, selection } = await cardIn(
      mode,
      `<div id="card"><span>First</span><span>Second</span></div>`,
    );
    const persist = vi.fn<PersistDomEditOperations>(async () => undefined);
    const { commits } = textCommits(iframe, selection, persist);
    await act(() =>
      commits.handleDomTextCommitForSelection(selection, "Changed", selection.textFields[1]!.key),
    );
    await settle();
    expect(card.children[1]!.textContent).toBe("Changed");

    persist.mockRejectedValueOnce(new Error("disk full"));
    await act(() =>
      commits.handleDomTextCommitForSelection(selection, "Lost", selection.textFields[0]!.key),
    );
    await settle();
    expect(card.children[0]!.textContent).toBe("First");
  });
});
