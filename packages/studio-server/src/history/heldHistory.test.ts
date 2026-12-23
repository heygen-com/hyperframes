import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HISTORY_HELD_ELSEWHERE } from "./heldElsewhere";
import { createHeldHistory } from "./heldHistory";
import { recordedHistoryDir } from "./historyId";
import { processStart } from "./ownerLock";
import { openProjectHistory } from "./projectHistory";

const platform = process.platform;
const ownStart = await processStart(process.pid);
const cleanup: Array<() => unknown> = [];
let projectDir: string;
let historyRoot: string;

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "hf-held-history-"));
  historyRoot = mkdtempSync(join(tmpdir(), "hf-held-history-root-"));
  writeFileSync(join(projectDir, "index.html"), "A");
  cleanup.push(
    () => rmSync(projectDir, { recursive: true, force: true }),
    () => rmSync(historyRoot, { recursive: true, force: true }),
  );
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  for (const step of cleanup.splice(0).reverse()) await step();
});

it("reports held, free and open without taking the history for itself", async () => {
  const held = createHeldHistory({ projectDir, historyRoot });
  cleanup.push(() => held.close());
  const other = await openProjectHistory({ projectDir, historyRoot });
  expect(await held.state()).toEqual({ state: "held" });
  await other.close();

  expect(await held.state()).toMatchObject({ state: "free" });
  const again = await openProjectHistory({ projectDir, historyRoot });
  await again.close();

  const opened = await held.get();
  expect(opened).not.toBe(HISTORY_HELD_ELSEWHERE);
  expect(await held.state()).toMatchObject({ state: "open" });
});

it("judges a holder it saw by its pid for 30 s, then by its start time, which shows the pid was reused", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const held = createHeldHistory({ projectDir, historyRoot });
  cleanup.push(() => held.close());
  const other = await openProjectHistory({ projectDir, historyRoot });
  cleanup.push(() => other.close());
  expect(await held.state()).toEqual({ state: "held" });

  const record = join(historyRoot, other.projectId, "owner.pid.start");
  const [head] = readFileSync(record, "utf-8").split("\n");
  writeFileSync(record, `${head}\n1000000000000`);
  vi.advanceTimersByTime(29_999);
  expect(await held.state()).toEqual({ state: "held" });
  vi.advanceTimersByTime(1);
  expect(await held.state()).toMatchObject({ state: "free" });
});

const eperm = (path?: string) =>
  Object.assign(new Error("operation not permitted"), { code: "EPERM", ...(path && { path }) });

/** A host on Windows that has just seen another process hold the history and let go; its next open fails with `next`. */
async function afterAHolderLetGo() {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["performance"] });
  const refusals: Error[] = [];
  const held = createHeldHistory({
    projectDir,
    historyRoot,
    openHistory: (options) => {
      const refusal = refusals.shift();
      return refusal ? Promise.reject(refusal) : openProjectHistory(options);
    },
  });
  const other = await openProjectHistory({ projectDir, historyRoot });
  expect(await held.get()).toBe(HISTORY_HELD_ELSEWHERE);
  await other.close();
  return { held, warn, refuseNext: (error: Error) => refusals.push(error) };
}

it("reads a refused lock file as the last holder still letting go, and says so", async () => {
  const { held, warn, refuseNext } = await afterAHolderLetGo();
  refuseNext(eperm());
  expect(await held.get()).toBe(HISTORY_HELD_ELSEWHERE);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("still looks held"));
});

it.each(["owner.pid", "owner.claim", join("owner.claim", "7-token"), "owner.pid-7-0a1b2c"])(
  "reads a refusal on %s as held however long after the last holder, then opens",
  async (file) => {
    const { held, refuseNext } = await afterAHolderLetGo();
    vi.advanceTimersByTime(60_000);
    refuseNext(eperm(join(historyRoot, "id", file)));
    expect(await held.get()).toBe(HISTORY_HELD_ELSEWHERE);
    expect(await held.get()).toHaveProperty("noteChange");
    await held.close();
  },
);

it("does not read a real permission error as another app long after the last holder", async () => {
  const { held, warn, refuseNext } = await afterAHolderLetGo();
  vi.advanceTimersByTime(60_000);
  refuseNext(eperm(join(historyRoot, "id", "log.jsonl")));
  expect(await held.get()).toBeNull();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("Project history is off"));
});

