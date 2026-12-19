import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HISTORY_HELD_ELSEWHERE,
  openProjectHistory,
  type ProjectHistory,
} from "@hyperframes/studio-server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPreviewHistory, type PreviewHistory } from "./previewHistory.js";

const agent = { kind: "agent", name: "Agent" } as const;
const cleanup: Array<() => unknown> = [];
let projectDir: string;
let historyRoot: string;
let preview: PreviewHistory;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "hf-preview-undo-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  projectDir = mkdtempSync(join(root, "project-"));
  historyRoot = join(root, "history");
  writeFileSync(join(projectDir, "a.html"), "A");
  writeFileSync(join(projectDir, "b.html"), "B");
  preview = createPreviewHistory({
    projectDir,
    historyRoot,
    ownerUrl: () => "http://127.0.0.1:4001/api/projects/p/history",
  });
  cleanup.push(() => preview.close());
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const step of cleanup.splice(0).reverse()) await step();
});

const read = (path: string) => readFileSync(join(projectDir, path), "utf-8");

async function ours(): Promise<ProjectHistory> {
  const history = await preview.get();
  if (!history || history === HISTORY_HELD_ELSEWHERE) throw new Error("the preview has no history");
  return history;
}

async function step(history: ProjectHistory, path: string, content: string) {
  const window = await history.beginWindow(agent, `Wrote ${path}`);
  writeFileSync(join(projectDir, path), content);
  const entry = await window.close();
  if (!entry) throw new Error("the step recorded nothing");
  return entry.id;
}

it("undoes the named step as the person, and answers with the undo's own id", async () => {
  const history = await ours();
  const run = await step(history, "a.html", "A run");
  await step(history, "b.html", "B later");
  const answer = await preview.undoNamed({
    historyId: history.projectId,
    holderPid: process.pid,
    entryId: run,
  });
  const undo = history.list().at(-1)!;
  expect(answer).toEqual({ outcome: "undone", entryId: undo.id });
  expect(undo).toMatchObject({ undoes: run, who: { kind: "person", name: "You" } });
  expect([read("a.html"), read("b.html")]).toEqual(["A", "B later"]);
});

it("passes on the history's refusal", async () => {
  const history = await ours();
  const run = await step(history, "a.html", "A run");
  await step(history, "a.html", "A later");
  expect(
    await preview.undoNamed({ historyId: history.projectId, holderPid: process.pid, entryId: run }),
  ).toEqual({ outcome: "not_undone", reason: "not_newest" });
});

it("undoes nothing for a step of a turn still open, and says so", async () => {
  const history = await ours();
  const run = await step(history, "a.html", "A run");
  const turn = await history.beginWindow(agent, "Turn", { idleMs: 60_000 });
  writeFileSync(join(projectDir, "a.html"), "A by the turn");
  expect(
    await preview.undoNamed({ historyId: history.projectId, holderPid: process.pid, entryId: run }),
  ).toEqual({ outcome: "not_undone", reason: "turn_open" });
  expect(read("a.html")).toBe("A by the turn");
  await turn.close();
});

it("undoes nothing for another holder or another history", async () => {
  const history = await ours();
  const run = await step(history, "a.html", "A run");
  const ask = { historyId: history.projectId, holderPid: process.pid, entryId: run };
  for (const other of [
    { ...ask, holderPid: process.pid + 1 },
    { ...ask, historyId: "fedcba98-7654-3210-fedc-ba9876543210" },
  ])
    expect(await preview.undoNamed(other)).toEqual({ outcome: "not_undone", reason: "not_holder" });
  expect(read("a.html")).toBe("A run");
});

it("lets a failure of the history through, for the route to answer", async () => {
  const history = await ours();
  const run = await step(history, "a.html", "A run");
  vi.spyOn(history, "undoNamed").mockRejectedValueOnce(new Error("the log could not be written"));
  await expect(
    preview.undoNamed({ historyId: history.projectId, holderPid: process.pid, entryId: run }),
  ).rejects.toThrow("the log could not be written");
});

it("undoes nothing while another app holds the history", async () => {
  const other = await openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 0 });
  cleanup.push(() => other.close());
  const entryId = (await other.beginWindow(agent, "Run").then(async (window) => {
    writeFileSync(join(projectDir, "a.html"), "A run");
    return window.close();
  }))!.id;
  const answer = await preview.undoNamed({
    historyId: other.projectId,
    holderPid: process.pid,
    entryId,
  });
  expect(answer).toEqual({ outcome: "not_undone", reason: "held_elsewhere" });
  expect(read("a.html")).toBe("A run");
});

it("undoes nothing while it hands the history over, and a hand-over waits for an undo already writing", async () => {
  const history = await ours();
  const { projectId } = history;
  const run = await step(history, "a.html", "A run");
  const ask = { historyId: projectId, holderPid: process.pid, entryId: run };

  const undoNamed = history.undoNamed.bind(history);
  let finish = () => {};
  vi.spyOn(history, "undoNamed").mockImplementationOnce(async (...args) => {
    await new Promise<void>((done) => (finish = done));
    return undoNamed(...args);
  });
  const undoing = preview.undoNamed(ask);
  await vi.waitFor(() => expect(history.undoNamed).toHaveBeenCalled());
  const release = preview.release({ historyId: projectId, holderPid: process.pid });
  await new Promise((asked) => setImmediate(asked));
  expect(await preview.undoNamed(ask)).toEqual({ outcome: "not_undone", reason: "releasing" });
  finish();
  expect(await undoing).toMatchObject({ outcome: "undone" });
  expect(await release).toMatchObject({ outcome: "released" });
  expect(read("a.html")).toBe("A");

  const other = await openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 0 });
  cleanup.push(() => other.close());
  expect(other.list().at(-1)).toMatchObject({ undoes: run });
});
