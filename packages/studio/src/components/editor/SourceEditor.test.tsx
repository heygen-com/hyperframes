// @vitest-environment jsdom
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { installReactActEnvironment, mountReactHarness } from "../../hooks/domSelectionTestHarness";
import { FileManagerProvider } from "../../contexts/FileManagerContext";
import type { EditorSaveCandidate } from "../../hooks/useEditorSave";
import type { useFileManager } from "../../hooks/useFileManager";
import { insertTimelineAssetIntoSource } from "../../utils/timelineAssetDrop";
import { SourceEditor } from "./SourceEditor";

installReactActEnvironment();
const page = "<main>Title</main>";
const updated = '<main>Title<img src="sun.png"></main>';
let unmount: () => void;

afterEach(() => {
  unmount?.();
  document.body.replaceChildren();
});

function openEditor(getPendingSourceCandidate?: () => EditorSaveCandidate | null) {
  const change = vi.fn();
  const files = { projectIdRef: { current: "demo" }, getPendingSourceCandidate } as ReturnType<
    typeof useFileManager
  >;
  const editor = (content: string) => {
    const source = <SourceEditor content={content} filePath="index.html" onChange={change} />;
    return getPendingSourceCandidate ? (
      <FileManagerProvider value={files}>{source}</FileManagerProvider>
    ) : (
      source
    );
  };
  const root = mountReactHarness(editor(page));
  unmount = () => act(() => root.unmount());
  const view = EditorView.findFromDOM(document.querySelector(".cm-content")!)!;
  const focus = () => {
    act(() => view.focus());
    expect(view.hasFocus).toBe(true);
  };
  const type = (insert: string) =>
    act(() => {
      view.dispatch({ changes: { from: view.state.doc.length, insert }, userEvent: "input.type" });
    });
  const refresh = (content: string) => act(() => root.render(editor(content)));
  return { change, view, focus, type, refresh };
}

it.each(["focused", "refocused", "unfocused"])(
  "keeps a newly saved asset in the next edit when %s",
  (state) => {
    const { change, view, focus, type, refresh } = openEditor();
    if (state !== "unfocused") focus();
    refresh(updated);
    if (state === "refocused") act(() => view.contentDOM.blur());
    focus();
    expect(change).not.toHaveBeenCalled();
    type("!");
    expect(change).toHaveBeenCalledExactlyOnceWith(updated + "!");
  },
);

it("keeps unacknowledged typing through an unrelated refresh", () => {
  const { change, view, focus, type, refresh } = openEditor();
  focus();
  type("!");
  act(() => view.contentDOM.blur());
  refresh(updated);
  focus();
  type("?");
  expect(change.mock.calls).toEqual([[page + "!"], [page + "!?"]]);
});

it("keeps the caret before the insert and leaves the asset out of typing history", () => {
  const { change, view, focus, refresh } = openEditor();
  focus();
  act(() => view.dispatch({ selection: { anchor: 6 } }));
  refresh(updated);
  expect(view.state.selection.main.head).toBe(6);
  act(() => view.dispatch(view.state.replaceSelection("A")));
  expect(change).toHaveBeenCalledExactlyOnceWith(updated.replace("Title", "ATitle"));
  act(() => {
    undo(view);
  });
  expect(view.state.doc.toString()).toBe(updated);
  expect(undo(view)).toBe(false);
});

it("accepts another save after matching the editor's own typing", () => {
  const { change, view, focus, type, refresh } = openEditor();
  focus();
  type("!");
  refresh(page + "!");
  refresh(updated + "!");
  expect(view.state.doc.toString()).toBe(updated + "!");
  expect(change).toHaveBeenCalledTimes(1);
});

it.each([
  ["demo", "index.html", true],
  ["other", "index.html", false],
  ["demo", "other.html", false],
] as const)(
  "only protects typing pending for this editor with a save in %s/%s",
  (projectId, path, protectedHere) => {
    const { change, view, focus, refresh } = openEditor(() => ({ projectId, path, content: page }));
    focus();
    refresh(updated);
    expect(view.state.doc.toString()).toBe(protectedHere ? page : updated);
    expect(change).not.toHaveBeenCalled();
  },
);

it("keeps the newest typing when a previous save arrives after Undo", () => {
  let pending: EditorSaveCandidate | null = null;
  const { change, view, focus, type, refresh } = openEditor(() => pending);
  focus();
  type("!");
  act(() => {
    undo(view);
  });
  pending = { projectId: "demo", path: "index.html", content: page };
  refresh(page + "!");
  expect(view.state.doc.toString()).toBe(page);
  expect(change).toHaveBeenCalledTimes(2);
  pending = null;
  refresh(updated);
  expect(view.state.doc.toString()).toBe(updated);
});

it("recognizes the saved text with different line endings", () => {
  const { focus, type, refresh, view } = openEditor();
  focus();
  type("\n");
  refresh(page + "\r\n");
  refresh(updated + "\r\n");
  expect(view.state.doc.toString()).toBe(updated + "\n");
});

it("accepts a new image after a local edit was undone before a save", () => {
  const { focus, type, refresh, view, change } = openEditor();
  focus();
  type("!");
  act(() => {
    undo(view);
  });
  refresh(page);
  refresh(updated);
  type("?");
  expect(change).toHaveBeenLastCalledWith(updated + "?");
});

