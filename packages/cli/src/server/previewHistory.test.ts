import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HISTORY_HELD_ELSEWHERE,
  openProjectHistory,
  type ProjectHistory,
} from "@hyperframes/studio-server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPreviewHistory, type PreviewHistory } from "./previewHistory.js";

const lookup = vi.hoisted(() => ({
  hold: null as Promise<void> | null,
  paused: false,
  holdNames: null as Promise<void> | null,
  pausedNames: false,
}));
vi.mock("@hyperframes/studio-server", async (importOriginal) => {
  const original = await importOriginal<typeof import("@hyperframes/studio-server")>();
  return {
    ...original,
    liveHolder: async (home: string) => {
      const found = await original.liveHolder(home);
      const wait = lookup.hold;
      lookup.hold = null;
      if (wait) {
        lookup.paused = true;
        await wait;
      }
      return found;
    },
    namesLiveOwner: async (home: string, pid: number) => {
      const found = await original.namesLiveOwner(home, pid);
      const wait = lookup.holdNames;
      lookup.holdNames = null;
      if (wait) {
        lookup.pausedNames = true;
        await wait;
      }
      return found;
    },
  };
});

const you = { kind: "person", name: "You" } as const;
const url = "http://127.0.0.1:4001/api/projects/p/history";
const cleanup: Array<() => unknown> = [];
let projectDir: string;
let historyRoot: string;
let preview: PreviewHistory;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const root = mkdtempSync(join(tmpdir(), "hf-preview-history-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  projectDir = mkdtempSync(join(root, "project-"));
  historyRoot = join(root, "history");
  writeFileSync(file(), "A");
  preview = createPreviewHistory({ projectDir, historyRoot, ownerUrl: () => url });
  cleanup.push(() => preview.close());
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const step of cleanup.splice(0).reverse()) await step();
});

const file = () => join(projectDir, "index.html");
const read = () => readFileSync(file(), "utf-8");
const pass = (ms: number) => vi.advanceTimersByTime(ms);
const untilAsked = () => new Promise((settle) => setImmediate(settle));
const waitingFile = (historyId: string) =>
  join(historyRoot, historyId, "waiting", `${process.pid}.json`);

async function ours(): Promise<ProjectHistory> {
  const history = await preview.get();
  if (!history || history === HISTORY_HELD_ELSEWHERE) throw new Error("the preview has no history");
  return history;
}

const release = (historyId: string, holderPid = process.pid) =>
  preview.release({ historyId, holderPid });

async function otherApp(): Promise<ProjectHistory> {
  const history = await openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 0 });
  cleanup.push(() => history.close());
  return history;
}

async function edit(history: ProjectHistory, content: string, label: string) {
  const ended = await preview.beginWrite("write");
  writeFileSync(file(), content);
  ended();
  await history.claim(you, label, ["index.html"]);
}

it("gives the history up and takes it back any number of times, and undo works after each", async () => {
  for (const round of [1, 2, 3]) {
    const history = await ours();
    await edit(history, `B${round}`, `Edit ${round}`);
    pass(500);
    expect(await release(history.projectId)).toEqual({ outcome: "released", reservedMs: 15_000 });

    const other = await otherApp();
    expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
    pass(15_000);
    expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
    await other.close();

    const back = await ours();
    expect(back.next("back", you)?.label).toBe(`Edit ${round}`);
    expect(await back.step("back", you)).toMatchObject({ ok: true });
    expect(read()).toBe("A");
  }
});

it("waits for a save and the claim that names it, and lets an edit of two saves and a claim through whole", async () => {
  const history = await ours();
  const saved = await preview.beginWrite("write");
  const answer = release(history.projectId);
  await untilAsked();
  writeFileSync(file(), "B");
  saved();
  const second = await preview.beginWrite("write");
  writeFileSync(file(), "C");
  second();
  const claimed = await preview.beginWrite("claim");
  await history.claim(you, "Moved Title", ["index.html"]);
  claimed();

  pass(500);
  expect(await answer).toMatchObject({ outcome: "released" });
  const other = await otherApp();
  expect(other.list().map((entry) => entry.label)).toEqual(["Moved Title"]);
  expect(await other.step("back", you)).toMatchObject({ ok: true });
  expect(read()).toBe("A");
});

