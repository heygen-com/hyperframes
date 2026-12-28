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

installReactActEnvironment();

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it.each(["type", "flush", "queued", "early", "undo", "overlap"] as const)(
  "protects a newer picture after a save fails: %s",
  async (retry) => {
    const path = "index.html";
    const page = "<main>Title</main>";
    const image =
      retry === "overlap" ? page + '<img src="sun.png">' : '<main>Title<img src="sun.png"></main>';
    let disk = page;
    const writes: string[] = [];
    let entered!: () => void;
    const firstPut = new Promise<void>((resolve) => {
      entered = resolve;
    });
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("requestAnimationFrame", () => 1);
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
    try {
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
      type("!");
      await act(async () => {
        const first = files.flushPendingSourceSave();
        if (retry === "early") {
          await firstPut;
          type("?");
        }
        expect((await first).status).toBe("failed");
      });
      expect(writes).toEqual([page + "!"]);
      act(() => view.contentDOM.blur());
      await act(async () => files.writeProjectFile(path, image, page));
      expect(writes).toEqual([page + "!", image]);
      if (retry === "overlap") {
        type("?");
        await act(async () => {
          expect(await files.flushPendingSourceSave()).toMatchObject({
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
      expect(files.getPendingSourceCandidate()?.content).toBe(pending);
      if (retry === "queued") {
        await act(async () => {
          const first = files.flushPendingSourceSave();
          type("?");
          const second = files.flushPendingSourceSave();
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
        expect((await files.flushPendingSourceSave()).status).toBe("clean");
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
