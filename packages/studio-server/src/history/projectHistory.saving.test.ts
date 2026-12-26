// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileContentVersion, hashOfVersion, recordFileWriteReceipt } from "../helpers/fileVersion";
import { SETTLE_MS, blobPath } from "./blobStore";
import { START, type HistoryWho } from "./historyLog";
import { openProjectHistory, type ProjectHistory } from "./projectHistory";

// Per file name, how many more copies find it changing during every read.
const changing = vi.hoisted(() => new Map<string, number>());
vi.mock("./blobStore", async (importOriginal) => {
  const real = await importOriginal<typeof import("./blobStore")>();
  return {
    ...real,
    openBlobStore: async (dir: string) => {
      const store = await real.openBlobStore(dir);
      const put: typeof store.put = async (path, ...rest) => {
        const left = changing.get(basename(path)) ?? 0;
        if (left === 0) return store.put(path, ...rest);
        changing.set(basename(path), left - 1);
        return null;
      };
      return { ...store, put };
    },
  };
});

const you: HistoryWho = { kind: "person", name: "You" };
const agent: HistoryWho = { kind: "agent", name: "Agent" };
const cleanup: Array<() => unknown> = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  changing.clear();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function project(options = {}) {
  const projectDir = tempDir("hf-history-project-");
  const historyRoot = tempDir("hf-history-root-");
  writeFileSync(join(projectDir, "index.html"), "<h1>Hello</h1>");
  const history = await openProjectHistory({ projectDir, historyRoot, ...options });
  cleanup.push(() => history.close());
  const write = (content: string) => writeFileSync(join(projectDir, "index.html"), content);
  const read = () => readFileSync(join(projectDir, "index.html"), "utf-8");
  return { projectDir, historyRoot, history, write, read, index: join(projectDir, "index.html") };
}

describe("a file an outside save has emptied but not yet written", () => {
  const sha = (text: string) => hashOfVersion(fileContentVersion(text));
  const kept = (history: ProjectHistory) =>
    history.list().map((entry) => [entry.label, entry.files.map((file) => file.after)]);
  const outside = "Changed outside the app";

  /** A project whose clock stops at index.html's last change, as a sweep right after that change sees it. */
  async function saving() {
    let clock: number | undefined;
    const opened = await project({ now: () => clock ?? Date.now() });
    const changedNow = () => {
      const { mtimeMs, ctimeMs } = statSync(opened.index);
      clock = Math.max(mtimeMs, ctimeMs);
    };
    const later = (ms: number) => (clock = (clock ?? Date.now()) + ms);
    return { ...opened, changedNow, later };
  }

  it("files no empty version for a save paused between emptying the file and writing it", async () => {
    const { history, index, read, changedNow } = await saving();
    const save = await openFile(index, "w");
    changedNow();
    await history.flush();
    await history.claim(you, "Another file", []);
    await save.write("<h1>Saved</h1>");
    await save.close();
    await history.claim(you, "Edited", ["index.html"]);
    expect(kept(history)).toEqual([["Edited", [sha("<h1>Saved</h1>")]]]);
    await history.step("back", you);
    expect(read()).toBe("<h1>Hello</h1>");
  });

  it("files a save paused after its first bytes as it stands: only an empty file waits", async () => {
    const { history, index, changedNow } = await saving();
    const save = await openFile(index, "w");
    await save.write("<h1>Sa");
    changedNow();
    await history.flush();
    await save.write("ved</h1>");
    await save.close();
    await history.claim(you, "Edited", ["index.html"]);
    expect(kept(history)).toEqual([
      [outside, [sha("<h1>Sa")]],
      ["Edited", [sha("<h1>Saved</h1>")]],
    ]);
  });

  it("records a file emptied for good by the next sweep, once it has been quiet a moment", async () => {
    const { history, index, changedNow, later } = await saving();
    await (await openFile(index, "w")).close();
    changedNow();
    await history.flush();
    expect(kept(history)).toEqual([]);
    later(SETTLE_MS);
    await vi.waitFor(
      () => expect(history.next("back", you)?.files.map((file) => file.after)).toEqual([sha("")]),
      { timeout: 5000, interval: 20 },
    );
  });

  it("records an empty save the moment a claim names it", async () => {
    const { history, write, changedNow } = await saving();
    write("");
    changedNow();
    await history.claim(you, "Cleared", ["index.html"]);
    expect(kept(history)).toEqual([["Cleared", [sha("")]]]);
  });

  it("files a window's empty write in that window, ended at once by close or flush", async () => {
    const { history, write, changedNow } = await saving();
    const closed = await history.beginWindow(agent, "Closed turn");
    write("");
    changedNow();
    await closed.close();
    write("<h1>Two</h1>");
    await history.claim(you, "Typed", ["index.html"]);
    await history.beginWindow(agent, "Flushed turn");
    write("");
    changedNow();
    await history.flush();
    expect(kept(history)).toEqual([
      ["Closed turn", [sha("")]],
      ["Typed", [sha("<h1>Two</h1>")]],
      ["Flushed turn", [sha("")]],
    ]);
  });

  it("still sees a file emptied just before an undo, and refuses to write over it", async () => {
    const { history, write, read, changedNow } = await saving();
    const window = await history.beginWindow(you, "Your edit");
    write("v2");
    const mine = await window.close();
    if (!mine) throw new Error("the window recorded nothing");
    write("");
    changedNow();
    expect((await history.undo(mine.id, { who: you })).ok).toBe(false);
    expect(read()).toBe("");
  });
});