it("holds a save that comes while the history is closing, and writes it after", async () => {
  const history = await ours();
  const close = history.close.bind(history);
  let finish = () => {};
  vi.spyOn(history, "close").mockImplementation(async () => {
    await new Promise<void>((done) => (finish = done));
    await close();
  });
  const answer = release(history.projectId);
  await vi.waitFor(() => expect(history.close).toHaveBeenCalled());
  let wrote = false;
  const later = preview.beginWrite("write").then((ended) => {
    wrote = true;
    ended();
  });
  await untilAsked();
  expect(wrote).toBe(false);
  finish();
  expect(await answer).toMatchObject({ outcome: "released" });
  await later;
  expect(wrote).toBe(true);
});

it("answers busy at 5 s while saves keep coming", async () => {
  const history = await ours();
  (await preview.beginWrite("write"))();
  const answer = release(history.projectId);
  for (let at = 0; at < 5_500; at += 250) {
    (await preview.beginWrite("write"))();
    pass(250);
    await untilAsked();
  }
  expect(await answer).toEqual({ outcome: "busy", reason: "requests" });
  expect(await preview.get()).toBe(history);
});

it("keeps the history when the writes in progress do not end in time", async () => {
  const history = await ours();
  const saved = await preview.beginWrite("write");
  const answer = release(history.projectId);
  await untilAsked();
  pass(5_000);
  expect(await answer).toEqual({ outcome: "busy", reason: "requests" });
  saved();
  expect(await preview.get()).toBe(history);
  (await preview.beginWrite("write"))();
});

