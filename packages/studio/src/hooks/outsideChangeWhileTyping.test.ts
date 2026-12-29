// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { patchElementInHtml } from "@hyperframes/studio-server/source-mutation";
import {
  findPreviewElementForSelection,
  resolveFoundSelection,
} from "../components/editor/previewSelection";
import { detachedFakeIframe } from "../player/hooks/timelinePlayerTestHarness";
import { retirePreviewEditingClient } from "../player/lib/previewChannel";
import { sealedPreviewFrame } from "../player/lib/sealedPreviewFrame.test-helpers";
import { flushStudioPendingEdits } from "../utils/studioPendingEdits";
import type { DomEditPatchBatch } from "./domEditCommitTypes";
import { jsonResponse, requestUrl } from "./fetchStubTestUtils";
import { TEXT_CHANGED_OUTSIDE } from "./savedText";
import { useDomEditPersist, type RecordEditInput } from "./useDomEditPersist";
import { useDomEditTextCommits } from "./useDomEditTextCommits";
import { useInlineTextEdit } from "./useInlineTextEdit";
import { useStudioExternalFileChanges } from "./useStudioExternalFileChanges";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = "index.html";
const OPTIONS = { activeCompositionPath: PATH, isMasterView: false, skipSourceProbe: true };
const BODY = `<h1 id="title">Hello</h1><p id="other">x</p>`;
const cleanups: Array<() => void> = [];
let onFileChange: (payload: object) => void = () => {};

beforeEach(() => {
  vi.stubGlobal("__HF_STUDIO_HOT_TEST_ADAPTER__", {
    on: (_event: string, handler: typeof onFileChange) => (onFileChange = handler),
    off: () => (onFileChange = () => {}),
  });
});
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const withoutIds = (html: string) => html.replace(/ data-hf-id="[^"]*"/g, "");

/** Studio's file server, patching with the server's own patcher; null is a deleted file. */
function fileServer() {
  const state: { file: string | null; asSaveArrives: () => void } = {
    file: BODY,
    asSaveArrives: () => {},
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (state.file === null) return jsonResponse({ error: "not found" }, 404);
      if (!requestUrl(input).includes("/patch-element/"))
        return jsonResponse({ content: state.file });
      state.asSaveArrives();
      const patch = JSON.parse(String(init?.body)) as DomEditPatchBatch["patches"][0];
      const before = state.file;
      const { html, matched } = patchElementInHtml(before, patch.target, patch.operations);
      state.file = html;
      const changed = before !== html;
      return jsonResponse({
        ok: true,
        changed,
        matched,
        before,
        content: html,
        path: PATH,
        version: "v2",
      });
    }),
  );
  return state;
}

const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

async function openEdit(sealed: boolean) {
  document.body.innerHTML = BODY;
  const title = document.getElementById("title")!;
  const iframe = sealed
    ? sealedPreviewFrame().iframe
    : detachedFakeIframe(window as unknown as Record<string, unknown>);
  // The app has this text in the frame's document, so no drain may take it for one of Studio's fields.
  title.toggleAttribute("data-holds-no-edit", !sealed);
  if (sealed) cleanups.push(() => retirePreviewEditingClient(iframe));
  else Object.defineProperty(iframe, "contentDocument", { value: document });
  const target = { id: "title", sourceFile: PATH };
  const found = sealed ? await findPreviewElementForSelection(iframe, target, PATH) : title;
  const selection = (await resolveFoundSelection(iframe, found!, OPTIONS))!;
  const server = fileServer();
  const history: RecordEditInput[] = [];
  const showToast = vi.fn();
  const reloaded: Array<string | null> = [];
  const reloadPreview = () => void reloaded.push(server.file);
  const previewIframeRef = { current: iframe };
  const codeSave = { current: Promise.resolve() };
  const fileManager = {
    editingFile: null,
    flushPendingSourceSave: () => codeSave.current.then(() => ({ status: "clean" })),
    getPendingSourceCandidate: () => null,
  };
  const options = {
    projectId: "p1",
    activeCompPath: PATH,
    masterCompPath: null,
    pendingTimelineEditPathRef: { current: new Set<string>() },
    fileManager,
    previewPersistence: { drainPendingDomEditSaves: flushStudioPendingEdits },
    reloadPreview,
  } as unknown as Parameters<typeof useStudioExternalFileChanges>[0];
  let controls!: ReturnType<typeof useInlineTextEdit>;
  function Editor() {
    useStudioExternalFileChanges(options);
    const persistDomEditOperations = useDomEditPersist({
      activeCompPath: PATH,
      previewIframeRef,
      showToast,
      queueDomEditSave: (save) => save(),
      writeProjectFile: async () => {},
      editHistory: { recordEdit: async (entry) => void history.push(entry) },
      projectIdRef: { current: "p1" },
      reloadPreview,
    });
    const commits = useDomEditTextCommits({
      activeCompPath: PATH,
      previewIframeRef,
      showToast,
      reloadPreview,
      domEditSelection: selection,
      applyDomSelection: vi.fn(),
      refreshDomEditSelectionFromPreview: vi.fn(),
      buildDomSelectionFromTarget: (element, buildOptions) =>
        resolveFoundSelection(iframe, element, { ...OPTIONS, ...buildOptions }),
      persistDomEditOperations,
      resolveImportedFontAsset: () => null,
      readOnlyPreview: false,
    });
    controls = useInlineTextEdit({ onCommit: commits.handleDomRichTextCommit });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Editor)));
  cleanups.push(() => act(() => root.unmount()));

  const editable = () => title.getAttribute("contenteditable") === "true";
  const open = async () => {
    act(() => void controls.start(selection.element));
    await vi.waitFor(() => expect(editable()).toBe(true));
    await settled();
  };
  await open();
  return {
    open,
    codeSave,
    server,
    history,
    reloaded,
    messages: () => showToast.mock.calls.map(([message]) => String(message)),
    editable,
    type: (text: string) => void (title.innerHTML = text),
    write: async (file: string | null, path = PATH) => {
      if (path === PATH) server.file = file;
      onFileChange({ path });
      await settled();
    },
    finish: async () => {
      act(() => controls.commit());
      await settled();
      await vi.waitFor(() => expect(reloaded).not.toEqual([]));
      await settled();
    },
  };
}

