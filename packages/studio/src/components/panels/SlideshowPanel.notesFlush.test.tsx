import { StudioFileConflictError } from "../../utils/studioSaveDiagnostics";
// @vitest-environment happy-dom
import { parseSlideshowManifest } from "@hyperframes/core/slideshow";
import { useActiveDeck, useSlideshowPersist } from "../../hooks/useSlideshowPersist";
import { buildSlideshowIslandHtml } from "../../utils/setSlideshowManifest";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushStudioPendingEdits, openStudioEdit } from "../../utils/studioPendingEdits";
import { claimSeenByFlushAtStart } from "../../utils/trackedClaim.testUtils";
import type { RecordEditInput } from "../../utils/studioFileHistory";
import { makeSlideshowNotesController, SlideshowPanel } from "./SlideshowPanel";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../contexts/FileManagerContext", () => ({
  useFileManagerContext: () => ({ editingFile: null }),
}));
vi.mock("../../contexts/DomEditContext", () => ({
  useDomEditSelectionContext: () => ({ domEditSelection: null }),
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

it("saves notes still waiting on their idle delay when a flush starts, under an id the flush names", async () => {
  let record: (entry: RecordEditInput) => Promise<void> = async () => {};
  const persistNotes = () =>
    record({ label: "Edit notes", files: {}, editIds: openStudioEdit((ids) => ids) });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root.render(
      <SlideshowPanel
        scenes={[{ id: "s1", label: "One", start: 0, duration: 1 }]}
        onPersist={async () => {}}
        onPersistNotes={persistNotes}
      />,
    ),
  );
  act(() => document.querySelector<HTMLElement>('[role="button"][aria-pressed]')?.click());
  const notes = document.querySelector("textarea")!;
  const seen = await claimSeenByFlushAtStart(async (recordEdit) => {
    record = recordEdit;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        notes,
        "Say hello",
      );
      notes.dispatchEvent(new Event("input", { bubbles: true }));
    });
  });
  act(() => root.unmount());
  expect(seen.claimed).toHaveLength(1);
  expect(seen.flushed).toContain(seen.claimed?.[0]);
  expect(seen.flushWaitedForClaim).toBe(true);
});

const NOTES = { slides: [{ sceneId: "s1", notes: "typed" }] };

it("keeps typed notes pending until their save lands when the save flushes the notes again", async () => {
  const ctrl = makeSlideshowNotesController();
  let land!: () => void;
  ctrl.schedule(
    NOTES,
    () => {
      ctrl.flush();
      return new Promise<void>((resolve) => (land = resolve));
    },
    450,
  );
  await vi.advanceTimersByTimeAsync(450);
  const order: string[] = [];
  const flushing = flushStudioPendingEdits().then(() => order.push("flushed"));
  await vi.advanceTimersByTimeAsync(0);
  order.push("saved");
  land();
  await flushing;
  expect(order).toEqual(["saved", "flushed"]);
});

it.each([
  ["cancelled", (ctrl: ReturnType<typeof makeSlideshowNotesController>) => ctrl.cancel()],
  [
    "merged into a discrete edit",
    (ctrl: ReturnType<typeof makeSlideshowNotesController>) => ctrl.mergeIntoDiscrete(NOTES),
  ],
])("lets a flush end without saving typed notes that were %s", async (_, end) => {
  const ctrl = makeSlideshowNotesController();
  const persist = vi.fn(async () => {});
  ctrl.schedule(NOTES, persist, 450);
  end(ctrl);
  await expect(flushStudioPendingEdits()).resolves.toMatchObject({ status: "clean" });
  expect(persist).not.toHaveBeenCalled();
});

