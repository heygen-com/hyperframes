// @vitest-environment jsdom
import { undo } from "@codemirror/commands";
import { webcrypto } from "node:crypto";
import { EditorView } from "@codemirror/view";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { FileManagerProvider } from "../../contexts/FileManagerContext";
import { installReactActEnvironment, mountReactHarness } from "../../hooks/domSelectionTestHarness";
import { useFileManager } from "../../hooks/useFileManager";
import { SourceEditor } from "./SourceEditor";

vi.mock(import("../../utils/studioSaveDiagnostics"), async (load) => {
  const actual = await load();
  return {
    ...actual,
    retryStudioSave: <T,>(operation: (attempt: number) => Promise<T>) =>
      actual.retryStudioSave(operation, { sleep: async () => {} }),
  };
});

installReactActEnvironment();

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const path = "index.html";
const page = "<main>Title</main>";

async function openEditor() {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  let files!: ReturnType<typeof useFileManager>;
  function Editor() {
    files = useFileManager({
      projectId: "p",
      showToast: vi.fn(),
      recordEdit: vi.fn(),
      setRefreshKey: vi.fn(),
    });
    return (
      <FileManagerProvider value={files}>
        <SourceEditor
          content={files.editingFile?.content ?? page}
          filePath={path}
          onChange={files.handleContentChange}
        />
      </FileManagerProvider>
    );
  }
  const root = mountReactHarness(<Editor />);
  await act(async () => files.setEditingFile({ path, content: page }));
  const view = EditorView.findFromDOM(document.querySelector(".cm-content")!)!;
  const type = (insert: string) =>
    act(() => {
      view.focus();
      view.dispatch({
        changes: { from: view.state.doc.length, insert },
        userEvent: "input.type",
      });
    });
  return {
    root,
    view,
    type,
    get files() {
      return files;
    },
  };
}

it.each(["type", "flush", "queued", "early", "undo", "overlap"] as const)(
  "protects a newer picture after a save fails: %s",
  async (retry) => {
    const image =
      retry === "overlap" ? page + '<img src="sun.png">' : '<main>Title<img src="sun.png"></main>';
    let disk = page;
    const writes: string[] = [];
    let entered!: () => void;
    const firstPut = new Promise<void>((resolve) => {
      entered = resolve;
    });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/files/" + path)) return Response.json({ files: [path] });
      if (init?.method !== "PUT") return Response.json({ content: disk });
      writes.push(String(init.body));
      if (writes.length === 1) {
        entered();
        return new Response("refused", { status: 400 });
      }
      disk = String(init.body);
      return Response.json({ version: String(writes.length) });
    });
    const editor = await openEditor();
    const { root, view, type } = editor;
    try {
      type("!");
      await act(async () => {
        const first = editor.files.flushPendingSourceSave();
        if (retry === "early") {
          await firstPut;
          type("?");
        }
        expect((await first).status).toBe("failed");
      });
      expect(writes).toEqual([page + "!"]);
      act(() => view.contentDOM.blur());
      await act(async () => editor.files.writeProjectFile(path, image, page));
      expect(writes).toEqual([page + "!", image]);
      if (retry === "overlap") {
        type("?");
        await act(async () => {
          expect(await editor.files.flushPendingSourceSave()).toMatchObject({
            status: "conflict",
            error: { currentContent: image, attemptedContent: page + "!?" },
          });
        });
        expect(disk).toBe(image);
        expect(writes).toHaveLength(2);
        return;
      }
      const pending = image + (retry === "early" ? "!?" : "!");
      expect(view.state.doc.toString()).toBe(pending);
      expect(editor.files.getPendingSourceCandidate()?.content).toBe(pending);
      if (retry === "queued") {
        await act(async () => {
          const first = editor.files.flushPendingSourceSave();
          type("?");
          const second = editor.files.flushPendingSourceSave();
          expect((await first).status).toBe("clean");
          expect((await second).status).toBe("clean");
        });
        expect(disk).toBe(image + "!?");
        expect(view.state.doc.toString()).toBe(disk);
        return;
      }
      if (retry === "type") type("?");
      if (retry === "undo")
        act(() => {
          expect(undo(view)).toBe(true);
        });
      await act(async () => {
        expect((await editor.files.flushPendingSourceSave()).status).toBe("clean");
      });
      const suffix = { type: "!?", early: "!?", undo: "", flush: "!" }[retry];
      expect(disk).toBe(image + suffix);
      expect(view.state.doc.toString()).toBe(disk);
      expect(writes).toHaveLength(retry === "undo" ? 2 : 3);
    } finally {
      act(() => root.unmount());
    }
  },
);

it.each(["lost reply", "offline read", "another writer"])(
  "checks the saved text after a lost reply: %s",
  async (retry) => {
    const image = '<main>Title<img src="sun.png"></main>';
    let disk = page;
    let offline = false;
    const writes: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/files/" + path)) return Response.json({ files: [path] });
      if (offline) throw new TypeError("Failed to fetch");
      if (init?.method !== "PUT") return Response.json({ content: disk });
      writes.push(String(init.body));
      if (writes.length === 1) disk = String(init.body);
      if (writes.length <= 4) throw new TypeError("Failed to fetch");
      disk = String(init.body);
      return Response.json({ version: String(writes.length) });
    });

    const editor = await openEditor();
    async function typeAndSave(text: string) {
      editor.type(text);
      let status: string | undefined;
      await act(async () => {
        status = (await editor.files.flushPendingSourceSave()).status;
      });
      return status;
    }
    try {
      expect(await typeAndSave("!")).toBe("failed");
      expect(disk).toBe(page + "!");
      expect(writes).toEqual(Array(4).fill(disk));
      if (retry === "another writer") disk = image;
      offline = retry === "offline read";
      const second = await typeAndSave("?");
      offline = false;
      const third = await typeAndSave("x");
      if (retry === "another writer") {
        expect([second, third]).toEqual(["conflict", "conflict"]);
        expect(disk).toBe(image);
        expect(writes).toHaveLength(4);
      } else {
        expect([second, third]).toEqual([retry === "offline read" ? "failed" : "clean", "clean"]);
        expect(disk).toBe(page + "!?x");
        expect(editor.view.state.doc.toString()).toBe(disk);
      }
    } finally {
      act(() => editor.root.unmount());
    }
  },
);