describe.each([
  ["sealed", true],
  ["open", false],
])("a file changed outside Studio while text is typed in a %s preview", (_name, sealed) => {
  it("leaves the edit open, then saves every letter and reloads once with the last write", async () => {
    const edit = await openEdit(sealed);
    edit.type("Hel");
    await edit.write(null, "notes.txt");
    await edit.write(BODY.replace(">x<", ">first<"));
    await edit.write(BODY.replace(">x<", ">last<"));
    expect(edit.editable()).toBe(true);
    expect(edit.reloaded).toEqual([]);

    edit.type("Hello again");
    await edit.finish();
    const saved = `<h1 id="title">Hello again</h1><p id="other">last</p>`;
    expect(withoutIds(edit.server.file!)).toBe(saved);
    expect(edit.reloaded.map((file) => withoutIds(file!))).toEqual([saved]);
    expect(edit.messages()).toEqual([]);
  });

  it("keeps the typed words over the same text changed outside, says so, and one Undo restores the whole outside file", async () => {
    const edit = await openEdit(sealed);
    edit.type("Mine");
    const outside = `<h1 id="title">Theirs</h1><p id="other">theirs too</p>`;
    await edit.write(outside);
    await edit.finish();
    expect(withoutIds(edit.server.file!)).toBe(outside.replace("Theirs", "Mine"));
    expect(edit.messages()).toEqual([TEXT_CHANGED_OUTSIDE]);
    expect(edit.history).toHaveLength(1);
    expect(edit.history[0]!.files[PATH]).toEqual({ before: outside, after: edit.server.file });
  });

  it("says so and one Undo restores the outside file when that file lands only as the save reaches the server", async () => {
    const edit = await openEdit(sealed);
    edit.type("Mine");
    const outside = `<h1 id="title">Theirs</h1><p id="other">theirs too</p>`;
    edit.server.asSaveArrives = () => {
      edit.server.file = outside;
      onFileChange({ path: PATH });
    };
    await edit.finish();
    expect(withoutIds(edit.server.file!)).toBe(outside.replace("Theirs", "Mine"));
    expect(edit.messages()).toEqual([TEXT_CHANGED_OUTSIDE]);
    expect(edit.history).toHaveLength(1);
    expect(edit.history[0]!.files[PATH]).toEqual({ before: outside, after: edit.server.file });
  });

  it("saves nothing over the outside text when nothing was typed", async () => {
    const edit = await openEdit(sealed);
    const outside = BODY.replace("Hello", "Theirs");
    await edit.write(outside);
    await edit.finish();
    expect(edit.server.file).toBe(outside);
    expect(edit.history).toEqual([]);
    expect(edit.reloaded).toEqual([outside]);
  });

  it.each([
    ["element", `<p id="other">x</p>`],
    ["file", null],
  ])(
    "does not bring a deleted %s back, and its message holds the typed words",
    async (_what, left) => {
      const edit = await openEdit(sealed);
      edit.type("Hello again");
      await edit.write(left);
      expect(edit.editable()).toBe(true);
      await edit.finish();
      expect(edit.server.file).toBe(left);
      expect(edit.history).toEqual([]);
      expect(edit.messages()).toEqual([
        expect.stringMatching(/^Couldn't save .*You typed: Hello again$/),
      ]);
      expect(edit.reloaded.at(-1)).toBe(left);
    },
  );

  it("does not close an edit that opens while the code editor is still being saved for the change", async () => {
    const edit = await openEdit(sealed);
    await edit.write(BODY.replace(">x<", ">w<"));
    await edit.finish();
    let land = () => {};
    edit.codeSave.current = new Promise<void>((resolve) => (land = resolve));
    await edit.write(BODY.replace(">x<", ">y<"));
    await edit.open();
    land();
    await settled();
    expect(edit.editable()).toBe(true);
    edit.type("Hello again");
    await edit.finish();
    expect(edit.server.file).toContain("Hello again");
  });
});