it("tells a refusal from another copy of the engine by its name, and opens once the holder lets go", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const refusals = [
    Object.assign(new Error("open in another process"), {
      name: "HistoryBusyError",
      pid: process.pid,
    }),
  ];
  const held = createHeldHistory({
    projectDir,
    historyRoot,
    openHistory: (options) => {
      const refusal = refusals.shift();
      return refusal ? Promise.reject(refusal) : openProjectHistory(options);
    },
  });
  cleanup.push(() => held.close());
  expect(await held.get()).toBe(HISTORY_HELD_ELSEWHERE);
  expect(await held.get()).toMatchObject({ list: expect.any(Function) });
});

it("answers null, not free, when the history failed to open for a reason other than another app", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const held = createHeldHistory({
    projectDir,
    historyRoot,
    openHistory: () => Promise.reject(new Error("disk full")),
  });
  expect(await held.get()).toBeNull();
  expect(await held.state()).toBeNull();
});

it("reads the saved log again only when the log changed", async () => {
  const held = createHeldHistory({ projectDir, historyRoot });
  const other = await openProjectHistory({ projectDir, historyRoot });
  writeFileSync(join(projectDir, "index.html"), "B");
  await other.claim({ kind: "person", name: "You" }, "Moved Title", ["index.html"]);
  await other.close();

  const first = await held.state();
  expect(await held.state()).toEqual(first);
  expect(first).toMatchObject({ state: "free" });
  const view = first?.state === "free" ? first.view : null;
  const again = await held.state();
  expect(again?.state === "free" && again.view).toBe(view);

  const writer = await openProjectHistory({ projectDir, historyRoot });
  writeFileSync(join(projectDir, "index.html"), "C");
  await writer.claim({ kind: "person", name: "You" }, "Moved Again", ["index.html"]);
  await writer.close();
  const changed = await held.state();
  expect(changed?.state === "free" && changed.view).not.toBe(view);
});

it("opens without waiting for a holder it has just seen", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["performance"] });
  const waits: Array<number | undefined> = [];
  const held = createHeldHistory({
    projectDir,
    historyRoot,
    openHistory: (options) => {
      waits.push(options.ownerWaitMs);
      return openProjectHistory(options);
    },
  });
  const other = await openProjectHistory({ projectDir, historyRoot });
  cleanup.push(() => other.close());
  expect(await held.state()).toEqual({ state: "held" });
  vi.advanceTimersByTime(60_000);
  expect(await held.get()).toBe(HISTORY_HELD_ELSEWHERE);
  expect(waits).toEqual([0]);
});

async function heldByThisProcess() {
  vi.useFakeTimers({ toFake: ["performance"] });
  const other = await openProjectHistory({ projectDir, historyRoot });
  cleanup.push(() => other.close());
  const held = createHeldHistory({ projectDir, historyRoot });
  cleanup.push(() => held.close());
  expect(await held.state()).toEqual({ state: "held" });
  const lock = join((await recordedHistoryDir(projectDir, historyRoot)) ?? "", "owner.pid");
  const startNoLongerMatches = (pid = process.pid) => {
    writeFileSync(lock, String(pid));
    writeFileSync(`${lock}.start`, `${pid}\nThu Jan  1 00:00:00 1970`);
  };
  return { held, startNoLongerMatches };
}

it.skipIf(platform === "win32" || ownStart === null)(
  "trusts a holder's pid for 30 s, then finds its pid now runs another process",
  async () => {
    const { held, startNoLongerMatches } = await heldByThisProcess();
    startNoLongerMatches();
    vi.advanceTimersByTime(29_999);
    expect(await held.state()).toEqual({ state: "held" });
    expect(await held.get()).toBe(HISTORY_HELD_ELSEWHERE);
    vi.advanceTimersByTime(1);
    expect(await held.state()).toMatchObject({ state: "free" });
  },
);

it.skipIf(platform === "win32" || ownStart === null)(
  "judges a lock that names another live pid within the 30 s",
  async () => {
    const { held, startNoLongerMatches } = await heldByThisProcess();
    startNoLongerMatches(process.ppid);
    expect(await held.state()).toMatchObject({ state: "free" });
  },
);