it("keeps the caret on unchanged text between an insertion and a later track change", () => {
  const { view, focus, refresh, change } = openEditor();
  const before = '<main>\n  <h1>Title</h1>\n  <video data-track="1"></video>\n</main>';
  const after = before
    .replace("<main>", '<main>\n  <img src="sun.png">')
    .replace('track="1"', 'track="2"');
  refresh(before);
  focus();
  act(() => view.dispatch({ selection: { anchor: before.indexOf("Title") } }));
  refresh(after);
  act(() => view.dispatch(view.state.replaceSelection("A")));
  expect(change).toHaveBeenCalledExactlyOnceWith(after.replace("Title", "ATitle"));
});

it.each(["forward", "backward", "caret"])(
  "keeps a dropped asset out of a %s selection on the next tag",
  (direction) => {
    const { view, focus, refresh, change } = openEditor();
    const heading = "<h1>Title</h1>";
    const before = '<main data-composition-id="main">\n  ' + heading + "\n</main>";
    const after = insertTimelineAssetIntoSource(before, '<img src="sun.png">');
    refresh(before);
    focus();
    const from = before.indexOf(heading);
    const to = from + heading.length;
    act(() =>
      view.dispatch({
        selection: {
          anchor: direction === "backward" ? to : from,
          head: direction === "forward" ? to : from,
        },
      }),
    );
    refresh(after);
    act(() => view.dispatch(view.state.replaceSelection("A")));
    expect(change).toHaveBeenCalledExactlyOnceWith(
      after.replace(heading, direction === "caret" ? "A" + heading : "A"),
    );
  },
);

it("does not extend a selection over a new asset inside it", () => {
  const { view, focus, refresh, change } = openEditor();
  const before = '<main data-composition-id="main">\n  <h1>Title</h1>\n</main>';
  refresh(before);
  focus();
  act(() =>
    view.dispatch({
      selection: { anchor: before.indexOf('main">'), head: before.indexOf("Title") },
    }),
  );
  refresh(insertTimelineAssetIntoSource(before, '<img src="sun.png">'));
  act(() => view.dispatch(view.state.replaceSelection("A")));
  expect(change).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('<img src="sun.png">'));
});

it.each([
  ["forward", "\n"],
  ["backward", "\n"],
  ["forward", "\n  <h1>Title</h1>"],
  ["backward", "\n  <h1>Title</h1>"],
  ["forward", "  <h1>Title</h1>\n"],
  ["backward", "\n  <h1>Title</h1>\n"],
])("keeps a %s selection of %j between two renumbered tracks", (direction, selected) => {
  const { change, view, focus, refresh } = openEditor();
  const before = [
    '<main data-composition-id="main">',
    '  <div data-track-index="0"></div>',
    "  <h1>Title</h1>",
    "  <p>Body</p>",
    "  <p>Body</p>",
    '  <div data-track-index="1"></div>',
    "</main>",
  ].join("\n");
  const target = selected === "\n" ? "\n  <p>" : selected;
  const from = before.indexOf(target);
  const to = from + selected.length;
  refresh(before);
  focus();
  act(() =>
    view.dispatch({
      selection: direction === "forward" ? { anchor: from, head: to } : { anchor: to, head: from },
    }),
  );
  const after = insertTimelineAssetIntoSource(
    before.replace('index="1"', 'index="2"').replace('index="0"', 'index="1"'),
    '<img src="sun.png">',
  );
  refresh(after);
  act(() => view.dispatch(view.state.replaceSelection("A")));
  const expected = after.replace(target, "A" + target.slice(selected.length));
  expect(change).toHaveBeenCalledExactlyOnceWith(expected);
});

it.each(["\n", "\n  <p>Body</p>"])(
  "keeps %j on its own track when two paragraphs match",
  (selected) => {
    const { change, view, focus, refresh } = openEditor();
    const before = [
      '<main data-composition-id="main">',
      '  <div data-track-index="0"></div>',
      "  <p>Body</p>",
      '  <div data-track-index="1"></div>',
      "  <p>Body</p>",
      '  <div data-track-index="9"></div><div data-track-index="10"></div>',
      "</main>",
    ].join("\n");
    const from = before.lastIndexOf("\n  <p>");
    refresh(before);
    focus();
    act(() => view.dispatch({ selection: { anchor: from, head: from + selected.length } }));
    const after = insertTimelineAssetIntoSource(
      before.replace(
        /data-track-index="(\d+)"/g,
        (_, n) => 'data-track-index="' + (Number(n) + 1) + '"',
      ),
      '<img src="sun.png">',
    );
    refresh(after);
    act(() => view.dispatch(view.state.replaceSelection("A")));
    const at = after.lastIndexOf("\n  <p>");
    expect(change).toHaveBeenCalledExactlyOnceWith(
      after.slice(0, at) + "A" + after.slice(at + selected.length),
    );
  },
);

it.each(["prepend", "remove"])("keeps the line break when we %s the first line", (direction) => {
  const { view, refresh, change } = openEditor();
  const expanded = '<img src="sun.png">\n' + page;
  const [before, after] = direction === "prepend" ? [page, expanded] : [expanded, page];
  refresh(before);
  expect(view.state.doc.toString()).toBe(before);
  refresh(after);
  expect(view.state.doc.toString()).toBe(after);
  expect(change).not.toHaveBeenCalled();
});
