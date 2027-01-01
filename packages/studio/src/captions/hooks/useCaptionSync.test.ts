// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createStudioApi, type StudioApiAdapter } from "@hyperframes/studio-server";
import { useCaptionStore } from "../store";
import type { CaptionModel } from "../types";
import { useProjectFileWriter } from "../../hooks/useProjectFileWriter";
import { useCaptionSync } from "./useCaptionSync";

afterEach(() => vi.unstubAllGlobals());

function Harness() {
  useCaptionSync(useProjectFileWriter({ projectId: "p" }));
  return null;
}

describe("useCaptionSync", () => {
  it.each([
    [
      { why: "permission" },
      "caption-overrides.json can't be changed: it is read-only or protected. Check its permissions, then try again.",
    ],
    [{ error: "boom" }, "Caption changes couldn't be saved"],
  ])("says why a refused save failed: %o", async (answer, words) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(answer), { status: 403 })),
    );
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Harness)));
    const model = { groupOrder: [], groups: new Map(), segments: new Map() };
    useCaptionStore.setState({
      model: model as unknown as CaptionModel,
      sourceFilePath: "index.html",
    });

    await act(async () => {
      useCaptionStore.getState().retrySave?.();
      await vi.waitFor(() => expect(useCaptionStore.getState().syncError).not.toBeNull());
    });

    expect(useCaptionStore.getState().syncError).toBe(words);
    await act(async () => root.unmount());
    useCaptionStore.setState({ model: null, sourceFilePath: null, syncError: null });
  });
  it("saves an edited word to the project through the real files route", async () => {
    const project = mkdtempSync(join(tmpdir(), "hf-caption-save-"));
    const api = createStudioApi({
      listProjects: () => [],
      resolveProject: (id: string) => (id === "p" ? { id, dir: project } : null),
    } as unknown as StudioApiAdapter);
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      api.request(url.replace(/^\/api/, ""), init),
    );
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Harness)));
    const model = {
      groupOrder: ["g"],
      groups: new Map([["g", { segmentIds: ["s"] }]]),
      segments: new Map([["s", { wordId: "w0", style: { x: 12 } }]]),
    };
    useCaptionStore.setState({
      model: model as unknown as CaptionModel,
      sourceFilePath: "index.html",
    });

    await act(async () => {
      useCaptionStore.getState().retrySave?.();
      await vi.waitFor(() =>
        expect(existsSync(join(project, "caption-overrides.json"))).toBe(true),
      );
    });

    expect(JSON.parse(readFileSync(join(project, "caption-overrides.json"), "utf8"))).toEqual([
      { wordId: "w0", wordIndex: 0, x: 12 },
    ]);
    expect(useCaptionStore.getState().syncError).toBeNull();
    await act(async () => root.unmount());
    useCaptionStore.setState({ model: null, sourceFilePath: null, syncError: null });
    rmSync(project, { recursive: true, force: true });
  });
});

const state = useCaptionStore.getState;