async function savedAtB() {
  const other = await openProjectHistory({ projectDir, historyRoot });
  writeFileSync(join(projectDir, "index.html"), "B");
  await other.claim({ kind: "person", name: "You" }, "Moved Title", ["index.html"]);
  await other.close();
  const held = createHeldHistory({ projectDir, historyRoot });
  cleanup.push(() => held.close());
  return held;
}

const opened = async (held: ReturnType<typeof createHeldHistory>) => {
  const found = await held.state();
  return found?.state === "open" ? found.history : null;
};

it("does not open the history for a late event about a file the saved log already has", async () => {
  const held = await savedAtB();
  held.noteChange(join(projectDir, "index.html"));
  await new Promise((settle) => setTimeout(settle, 300));
  expect(await held.state()).toMatchObject({ state: "free" });
});

it("opens the history for an outside edit a free tab sees, and records each edit after it one by one", async () => {
  const held = await savedAtB();
  writeFileSync(join(projectDir, "index.html"), "C");
  held.noteChange(join(projectDir, "index.html"));
  await vi.waitFor(async () => expect(await opened(held)).not.toBeNull());
  await vi.waitFor(async () => expect((await opened(held))?.list()).toHaveLength(2));

  writeFileSync(join(projectDir, "index.html"), "D");
  held.noteChange(join(projectDir, "index.html"));
  await vi.waitFor(async () => expect((await opened(held))?.list()).toHaveLength(3), {
    timeout: 5_000,
  });
});

it("answers held, not no history, while an open is still waiting on another app's lock", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const other = await openProjectHistory({ projectDir, historyRoot });
  cleanup.push(() => other.close());
  const held = createHeldHistory({
    projectDir,
    historyRoot,
    openHistory: (options) => openProjectHistory({ ...options, ownerWaitMs: 400 }),
  });
  const opening = held.get();
  await new Promise((settle) => setTimeout(settle, 100));

  expect(await held.state()).toEqual({ state: "held" });
  expect(await opening).toBe(HISTORY_HELD_ELSEWHERE);
});

it("does not open the history for a change to a file it never records", async () => {
  const held = await savedAtB();
  writeFileSync(join(projectDir, ".DS_Store"), "noise");
  writeFileSync(join(projectDir, ".env"), "KEY=1");
  held.noteChange(join(projectDir, ".DS_Store"));
  held.noteChange(join(projectDir, ".env"));
  await new Promise((settle) => setTimeout(settle, 300));
  expect(await held.state()).toMatchObject({ state: "free" });
});

it("records outside edits in the new project's history once the folder is replaced", async () => {
  const held = createHeldHistory({ projectDir, historyRoot });
  cleanup.push(() => held.close());
  const first = await held.get();
  expect(first).not.toBe(HISTORY_HELD_ELSEWHERE);
  rmSync(join(projectDir, ".hyperframes"), { recursive: true, force: true });

  writeFileSync(join(projectDir, "index.html"), "B");
  await held.noteChange(join(projectDir, "index.html"));
  writeFileSync(join(projectDir, "index.html"), "C");
  await held.noteChange(join(projectDir, "index.html"));

  await vi.waitFor(async () => expect(await opened(held)).not.toBe(first));
  await vi.waitFor(async () => expect((await opened(held))?.list()).toHaveLength(1), {
    timeout: 5_000,
  });
});

it("leaves the lock free after close, however soon an outside edit's event came before it", async () => {
  const held = await savedAtB();
  writeFileSync(join(projectDir, "index.html"), "C");
  held.noteChange(join(projectDir, "index.html"));
  await held.close();
  await new Promise((settle) => setTimeout(settle, 350));

  const next = await openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 0 });
  await next.close();
});

it.skipIf(platform === "win32")(
  "shows a folder name's control and direction characters as escapes when the history cannot open",
  async () => {
    const named = join(projectDir, "film\u001b]0;title\u0007\u009b31m\u202egnp");
    mkdirSync(join(named, ".hyperframes"), { recursive: true });
    writeFileSync(join(named, ".hyperframes", "history-id"), "not an id");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const held = createHeldHistory({ projectDir: named, historyRoot });
    cleanup.push(() => held.close());

    expect(await held.get()).toBeNull();

    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]);
    expect(line).toContain("history is off for film\\x1b]0;title\\x07\\x9b31m\\u202egnp: ");
    expect(line).not.toMatch(/[\p{Cc}\u2028-\u202e\u2066-\u2069]/u);
  },
);