describe("a file still being written when the history first opens", () => {
  it("is not filed as added outside: its first whole copy is where its history starts", async () => {
    const projectDir = tempDir("hf-history-project-");
    const historyRoot = tempDir("hf-history-root-");
    const media = join(projectDir, "media.txt");
    writeFileSync(media, "recorded");
    changing.set("media.txt", 3);
    const history = await openProjectHistory({ projectDir, historyRoot });
    cleanup.push(() => history.close());
    await vi.waitFor(() => expect(history.peek(START)).toHaveProperty("media.txt"), {
      timeout: 5000,
      interval: 20,
    });
    await history.flush();
    expect(history.list()).toEqual([]);
    await history.step("back", you);
    expect(existsSync(media)).toBe(true);
  });

  it("waits for that first copy when claimed, so the claim keeps the edit and undo restores the copy", async () => {
    const projectDir = tempDir("hf-history-project-");
    const historyRoot = tempDir("hf-history-root-");
    const media = join(projectDir, "media.txt");
    writeFileSync(media, "recorded");
    changing.set("media.txt", 2);
    const history = await openProjectHistory({ projectDir, historyRoot });
    cleanup.push(() => history.close());
    writeFileSync(media, "edited");
    recordFileWriteReceipt(media, {
      path: "media.txt",
      version: fileContentVersion("edited"),
      writeToken: "studio",
      overwrote: "recorded",
    });
    const edit = await history.claim(you, "Edited", ["media.txt"]);
    expect(history.peek(START)).toHaveProperty("media.txt");
    expect(history.list().map((entry) => entry.label)).toEqual(["Edited"]);
    expect((await history.undo(edit!.id, { who: you })).ok).toBe(true);
    expect(readFileSync(media, "utf-8")).toBe("recorded");
  });

  it("holds a claim for one retry only, when the file is still changing after it", async () => {
    const projectDir = tempDir("hf-history-project-");
    const historyRoot = tempDir("hf-history-root-");
    writeFileSync(join(projectDir, "media.txt"), "recorded");
    changing.set("media.txt", 4);
    const history = await openProjectHistory({ projectDir, historyRoot });
    cleanup.push(() => history.close());
    const edit = await history.claim(you, "Edited", ["media.txt"]);
    // The start names the file, as a version not kept until its copy lands.
    expect(history.peek(START)!["media.txt"]).toMatch(/^[0-9a-f]{64}$/);
    expect(history.peek(START)!["media.txt"]).not.toBe(
      hashOfVersion(fileContentVersion("recorded")),
    );
    // The claim goes ahead of the copy, so its entry refuses an undo until the copy is saved.
    await expect(history.undo(edit!.id, { who: you })).rejects.toThrow(
      "The project's starting copy is still being saved",
    );
    expect(readFileSync(join(projectDir, "media.txt"), "utf-8")).toBe("recorded");
  });
});

describe("bytes a save replaced that history has not read back yet", () => {
  // fails without the fix: the 200 replaced bytes counted against the budget, so the edit's own entry was dropped.
  it("stay kept, and never push an edit out of a history within its budget", async () => {
    const { projectDir, historyRoot, history, write } = await project({ budgetBytes: 64 });
    const replaced = "x".repeat(200);
    // Nothing is on disk there, so no sweep reads it and its note stays.
    recordFileWriteReceipt(join(projectDir, "away.html"), {
      path: "away.html",
      version: fileContentVersion("saved"),
      writeToken: "studio",
      overwrote: replaced,
    });
    write("<h1>Edited</h1>");
    await history.claim(you, "Edit", ["index.html"]);
    expect(history.list().map((entry) => entry.label)).toEqual(["Edit"]);
    expect(history.peek(START)!["index.html"]).toBe(
      hashOfVersion(fileContentVersion("<h1>Hello</h1>")),
    );
    const blobs = join(historyRoot, history.projectId, "blobs");
    const kept = blobPath(blobs, hashOfVersion(fileContentVersion(replaced))!);
    expect(readFileSync(kept, "utf-8")).toBe(replaced);
  });
});
