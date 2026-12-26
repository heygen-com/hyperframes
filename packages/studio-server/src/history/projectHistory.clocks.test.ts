import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileContentVersion, hashOfVersion } from "../helpers/fileVersion";
import { openProjectHistory, type ProjectHistoryOptions } from "./projectHistory";
import type { HistoryWho } from "./historyLog";

// FAT keeps file times in 2 s steps: while `held` is set, every listed file reads that one time.
const fat = vi.hoisted(() => ({ held: null as number | null }));
// While `held` is set, a sweep that has read the folder waits for `release`, and the queue behind it too.
const listing = vi.hoisted(() => ({
  held: undefined as Promise<void> | undefined,
  listed: () => {},
  release: () => {},
}));
vi.mock("../helpers/projectSignature", async (importOriginal) => {
  const real = await importOriginal<typeof import("../helpers/projectSignature")>();
  return {
    ...real,
    listProjectFilesAsync: async (dir: string) => {
      const files = await real.listProjectFilesAsync(dir);
      listing.listed();
      await listing.held;
      return files.map((file) =>
        fat.held === null ? file : { ...file, mtimeMs: fat.held, ctimeMs: fat.held },
      );
    },
  };
});

const you: HistoryWho = { kind: "person", name: "You" };
const agent: HistoryWho = { kind: "agent", name: "Agent" };
const MINUTE = 60_000;
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  fat.held = null;
  listing.release();
  listing.held = undefined;
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function project(files: Record<string, string>, options: Partial<ProjectHistoryOptions>) {
  const projectDir = mkdtempSync(join(tmpdir(), "hf-history-clocks-"));
  const historyRoot = mkdtempSync(join(tmpdir(), "hf-history-clocks-root-"));
  cleanup.push(() => rmSync(projectDir, { recursive: true, force: true }));
  cleanup.push(() => rmSync(historyRoot, { recursive: true, force: true }));
  const write = (path: string, text: string) => writeFileSync(join(projectDir, path), text);
  for (const [path, text] of Object.entries(files)) write(path, text);
  const history = await openProjectHistory({ projectDir, historyRoot, quietMs: 30, ...options });
  cleanup.push(() => history.close());
  const read = (path: string) => readFileSync(join(projectDir, path), "utf-8");
  return { history, write, read, projectDir, historyRoot };
}