async function mountDeck(kind: string, held?: Promise<void>) {
  const deck = (notes: string) =>
    "<html><body>" +
    buildSlideshowIslandHtml({ slides: [{ sceneId: "first", notes }] }) +
    "</body></html>";
  const original =
    kind === "malformed"
      ? deck("recoverable").replace('"slides": [', '"slides": [oops')
      : deck("notes A");
  let active =
    kind === "empty then valid"
      ? original.replace(
          "<body>",
          '<body><script type="application/hyperframes-slideshow+json"> </script>',
        )
      : original;
  const editingFile =
    kind === "other deck"
      ? { path: "B.html", content: deck("notes B") }
      : { path: "A.html", content: kind === "loading" ? null : active };
  const readProjectFile = vi.fn(async (path: string) => {
    if (held && path === "B.html") return deck("notes B");
    expect(path).toBe("A.html");
    return active;
  });
  let firstWrite = kind === "history" ? undefined : held;
  const writeProjectFile = vi.fn(async (_path: string, data: string) => {
    const gate = firstWrite;
    firstWrite = undefined;
    if (gate) await gate;
    active = data;
  });
  function Panel({ target = null }: { target?: string | null }) {
    const [refreshKey, reload] = useState(0);
    const { path, html, baseline } = useActiveDeck({
      activeCompPath: target,
      compositions: ["A.html", "B.html"],
      editingFile: held ? null : editingFile,
      readProjectFile,
      projectId: "test",
      refreshKey,
    });
    const save = useSlideshowPersist({
      sdkSession: {} as never,
      activeCompPath: path,
      baseline,
      readProjectFile,
      writeProjectFile,
      recordEdit: async () => {
        if (kind === "history") await held;
      },
      reloadPreview: () => reload((n) => n + 1),
    });
    return (
      html && (
        <SlideshowPanel
          key={path}
          compHtml={html}
          baseline={baseline}
          scenes={[
            { id: "first", label: "First", start: 0, duration: 1 },
            { id: "second", label: "Second", start: 1, duration: 1 },
            { id: "third", label: "Third", start: 2, duration: 1 },
          ]}
          onPersist={save}
          onPersistNotes={save}
        />
      )
    );
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Panel />));
  return {
    root,
    writeProjectFile,
    readProjectFile,
    original,
    editor: (content: string) => {
      editingFile.content = content;
      return act(async () => root.render(<Panel />));
    },
    switchTo: (target: string) => act(async () => root.render(<Panel target={target} />)),
    read: () => active,
    external: () => {
      active = deck("changed elsewhere");
    },
  };
}
async function toggleSlide(label: string) {
  await act(async () =>
    document
      .querySelector<HTMLInputElement>(`[aria-label="Include ${label} as main-line slide"]`)!
      .click(),
  );
}
async function typeNotes(kind: string) {
  act(() => document.querySelector<HTMLElement>('[role="button"][aria-pressed]')!.click());
  const area = document.querySelector("textarea")!;
  for (const input of ["u", "updated"])
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        area,
        input,
      );
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  if (kind === "saved")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
}
it.each(["pending", "saved", "readded", "implicit"])(
  "keeps the right notes on Undo with %s edits",
  async (kind) => {
    const { root, read } = await mountDeck("other deck");
    const replaced = ["readded", "implicit"].includes(kind);
    if (replaced) await toggleSlide("First");
    if (kind !== "implicit") await toggleSlide(kind === "readded" ? "First" : "Second");
    await typeNotes(kind);
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[title^="Undo last"]')!.click(),
    );

    if (replaced) {
      expect(parseSlideshowManifest(read())?.slides).toEqual([]);
      await act(async () =>
        document.querySelector<HTMLButtonElement>('button[title^="Undo last"]')!.click(),
      );
    }
    await act(async () => root.unmount());
    expect(parseSlideshowManifest(read())?.slides).toEqual([
      { sceneId: "first", notes: replaced ? "notes A" : "updated" },
    ]);
  },
);
it.each(["other deck", "malformed", "same deck", "loading", "newer notes", "empty then valid"])(
  "keeps the active deck's notes with %s",
  async (kind) => {
    const { root, read, writeProjectFile, original, external } = await mountDeck(kind);
    if (kind === "newer notes") external();
    const before = read();
    await toggleSlide("Second");
    const active = read();
    if (kind === "other deck") expect(document.body.textContent).toContain("Undo (1)");
    await act(async () => root.unmount());
    if (["malformed", "newer notes", "empty then valid"].includes(kind)) {
      expect(writeProjectFile).not.toHaveBeenCalled();
      expect(active).toBe(before);
      return;
    }
    expect(writeProjectFile).toHaveBeenCalledWith("A.html", active, original);
    expect(parseSlideshowManifest(active)?.slides).toEqual([
      { sceneId: "first", notes: "notes A" },
      { sceneId: "second" },
    ]);
  },
);

it.each(["pending", "saved", "toggle"])(
  "keeps the %s edit on returning to a deck during a save",
  async (kind) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { root, switchTo, read, writeProjectFile } = await mountDeck("other deck", held);
    await toggleSlide("Second");
    expect(writeProjectFile).toHaveBeenCalledTimes(1);
    await switchTo("B.html");
    await switchTo("A.html");
    if (kind === "toggle") await toggleSlide("First");
    else await typeNotes(kind);
    await act(async () => release());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await act(async () => root.unmount());
    expect(parseSlideshowManifest(read())?.slides).toEqual(
      kind === "toggle"
        ? [{ sceneId: "second" }]
        : [{ sceneId: "first", notes: "updated" }, { sceneId: "second" }],
    );
    expect(writeProjectFile.mock.calls.map(([path]) => path)).toEqual(["A.html", "A.html"]);
  },
);

