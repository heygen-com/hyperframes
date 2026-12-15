// @vitest-environment node
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileContentVersion, hashOfVersion, recordFileWriteReceipt } from "../helpers/fileVersion";
import { HistoryBusyError } from "./ownerLock";
import { HistoryIdError } from "./historyId";
import { HistoryClosedError, openProjectHistory, readProjectHistory } from "./projectHistory";
import { START } from "./historyLog";
import {
  agent,
  change,
  createHistoryHarness,
  inside,
  pause,
  undoNewest,
  you,
} from "./__fixtures__/projectHistoryHarness";

const { cleanup, tempDir, open, project, reset } = createHistoryHarness();

afterEach(async () => {
  await reset();
});

describe("openProjectHistory: reopen, ownership, and budget", () => {
  describe("a history 0.8.78 wrote", () => {
    const fixture = join(import.meta.dirname, "__fixtures__", "history-0.8.78");
    const fixtureId = readFileSync(join(fixture, "history-id"), "utf-8").trim();

    /** The fixture's project and history root, laid out as 0.8.78 left them. */
    function legacyProject(recordedDir: (projectDir: string) => string) {
      const projectDir = tempDir("hf-history-legacy-");
      const historyRoot = tempDir("hf-history-legacy-root-");
      cpSync(join(fixture, "root"), historyRoot, { recursive: true });
      mkdirSync(join(projectDir, ".hyperframes"));
      cpSync(join(fixture, "history-id"), join(projectDir, ".hyperframes", "history-id"));
      cpSync(join(fixture, "index.html"), join(projectDir, "index.html"));
      const record = join(historyRoot, fixtureId, "project.json");
      writeFileSync(record, JSON.stringify({ dir: recordedDir(projectDir) }));
      return { projectDir, historyRoot };
    }

    it.each([
      ["at the path it was recorded for", (projectDir: string) => projectDir],
      ["moved since", (projectDir: string) => `${projectDir}-before-the-move`],
    ])("opens %s with every entry, and can undo them", async (_, recordedDir) => {
      const { projectDir, historyRoot } = legacyProject(recordedDir);

      const history = await open(projectDir, historyRoot);
      expect(history.projectId).toBe(fixtureId);
      expect(inside(projectDir, ".hyperframes/history-id").trim()).toBe(fixtureId);
      const entries = history.list();
      expect(entries.map((entry) => [entry.who.name, entry.label])).toEqual([
        ["You", "Moved Title"],
        ["Agent", "Agent turn"],
      ]);
      expect(await history.undo(entries[1]!.id, { who: you })).toMatchObject({ ok: true });
      expect(inside(projectDir, "index.html")).toBe("<p>v2</p>\n");
    });

    it.each([
      ["empty", ""],
      ["null", "null"],
    ])("keeps the id when the record is %s, as 0.8.78 did", async (_, record) => {
      const { projectDir, historyRoot } = legacyProject((projectDir) => projectDir);
      writeFileSync(join(historyRoot, fixtureId, "project.json"), record);

      const history = await open(projectDir, historyRoot);
      expect([history.projectId, history.list().length]).toEqual([fixtureId, 2]);
    });

    it("keeps the history when the record names the folder by another path to it", async () => {
      const { projectDir, historyRoot } = legacyProject((projectDir) => `${projectDir}-link`);
      symlinkSync(projectDir, `${projectDir}-link`, "junction");
      cleanup.push(() => rmSync(`${projectDir}-link`, { force: true }));

      const history = await open(projectDir, historyRoot);
      expect([history.projectId, history.list().length]).toEqual([fixtureId, 2]);
    });

    it("gives a copy its own history while the recorded folder still carries the id", async () => {
      const original = legacyProject((projectDir) => projectDir);
      const copy = tempDir("hf-history-legacy-copy-");
      cpSync(original.projectDir, copy, { recursive: true });

      const copied = await open(copy, original.historyRoot);
      expect([copied.projectId === fixtureId, copied.list()]).toEqual([false, []]);
      expect((await open(original.projectDir, original.historyRoot)).list()).toHaveLength(2);
    });
  });

  it("refuses to open, and leaves the file alone, when the history id cannot be read", async () => {
    const projectDir = tempDir("hf-history-bad-id-");
    writeFileSync(join(projectDir, "index.html"), "v1");
    mkdirSync(join(projectDir, ".hyperframes"));
    writeFileSync(join(projectDir, ".hyperframes", "history-id"), "not-an-id\n");

    await expect(open(projectDir, tempDir("hf-history-root-"))).rejects.toThrow(HistoryIdError);
    expect(inside(projectDir, ".hyperframes/history-id")).toBe("not-an-id\n");
  });

  it("leaves the id alone for a history root that has no history under it, so the open one keeps recording", async () => {
    const { history, write, projectDir } = await project({ "index.html": "v1" });
    const other = await open(projectDir, tempDir("hf-history-other-root-"));

    await change(history, you, "Edit", () => write("index.html", "v2"));
    expect([other.projectId, history.list().length]).toEqual([history.projectId, 1]);
  });

  it("gives a folder on a reused inode, created at another time, a history of its own", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await change(history, you, "Old change", () => write("index.html", "v2"));
    await history.close();
    const record = join(historyRoot, history.projectId, "project.json");
    const was = JSON.parse(readFileSync(record, "utf-8"));
    writeFileSync(record, JSON.stringify({ ...was, born: was.born - 1000 }));

    const again = await open(projectDir, historyRoot);
    expect([again.projectId === history.projectId, again.list()]).toEqual([false, []]);
  });

  it("keeps the history when the disk's device number changed, as a remounted drive's does", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await change(history, you, "Old change", () => write("index.html", "v2"));
    await history.close();
    const record = join(historyRoot, history.projectId, "project.json");
    writeFileSync(
      record,
      JSON.stringify({ ...JSON.parse(readFileSync(record, "utf-8")), dev: -1 }),
    );

    const again = await open(projectDir, historyRoot);
    expect(again.list().map((entry) => entry.label)).toEqual(["Old change"]);
  });

  it("counts a folder whose history id is gone as another project, as a recreated folder on a reused inode is", async () => {
    const { history, write, read, projectDir } = await project({ "index.html": "v1" });
    await change(history, you, "Second", () => write("index.html", "v2"));
    rmSync(join(projectDir, ".hyperframes"), { recursive: true });
    write("index.html", "new project");

    expect(await history.replacedNow()).toBe(true);
    await expect(history.restore(START, you)).rejects.toThrow(HistoryClosedError);
    expect(read("index.html")).toBe("new project");
  });

  it("says at once that a folder whose history id is gone was replaced, so a caller reopens before it writes", async () => {
    const { history, write, projectDir } = await project({ "index.html": "v1" });
    await change(history, you, "Second", () => write("index.html", "v2"));
    rmSync(join(projectDir, ".hyperframes"), { recursive: true });

    expect(history.replacedAtPath()).toBe(true);
  });

  it.each([["the copy"], ["the moved original"]])(
    "gives a copy put where the original was its own history, and the moved original keeps its own, %s opened first",
    async (first) => {
      const { history, write, projectDir, historyRoot } = await project({ "index.html": "v1" });
      await change(history, you, "Old change", () => write("index.html", "v2"));
      await history.close();
      const moved = `${projectDir}-moved`;
      cpSync(projectDir, `${projectDir}-copy`, { recursive: true });
      renameSync(projectDir, moved);
      renameSync(`${projectDir}-copy`, projectDir);
      cleanup.push(() => rmSync(moved, { recursive: true, force: true }));

      const labels = async (dir: string) => {
        const opened = await open(dir, historyRoot);
        const list = opened.list().map((entry) => entry.label);
        await opened.close();
        return list;
      };
      const order = first === "the copy" ? [projectDir, moved] : [moved, projectDir];
      const [a, b] = [await labels(order[0]!), await labels(order[1]!)];
      const [copy, original] = first === "the copy" ? [a, b] : [b, a];
      expect({ copy, original }).toEqual({ copy: [], original: ["Old change"] });
    },
  );

  it("keeps the history across a move and a reopen, and a copy of the folder starts its own", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "v1" });
    write("index.html", "v2");
    await history.flush();
    const moved = `${projectDir}-moved`;
    renameSync(projectDir, moved);
    cleanup.push(() => rmSync(moved, { recursive: true, force: true }));
    await history.flush();
    expect(history.list(), "a moved folder is not every file deleted").toHaveLength(1);
    await history.close();
    writeFileSync(join(moved, "index.html"), "v3");

    const reopened = await open(moved, historyRoot);
    expect(reopened.projectId).toBe(history.projectId);
    expect(reopened.list()).toHaveLength(2);
    await undoNewest(reopened);
    expect(readFileSync(join(moved, "index.html"), "utf-8")).toBe("v2");

    const copy = tempDir("hf-history-copy-");
    cpSync(moved, copy, { recursive: true });
    const copied = await open(copy, historyRoot);
    expect(copied.projectId).not.toBe(history.projectId);
    expect(copied.list()).toEqual([]);
  });

  it("lets one process at a time hold a project's history, so a second opener cannot fork its log", async () => {
    const { history, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await expect(openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 0 })).rejects.toThrow(
      `pid ${process.pid}`,
    );
    const waiting = open(projectDir, historyRoot, { ownerWaitMs: 5000 });
    await history.close();
    expect((await waiting).projectId).toBe(history.projectId);
  });

  it("reads a history another process owns without its lock, past a half-appended last line", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "v1" });
    const second = await change(history, you, "Second", () => write("index.html", "v2"));
    const home = join(historyRoot, history.projectId);
    appendFileSync(join(home, "log.jsonl"), '{"type":"entry","entry":{"id":"torn"');
    const files = () =>
      readdirSync(home).map((name) =>
        statSync(join(home, name)).isFile() ? [name, inside(home, name)] : [name],
      );
    const before = files();

    const view = await readProjectHistory({ projectDir, historyRoot });
    expect(view.list()).toEqual(history.list());
    expect(view.list().map((entry) => entry.label)).toEqual(["Second"]);
    expect(view.peek(START)).toEqual(history.peek(START));
    expect((await view.readBlob(view.peek(second.id)!["index.html"]!)).toString()).toBe("v2");
    expect(files()).toEqual(before);
  });

  it("reads a copied folder as having no history, and leaves hidden paths out as the owner does", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await change(history, you, "Second", () => write("index.html", "v2"));
    const copy = tempDir("hf-history-copy-");
    cpSync(projectDir, copy, { recursive: true });
    expect((await readProjectHistory({ projectDir: copy, historyRoot })).list()).toEqual([]);

    const [entry] = history.list();
    const hidden = { path: ".hidden/x", before: null, after: entry!.files[0]!.after };
    const older = { ...entry!, id: "older", files: [...entry!.files, hidden] };
    const logFile = join(historyRoot, history.projectId, "log.jsonl");
    appendFileSync(logFile, `${JSON.stringify({ type: "entry", entry: older })}\n`);
    const paths = (await readProjectHistory({ projectDir, historyRoot }))
      .list()
      .map((item) => item.files.map((file) => file.path));
    expect(paths).toEqual([["index.html"], ["index.html"]]);
  });

  it("files what changed while closed to a window begun on an earlier open, under its id", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await history.close();
    write("index.html", "v2");
    const closedWindow = {
      id: "turn-1",
      who: agent,
      label: "Bigger title",
      startedAt: 1,
      lastWriteAt: Date.now(),
      idleMs: 60_000,
    };

    const reopened = await open(projectDir, historyRoot, { closedWindow });
    expect(reopened.list()).toMatchObject([{ id: "turn-1", who: agent, label: "Bigger title" }]);
    await reopened.close();

    write("index.html", "v3");
    const again = await open(projectDir, historyRoot, { closedWindow });
    expect(
      again.list().map((entry) => entry.who),
      "an id already kept is not reused",
    ).toEqual([agent, { kind: "outside", name: "Outside" }]);
  });

  it("files to a closed window only the writes before its idle limit ran out, counting from each write", async () => {
    const { history, write, projectDir, historyRoot } = await project({
      "a.html": "a1",
      "b.html": "b1",
      "c.html": "c1",
    });
    await history.close();
    // Only the clock sets ctime, so the window is placed from the writes' own times: a slow pause only widens a gap.
    const fileTime = (name: string) => {
      const { mtimeMs, ctimeMs } = statSync(join(projectDir, name));
      return Math.max(mtimeMs, ctimeMs);
    };
    write("a.html", "2");
    await pause(50);
    write("b.html", "2");
    const gap = fileTime("b.html") - fileTime("a.html");
    const idleMs = 2 * gap;
    await pause(idleMs + 50);
    write("c.html", "2"); // more than idleMs without a write: the window had ended
    // b.html is 2.5 gaps after the window's last write, past its limit, but one gap after a.html: still the window's
    const lastWriteAt = fileTime("a.html") - 1.5 * gap;
    const closedWindow = {
      ...{ id: "turn-1", who: agent, label: "Turn", startedAt: 1, lastWriteAt },
      lastWriteFileTime: lastWriteAt,
    };

    const reopened = await open(projectDir, historyRoot, {
      closedWindow: { ...closedWindow, idleMs },
    });
    const [turn, outside] = reopened.list();
    expect([turn, outside].map((entry) => entry?.files.map((file) => file.path))).toEqual([
      ["a.html", "b.html"],
      ["c.html"],
    ]);
    expect(outside?.who.kind).toBe("outside");
    const onDisk = readFileSync(join(historyRoot, reopened.projectId, "log.jsonl"), "utf-8");
    expect(Object.keys(JSON.parse(onDisk.trim().split("\n")[1]!).entry).sort()).toEqual([
      "endedAt",
      "files",
      "id",
      "label",
      "startedAt",
      "who",
    ]);
  });

  it("times each write by its file: oldest first, a copy that keeps an old mtime as now, a removal as now", async () => {
    const { history, write, projectDir, historyRoot } = await project({
      "a.html": "a1",
      "b.html": "b1",
      "c.html": "c1",
    });
    await history.close();
    const writeAt = (path: string, text: string, at: number) => {
      write(path, text);
      utimesSync(join(projectDir, path), at / 1000, at / 1000);
    };
    const turn = (id: string, lastWriteAt: number, idleMs = 400) => ({
      closedWindow: {
        ...{ id, who: agent, label: "Turn", startedAt: 1, lastWriteAt, idleMs },
        lastWriteFileTime: lastWriteAt,
      },
    });

    // b.html comes first in time though not by name: taken in order, both are the window's.
    write("b.html", "b2");
    const first = statSync(join(projectDir, "b.html")).ctimeMs - 9_990;
    await pause(20);
    write("a.html", "a2"); // past the limit from the window's last write, so it counts only after b.html
    const reopened = await open(projectDir, historyRoot, turn("turn-1", first, 10_000));
    const [kept] = reopened.list();
    expect(kept?.files.map((file) => file.path)).toEqual(["a.html", "b.html"]);
    await reopened.close();

    // Long after the window's last write: an old mtime does not hide a write made now, nor does a removal.
    const stale = Date.now() - 5000;
    writeAt("a.html", "a3", stale + 100);
    rmSync(join(projectDir, "c.html"));
    const again = await open(projectDir, historyRoot, turn("turn-2", stale));
    expect(again.list().at(-1)).toMatchObject({
      who: { kind: "outside" },
      files: [{ path: "a.html" }, { path: "c.html" }],
    });
  });

  it("logs an agent window past its idle limit before a later Studio edit that claims its file", async () => {
    let clock = 1_000;
    const { history, write } = await project({ "index.html": "A" }, { now: () => clock });
    // The idle timer stays asleep (a laptop lid closed) while history's clock passes the limit.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const window = await history.beginWindow(agent, "Retitle", { idleMs: 50 });
      write("index.html", "A2");
      await history.claim(you, "Nothing", []); // a claim scans first: the agent's write is seen
      clock += 150;
      write("index.html", "A3");
      await history.claim(you, "Dragged Title", ["index.html"], {
        overwrote: { "index.html": fileContentVersion("A2") },
      });
      await window.close();
    } finally {
      vi.useRealTimers();
    }

    expect(history.list().map(({ label, endedAt }) => [label, endedAt])).toEqual([
      ["Retitle", 1_000],
      ["Dragged Title", 1_150],
    ]);
  });

  it("counts a file time ahead of the scan as the scan's time, so it does not end an open turn", async () => {
    const { projectDir, history, write } = await project({ "a.js": "1", "b.js": "1" });
    const window = await history.beginWindow(agent, "Build", { idleMs: 2000 });
    write("a.js", "2");
    const ahead = Date.now() + 60_000;
    utimesSync(join(projectDir, "a.js"), ahead / 1000, ahead / 1000);
    await history.claim(you, "Nothing", []);
    write("b.js", "2");

    expect((await window.close())?.files.map((file) => file.path)).toEqual(["a.js", "b.js"]);
  });

  it("ends every entry at or after the one logged before it, though a window ends at its last write", async () => {
    const { history, write } = await project({ "index.html": "A", "notes.html": "N" });
    const window = await history.beginWindow(agent, "Retitle");
    write("index.html", "A2");
    write("notes.html", "N2");
    await new Promise((settle) => setTimeout(settle, 20));
    await history.claim(you, "Edited notes", ["notes.html"]);
    await window.close();

    const ends = history.list().map((entry) => entry.endedAt);
    expect(ends).toEqual([...ends].sort((a, b) => a - b));
  });

  it("takes over the lock of an owner that died without closing", async () => {
    const { history, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await history.close();
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
    writeFileSync(join(historyRoot, history.projectId, "owner.pid"), dead.stdout);
    expect((await open(projectDir, historyRoot, { ownerWaitMs: 0 })).projectId).toBe(
      history.projectId,
    );
  });

  it("never removes a lock another process holds: not on close, not while another evicts a dead owner", async () => {
    const { history, projectDir, historyRoot } = await project({ "index.html": "v1" });
    const lock = join(historyRoot, history.projectId, "owner.pid");
    const other = String(process.ppid); // a live process that is not this one
    writeFileSync(lock, other);
    await history.close();
    expect(readFileSync(lock, "utf-8"), "a close leaves a later owner's lock").toBe(other);

    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
    writeFileSync(lock, dead.stdout);
    writeFileSync(`${lock}.evict`, other);
    await expect(
      openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 200 }),
      "only the evictor that holds the evict lock removes a dead owner",
    ).rejects.toThrow(HistoryBusyError);

    writeFileSync(`${lock}.evict`, dead.stdout);
    expect((await open(projectDir, historyRoot, { ownerWaitMs: 200 })).projectId).toBe(
      history.projectId,
    );
  });

  // fails without the fix: removing a dead evictor's lock did not count as progress, so the open checked its deadline
  // before trying again and called the project busy, naming an owner that no longer ran.
  it("takes over from a dead owner whose evictor died too, with no time to wait", async () => {
    const { history, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await history.close();
    const lock = join(historyRoot, history.projectId, "owner.pid");
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
    writeFileSync(lock, dead.stdout);
    writeFileSync(`${lock}.evict`, dead.stdout);
    expect((await open(projectDir, historyRoot, { ownerWaitMs: 0 })).projectId).toBe(
      history.projectId,
    );
  });

  it("fails an open whose lock cannot be read, instead of retrying it forever", async () => {
    const { history, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await history.close();
    mkdirSync(join(historyRoot, history.projectId, "owner.pid"));
    await expect(openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 0 })).rejects.toThrow(
      /EISDIR/,
    );
  });

  it("takes over a lock file that holds no pid once it is old", async () => {
    const { history, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await history.close();
    const lock = join(historyRoot, history.projectId, "owner.pid");
    writeFileSync(lock, "");
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(lock, old, old);
    expect((await open(projectDir, historyRoot, { ownerWaitMs: 0 })).projectId).toBe(
      history.projectId,
    );
  });

  it("rewrites a history folder removed while open, so a reopen still has the change", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "v1" });
    const earlier = await change(history, you, "Second", () => write("index.html", "v2"));
    rmSync(historyRoot, { recursive: true, force: true });
    const entry = await change(history, you, "Third", () => write("index.html", "v3"));
    await history.close();

    const reopened = await open(projectDir, historyRoot);
    expect(reopened.list().map((kept) => kept.id)).toEqual([earlier.id, entry.id]);
    const hash = reopened.peek(entry.id)!["index.html"]!;
    expect((await reopened.readBlob(hash)).toString()).toBe("v3");
  });

  it("reports a damaged log line and keeps every line around it", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await change(history, you, "Second", () => write("index.html", "v2"));
    await change(history, you, "Third", () => write("index.html", "v3"));
    await history.close();
    const logFile = join(historyRoot, history.projectId, "log.jsonl");
    const lines = readFileSync(logFile, "utf-8").split("\n");
    writeFileSync(logFile, [lines[0], "{not json", ...lines.slice(1)].join("\n"));

    const onError = vi.fn();
    const reopened = await open(projectDir, historyRoot, { onError });
    expect(onError).toHaveBeenCalledOnce();
    expect(String(onError.mock.calls[0]![0])).toMatch(/line 2 /);
    expect(reopened.list().map((kept) => kept.label)).toEqual(["Second", "Third"]);
  });

  it("refuses a history-id that is anything else, so a project cannot pick where history is written", async () => {
    const projectDir = tempDir("hf-history-project-");
    const historyRoot = tempDir("hf-history-root-");
    const victim = tempDir("hf-history-victim-");
    writeFileSync(join(projectDir, "index.html"), "v1");
    writeFileSync(join(victim, "project.json"), '{"precious":true}');
    mkdirSync(join(projectDir, ".hyperframes"));
    writeFileSync(join(projectDir, ".hyperframes", "history-id"), relative(historyRoot, victim));

    await expect(open(projectDir, historyRoot)).rejects.toThrow(/history-id/);
    expect(readdirSync(victim)).toEqual(["project.json"]);
    expect(readFileSync(join(victim, "project.json"), "utf-8")).toBe('{"precious":true}');
    const idFile = join(projectDir, ".hyperframes", "history-id");
    expect(readFileSync(idFile, "utf-8")).toBe(relative(historyRoot, victim));
  });

  it("commits a window that is never closed when the history flushes, so an undo still reaches its writes", async () => {
    const { history, write, read } = await project({ "index.html": "a" });
    await history.beginWindow(agent, "never closed");
    write("index.html", "b, an outside edit");
    await history.flush();
    expect(history.list()).toHaveLength(1);
    expect(await undoNewest(history)).toMatchObject({
      ok: true,
      entry: { label: "Undid: never closed" },
    });
    expect(read("index.html")).toBe("a");
  });

  it("ends a window idle past its lifetime, so later writes are the outside's", async () => {
    const { history, write } = await project({ "index.html": "a" });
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

  it.each([
    ["while the claim runs", Infinity],
    ["before the claim comes", 1],
  ])("keeps the bytes a claim cut at through a budget fold %s", async (_when, dragIdleMs) => {
    const saved = "B".repeat(3000);
    const { history, write, read, projectDir } = await project(
      { "index.html": "a", "other.html": "o" },
      { budgetBytes: 2000 },
    );
    await change(history, you, "Old", () => write("other.html", "o2"));
    history.pin((await change(history, you, "Pinned", () => write("other.html", "o3"))).id, true);
    write("other.html", "o4");
    await history.claim(you, "Drag", ["other.html"], { coalesceKey: "drag", idleMs: dragIdleMs });
    // Studio's write of `edited` replaced a save it never read.
    const edited = `${saved}!`;
    write("index.html", edited);
    recordFileWriteReceipt(join(projectDir, "index.html"), {
      path: "index.html",
      version: fileContentVersion(edited),
      writeToken: "studio",
      overwrote: saved,
    });
    await new Promise((settle) => setTimeout(settle, 20));

    const edit = await history.claim(you, "Edit", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("a") },
    });
    expect((await history.undo(edit!.id, { who: you })).ok).toBe(true);
    expect(read("index.html")).toBe(saved);
  });

  it("keeps the bytes an API write replaced when its history folder was removed while open", async () => {
    const { history, write, read, projectDir, historyRoot } = await project({ "index.html": "a" });
    rmSync(historyRoot, { recursive: true, force: true });
    write("index.html", "E");
    recordFileWriteReceipt(join(projectDir, "index.html"), {
      path: "index.html",
      version: fileContentVersion("E"),
      writeToken: "studio",
      overwrote: "S",
    });

    const edit = await history.claim(you, "Edit", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("a") },
    });
    expect((await history.undo(edit!.id, { who: you })).ok).toBe(true);
    expect(read("index.html")).toBe("S");
  });

  it("forgets what an API write replaced once the file is removed", async () => {
    const { history, write, read, projectDir } = await project({ "index.html": "a" });
    write("index.html", "E");
    recordFileWriteReceipt(join(projectDir, "index.html"), {
      path: "index.html",
      version: fileContentVersion("E"),
      writeToken: "studio",
      overwrote: "S",
    });
    rmSync(join(projectDir, "index.html"));
    await history.claim(you, "sweep", []);
    // Re-created outside Studio with the bytes the API wrote: nothing Studio wrote is on disk now.
    write("index.html", "E");

    const edit = await history.claim(you, "Edit", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("a") },
    });
    expect((await history.undo(edit!.id, { who: you })).ok).toBe(true);
    expect(read("index.html")).toBe("a");
  });

  it("frees unreferenced bytes past its budget even when nothing is left to fold", async () => {
    const saved = "B".repeat(3000);
    const { history, write, projectDir } = await project(
      { "index.html": "a", "other.html": "o" },
      { budgetBytes: 2000 },
    );
    history.pin((await change(history, you, "Pinned", () => write("other.html", "o2"))).id, true);
    const edited = `${saved}!`;
    write("index.html", edited);
    recordFileWriteReceipt(join(projectDir, "index.html"), {
      path: "index.html",
      version: fileContentVersion(edited),
      writeToken: "agent",
      overwrote: saved,
    });
    write("index.html", "x");
    await history.flush();

    await expect(history.readBlob(hashOfVersion(fileContentVersion(saved))!)).rejects.toThrow();
  });

  it("cuts a claim at a restored save, not at bytes an earlier claim already used", async () => {
    const { history, write, read, projectDir } = await project({ "index.html": "W" });
    const studioWrites = (content: string, overwrote: string) => {
      write("index.html", content);
      recordFileWriteReceipt(join(projectDir, "index.html"), {
        path: "index.html",
        version: fileContentVersion(content),
        writeToken: "studio",
        overwrote,
      });
    };
    const told = (content: string) => ({
      overwrote: { "index.html": fileContentVersion(content) },
    });
    studioWrites("X", "W");
    await history.claim(you, "First", ["index.html"], told("W"));
    studioWrites("Y", "X");
    await history.claim(you, "Second", ["index.html"], told("X"));
    // An editor restores X; Studio, still holding Y, patches it before the history sees X.
    write("index.html", "X");
    studioWrites("Z", "X");

    const third = await history.claim(you, "Third", ["index.html"], told("Y"));
    expect((await history.undo(third!.id, { who: you })).ok).toBe(true);
    expect(read("index.html")).toBe("X");
  });

  it("keeps what a Studio write replaced over an unseen save, for the next claim", async () => {
    const { history, write, read, projectDir } = await project({ "index.html": "W" });
    const receipt = (content: string, overwrote: string) =>
      recordFileWriteReceipt(join(projectDir, "index.html"), {
        path: "index.html",
        version: fileContentVersion(content),
        writeToken: "studio",
        overwrote,
      });
    const told = (content: string) => ({
      overwrote: { "index.html": fileContentVersion(content) },
    });
    write("index.html", "X");
    receipt("X", "W");
    await history.claim(you, "First", ["index.html"], told("W"));
    // Studio's next write lands over an editor's save B that the history never saw.
    write("index.html", "Y");
    receipt("Y", "B");

    const second = await history.claim(you, "Second", ["index.html"], told("X"));
    expect((await history.undo(second!.id, { who: you })).ok).toBe(true);
    expect(read("index.html")).toBe("B");
  });

  it.each([
    ["once its change is committed", true],
    ["once an editor wrote over it", false],
  ])(
    "forgets what an API write replaced %s, so a later claim cannot cut at it",
    async (_when, commit) => {
      const { history, write, read, projectDir } = await project({ "index.html": "W" });
      write("index.html", "X");
      recordFileWriteReceipt(join(projectDir, "index.html"), {
        path: "index.html",
        version: fileContentVersion("X"),
        writeToken: "agent",
        overwrote: "W",
      });
      if (commit) await history.flush();
      write("index.html", "C");
      await history.flush();
      // An editor, not the API, brings X back.
      write("index.html", "X");

      const edit = await history.claim(you, "Edit", ["index.html"], {
        overwrote: { "index.html": fileContentVersion("C") },
      });
      expect((await history.undo(edit!.id, { who: you })).ok).toBe(true);
      expect(read("index.html")).toBe("C");
    },
  );

  it("cuts at an editor's save, not at what a rolled-back API write replaced", async () => {
    const { history, write, read, projectDir } = await project({ "index.html": "W" });
    const apiWrites = (content: string, overwrote?: string) => {
      write("index.html", content);
      recordFileWriteReceipt(join(projectDir, "index.html"), {
        path: "index.html",
        version: fileContentVersion(content),
        writeToken: "api",
        overwrote,
      });
    };
    apiWrites("X", "W");
    apiWrites("W");
    apiWrites("K", "W");
    await history.claim(you, "First", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("W") },
    });
    write("index.html", "X");
    apiWrites("P", "X");

    const second = await history.claim(you, "Second", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("K") },
    });
    expect((await history.undo(second!.id, { who: you })).ok).toBe(true);
    expect(read("index.html")).toBe("X");
  });

  it("lets the budget free the bytes a committed API write replaced", async () => {
    const saved = "B".repeat(3000);
    const { history, write, projectDir } = await project(
      { "index.html": "a", "other.html": "o" },
      { budgetBytes: 2000 },
    );
    const edited = `${saved}!`;
    write("index.html", edited);
    recordFileWriteReceipt(join(projectDir, "index.html"), {
      path: "index.html",
      version: fileContentVersion(edited),
      writeToken: "agent",
      overwrote: saved,
    });
    await history.flush();

    await change(history, you, "Other", () => write("other.html", "o2"));
    expect(history.list().map((entry) => entry.label)).toContain("Other");
  });

  it("keeps the history of a small edit in a project larger than its budget", async () => {
    const { history, write } = await project(
      { "media.bin": Buffer.alloc(4096, 1), "index.html": "a" },
      { budgetBytes: 2048 },
    );
    await change(history, you, "Title", () => write("index.html", "b"));
    expect(history.list()).toHaveLength(1);
  });

  it("past its budget folds the oldest entries away and deletes their bytes, but never past a pin", async () => {
    const { history, write, read } = await project(
      { "index.html": "a".repeat(40) },
      { budgetBytes: 50 },
    );
    const pinned = await change(history, you, "B", () => write("index.html", "b".repeat(40)));
    history.pin(pinned.id, true);
    await change(history, you, "C", () => write("index.html", "c".repeat(40)));
    expect(history.list()).toHaveLength(2);

    history.pin(pinned.id, false);
    const last = await change(history, you, "D", () => write("index.html", "d".repeat(40)));
    expect(history.list().map((entry) => entry.id)).toEqual([last.id]);
    expect(history.peek(pinned.id)).toBeNull();
    await expect(history.readBlob(history.peek(START)!["index.html"]!)).resolves.toEqual(
      Buffer.from("c".repeat(40)),
    );
    expect((await history.undo(last.id, { who: you })).ok).toBe(true);
    expect(read("index.html")).toBe("c".repeat(40));
  });
});
