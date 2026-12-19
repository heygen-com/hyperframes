// @vitest-environment node
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileContentVersion } from "../helpers/fileVersion";
import { START } from "./historyLog";
import {
  agent,
  change,
  createHistoryHarness,
  dragDuringTurn,
  inside,
  pause,
  undoNewest,
  you,
} from "./__fixtures__/projectHistoryHarness";

// A test can make the history log refuse its next entries, as a full disk does.
const logWrites = vi.hoisted(() => ({ fails: 0 }));
vi.mock("./historyLog", async (importOriginal) => {
  const real = await importOriginal<typeof import("./historyLog")>();
  return {
    ...real,
    saveRecord: ((...args) => {
      if (logWrites.fails > 0 && args[2].type === "entry") {
        logWrites.fails -= 1;
        throw new Error("The disk is full.");
      }
      return real.saveRecord(...args);
    }) satisfies typeof real.saveRecord,
  };
});

const { open, project, reset, tempDir } = createHistoryHarness();

afterEach(async () => {
  await reset();
  logWrites.fails = 0;
});

describe("claim: a writer that records after writing", () => {
  /** A save the history has seen but not yet logged: the change is pending outside when the next claim runs. */
  async function pendingOutside(history: Awaited<ReturnType<typeof open>>, path: string) {
    history.noteChange(path);
    await vi.waitFor(() =>
      expect(history.next("back", you)?.files.map((file) => file.path)).toContain(path),
    );
  }
  const backdate = (file: string) =>
    utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));

  // fails without the fix: the import's claim logged the save as a change from outside, the save's own claim then
  // found nothing, and Cmd+Z took back the import instead of the edit. Both files share one modified time, as two
  // writes a few milliseconds apart do on a file system with a coarse clock.
  it("a save made while an import is still taken in keeps its own step: Cmd+Z undoes the edit, the media stays", async () => {
    const { history, write, read, has, projectDir } = await project(
      { "index.html": "<h1>Hello</h1>" },
      { quietMs: 60_000 },
    );
    write("assets/logo.png", "png");
    write("index.html", "<h1>Two</h1>");
    const at = new Date();
    for (const file of ["assets/logo.png", "index.html"])
      utimesSync(join(projectDir, file), at, at);
    await pendingOutside(history, "index.html");
    await Promise.all([
      history.claim(you, "Imported media", ["assets/logo.png"]),
      history.claim(you, "Edited", ["index.html"]),
    ]);
    expect(history.list().map((entry) => entry.label)).toEqual(["Imported media", "Edited"]);
    expect(await history.step("back", you)).toMatchObject({ ok: true });
    expect(read("index.html")).toBe("<h1>Hello</h1>");
    expect(has("assets/logo.png")).toBe(true);
  });

  // fails without the fix: the import's failed entry took the waiting save's change with it; the save recorded nothing.
  it("a save waiting behind an import that fails to record still records its own step", async () => {
    const { history, write } = await project(
      { "index.html": "<h1>Hello</h1>", "notes.md": "n" },
      { quietMs: 60_000 },
    );
    write("notes.md", "agent notes");
    write("assets/logo.png", "png");
    write("index.html", "<h1>Two</h1>");
    await pendingOutside(history, "index.html");
    logWrites.fails = 1;
    const [imported, edited] = await Promise.allSettled([
      history.claim(you, "Imported media", ["assets/logo.png"]),
      history.claim(you, "Edited", ["index.html"]),
    ]);
    expect(imported.status).toBe("rejected");
    expect(edited).toMatchObject({ status: "fulfilled", value: { id: expect.any(String) } });
    expect(history.list().map((entry) => entry.label)).toContain("Edited");
  });

  // fails without the fix: the import cut the whole agent window into its entry, the save's change with it.
  it("a save caught inside an open agent window keeps its own step when an import's claim runs first", async () => {
    const { history, write, read } = await project(
      { "index.html": "<h1>Hello</h1>" },
      { quietMs: 60_000 },
    );
    const window = await history.beginWindow(agent, "Agent turn");
    write("assets/logo.png", "png");
    write("index.html", "<h1>Two</h1>");
    await Promise.all([
      history.claim(you, "Imported media", ["assets/logo.png"]),
      history.claim(you, "Edited", ["index.html"]),
    ]);
    await window.close();
    expect(history.list().map((entry) => entry.label)).toEqual(["Imported media", "Edited"]);
    expect(await history.step("back", you)).toMatchObject({ ok: true });
    expect(read("index.html")).toBe("<h1>Hello</h1>");
  });

  it("a change made before a claim's own files is still logged ahead of the claim", async () => {
    const { history, write, projectDir } = await project(
      { "index.html": "v1" },
      { quietMs: 60_000 },
    );
    write("style.css", "h1 {}");
    backdate(join(projectDir, "style.css"));
    await pendingOutside(history, "style.css");
    write("index.html", "v2");
    await history.claim(you, "Edited", ["index.html"]);
    expect(
      history.list().map((entry) => [entry.who.kind, entry.files.map((file) => file.path)]),
    ).toEqual([
      ["outside", ["style.css"]],
      ["person", ["index.html"]],
    ]);
  });

  it("files the claimed paths' writes as the claimer's entry; other outside writes stay outside, logged first", async () => {
    const { history, write, read } = await project({ "index.html": "A", "notes.md": "n" });
    write("index.html", "B");
    write("notes.md", "agent notes");
    const claimed = await history.claim(you, "Moved Title", ["index.html"]);
    expect(history.list().map((entry) => [entry.who.kind, entry.files[0]!.path])).toEqual([
      ["outside", "notes.md"],
      ["person", "index.html"],
    ]);
    expect(history.list()[1]).toMatchObject({ id: claimed!.id, label: "Moved Title" });
    await history.undo(claimed!.id, { who: you });
    expect(read("index.html")).toBe("A");
    expect(await history.claim(you, "Nothing", ["index.html"]), "nothing left to claim").toBeNull();
  });

  it("merges claims with one coalesceKey into one entry, and Cmd+Z right after undoes all of it", async () => {
    const { history, write, read } = await project({ "index.html": "A" });
    write("index.html", "B");
    const first = await history.claim(you, "Dragged Title", ["./index.html"], {
      coalesceKey: "drag",
    });
    write("index.html", "C");
    const second = await history.claim(you, "Dragged Title", ["index.html"], {
      coalesceKey: "drag",
    });
    expect(second!.id).toBe(first!.id);
    expect(history.list(), "still open for the next write of the drag").toEqual([]);

    expect(await history.step("back", you)).toMatchObject({
      ok: true,
      entry: { label: "Undid: Dragged Title" },
    });
    expect(read("index.html")).toBe("A");
    expect(history.list()[0]).toMatchObject({ id: first!.id, files: [{ path: "index.html" }] });
  });

  it("dates a held claim by its last write, not by the later edit that commits it", async () => {
    let clock = 1_000;
    const { history, write } = await project({ "index.html": "A" }, { now: () => clock });
    const held = { idleMs: Number.POSITIVE_INFINITY };
    write("index.html", "B");
    await history.claim(you, "Moved clip", ["index.html"], { ...held, coalesceKey: "move:1" });
    clock = 600_000;
    write("index.html", "C");
    await history.claim(you, "Moved clip", ["index.html"], { ...held, coalesceKey: "move:2" });

    expect(history.list().map((entry) => entry.endedAt)).toEqual([1_000]);
  });

  it("a coalescing claim whose writes net to nothing returns null and records nothing", async () => {
    const { history, write } = await project({ "index.html": "A" });
    write("index.html", "B");
    expect(
      await history.claim(you, "Dragged Title", ["index.html"], { coalesceKey: "drag" }),
    ).not.toBeNull();
    write("index.html", "A");
    expect(
      await history.claim(you, "Dragged Title", ["index.html"], { coalesceKey: "drag" }),
    ).toBeNull();
    await history.flush();
    expect(history.list()).toEqual([]);
  });

  it("an agent's write seconds before Studio's stays the agent's, cut at the version Studio overwrote", async () => {
    const { history, write, read } = await project({ "index.html": "A" });
    write("index.html", "B");
    await history.claim(you, "sweep", []);
    write("index.html", "C");
    await history.claim(you, "Moved Title", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("B") },
    });
    expect(history.list().map((entry) => [entry.who.kind, entry.label])).toEqual([
      ["outside", "Changed outside the app"],
      ["person", "Moved Title"],
    ]);
    await undoNewest(history);
    expect(read("index.html"), "undoing the turn leaves only the person's edit").toBe("B");
    await undoNewest(history);
    expect(read("index.html")).toBe("A");
  });

  it("an agent's turn cut by Studio's edit becomes an entry before it and one after, so undoing walks back in order", async () => {
    const { history, write, read } = await project({ "index.html": "A" });
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "B");
    await history.claim(you, "sweep", []);
    write("index.html", "C");
    await history.claim(you, "Moved Title", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("B") },
    });
    write("index.html", "D");
    expect(await window.close(), "the window still returns the entry it became").toMatchObject({
      id: window.id,
    });
    expect(history.list().map((entry) => entry.label)).toEqual([
      "Agent turn",
      "Moved Title",
      "Agent turn",
    ]);
    for (const expected of ["C", "B", "A"]) {
      expect(await undoNewest(history)).toMatchObject({ ok: true });
      expect(read("index.html")).toBe(expected);
    }
  });

  it("a cut agent turn with nothing after the cut ends as the entry it became at the cut", async () => {
    const { history, write, read } = await project({ "index.html": "A", "b.js": "1" });
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "B");
    await history.claim(you, "sweep", []);
    write("index.html", "C");
    write("b.js", "2");
    await history.claim(you, "Moved Title", ["index.html", "b.js"], {
      overwrote: { "index.html": fileContentVersion("B"), "b.js": fileContentVersion("1") },
    });
    write("b.js", "3");
    await history.claim(you, "Recolored", ["b.js"], {
      overwrote: { "b.js": fileContentVersion("2") },
    });
    const cutAt = history.list()[0]!;
    expect(cutAt).toMatchObject({ label: "Agent turn", who: agent });
    expect(
      await window.close(),
      "close returns the entry the window became at the cut",
    ).toMatchObject({ id: cutAt.id });
    for (const [index, b] of [
      ["C", "2"],
      ["B", "1"],
      ["A", "1"],
    ]) {
      expect(await undoNewest(history)).toMatchObject({ ok: true });
      expect([read("index.html"), read("b.js")]).toEqual([index, b]);
    }
  });

  it("a held drag across an agent's write ends at that write, so undoing walks back every step", async () => {
    const { history, write, read } = await project({ "index.html": "A" });
    const window = await history.beginWindow(agent, "Agent turn");
    const drag = (overwrote: string) =>
      history.claim(you, "Dragged Title", ["index.html"], {
        coalesceKey: "drag",
        idleMs: 60_000,
        overwrote: { "index.html": fileContentVersion(overwrote) },
      });
    // A claim under the drag's key that names no file: a scan that keeps the drag held.
    const scan = () => history.claim(you, "scan", [], { coalesceKey: "drag" });
    write("index.html", "B");
    await scan();
    write("index.html", "C");
    await drag("B");
    write("index.html", "D");
    await scan();
    write("index.html", "E");
    await drag("D");
    await history.flush();
    await window.close();
    for (const expected of ["D", "C", "B", "A"]) {
      expect(await undoNewest(history)).toMatchObject({ ok: true });
      expect(read("index.html")).toBe(expected);
    }
  });

  it("a held drag across a write made outside ends at that write too", async () => {
    const { history, write, read } = await project({ "index.html": "A" });
    const drag = (overwrote: string) =>
      history.claim(you, "Dragged Title", ["index.html"], {
        coalesceKey: "drag",
        idleMs: 60_000,
        overwrote: { "index.html": fileContentVersion(overwrote) },
      });
    write("index.html", "B");
    await drag("A");
    write("index.html", "C");
    await history.claim(you, "scan", [], { coalesceKey: "drag" });
    write("index.html", "D");
    await drag("C");
    await history.flush();
    expect(history.list().map((entry) => entry.label)).toEqual([
      "Dragged Title",
      "Changed outside the app",
      "Dragged Title",
    ]);
    for (const expected of ["C", "B", "A"]) {
      expect(await undoNewest(history)).toMatchObject({ ok: true });
      expect(read("index.html")).toBe(expected);
    }
  });

  it("a held drag across an agent turn that already closed ends at the turn too", async () => {
    const { history, write, read } = await project({ "index.html": "A" });
    const drag = (overwrote: string) =>
      history.claim(you, "Dragged Title", ["index.html"], {
        coalesceKey: "drag",
        idleMs: 60_000,
        overwrote: { "index.html": fileContentVersion(overwrote) },
      });
    write("index.html", "B");
    await drag("A");
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "C");
    await window.close();
    write("index.html", "D");
    await drag("C");
    await history.flush();
    for (const expected of ["C", "B", "A"]) {
      expect(await undoNewest(history)).toMatchObject({ ok: true });
      expect(read("index.html")).toBe(expected);
    }
  });

  it("a held drag ends when someone else changed a file it holds, even if its next step writes another", async () => {
    const { history, write, read } = await project({ "index.html": "A", "r.js": "1" });
    const drag = (path: string, overwrote: string) =>
      history.claim(you, "Dragged Title", [path], {
        coalesceKey: "drag",
        idleMs: 60_000,
        overwrote: { [path]: fileContentVersion(overwrote) },
      });
    write("index.html", "B");
    await drag("index.html", "A");
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "C");
    write("r.js", "2");
    await window.close();
    write("r.js", "3");
    await drag("r.js", "2");
    await history.flush();
    for (const expected of [
      ["C", "2"],
      ["B", "1"],
      ["A", "1"],
    ]) {
      expect(await undoNewest(history)).toMatchObject({ ok: true });
      expect([read("index.html"), read("r.js")]).toEqual(expected);
    }
  });

  it("a held drag ends when one file of its next step continues and another does not", async () => {
    const { history, write, read } = await project({ "index.html": "A", "r.js": "1" });
    const drag = (overwrote: Record<string, string>) =>
      history.claim(you, "Dragged Title", Object.keys(overwrote), {
        coalesceKey: "drag",
        idleMs: 60_000,
        overwrote: Object.fromEntries(
          Object.entries(overwrote).map(([path, text]) => [path, fileContentVersion(text)]),
        ),
      });
    write("index.html", "B");
    await drag({ "index.html": "A" });
    write("index.html", "C");
    await history.claim(you, "scan", [], { coalesceKey: "drag" });
    write("index.html", "D");
    write("r.js", "2");
    await drag({ "index.html": "C", "r.js": "1" });
    await history.flush();
    for (const expected of [
      ["C", "1"],
      ["B", "1"],
      ["A", "1"],
    ]) {
      expect(await undoNewest(history)).toMatchObject({ ok: true });
      expect([read("index.html"), read("r.js")]).toEqual(expected);
    }
  });

  it("a held claim that deleted a file ends where someone else recreated it", async () => {
    const { history, write, read, has, projectDir } = await project({ "index.html": "A" });
    const claim = (overwrote: string) =>
      history.claim(you, "Edited", ["index.html"], {
        coalesceKey: "edit",
        idleMs: 60_000,
        overwrote: { "index.html": fileContentVersion(overwrote) },
      });
    rmSync(join(projectDir, "index.html"));
    await claim("A");
    write("index.html", "X");
    await history.claim(you, "scan", [], { coalesceKey: "edit" });
    write("index.html", "Y");
    await claim("X");
    await history.flush();
    await undoNewest(history);
    expect(read("index.html")).toBe("X");
    await undoNewest(history);
    expect(has("index.html")).toBe(false);
    await undoNewest(history);
    expect(read("index.html")).toBe("A");
  });

  it("a drag stays one entry when a file it adds midway was cut from an agent's turn", async () => {
    const { history, write } = await project({ "index.html": "A", "b.js": "1" });
    const window = await history.beginWindow(agent, "Agent turn");
    write("b.js", "2");
    await history.claim(you, "scan", []);
    const drag = (paths: string[], overwrote: Record<string, string>) =>
      history.claim(you, "Dragged Title", paths, {
        coalesceKey: "drag",
        idleMs: 60_000,
        overwrote: Object.fromEntries(
          Object.entries(overwrote).map(([path, text]) => [path, fileContentVersion(text)]),
        ),
      });
    write("index.html", "B");
    await drag(["index.html"], { "index.html": "A" });
    write("index.html", "C");
    write("b.js", "3");
    await drag(["index.html", "b.js"], { "index.html": "B", "b.js": "2" });
    await history.flush();
    await window.close();
    expect(history.list().filter((entry) => entry.label === "Dragged Title")).toHaveLength(1);
  });

  it("a person's edit during an agent turn splits the turn around it, each part logged in write order", async () => {
    const { history, write, read } = await project({ "index.html": "A", "b.js": "1" });
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "B");
    write("b.js", "2");
    await history.claim(you, "scan", []);
    write("index.html", "C");
    await history.claim(you, "Moved Title", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("B") },
    });
    write("index.html", "D");
    const turn = await window.close();
    expect(
      history.list().map((entry) => [entry.label, entry.files.map((file) => file.path)]),
    ).toEqual([
      ["Agent turn", ["b.js", "index.html"]],
      ["Moved Title", ["index.html"]],
      ["Agent turn", ["index.html"]],
    ]);
    expect(turn).toMatchObject({ id: window.id });
    expect(await history.undo(turn!.id, { who: agent })).toMatchObject({ ok: true });
    expect([read("index.html"), read("b.js")]).toEqual(["C", "2"]);
  });

  it("a drag claimed during an agent turn ends at the turn and is logged before the turn's last part", async () => {
    const { history, write, read } = await project({ "index.html": "A" });
    await dragDuringTurn(history, write);
    await history.flush();
    expect(history.list().map((entry) => entry.label)).toEqual([
      "Agent turn",
      "Dragged Title",
      "Agent turn",
    ]);
    for (const expected of ["C", "B", "A"]) {
      expect(await undoNewest(history)).toMatchObject({ ok: true });
      expect(read("index.html")).toBe(expected);
    }
  });

  it("a drag held when an agent turn starts ends there, and its next step logs after the turn's earlier writes", async () => {
    const { history, write } = await project({ "index.html": "A", "other.js": "1" });
    const drag = (overwrote: string) =>
      history.claim(you, "Dragged Title", ["index.html"], {
        coalesceKey: "drag",
        idleMs: 60_000,
        overwrote: { "index.html": fileContentVersion(overwrote) },
      });
    write("index.html", "B");
    await drag("A");
    const window = await history.beginWindow(agent, "Agent turn");
    write("other.js", "2");
    write("index.html", "C");
    await drag("B");
    await window.close();
    expect(history.list().map((entry) => entry.label)).toEqual([
      "Dragged Title",
      "Agent turn",
      "Dragged Title",
    ]);
  });

  it("logs an agent turn's writes before a second agent's overlapping turn that closes first", async () => {
    const { history, projectDir } = await project({ a: "file" });
    const first = await history.beginWindow(agent, "Agent one");
    rmSync(join(projectDir, "a"));
    mkdirSync(join(projectDir, "a"));
    writeFileSync(join(projectDir, "a", "b.txt"), "b0");
    const second = await history.beginWindow({ kind: "agent", name: "Other" }, "Agent two");
    writeFileSync(join(projectDir, "a", "b.txt"), "b1");
    const two = await second.close();
    await first.close();
    expect(history.list().map((entry) => entry.label)).toEqual(["Agent one", "Agent two"]);

    for (const [side, content] of [
      ["before", "b0"],
      ["after", "b1"],
    ] as const) {
      const dir = tempDir("hf-history-checkout-");
      await history.checkout(two!.id, side, dir);
      expect(inside(dir, "a/b.txt")).toBe(content);
    }
  });

  it("reopens after a restore run inside an open agent turn without inventing an outside change", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "A" });
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "B");
    await history.restore(START, you);
    await window.close();
    await history.close();

    const reopened = await open(projectDir, historyRoot);
    await reopened.flush();
    expect(reopened.list().map((entry) => entry.label)).toEqual([
      "Agent turn",
      "Restored: the start",
    ]);
  });

  it("a held drag ends when a write to another file is pending", async () => {
    const { history, write } = await project({ "index.html": "A", "r.js": "1" });
    const drag = (overwrote: string) =>
      history.claim(you, "Dragged Title", ["index.html"], {
        coalesceKey: "drag",
        idleMs: 60_000,
        overwrote: { "index.html": fileContentVersion(overwrote) },
      });
    write("index.html", "B");
    await drag("A");
    write("r.js", "2");
    write("index.html", "C");
    await drag("B");
    await history.flush();
    expect(history.list().map((entry) => entry.label)).toEqual([
      "Dragged Title",
      "Changed outside the app",
      "Dragged Title",
    ]);
  });

  it("Cmd+Z during an agent turn reverts the person's last edit, names it, and leaves the agent's writes", async () => {
    const { history, write, read } = await project({ "index.html": "A", "r.js": "1" });
    write("index.html", "B");
    await history.claim(you, "Moved Title", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("A") },
    });
    const window = await history.beginWindow(agent, "Agent turn");
    write("r.js", "2");

    expect(history.next("back", you)?.label).toBe("Moved Title");
    expect(await history.step("back", you)).toMatchObject({ ok: true });
    expect([read("index.html"), read("r.js")]).toEqual(["A", "2"]);
    await window.close();
    expect(history.next("back", you)).toBeUndefined();
  });

  it("Cmd+Z names a held drag and reverts it", async () => {
    const { history, write, read } = await project({ "index.html": "A" });
    write("index.html", "B");
    await history.claim(you, "Dragged Title", ["index.html"], {
      coalesceKey: "drag",
      idleMs: 60_000,
      overwrote: { "index.html": fileContentVersion("A") },
    });

    expect(history.next("back", you)?.label).toBe("Dragged Title");
    expect(await history.step("back", you)).toMatchObject({ ok: true });
    expect(read("index.html")).toBe("A");
  });

  it("Cmd+Z names an outside edit still pending and reverts it before the person's own", async () => {
    const { history, write, read } = await project({ "index.html": "A", "r.js": "1" });
    write("index.html", "B");
    await history.claim(you, "Moved Title", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("A") },
    });
    write("r.js", "2");
    history.noteChange("r.js");

    await vi.waitFor(() =>
      expect(history.next("back", you)?.label).toBe("Changed outside the app"),
    );
    expect(await history.step("back", you)).toMatchObject({
      entry: { label: "Undid: Changed outside the app" },
    });
    expect([read("index.html"), read("r.js")]).toEqual(["B", "1"]);
  });

  it("Cmd+Z names an outside edit pending over a held drag and reverts the outside edit first", async () => {
    const { history, write, read } = await project({ "index.html": "A", "r.js": "1" });
    write("index.html", "B");
    await history.claim(you, "Dragged Title", ["index.html"], {
      coalesceKey: "drag",
      idleMs: 60_000,
      overwrote: { "index.html": fileContentVersion("A") },
    });
    write("r.js", "2");
    history.noteChange("r.js");

    await vi.waitFor(() =>
      expect(history.next("back", you)?.label).toBe("Changed outside the app"),
    );
    expect(await history.step("back", you)).toMatchObject({
      entry: { label: "Undid: Changed outside the app" },
    });
    expect([read("index.html"), read("r.js")]).toEqual(["B", "1"]);
  });

  describe("a step held open until its own close", () => {
    async function dropping(options = {}) {
      const held = await project({ "index.html": "A", "r.js": "1" }, options);
      const { history, write } = held;
      const claim = (path: string, before?: string, whole?: true) =>
        history.claim(you, "Dropped", [path], {
          coalesceKey: "drop",
          ...(whole && { whole }),
          ...(before && { overwrote: { [path]: fileContentVersion(before) } }),
        });
      write("clip.mp4", "media");
      await claim("clip.mp4", undefined, true);
      const close = () => history.claim(you, "Dropped", [], { coalesceKey: "drop" });
      const save = async (before: string, after: string) => {
        write("index.html", after);
        await claim("index.html", before);
      };
      return { ...held, close, save, claim };
    }
    const labels = (history: { list(): { label: string }[] }) =>
      history.list().map((entry) => entry.label);

    it("stays whole, and is the newest, when another file changes meanwhile", async () => {
      const { history, write, read, has, close, save } = await dropping();
      write("r.js", "2");
      await save("A", "B");
      write("r.js", "3");
      await close();

      expect(await history.step("back", you)).toMatchObject({ entry: { label: "Undid: Dropped" } });
      expect([read("index.html"), has("clip.mp4")]).toEqual(["A", false]);
      expect(labels(history).filter((label) => label === "Dropped")).toHaveLength(1);
    });

    it("stays whole when the other change is filed on its own in the middle", async () => {
      const { history, write, close, save } = await dropping({ maxGroupMs: 20 });
      write("r.js", "2");
      history.noteChange("r.js");
      await vi.waitFor(() => expect(labels(history)).toEqual(["Changed outside the app"]));
      await save("A", "B");
      await close();
      expect(labels(history)).toEqual(["Changed outside the app", "Dropped"]);
    });

    it("stays whole past the quiet time and a claim of nothing that does not name it", async () => {
      const { history, close, save } = await dropping({ quietMs: 20 });
      await save("A", "B");
      await history.claim(you, "Edited in Studio", []);
      await pause(60);
      await save("B", "C");
      await close();
      expect(labels(history)).toEqual(["Dropped"]);
    });

    it("takes its own save however late the claim of it comes", async () => {
      const { history, write, read, has, close, claim } = await dropping({ quietMs: 20 });
      write("index.html", "B");
      write("r.js", "2");
      for (const path of ["index.html", "r.js"]) history.noteChange(path);
      await pause(100);
      await claim("index.html", "A");
      await close();
      expect(labels(history)).toEqual(["Changed outside the app", "Dropped"]);
      expect(await history.step("back", you)).toMatchObject({ ok: true });
      expect([read("index.html"), has("clip.mp4"), read("r.js")]).toEqual(["A", false, "2"]);
    });

    it("leaves nothing unfiled when it ends at a write to its own file", async () => {
      const { history, write, save } = await dropping({ quietMs: 20 });
      await save("A", "B");
      write("index.html", "C");
      history.noteChange("index.html");
      await pause(60);
      await history.claim(you, "Edited in Studio", [], { coalesceKey: "drop" });
      await vi.waitFor(() =>
        expect(labels(history)).toEqual(["Dropped", "Changed outside the app"]),
      );
    });

    it("stays whole when an agent's turn opens and writes other files", async () => {
      const { history, write, read, close, save } = await dropping();
      const turn = await history.beginWindow(agent, "Agent turn");
      write("r.js", "2");
      await save("A", "B");
      await close();
      await turn.close();
      expect(labels(history).filter((label) => label === "Dropped")).toHaveLength(1);
      expect(await history.step("back", you)).toMatchObject({ entry: { label: "Undid: Dropped" } });
      expect([read("index.html"), read("r.js")]).toEqual(["A", "2"]);
    });

    it("takes its own save when an agent's turn opens before the claim of it", async () => {
      const { history, write, read, has, close, claim } = await dropping();
      write("index.html", "B");
      const turn = await history.beginWindow(agent, "Agent turn");
      await claim("index.html", "A");
      await close();
      await turn.close();
      expect(labels(history)).toEqual(["Dropped"]);
      expect(await history.step("back", you)).toMatchObject({ ok: true });
      expect([read("index.html"), has("clip.mp4")]).toEqual(["A", false]);
    });

    it("keeps write order when that turn changes a file an unclaimed write left", async () => {
      const { history, write, read, close } = await dropping();
      write("r.js", "2");
      const turn = await history.beginWindow(agent, "Agent turn");
      write("r.js", "3");
      await turn.close();
      await close();
      expect(labels(history)).toEqual(["Changed outside the app", "Agent turn", "Dropped"]);
      for (const expected of ["3", "2", "1"]) {
        expect(await undoNewest(history)).toMatchObject({ ok: true });
        expect(read("r.js")).toBe(expected);
      }
    });

    it("keeps write order when a second turn cuts the first", async () => {
      const { history, write, read, close } = await dropping();
      write("r.js", "2");
      const first = await history.beginWindow(agent, "First turn");
      write("r.js", "3");
      const second = await history.beginWindow(agent, "Second turn");
      await second.close();
      await first.close();
      await close();
      expect(labels(history)).toEqual(["Changed outside the app", "First turn", "Dropped"]);
      expect(await undoNewest(history)).toMatchObject({ ok: true });
      for (const expected of ["2", "1"]) {
        expect(await undoNewest(history)).toMatchObject({ ok: true });
        expect(read("r.js")).toBe(expected);
      }
    });

    it("stays whole when an agent's turn ends meanwhile", async () => {
      const { history, write, close, save } = await dropping();
      const turn = await history.beginWindow(agent, "Agent turn");
      write("r.js", "2");
      await turn.close();
      await save("A", "B");
      await close();
      expect(labels(history)).toEqual(["Agent turn", "Dropped"]);
    });

    it("Cmd+Z before its close takes it, not the other file's change", async () => {
      const { history, write, read, save } = await dropping();
      await save("A", "B");
      write("r.js", "2");
      history.noteChange("r.js");
      await history.claim(you, "look", []);
      expect(history.next("back", you)?.label).toBe("Dropped");
      expect(await history.step("back", you)).toMatchObject({ entry: { label: "Undid: Dropped" } });
      expect([read("index.html"), read("r.js")]).toEqual(["A", "2"]);
    });

    it("ends where someone else changed a file it holds, so undoing walks back in order", async () => {
      const { history, write, read, close, save } = await dropping();
      await save("A", "B");
      write("index.html", "C");
      await history.claim(you, "look", []);
      await save("C", "D");
      await close();
      await history.flush();
      for (const expected of ["C", "B", "A"]) {
        expect(await undoNewest(history)).toMatchObject({ ok: true });
        expect(read("index.html")).toBe(expected);
      }
    });

    it("is only what asks for it: a gesture with no idle time ends at a claim of nothing", async () => {
      const { history, write } = await project({ "index.html": "A" });
      write("index.html", "B");
      await history.claim(you, "Dragged Title", ["index.html"], {
        coalesceKey: "drag",
        idleMs: Infinity,
        overwrote: { "index.html": fileContentVersion("A") },
      });
      await history.claim(you, "Edited in Studio", []);
      expect(labels(history)).toEqual(["Dragged Title"]);
    });

    it("ends when the person makes another edit", async () => {
      const { history, write, save } = await dropping();
      await save("A", "B");
      write("r.js", "2");
      await history.claim(you, "Moved Title", ["r.js"], {
        overwrote: { "r.js": fileContentVersion("1") },
      });
      expect(labels(history)).toEqual(["Dropped", "Moved Title"]);
    });
  });

  it("Cmd+Z names a window the person has open and reverts its writes", async () => {
    const { history, write, read } = await project({ "index.html": "A" });
    await history.beginWindow(you, "Moved Title");
    write("index.html", "B");
    history.noteChange("index.html");

    await vi.waitFor(() => expect(history.next("back", you)?.label).toBe("Moved Title"));
    expect(await history.step("back", you)).toMatchObject({
      entry: { label: "Undid: Moved Title" },
    });
    expect(read("index.html")).toBe("A");
  });

  it("Cmd+Shift+Z never redoes an agent's own undo of its turn", async () => {
    const { history, write } = await project({ "index.html": "A" });
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "B");
    await window.close();
    const [turn] = history.list();
    await history.undo(turn!.id, { who: agent });

    expect(history.next("forward", you)).toBeUndefined();
  });

  it("Cmd+Shift+Z redoes the person's edit across an agent's write to another file", async () => {
    const { history, write, read } = await project({ "index.html": "A", "r.js": "1" });
    write("index.html", "B");
    await history.claim(you, "Moved Title", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("A") },
    });
    await history.step("back", you);
    const window = await history.beginWindow(agent, "Agent turn");
    write("r.js", "2");
    await window.close();

    expect(await history.step("forward", you)).toMatchObject({
      entry: { label: "Redid: Moved Title" },
    });
    expect([read("index.html"), read("r.js")]).toEqual(["B", "2"]);
  });

  describe("with undoScope everyone", () => {
    async function editThenTurn() {
      const opened = await project({ "index.html": "A" }, { undoScope: "everyone" });
      await change(opened.history, you, "Moved Title", () => opened.write("index.html", "B"));
      const window = await opened.history.beginWindow(agent, "Agent turn");
      opened.write("index.html", "C");
      await window.close();
      return opened;
    }

    it("Cmd+Z undoes the newest change whoever made it: the agent's turn, then the person's edit", async () => {
      const { history, read } = await editThenTurn();

      expect(await history.step("back", you)).toMatchObject({
        ok: true,
        entry: { label: "Undid: Agent turn" },
      });
      expect(read("index.html")).toBe("B");
      expect(await history.step("back", you)).toMatchObject({
        ok: true,
        entry: { label: "Undid: Moved Title" },
      });
      expect(read("index.html")).toBe("A");
    });

    it("Shift+Cmd+Z brings them back in turn", async () => {
      const { history, read } = await editThenTurn();
      await history.step("back", you);
      await history.step("back", you);

      await history.step("forward", you);
      expect(read("index.html")).toBe("B");
      await history.step("forward", you);
      expect(read("index.html")).toBe("C");
    });

    it("a new change by anyone ends Shift+Cmd+Z", async () => {
      const { history, write } = await editThenTurn();
      await history.step("back", you);
      await change(history, agent, "Another turn", () => write("index.html", "D"));

      expect(history.next("forward", you)).toBeUndefined();
    });

    it("leaves an agent's turn that is still open alone", async () => {
      const { history, write, read } = await project(
        { "index.html": "A", "r.js": "1" },
        { undoScope: "everyone" },
      );
      await change(history, you, "Moved Title", () => write("index.html", "B"));
      const window = await history.beginWindow(agent, "Agent turn");
      write("r.js", "2");

      expect(history.next("back", you)?.label).toBe("Moved Title");
      await history.step("back", you);
      expect([read("index.html"), read("r.js")]).toEqual(["A", "2"]);
      await window.close();
    });
  });

  it("an agent's turn the person undid and redid is the person's to Cmd+Z", async () => {
    const { history, write } = await project({ "index.html": "A" });
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "B");
    await window.close();
    const [turn] = history.list();
    await history.undo(turn!.id, { who: you });
    await history.step("forward", you);

    expect(history.next("back", you)?.id).toBe(turn!.id);
  });

  it("undoes a turn's parts last first and keeps the person's edit between them", async () => {
    const { history, write, read } = await project({ "index.html": "A", "b.js": "1" });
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
    const [first, , last] = history.list();
    const keep = { who: agent, mode: "keep-later-edits" } as const;

    expect(await history.undo(last!.id, keep)).toMatchObject({ ok: true });
    expect(await history.undo(first!.id, keep)).toMatchObject({ ok: true });
    expect([read("index.html"), read("b.js")]).toEqual(["C", "1"]);
    expect(await history.undo(first!.id, keep)).toEqual({ ok: true, entry: null });
  });

  it("a window opening ends a held drag even when nothing else was written", async () => {
    const { history, write } = await project({ "index.html": "A" });
    const drag = (overwrote: string) =>
      history.claim(you, "Dragged Title", ["index.html"], {
        coalesceKey: "drag",
        idleMs: 60_000,
        overwrote: { "index.html": fileContentVersion(overwrote) },
      });
    write("index.html", "B");
    await drag("A");
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "C");
    await drag("B");
    await window.close();
    expect(history.list().map((entry) => entry.label)).toEqual(["Dragged Title", "Dragged Title"]);
  });

  it("a drag held inside an agent turn ends when the agent writes another file", async () => {
    const { history, write } = await project({ "index.html": "A", "other.js": "1" });
    const window = await history.beginWindow(agent, "Agent turn");
    const drag = (overwrote: string) =>
      history.claim(you, "Dragged Title", ["index.html"], {
        coalesceKey: "drag",
        idleMs: 60_000,
        overwrote: { "index.html": fileContentVersion(overwrote) },
      });
    write("index.html", "B");
    await drag("A");
    write("other.js", "2");
    write("index.html", "C");
    await drag("B");
    await window.close();
    expect(history.list().map((entry) => entry.label)).toEqual([
      "Dragged Title",
      "Agent turn",
      "Dragged Title",
    ]);
  });

  it("an outside write logs after a drag held before it, however long it waits", async () => {
    const { history, write } = await project({ "index.html": "A", "r.js": "1" }, { quietMs: 20 });
    write("index.html", "B");
    await history.claim(you, "Dragged Title", ["index.html"], {
      coalesceKey: "drag",
      idleMs: 60_000,
      overwrote: { "index.html": fileContentVersion("A") },
    });
    write("r.js", "2");
    history.noteChange("r.js");
    await vi.waitFor(() => expect(history.list()).toHaveLength(2));
    expect(history.list().map((entry) => entry.label)).toEqual([
      "Dragged Title",
      "Changed outside the app",
    ]);
  });

  it("reopens after a drag claimed during an agent turn without inventing an outside change", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "A" });
    await dragDuringTurn(history, write);
    await history.close();

    const reopened = await open(projectDir, historyRoot);
    await reopened.flush();
    expect(reopened.list().map((entry) => entry.label)).toEqual([
      "Agent turn",
      "Dragged Title",
      "Agent turn",
    ]);
  });

  it("logs an entry with only its own fields, not its window's timer", async () => {
    const { history, write } = await project({ "index.html": "A" });
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "B");
    await window.close();
    expect(Object.keys(history.list()[0]!).sort()).toEqual([
      "endedAt",
      "files",
      "id",
      "label",
      "pinned",
      "startedAt",
      "undone",
      "who",
    ]);
  });

  it("takes Studio's write out of an agent's open window, and leaves the agent's own writes there", async () => {
    const { history, write } = await project({ "index.html": "A", "a.js": "1" });
    const window = await history.beginWindow(agent, "Agent turn");
    write("a.js", "2");
    write("index.html", "B");
    const claimed = await history.claim(you, "Moved Title", ["index.html"]);
    const entry = await window.close();
    expect(claimed).not.toBeNull();
    expect(entry?.files.map((file) => file.path)).toEqual(["a.js"]);
    expect(history.list().find((item) => item.id === claimed!.id)?.files).toMatchObject([
      { path: "index.html" },
    ]);
  });

  it("a claim under another key that takes nothing still ends the held one", async () => {
    const { history, write } = await project({ "index.html": "A" });
    write("index.html", "B");
    await history.claim(you, "Dragged Title", ["index.html"], { coalesceKey: "drag" });
    expect(
      await history.claim(you, "Nothing", ["index.html"], { coalesceKey: "other" }),
    ).toBeNull();
    expect(history.list()).toMatchObject([{ label: "Dragged Title" }]);
  });

  it("reads no blob outside its store", async () => {
    const { history } = await project({ "index.html": "A" });
    await expect(history.readBlob("../../../../../../../../etc/hostname")).rejects.toThrow(
      "not a history blob",
    );
  });

  it("a claim with another key, or its idle time, ends the coalescing claim", async () => {
    const { history, write } = await project({ "a.html": "A", "b.html": "B" });
    write("a.html", "A2");
    await history.claim(you, "Dragged A", ["a.html"], { coalesceKey: "a", idleMs: 30 });
    await vi.waitFor(() => expect(history.list()).toMatchObject([{ label: "Dragged A" }]));
    write("b.html", "B2");
    await history.claim(you, "Dragged B", ["b.html"], { coalesceKey: "b" });
    write("a.html", "A3");
    await history.claim(you, "Dragged A again", ["a.html"], { coalesceKey: "a" });
    expect(history.list().map((entry) => entry.label)).toEqual(["Dragged A", "Dragged B"]);
  });

  it("an outside write to a claimed path between the write and its claim folds into the claim (the ceiling)", async () => {
    const { history, write } = await project({ "index.html": "A" });
    write("index.html", "B");
    write("index.html", "C");
    await history.claim(you, "Moved Title", ["index.html"]);
    const [entry] = history.list();
    expect(entry).toMatchObject({ who: you, label: "Moved Title" });
    const blob = async (hash: string | null) =>
      hash ? String(await history.readBlob(hash)) : null;
    expect([await blob(entry!.files[0]!.before), await blob(entry!.files[0]!.after)]).toEqual([
      "A",
      "C",
    ]);
  });
});

it("an open turn keeps the history from being handed over until it ends or goes idle; the person's held edit does not", async () => {
  let now = 1_000_000;
  const { history, write } = await project({ "index.html": "A" }, { now: () => now });
  write("index.html", "B");
  await history.claim(you, "Dragged", ["index.html"], { coalesceKey: "drag", idleMs: Infinity });
  expect(history.releaseBlocker()).toBeNull();

  const closed = await history.beginWindow(agent, "Agent turn", { idleMs: 60_000 });
  expect(history.releaseBlocker()).toBe("turn_open");
  await closed.close();
  expect(history.releaseBlocker()).toBeNull();

  await history.beginWindow(agent, "Agent turn", { idleMs: 60_000 });
  now += 60_001;
  expect(history.releaseBlocker()).toBeNull();
});