async function openEditor() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const read = Promise.withResolvers<string>();
  const readOptionalProjectFile = vi.fn(() => read.promise);
  const writeProjectFile = vi.fn(async (_path: string, _content: string) => {});
  let load!: () => Promise<void>;
  function Editor() {
    load = useCaptionSync({
      readOptionalProjectFile,
      writeProjectFile,
    }).loadOverrides;
    return null;
  }
  const root = createRoot(document.createElement("div"));

  const model = {
    groupOrder: ["g"],
    groups: new Map([["g", { segmentIds: ["s", "t"] }]]),
    segments: new Map([
      ["s", { wordId: "w0", style: { x: 12 } }],
      ["t", { wordId: "w1", style: {} }],
    ]),
  } as unknown as CaptionModel;

  onTestFinished(async () => {
    await act(async () => root.unmount());
    state().reset();
    vi.useRealTimers();
  });
  await act(async () => root.render(createElement(Editor)));
  state().setModel(model);
  state().setSourceFilePath("index.html");
  state().setEditMode(true);
  const loading = load();

  const position = () => state().model?.segments.get("s")?.style.x;
  function edit() {
    state().updateSegmentStyle("s", { x: 48 });
    expect(position()).toBe(48);
  }
  function switchSource() {
    state().retrySave?.();
    state().reset();
    state().setModel(model);
    state().setSourceFilePath("next.html");
    state().setEditMode(true);
  }
  return {
    edit,
    switchSource,
    read,
    loading,
    load,
    root,
    model,
    position,
    readOptionalProjectFile,
    writeProjectFile,
  };
}
it("restores positions without saving on exit", async () => {
  const { read, loading, writeProjectFile } = await openEditor();
  state().setEditMode(false);
  read.resolve('[{"wordIndex":0,"x":99}]');
  await loading;
  await vi.advanceTimersByTimeAsync(800);
  expect.soft(writeProjectFile).not.toHaveBeenCalled();
  state().setEditMode(true);
  expect(state().model?.segments.get("s")?.style.x).toBe(99);
});
it("does not restore a reset model", async () => {
  const { read, loading, writeProjectFile } = await openEditor();
  state().reset();
  read.resolve('[{"wordIndex":0,"x":99}]');
  await loading;
  expect(state().model).toBeNull();
  expect(writeProjectFile).not.toHaveBeenCalled();
});
it("retries only the failed read when the previous save finishes", async () => {
  const {
    edit,
    switchSource,
    read,
    loading,
    load,
    position,
    readOptionalProjectFile,
    writeProjectFile,
  } = await openEditor();
  edit();
  const writing = Promise.withResolvers<void>();
  writeProjectFile.mockImplementationOnce(() => writing.promise);
  switchSource();
  read.resolve("[]");
  await loading;
  readOptionalProjectFile.mockRejectedValueOnce(new Error("offline"));
  await load();
  expect(state().syncError).toBeTruthy();
  writing.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(state().syncError).toBeTruthy();
  const retry = Promise.withResolvers<string>();
  readOptionalProjectFile.mockReturnValueOnce(retry.promise);
  state().retrySave?.();
  state().retrySave?.();
  retry.resolve('[{"wordIndex":0,"x":71}]');
  await vi.advanceTimersByTimeAsync(0);
  expect(position()).toBe(71);
  expect(state().syncError).toBeNull();
  expect(writeProjectFile).toHaveBeenCalledTimes(1);
});
it("does not overwrite the next composition’s edit", async () => {
  const { edit, switchSource, read, loading, writeProjectFile } = await openEditor();
  edit();
  switchSource();
  state().updateSegmentStyle("s", { x: 65 });
  await vi.advanceTimersByTimeAsync(800);
  read.resolve('[{"wordIndex":0,"x":65}]');
  await loading;
  expect(writeProjectFile).toHaveBeenCalledTimes(1);
  expect(JSON.parse(writeProjectFile.mock.calls[0]![1])[0].x).toBe(65);
});
it.each([
  "after a failed read",
  "failed after switch",
  "invalid after switch",
  "write failed after switch",
])("retries the original edit %s", async (order) => {
  const { edit, switchSource, read, loading, readOptionalProjectFile, writeProjectFile } =
    await openEditor();
  edit();
  if (order.endsWith("after switch")) {
    switchSource();
  }
  await vi.advanceTimersByTimeAsync(800);
  if (order === "invalid after switch") read.resolve("[null]");
  else read.reject(new Error("offline"));
  await loading;
  expect.soft(writeProjectFile).not.toHaveBeenCalled();
  expect.soft(state().syncError).toBeTruthy();
  readOptionalProjectFile.mockResolvedValueOnce('[{"wordIndex":1,"x":33}]');
  if (order === "write failed after switch")
    writeProjectFile.mockRejectedValueOnce(new Error("offline"));
  state().retrySave?.();
  await vi.advanceTimersByTimeAsync(0);
  if (order === "write failed after switch") {
    expect(state().syncError).toBeTruthy();
    writeProjectFile.mockClear();
    state().retrySave?.();
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(writeProjectFile).toHaveBeenCalledTimes(1);
  expect(JSON.parse(writeProjectFile.mock.calls[0]![1])).toEqual([
    { wordIndex: 0, wordId: "w0", x: 48 },
    { wordIndex: 1, wordId: "w1", x: 33 },
  ]);
});
it.each(["after debounce", "after switch", "after unmount", "after unload"])(
  "merges positions before writing %s",
  async (order) => {
    const { edit, switchSource, read, loading, root, model, writeProjectFile } = await openEditor();
    edit();
    if (order === "after debounce") await vi.advanceTimersByTimeAsync(800);
    if (order === "after switch") {
      switchSource();
    }
    if (order === "after unmount") await act(async () => root.unmount());
    if (order === "after unload") window.dispatchEvent(new Event("beforeunload"));
    expect.soft(writeProjectFile).not.toHaveBeenCalled();
    read.resolve('[{"wordIndex":1,"x":33}]');
    await loading;
    await vi.advanceTimersByTimeAsync(800);
    expect.soft(writeProjectFile).toHaveBeenCalledTimes(1);
    expect(JSON.parse(writeProjectFile.mock.calls[0]![1])).toEqual([
      { wordIndex: 0, wordId: "w0", x: 48 },
      { wordIndex: 1, wordId: "w1", x: 33 },
    ]);
    if (order === "after switch") expect(state().model).toBe(model);
  },
);
it.each(["before edit", "after edit", "with saved positions"])(
  "keeps the edited position when a read finishes %s",
  async (order) => {
    const { edit, position, read, loading, writeProjectFile } = await openEditor();
    if (order === "before edit") {
      read.resolve("[]");
      await loading;
    }
    edit();
    const saved = order === "with saved positions";
    if (order !== "before edit") {
      read.resolve(saved ? '[{"wordIndex":0,"x":9,"y":7},{"wordIndex":1,"x":33}]' : "[]");
      await loading;
    }
    expect.soft(position()).toBe(48);
    await vi.advanceTimersByTimeAsync(800);
    const expected = saved
      ? [
          { wordIndex: 0, wordId: "w0", x: 48, y: 7 },
          { wordIndex: 1, wordId: "w1", x: 33 },
        ]
      : [{ wordIndex: 0, wordId: "w0", x: 48 }];
    expect(writeProjectFile).toHaveBeenCalledTimes(1);
    const [file, contents] = writeProjectFile.mock.calls[0]!;
    expect(file).toBe("caption-overrides.json");
    expect(JSON.parse(contents)).toEqual(expected);
    if (saved) {
      state().undo();
      expect(state().model?.segments.get("s")?.style).toEqual({ x: 9, y: 7 });
      expect(state().model?.segments.get("t")?.style.x).toBe(33);
      state().redo();
      expect(position()).toBe(48);
    }
  },
);
