import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HISTORY_HELD_ELSEWHERE,
  openProjectHistory,
  type ProjectHistory,
} from "@hyperframes/studio-server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPreviewHistory, type PreviewHistory } from "./previewHistory.js";

const lockRead = vi.hoisted(() => {
  const state = { hold: null as Promise<void> | null, paused: false };
  type Promises = typeof import("node:fs/promises");
  const pausing = async (importOriginal: () => Promise<Promises>) => {
    const actual = await importOriginal();
    const open: Promises["open"] = async (path, ...rest) => {
      const wait = String(path).endsWith("owner.pid") ? state.hold : null;
      if (wait) {
        state.hold = null;
        state.paused = true;
        await wait;
      }
      return actual.open(path, ...rest);
    };
    return { ...actual, open, default: { ...actual, open } };
  };
  return { state, pausing };
});
// The history engine reads the lock through either name, by the build the test runs against.
vi.mock("node:fs/promises", lockRead.pausing);
vi.mock("fs/promises", lockRead.pausing);
const names = lockRead.state;

const url = "http://127.0.0.1:4001/api/projects/p/history";
const cleanup: Array<() => unknown> = [];
let projectDir: string;
let historyRoot: string;
let preview: PreviewHistory;
let opens: Array<number | undefined>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const root = mkdtempSync(join(tmpdir(), "hf-preview-holder-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  projectDir = mkdtempSync(join(root, "project-"));
  historyRoot = join(root, "history");
  writeFileSync(file(), "A");
  opens = [];
  preview = createPreviewHistory({
    projectDir,
    historyRoot,
    ownerUrl: () => url,
    openHistory: (options) => {
      opens.push(options.ownerWaitMs);
      return openProjectHistory(options);
    },
  });
  cleanup.push(() => preview.close());
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  names.hold = null;
  names.paused = false;
  for (const step of cleanup.splice(0).reverse()) await step();
});

const file = () => join(projectDir, "index.html");
const pass = (ms: number) => vi.advanceTimersByTime(ms);
const untilAsked = () => new Promise((settle) => setImmediate(settle));
const lockOf = (projectId: string) => join(historyRoot, projectId, "owner.pid");
const release = (historyId: string, holderPid = process.pid) =>
  preview.release({ historyId, holderPid });

async function ours(): Promise<ProjectHistory> {
  const history = await preview.get();
  if (!history || history === HISTORY_HELD_ELSEWHERE) throw new Error("the preview has no history");
  return history;
}

async function otherApp(): Promise<ProjectHistory> {
  const history = await openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 0 });
  cleanup.push(() => history.close());
  return history;
}

function pidReused(projectId: string): void {
  const claim = join(historyRoot, projectId, "owner.claim");
  const [holder] = readdirSync(claim);
  if (!holder) throw new Error("nobody holds the history");
  for (const record of [`${lockOf(projectId)}.start`, join(claim, holder, "token.start")]) {
    const [head] = readFileSync(record, "utf-8").split("\n");
    writeFileSync(record, `${head}\n1000000000000`);
  }
}

it.each(["get", "noteChange"] as const)(
  "does not hand the history over while a %s still checks the last holder, so it never opens a second history",
  async (call) => {
    const other = await otherApp();
    expect(await preview.state()).toEqual({ state: "held" });
    let resume = () => {};
    names.hold = new Promise<void>((done) => (resume = done));
    const first = call === "get" ? preview.get() : preview.noteChange(file());
    await vi.waitFor(() => expect(names.paused).toBe(true));
    await other.close();
    const history = await ours();

    const answer = release(history.projectId);
    await untilAsked();
    pass(5_000);
    expect(await answer).toEqual({ outcome: "busy", reason: "requests" });
    writeFileSync(file(), "C");
    resume();
    await first;

    expect(await release(history.projectId)).toMatchObject({ outcome: "released" });
    expect(existsSync(lockOf(history.projectId))).toBe(false);
    expect(opens).toHaveLength(1);
    await otherApp();
  },
);

it("judges the app it handed the history to by its pid for 30 s, then by its start time, which shows the pid was reused", async () => {
  const { projectId } = await ours();
  await release(projectId);
  await otherApp();
  pass(16_000);
  expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
  pidReused(projectId);
  pass(29_999);
  expect(await preview.get()).toBe(HISTORY_HELD_ELSEWHERE);
  pass(1);
  expect((await ours()).projectId).toBe(projectId);
});

it("keeps waiting for the lock as usual when a request naming another holder came while its history was open", async () => {
  const history = await ours();
  expect(await release(history.projectId, process.pid + 1)).toEqual({
    outcome: "not_holder",
    reclaims: false,
  });
  vi.spyOn(history, "replacedNow").mockResolvedValueOnce(true);
  expect((await ours()).projectId).toBe(history.projectId);
  expect(opens).toEqual([undefined, undefined]);
});

async function handedToThisProcess() {
  const history = await preview.get();
  if (!history || history === HISTORY_HELD_ELSEWHERE) throw new Error("the preview has no history");
  const { projectId } = history;
  expect(await preview.release({ historyId: projectId, holderPid: process.pid })).toMatchObject({
    outcome: "released",
  });
  const other = await openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 0 });
  cleanup.push(() => other.close());
  vi.advanceTimersByTime(15_000);
  expect(await preview.state()).toEqual({ state: "held" });
  const lock = join(historyRoot, projectId, "owner.pid");
  return (pid = process.pid) => {
    writeFileSync(lock, String(pid));
    writeFileSync(`${lock}.start`, `${pid}\nThu Jan  1 00:00:00 1970`);
  };
}

it.skipIf(process.platform === "win32")(
  "trusts the next holder's pid for 30 s after the reservation, then finds its pid now runs another process",
  async () => {
    const startNoLongerMatches = await handedToThisProcess();
    startNoLongerMatches();
    vi.advanceTimersByTime(29_999);
    expect(await preview.state()).toEqual({ state: "held" });
    vi.advanceTimersByTime(1);
    expect(await preview.state()).toMatchObject({ state: "free" });
  },
);

it.skipIf(process.platform === "win32")(
  "judges a lock that names another live pid within the 30 s",
  async () => {
    const startNoLongerMatches = await handedToThisProcess();
    startNoLongerMatches(process.ppid);
    expect(await preview.state()).toMatchObject({ state: "free" });
  },
);