// fails without the fix: history timed each write by its file's time and compared that with its own clock, so with
// the two a minute apart a person's edit vanished into the agent's turn, and a window took writes past its idle end.
describe.each([
  ["on the same clock as the files", 0],
  ["a minute ahead of the files' clock", MINUTE],
  ["a minute behind the files' clock", -MINUTE],
])("history's clock %s", (_clock, skew) => {
  const now = () => Date.now() + skew;

  it("splits an agent's turn around a person's edit, and undoing walks back in order", async () => {
    const { history, write, read } = await project({ "index.html": "A", "b.js": "1" }, { now });
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "B");
    write("b.js", "2");
    await history.claim(you, "scan", []);
    write("index.html", "C");
    await history.claim(you, "Moved Title", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("B") },
    });
    write("index.html", "D");
    await window.close();
    expect(
      history.list().map((entry) => [entry.label, entry.files.map((file) => file.path)]),
    ).toEqual([
      ["Agent turn", ["b.js", "index.html"]],
      ["Moved Title", ["index.html"]],
      ["Agent turn", ["index.html"]],
    ]);
    for (const expected of ["C", "B", "A"]) {
      const newest = [...history.list()].reverse().find((entry) => !entry.undoes && !entry.undone);
      expect(await history.undo(newest!.id, { who: you })).toMatchObject({ ok: true });
      expect(read("index.html")).toBe(expected);
    }
  });

  it("ends a window idle past its lifetime, so later writes are the outside's", async () => {
    const { history, write } = await project({ "index.html": "a" }, { now });
    const window = await history.beginWindow(agent, "Short", { idleMs: 40 });
    write("index.html", "b");
    await vi.waitFor(() => expect(history.list()).toHaveLength(1));
    write("index.html", "c");
    await history.flush();
    expect(history.list().map((entry) => [entry.label, entry.who.kind])).toEqual([
      ["Short", "agent"],
      ["Changed outside the app", "outside"],
    ]);
    expect((await window.close())?.id).toBe(window.id);
  });

  // fails without the fix: the edit was filed as the turn's, so undoing the turn undid the person's edit.
  it.each([
    ["its timer fires late", false],
    ["its timer is on time but the history is busy", true],
  ])("keeps a person's edit out of an idle turn when %s", async (_when, busy) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanup.push(() => vi.useRealTimers());
    let at = now();
    const { history, write, read } = await project(
      { "index.html": "a", "notes.html": "n" },
      { now: () => at },
    );
    at += 3000; // Past the 2 s in which every sweep reads a file again.
    await history.beginWindow(agent, "Never closed", { idleMs: 40 });
    write("index.html", "b");
    await history.claim(you, "scan", []);
    if (busy) {
      const listed = new Promise<void>((resolve) => (listing.listed = resolve));
      listing.held = new Promise((resolve) => (listing.release = resolve));
      void history.claim(you, "scan", []);
      await listed;
      at += 40;
      vi.advanceTimersByTime(40);
    }
    at += MINUTE;
    write("notes.html", "mine");
    vi.advanceTimersByTime(40);
    listing.release();
    await history.flush();
    expect(
      history.list().map((entry) => [entry.who.kind, entry.files.map((file) => file.path)]),
    ).toEqual([
      ["agent", ["index.html"]],
      ["outside", ["notes.html"]],
    ]);
    const turn = history.list().find((entry) => entry.who.kind === "agent")!;
    expect(await history.undo(turn.id, { who: you })).toMatchObject({ ok: true });
    expect([read("index.html"), read("notes.html")]).toEqual(["a", "mine"]);
  });

  it("files what changed while closed to an earlier turn by file times alone", async () => {
    const { history, write, projectDir, historyRoot } = await project(
      { "a.html": "a1", "b.html": "b1" },
      { now },
    );
    await history.close();
    const lastWriteFileTime = Date.now();
    const closedWindow = {
      ...{ id: "turn-1", who: agent, label: "Turn", startedAt: 1, lastWriteAt: now() },
      ...{ lastWriteFileTime, idleMs: 400 },
    };
    write("a.html", "a2");
    write("b.html", "b2");
    const late = (lastWriteFileTime + 1500) / 1000;
    utimesSync(join(projectDir, "b.html"), late, late);
    const reopened = await openProjectHistory({ projectDir, historyRoot, now, closedWindow });
    cleanup.push(() => reopened.close());
    expect(reopened.list().map((entry) => [entry.who.kind, entry.files[0]?.path])).toEqual([
      ["agent", "a.html"],
      ["outside", "b.html"],
    ]);
  });

  it("files a removal made while closed to the reopened turn it came within", async () => {
    const { history, projectDir, historyRoot } = await project(
      { "a.html": "a1", "b.html": "b1" },
      { now },
    );
    await history.close();
    const closedWindow = {
      ...{ id: "turn-1", who: agent, label: "Turn", startedAt: 1, lastWriteAt: now() },
      ...{ lastWriteFileTime: Date.now(), idleMs: 60_000 },
    };
    rmSync(join(projectDir, "b.html"));
    const reopened = await openProjectHistory({ projectDir, historyRoot, now, closedWindow });
    cleanup.push(() => reopened.close());
    expect(reopened.list().map((entry) => [entry.who.kind, entry.files[0]?.path])).toEqual([
      ["agent", "b.html"],
    ]);
  });

  it("keeps a same-size rewrite made within one 2 s FAT time step", async () => {
    fat.held = Math.floor(Date.now() / 2000) * 2000;
    const { history, write } = await project({ "a.html": "aa" }, { now });
    const window = await history.beginWindow(agent, "Turn");
    write("a.html", "bb");
    await history.claim(you, "scan", []);
    write("a.html", "cc");
    const entry = await window.close();
    expect(history.peek(entry!.id)?.["a.html"]).toBe(hashOfVersion(fileContentVersion("cc")));
  });
});

describe("a turn reopened from a file in the project", () => {
  // fails without the fix: the reopened window kept the file's future times, so its entry, and every later one, was
  // dated ahead of now; and a window of any author was reopened.
  it("dates nothing ahead of now when the turn's times are", async () => {
    let at = Date.now();
    const now = () => at;
    const { history, projectDir, historyRoot, write } = await project(
      { "a.html": "a1", "b.html": "b1" },
      { now },
    );
    await history.close();
    write("a.html", "a2");
    const ahead = at + 365 * 24 * 60 * MINUTE;
    const closedWindow = {
      ...{ id: "turn-1", who: agent, label: "Turn", startedAt: ahead, lastWriteAt: ahead },
      idleMs: MINUTE,
    };
    const reopened = await openProjectHistory({ projectDir, historyRoot, now, closedWindow });
    cleanup.push(() => reopened.close());
    at += 2 * MINUTE;
    write("b.html", "b2");
    await reopened.checkpoint();
    const entries = reopened.list();
    expect(entries.map((entry) => [entry.who.kind, entry.files[0]?.path])).toEqual([
      ["agent", "a.html"],
      ["outside", "b.html"],
    ]);
    expect(entries.map((entry) => entry.endedAt <= at)).toEqual([true, true]);
  });

  it("is only ever an agent's turn", async () => {
    const { history, projectDir, historyRoot } = await project({ "b.html": "b1" }, {});
    await history.close();
    const closedWindow = {
      ...{ id: "turn-1", who: you, label: "Turn", startedAt: 1, lastWriteAt: Date.now() },
      idleMs: MINUTE,
    };
    rmSync(join(projectDir, "b.html"));
    const reopened = await openProjectHistory({ projectDir, historyRoot, closedWindow });
    cleanup.push(() => reopened.close());
    expect(reopened.list().map((entry) => [entry.who.kind, entry.files[0]?.path])).toEqual([
      ["outside", "b.html"],
    ]);
  });
});
