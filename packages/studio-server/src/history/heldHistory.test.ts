import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HISTORY_HELD_ELSEWHERE } from "./heldElsewhere";
import { createHeldHistory } from "./heldHistory";
import { openProjectHistory } from "./projectHistory";

const platform = process.platform;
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

it("reads a refusal on the lock file as held however long after the last holder", async () => {
  const { held, refuseNext } = await afterAHolderLetGo();
  vi.advanceTimersByTime(60_000);
  refuseNext(eperm(join(historyRoot, "id", "owner.pid")));
  expect(await held.get()).toBe(HISTORY_HELD_ELSEWHERE);
});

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
