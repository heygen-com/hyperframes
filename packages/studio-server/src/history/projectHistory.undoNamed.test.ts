// @vitest-environment node
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { fileContentVersion } from "../helpers/fileVersion";
import type { HistoryEntry } from "./historyLog";
import { agent, change, createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";

// Lets a test act as another program right before the undo writes a file.
const hooks = vi.hoisted(() => ({ atFile: null as null | ((path: string) => void) }));
vi.mock("./containedPath", async (importOriginal) => {
  const original = await importOriginal<typeof import("./containedPath")>();
  return {
    ...original,
    folderWithin: (...args: Parameters<typeof original.folderWithin>) => {
      hooks.atFile?.(args[1]);
      return original.folderWithin(...args);
    },
  };
});

const { project, reset } = createHistoryHarness();
afterEach(async () => {
  hooks.atFile = null;
  await reset();
});

const files = { "a.html": "A", "b.html": "B" };
const stepFiles = (entry: HistoryEntry) => entry.files.map((file) => file.path);

it("undoes the named step alone, as the given writer, while a newer step on another file stays", async () => {
  const { history, write, read } = await project(files);
  const run = await change(history, agent, "Run", () => write("a.html", "A run"));
  await change(history, you, "Edit", () => write("b.html", "B edited"));

  const result = await history.undoNamed(run.id, you);
  expect(result).toMatchObject({ ok: true, entry: { undoes: run.id, who: you } });
  expect([read("a.html"), read("b.html")]).toEqual(["A", "B edited"]);
});

it("refuses a step a later one changed, even when that one put the same text back", async () => {
  const { history, write, read } = await project(files);
  const run = await change(history, agent, "Run", () => write("a.html", "A run"));
  await change(history, you, "Edit", () => write("a.html", "A edited by you"));
  await change(history, you, "Edit back", () => write("a.html", "A run"));

  expect(await history.undoNamed(run.id, you)).toEqual({ ok: false, reason: "not_newest" });
  expect(read("a.html")).toBe("A run");
  expect(history.list()).toHaveLength(3);
});

it("passes over a later step that was undone, and not over one undone and then redone", async () => {
  const { history, write, read } = await project(files);
  const run = await change(history, agent, "Run", () => write("a.html", "A run"));
  const edit = await change(history, you, "Edit", () => write("a.html", "A edited"));
  const undo = await history.undo(edit.id, { who: you });
  if (!undo.ok || !undo.entry) throw new Error("the edit was not undone");
  await history.undo(undo.entry.id, { who: you });
  expect(await history.undoNamed(run.id, you)).toEqual({ ok: false, reason: "not_newest" });

  const again = await history.undo(edit.id, { who: you });
  expect(again).toMatchObject({ ok: true });
  expect(await history.undoNamed(run.id, you)).toMatchObject({ ok: true });
  expect(read("a.html")).toBe("A");
});

it("redoes by naming the undo, and refuses a step already undone or not kept", async () => {
  const { history, write, read } = await project(files);
  const run = await change(history, agent, "Run", () => write("a.html", "A run"));
  const undone = await history.undoNamed(run.id, you);
  if (!undone.ok || !undone.entry) throw new Error("the run was not undone");
  expect(await history.undoNamed(run.id, you)).toEqual({ ok: false, reason: "already_undone" });
  expect(await history.undoNamed("no-such-step", you)).toEqual({ ok: false, reason: "not_found" });

  expect(await history.undoNamed(undone.entry.id, you)).toMatchObject({ ok: true });
  expect(read("a.html")).toBe("A run");
});

it("undoes a step named by an agent's run while a later outside change to another file stays", async () => {
  const { history, write, read } = await project(files);
  const run = await change(history, agent, "Run", () => write("a.html", "A run"));
  write("b.html", "B from outside");
  await history.checkpoint();
  expect(history.list().map((entry) => entry.label)).toEqual(["Run", "Changed outside the app"]);

  expect(await history.undoNamed(run.id, you)).toMatchObject({ ok: true });
  expect([read("a.html"), read("b.html")]).toEqual(["A", "B from outside"]);
});

it("undoes beside an open turn on another file, refuses while the turn wrote the step's file, filed or pending", async () => {
  const { history, write, read } = await project(files);
  const edit = await change(history, you, "Edit", () => write("b.html", "B edited"));
  const turn = await history.beginWindow(agent, "Turn", { idleMs: 60_000 });
  write("a.html", "A by the turn");
  expect(await history.undoNamed(edit.id, you)).toMatchObject({ ok: true });
  expect([read("a.html"), read("b.html")]).toEqual(["A by the turn", "B"]);

  write("b.html", "B again");
  const again = await history.claim(you, "Edit again", ["b.html"]);
  write("b.html", "B by the turn");
  expect(await history.undoNamed(again!.id, you)).toEqual({ ok: false, reason: "turn_open" });
  const [turnPart] = history.list().filter((entry) => entry.label === "Turn");
  expect(stepFiles(turnPart!)).toEqual(["a.html"]);
  expect(await history.undoNamed(turnPart!.id, you)).toEqual({ ok: false, reason: "turn_open" });
  expect([read("a.html"), read("b.html")]).toEqual(["A by the turn", "B by the turn"]);

  await turn.close();
  expect(await history.undoNamed(turnPart!.id, you)).toMatchObject({ ok: true });
  expect([read("a.html"), read("b.html")]).toEqual(["A", "B by the turn"]);
});

it("puts back what it wrote and says conflict when another program changes a file of the step meanwhile", async () => {
  const { history, write, read, projectDir } = await project(files);
  const run = await change(history, agent, "Run", () => {
    write("a.html", "A run");
    write("b.html", "B run");
  });
  hooks.atFile = (path) => {
    if (path !== "b.html") return;
    hooks.atFile = null;
    writeFileSync(join(projectDir, "b.html"), "B by another program");
  };
  expect(await history.undoNamed(run.id, you)).toEqual({ ok: false, reason: "conflict" });
  expect([read("a.html"), read("b.html")]).toEqual(["A run", "B by another program"]);
});

it("passes on the reason history gives for what stands in the way", async () => {
  const { history, write, projectDir } = await project(files);
  const deleted = await change(history, agent, "Deleted", () => rmSync(join(projectDir, "a.html")));
  write("a.html/inside.txt", "a file where a.html was");
  await history.checkpoint();
  expect(await history.undoNamed(deleted.id, you)).toEqual({ ok: false, reason: "in_the_way" });
});

it("refuses a step on a file the open turn wrote before it", async () => {
  const { history, write, read } = await project(files);
  const turn = await history.beginWindow(agent, "Turn", { idleMs: 60_000 });
  write("a.html", "A by the turn");
  await history.checkpoint();
  write("a.html", "A by you");
  const edit = await history.claim(you, "Edit", ["a.html"], {
    overwrote: { "a.html": fileContentVersion("A by the turn") },
  });
  expect(await history.undoNamed(edit!.id, you)).toEqual({ ok: false, reason: "turn_open" });
  expect(read("a.html")).toBe("A by you");
  await turn.close();
});

it("does not pass over a later undo that left some of the step's files in place, even once the step that put them there is undone", async () => {
  const { history, write, read } = await project(files);
  const run = await change(history, agent, "Run", () => write("a.html", "A run"));
  const edit = await change(history, you, "Edit", () => write("a.html", "A edited"));
  write("a.html", "A run");
  await history.checkpoint();
  const kept = await history.undo(edit.id, { who: you, mode: "just-this" });
  expect(kept).toMatchObject({
    ok: true,
    entry: { keptInPlace: { "a.html": expect.any(String) } },
  });
  const outside = history.list().find((entry) => entry.who.kind === "outside")!;
  expect(await history.undo(outside.id, { who: you })).toMatchObject({ ok: true });
  expect(read("a.html")).toBe("A edited");

  expect(await history.undoNamed(run.id, you)).toEqual({ ok: false, reason: "not_newest" });
  expect(read("a.html")).toBe("A edited");
});