it("saves and closes the history in one pass", async () => {
  const history = await ours();
  const flush = vi.spyOn(history, "flush");
  const close = vi.spyOn(history, "close");
  expect(await release(history.projectId)).toMatchObject({ outcome: "released" });
  expect(flush).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

it("does not cut another writer's turn short, and gives up with the person's held edit saved", async () => {
  const history = await ours();
  const turn = await history.beginWindow({ kind: "agent", name: "Agent" }, "Turn");
  expect(await release(history.projectId)).toEqual({ outcome: "busy", reason: "turn_open" });
  await turn.close();

  writeFileSync(file(), "B");
  await history.claim(you, "Dragged", ["index.html"], { coalesceKey: "drag", idleMs: Infinity });
  expect(await release(history.projectId)).toMatchObject({ outcome: "released" });
  expect((await otherApp()).list().map((entry) => entry.label)).toEqual(["Dragged"]);
});

it("answers busy when an edit turn opens while it waits for the saves in progress", async () => {
  const history = await ours();
  const saved = await preview.beginWrite("write");
  const answer = release(history.projectId);
  await untilAsked();
  const turn = await history.beginWindow({ kind: "agent", name: "Agent" }, "Turn");
  writeFileSync(file(), "B");
  saved();
  pass(500);
  expect(await answer).toEqual({ outcome: "busy", reason: "turn_open" });
  expect(await preview.get()).toBe(history);
  await turn.close();
  expect((await history.list()).map((entry) => entry.label)).toEqual(["Turn"]);
});

it("keeps the history it opened meanwhile for a project that replaced the first", async () => {
  const history = await ours();
  const saved = await preview.beginWrite("write");
  const answer = release(history.projectId);
  await untilAsked();
  vi.spyOn(history, "replacedNow").mockResolvedValueOnce(true);
  const reopened = await ours();
  saved();
  pass(500);
  expect(await answer).toEqual({ outcome: "busy", reason: "opening" });
  expect(await preview.get()).toBe(reopened);
});

it("says it is still opening", async () => {
  const opening = preview.get();
  await untilAsked();
  expect(await release("any")).toEqual({ outcome: "busy", reason: "opening" });
  await opening;
});

it("says it is still closing when the close is slow, and the same to one who asks again", async () => {
  const history = await ours();
  const { projectId } = history;
  const close = history.close.bind(history);
  let finish = () => {};
  vi.spyOn(history, "close").mockImplementation(async () => {
    await new Promise<void>((done) => (finish = done));
    await close();
  });
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const answer = release(projectId);
  await untilAsked();
  await vi.advanceTimersByTimeAsync(7_000);
  expect(await answer).toEqual({ outcome: "releasing" });
  expect(await release(projectId)).toEqual({ outcome: "releasing" });
  expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
  vi.useFakeTimers({ toFake: ["performance"] });
  finish();
  await preview.close();
  await otherApp();
});

it("gives the history up even when closing it fails", async () => {
  const history = await ours();
  const close = history.close.bind(history);
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(history, "close").mockImplementation(async () => {
    await close();
    throw new Error("disk full");
  });
  expect(await release(history.projectId)).toMatchObject({ outcome: "released" });
  expect(warned).toHaveBeenCalledWith(expect.stringContaining("disk full"));
  await otherApp();
});

it("keeps the history and retries the close while the lock cannot be removed, until it is", async () => {
  const history = await ours();
  const { projectId } = history;
  const close = history.close.bind(history);
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  let failures = 2;
  let heldMeanwhile: unknown;
  vi.spyOn(history, "close").mockImplementation(async () => {
    if (failures-- > 0) {
      heldMeanwhile = await preview.get();
      throw new Error("EPERM");
    }
    await close();
  });
  expect(await release(projectId)).toMatchObject({ outcome: "released" });
  expect(history.close).toHaveBeenCalledTimes(3);
  expect(heldMeanwhile).toBe(HISTORY_HELD_ELSEWHERE);
  expect(warned).toHaveBeenCalledWith(expect.stringContaining("EPERM"));
  expect(await release(projectId)).toEqual({ outcome: "not_holder", reclaims: false });
  await otherApp();
});

it("does not take the history for a save or an outside edit while it is reserved for another app", async () => {
  const { projectId } = await ours();
  await release(projectId);
  const lock = join(historyRoot, projectId, "owner.pid");
  writeFileSync(file(), "B");
  preview.noteChange("index.html");
  await new Promise((settle) => setTimeout(settle, 200));
  expect(existsSync(lock)).toBe(false);
  expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
  await otherApp();
});

it("takes the history for an outside edit once the other app is done, and keeps undo on", async () => {
  const { projectId } = await ours();
  await release(projectId);
  const other = await otherApp();
  pass(20_000);
  await other.close();
  writeFileSync(file(), "B");
  preview.noteChange("index.html");
  await vi.waitFor(() => expect(existsSync(join(historyRoot, projectId, "owner.pid"))).toBe(true));
  const back = await ours();
  expect(back.projectId).toBe(projectId);
  expect(await preview.state()).toMatchObject({ state: "open" });
});

it.skipIf(process.platform === "win32")(
  "does not answer released while the lock cannot be read",
  async () => {
    const history = await ours();
    const { projectId } = history;
    const close = history.close.bind(history);
    let reallyClose = false;
    vi.spyOn(history, "close").mockImplementation(async () => {
      if (reallyClose) await close();
    });
    const lock = join(historyRoot, projectId, "owner.pid");
    const realSetTimeout = globalThis.setTimeout;
    chmodSync(lock, 0);
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const answer = release(projectId);
    await untilAsked();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await answer).toEqual({ outcome: "releasing" });
    expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);

    chmodSync(lock, 0o644);
    reallyClose = true;
    for (let tries = 0; tries < 200 && existsSync(lock); tries += 1) {
      await vi.advanceTimersByTimeAsync(250);
      await new Promise((settle) => realSetTimeout(settle, 20));
    }
    expect(existsSync(lock)).toBe(false);
    vi.useFakeTimers({ toFake: ["performance"] });
    await otherApp();
  },
);

