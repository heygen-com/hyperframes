import type { ChildProcess } from "node:child_process";
import { expect, it } from "vitest";
import {
  liveOwnedPids,
  ownedDescendants,
  parseProcessListing,
  stopTestProcesses,
} from "./processTestUtils.js";

const entry = (parent: number, started: bigint) => ({ parent, name: "node.exe", started });

it("does not own a process that started before the parent whose pid it carries", () => {
  const table = new Map([
    [100, entry(1, 50n)],
    [200, entry(100, 60n)],
    [300, entry(100, 10n)],
    [400, entry(300, 70n)],
  ]);
  expect(ownedDescendants(table, 100)).toEqual([200]);
});

it("does not own unrelated processes when a dead Windows parent pid is absent from the table", () => {
  const table = new Map([
    [300, entry(100, 10n)],
    [400, entry(300, 70n)],
  ]);
  expect(ownedDescendants(table, 100)).toEqual([]);
});

it("owns the whole tree where every child started after its parent", () => {
  const table = new Map([
    [100, entry(1, 50n)],
    [200, entry(100, 60n)],
    [300, entry(200, 70n)],
  ]);
  expect(ownedDescendants(table, 100)).toEqual([200, 300]);
});

it("owns children by parent pid alone where no start is listed", () => {
  const table = new Map([
    [100, { parent: 1, name: "node" }],
    [200, { parent: 100, name: "chrome" }],
  ]);
  expect(ownedDescendants(table, 100)).toEqual([200]);
});

it("reads each pid, parent, start and name from a Windows listing", () => {
  const table = parseProcessListing(
    "100 1 639000000000000001 node.exe\n200 100 639000000000000002 chrome-headless-shell.exe\n",
    true,
  );
  expect(table.get(200)).toEqual({
    parent: 100,
    name: "chrome-headless-shell.exe",
    started: 639000000000000002n,
  });
  expect(ownedDescendants(table, 100)).toEqual([200]);
});

it("matches owned targets only while the live table holds the same pid and start time", () => {
  const table = new Map([
    [200, entry(100, 60n)],
    [201, entry(1, 99n)],
  ]);
  expect(
    liveOwnedPids(
      table,
      [
        { pid: 200, started: 60n },
        { pid: 201, started: 60n },
        { pid: 202, started: 60n },
      ],
      () => true,
    ),
  ).toEqual([200]);
  expect(liveOwnedPids(null, [{ pid: 200, started: 60n }], () => true)).toEqual([]);
});

it("stopTestProcesses does not kill a recorded pid that now belongs to a different process", async () => {
  const exitedRoot = { exitCode: 0, signalCode: null, kill: () => true } as unknown as ChildProcess;
  const alive = new Set([200, 201]);
  const killed: number[] = [];
  const table = new Map([
    [200, entry(100, 60n)],
    [201, entry(1, 99n)],
  ]);
  await stopTestProcesses(
    exitedRoot,
    [
      { pid: 200, started: 60n },
      { pid: 201, started: 60n },
    ],
    {
      readTable: () => table,
      isAlive: (pid) => alive.has(pid),
      kill: (pid) => {
        killed.push(pid);
        alive.delete(pid);
        table.delete(pid);
      },
      timeoutMs: 1_000,
    },
  );
  expect(killed).toEqual([200]);
  expect(alive.has(201)).toBe(true);
});

it("stopTestProcesses retries when the process table read transiently fails", async () => {
  const exitedRoot = { exitCode: 0, signalCode: null, kill: () => true } as unknown as ChildProcess;
  const alive = new Set([200]);
  const killed: number[] = [];
  let reads = 0;
  const table = new Map([[200, entry(100, 60n)]]);
  await stopTestProcesses(exitedRoot, [{ pid: 200, started: 60n }], {
    readTable: () => (++reads === 1 ? null : table),
    isAlive: (pid) => alive.has(pid),
    kill: (pid) => {
      killed.push(pid);
      alive.delete(pid);
      table.delete(pid);
    },
    timeoutMs: 1_000,
  });
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(killed).toEqual([200]);
});