it("keeps queued slides when history is still recording the first write", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { root, switchTo, read } = await mountDeck("history", held);
  await toggleSlide("Second");
  await toggleSlide("Third");
  await switchTo("B.html");
  await switchTo("A.html");
  await typeNotes("saved");
  await act(async () => release());
  await act(async () => root.unmount());
  expect(parseSlideshowManifest(read())?.slides).toEqual([
    { sceneId: "first", notes: "updated" },
    { sceneId: "second" },
    { sceneId: "third" },
  ]);
});

it("can retry a refused write from the panel that reopened the deck", async () => {
  let reject!: (error: Error) => void;
  const held = new Promise<void>((_, fail) => {
    reject = fail;
  });
  const { root, switchTo, writeProjectFile, read } = await mountDeck("other deck", held);
  await toggleSlide("Second");
  await switchTo("B.html");
  await switchTo("A.html");
  await act(async () => reject(new Error("refused")));
  expect(document.querySelector('[role="alert"]')).not.toBeNull();

  await act(async () =>
    document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
  );
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(writeProjectFile).toHaveBeenCalledTimes(2);
  expect(parseSlideshowManifest(read())?.slides).toHaveLength(2);
  await act(async () => root.unmount());
});

it("loads the changed deck after a conflict so the next edit can save", async () => {
  const { root, read, external, switchTo, writeProjectFile } = await mountDeck(
    "other deck",
    Promise.resolve(),
  );
  external();
  await toggleSlide("Second");
  expect(writeProjectFile).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  await switchTo("B.html");
  await switchTo("A.html");
  await toggleSlide("Third");
  expect(parseSlideshowManifest(read())?.slides).toEqual([
    { sceneId: "first", notes: "changed elsewhere" },
    { sceneId: "third" },
  ]);
  await act(async () => root.unmount());
});

it("keeps Retry when the previous visit still has an old read of the deck", async () => {
  const { root, read, switchTo, readProjectFile, writeProjectFile } = await mountDeck(
    "other deck",
    Promise.resolve(),
  );
  const slowRead = () => new Promise<string>(() => {});
  const readDisk = async () => read();
  readProjectFile.mockImplementationOnce(readDisk).mockImplementationOnce(slowRead);
  await toggleSlide("Second");
  expect(parseSlideshowManifest(read())?.slides).toHaveLength(2);
  writeProjectFile.mockRejectedValueOnce(new Error("refused"));
  await toggleSlide("Third");
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  readProjectFile.mockImplementationOnce(slowRead);
  await switchTo("B.html");
  await switchTo("A.html");
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
  );
  expect(parseSlideshowManifest(read())?.slides).toHaveLength(3);
  await act(async () => root.unmount());
});

it("keeps Retry when Code finishes loading an older copy after a failed edit", async () => {
  const { root, read, original, editor, writeProjectFile } = await mountDeck("loading");
  await toggleSlide("Second");
  await editor(read());
  writeProjectFile.mockRejectedValueOnce(new Error("refused"));
  await toggleSlide("Third");
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  await editor(original);
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
  );
  expect(parseSlideshowManifest(read())?.slides).toHaveLength(3);
  await act(async () => root.unmount());
});

it.each([true, false])(
  "handles a conflict during the write with changed slides: %s",
  async (changed) => {
    const { root, read, switchTo, external, writeProjectFile } = await mountDeck(
      "other deck",
      Promise.resolve(),
    );
    writeProjectFile.mockImplementationOnce(async (filePath, attemptedContent) => {
      if (changed) external();
      throw new StudioFileConflictError({
        filePath,
        attemptedContent,
        currentContent: read() + "<!-- elsewhere -->",
        currentVersion: null,
      });
    });
    await toggleSlide("Second");
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await switchTo("B.html");
    await switchTo("A.html");
    if (changed) {
      await toggleSlide("Third");
      expect(parseSlideshowManifest(read())?.slides).toEqual([
        { sceneId: "first", notes: "changed elsewhere" },
        { sceneId: "third" },
      ]);
    } else {
      await act(async () =>
        document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
      );
      expect(parseSlideshowManifest(read())?.slides).toHaveLength(2);
    }
    await act(async () => root.unmount());
  },
);