it.each(["state", "noteChange"] as const)(
  "re-reads the reservation when the history reopened while a holder lookup for %s waited",
  async (call) => {
    const { projectId } = await ours();
    await release(projectId);
    pass(15_001);
    let resume = () => {};
    lookup.paused = false;
    lookup.hold = new Promise<void>((done) => (resume = done));
    const first = call === "state" ? preview.state() : preview.noteChange(file());
    await vi.waitFor(() => expect(lookup.paused).toBe(true));
    expect((await ours()).projectId).toBe(projectId);
    resume();
    if (call === "state") expect(await first).toMatchObject({ state: "open" });
    await untilAsked();
    expect(await preview.state()).toMatchObject({ state: "open" });
  },
);

it.each(["state", "noteChange"] as const)(
  "keeps the cached holder it judged when another lookup cleared it while %s waited",
  async (call) => {
    const { projectId } = await ours();
    await release(projectId);
    const other = await otherApp();
    pass(16_000);
    expect(await preview.state()).toEqual({ state: "held" });
    pass(1);

    lookup.pausedNames = false;
    let resume = () => {};
    lookup.holdNames = new Promise<void>((done) => (resume = done));
    const first = call === "state" ? preview.state() : preview.noteChange(file());
    await vi.waitFor(() => expect(lookup.pausedNames).toBe(true));
    await other.close();
    expect((await ours()).projectId).toBe(projectId);
    resume();
    if (call === "state") expect(await first).toMatchObject({ state: "open" });
    await untilAsked();
    expect(await preview.state()).toMatchObject({ state: "open" });
  },
);

const isGiveUp = (call: unknown[]) => String(call[0]).includes("could not be released");

it("gives up releasing a lock it cannot remove and keeps its history", async () => {
  const history = await ours();
  const { projectId } = history;
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const realSetTimeout = globalThis.setTimeout;
  const close = vi.spyOn(history, "close").mockRejectedValue(new Error("EPERM"));
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const answer = release(projectId);
  for (let tries = 0; tries < 400 && !warned.mock.calls.some(isGiveUp); tries += 1) {
    await vi.advanceTimersByTimeAsync(500);
    await new Promise((settle) => realSetTimeout(settle, 20));
  }
  vi.useFakeTimers({ toFake: ["performance"] });
  expect(await answer).toEqual({ outcome: "releasing" });
  const settled = close.mock.calls.length;
  expect(warned.mock.calls.filter(isGiveUp)).toHaveLength(1);
  const back = await preview.get();
  expect(back).not.toBe(HISTORY_HELD_ELSEWHERE);
  expect(close.mock.calls.length).toBe(settled);
  expect(existsSync(join(historyRoot, projectId, "owner.pid"))).toBe(true);
});

it("moves the waiting file with the history and clears those of dead processes", async () => {
  const other = await otherApp();
  const dead = join(historyRoot, other.projectId, "waiting", "999999999.json");
  mkdirSync(join(historyRoot, other.projectId, "waiting"), { recursive: true });
  writeFileSync(dead, "{}");
  const outside = join(historyRoot, "outside.txt");
  writeFileSync(outside, "keep");
  if (process.platform !== "win32")
    symlinkSync(outside, join(historyRoot, other.projectId, "waiting", "999999998.json"));
  preview.tabOpened(() => {});
  expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
  await vi.waitFor(() => expect(existsSync(waitingFile(other.projectId))).toBe(true));
  expect(existsSync(dead)).toBe(false);
  expect(readFileSync(outside, "utf-8")).toBe("keep");
});

it.skipIf(process.platform === "win32")(
  "writes nothing into a waiting folder that is a link, and writes past an entry it cannot remove",
  async () => {
    const other = await otherApp();
    const elsewhere = join(historyRoot, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, "999999999.json"), "{}");
    const waiting = join(historyRoot, other.projectId, "waiting");
    symlinkSync(elsewhere, waiting);
    preview.tabOpened(() => {});
    expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
    await new Promise((settle) => setTimeout(settle, 300));
    expect(readdirSync(elsewhere)).toEqual(["999999999.json"]);

    rmSync(waiting);
    mkdirSync(join(waiting, "999999998.json"), { recursive: true });
    preview.tabOpened(() => {});
    await vi.waitFor(() => expect(existsSync(waitingFile(other.projectId))).toBe(true));
  },
);

it("leaves the freed history alone for 15 s, then takes it back if nobody did", async () => {
  const { projectId } = await ours();
  await release(projectId);
  expect(await release(projectId)).toEqual({ outcome: "not_holder", reclaims: false });
  pass(14_999);
  expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
  pass(1);
  expect((await ours()).projectId).toBe(projectId);
});

it("answers a state read without taking the history, and takes it on a read once the other app gave it back", async () => {
  const { projectId } = await ours();
  await release(projectId);
  preview.tabOpened(() => {});
  expect(await preview.state()).toEqual({ state: "held" });
  const other = await otherApp();
  expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
  await other.close();

  expect(await preview.state()).toMatchObject({ state: "free" });
  expect(existsSync(join(historyRoot, projectId, "owner.pid"))).toBe(false);
  expect(await release(projectId, process.pid + 1)).toEqual({
    outcome: "not_holder",
    reclaims: true,
  });
  expect((await ours()).projectId).toBe(projectId);
});

it("keeps the history reserved for an app that has not taken it yet, whatever reads it", async () => {
  const { projectId } = await ours();
  await release(projectId);
  expect(await preview.state()).toEqual({ state: "held" });
  expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
  await otherApp();
});

it("takes the history back at once when the next holder says it has had its turn", async () => {
  const { projectId } = await ours();
  await release(projectId);
  const nextHolder = process.pid + 1;
  expect(await release("another-project", nextHolder)).toEqual({
    outcome: "not_holder",
    reclaims: false,
  });
  expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
  await release(projectId, nextHolder);
  expect((await ours()).projectId).toBe(projectId);
});

it("tells where it waits for the history only while a tab is open, and that it would take it back", async () => {
  const { projectId } = await ours();
  const nextHolder = process.pid + 1;
  const tellTab = vi.fn();
  const closeTab = preview.tabOpened(tellTab);
  expect(await release(projectId, nextHolder)).toEqual({ outcome: "not_holder", reclaims: false });

  await release(projectId);
  expect(tellTab).toHaveBeenCalledTimes(1);
  const other = await otherApp();
  await vi.waitFor(() =>
    expect(JSON.parse(readFileSync(waitingFile(projectId), "utf-8"))).toEqual({
      protocol: 1,
      pid: process.pid,
      url,
    }),
  );
  expect(await release(projectId, nextHolder)).toEqual({ outcome: "not_holder", reclaims: true });

  closeTab();
  await vi.waitFor(() => expect(existsSync(waitingFile(projectId))).toBe(false));
  expect(await release(projectId, nextHolder)).toEqual({ outcome: "not_holder", reclaims: false });

  preview.tabOpened(tellTab);
  await vi.waitFor(() => expect(existsSync(waitingFile(projectId))).toBe(true));
  await other.close();
  await ours();
  await vi.waitFor(() => expect(existsSync(waitingFile(projectId))).toBe(false));
});

it("stops waiting when the preview stops", async () => {
  const other = await otherApp();
  preview.tabOpened(() => {});
  expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
  await vi.waitFor(() => expect(existsSync(waitingFile(other.projectId))).toBe(true));
  await preview.close();
  expect(existsSync(waitingFile(other.projectId))).toBe(false);
});
