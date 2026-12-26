import {
  execFile,
  execFileSync,
  type ChildProcess,
  type ExecFileSyncOptions,
} from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function testProcessIsAlive(pid: number): boolean {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(") ") + 2)[0];
      return state !== "Z" && state !== "X";
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function warmTestExecutable(
  file: string,
  args: readonly string[],
  options: ExecFileSyncOptions = {},
): void {
  execFileSync(file, args, { windowsHide: true, timeout: 120_000, ...options });
}

export async function waitForTestCondition(
  check: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`Condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface TableEntry {
  parent: number;
  name: string;
  started?: bigint;
}

export interface OwnedTestProcess {
  pid: number;
  started?: bigint;
}

type OwnedTestTarget = number | OwnedTestProcess;

interface StopTestProcessDeps {
  readTable?: () => Promise<Map<number, TableEntry> | null>;
  isAlive?: (pid: number) => boolean;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  timeoutMs?: number;
}

const WINDOWS_TABLE =
  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2} {3}' -f " +
  "$_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToFileTimeUtc(), $_.Name }";

async function processTable(): Promise<Map<number, TableEntry> | null> {
  const table = new Map<number, TableEntry>();
  if (process.platform === "linux") {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
        table.set(Number(name), {
          parent: Number(fields[1]),
          name: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")),
          started: fields[19] ? BigInt(fields[19]) : undefined,
        });
      } catch {}
    }
    return table;
  }
  try {
    const { stdout } =
      process.platform === "win32"
        ? await execFileAsync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TABLE],
            {
              encoding: "utf8",
              timeout: 10_000,
              windowsHide: true,
            },
          )
        : await execFileAsync("ps", ["-A", "-o", "pid=,ppid=,comm="], {
            encoding: "utf8",
            timeout: 10_000,
          });
    return parseProcessListing(stdout, process.platform === "win32");
  } catch {
    return null;
  }
}

export function parseProcessListing(listing: string, withStart: boolean): Map<number, TableEntry> {
  const table = new Map<number, TableEntry>();
  for (const line of listing.split("\n")) {
    const fields = line.trim().split(/\s+/);
    const started = withStart ? BigInt(fields.splice(2, 1)[0] ?? 0) : undefined;
    const [pid, parent, ...name] = fields;
    if (Number(pid) > 0) {
      table.set(Number(pid), { parent: Number(parent), name: name.join(" "), started });
    }
  }
  return table;
}

export function ownedDescendants(table: Map<number, TableEntry>, parentPid: number): number[] {
  const owned = new Set([parentPid]);
  for (const pid of owned) {
    const parentStart = table.get(pid)?.started;
    for (const [child, entry] of table) {
      const unownedWindowsOrphan =
        entry.started !== undefined && (parentStart === undefined || entry.started < parentStart);
      if (entry.parent === pid && !unownedWindowsOrphan) owned.add(child);
    }
  }
  owned.delete(parentPid);
  return [...owned];
}

export async function testOwnedDescendants(
  parentPid: number,
  named?: RegExp,
): Promise<OwnedTestProcess[]> {
  const table = await processTable();
  if (!table) return [];
  return ownedDescendants(table, parentPid)
    .filter((pid) => !named || named.test(table.get(pid)?.name ?? ""))
    .map((pid) => ({ pid, started: table.get(pid)?.started }));
}

export async function testOwnedProcess(pid: number): Promise<OwnedTestProcess> {
  return { pid, started: (await processTable())?.get(pid)?.started };
}

export async function testProcessDescendants(parentPid: number, named?: RegExp): Promise<number[]> {
  return (await testOwnedDescendants(parentPid, named)).map((entry) => entry.pid);
}

export function liveOwnedPids(
  table: Map<number, TableEntry> | null,
  targets: readonly OwnedTestTarget[],
  isAlive: (pid: number) => boolean = testProcessIsAlive,
): number[] {
  const live = new Set<number>();
  for (const target of targets) {
    if (typeof target === "number") {
      if (isAlive(target)) live.add(target);
      continue;
    }
    if (target.started === undefined) {
      if (isAlive(target.pid)) live.add(target.pid);
      continue;
    }
    const entry = table?.get(target.pid);
    if (entry && entry.started === target.started && isAlive(target.pid)) {
      live.add(target.pid);
    }
  }
  return [...live];
}

export async function testOwnedProcessesGone(
  targets: readonly OwnedTestTarget[],
): Promise<boolean> {
  const needsTable = targets.some(
    (target) => typeof target !== "number" && target.started !== undefined,
  );
  const table = needsTable ? await processTable() : null;
  if (needsTable && table === null) return false;
  return liveOwnedPids(table, targets).length === 0;
}

export async function stopTestProcesses(
  root: ChildProcess,
  ownedPids: readonly OwnedTestTarget[],
  deps: StopTestProcessDeps = {},
): Promise<void> {
  const readTable = deps.readTable ?? processTable;
  const isAlive = deps.isAlive ?? testProcessIsAlive;
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const rootExited = () => root.exitCode !== null || root.signalCode !== null;
  if (!rootExited()) {
    root.kill("SIGTERM");
    await waitForTestCondition(rootExited, timeoutMs).catch(() => undefined);
  }
  const needsTable = ownedPids.some(
    (target) => typeof target !== "number" && target.started !== undefined,
  );
  try {
    if (ownedPids.length > 0) {
      let signaled = false;
      await waitForTestCondition(async () => {
        const current = needsTable ? await readTable() : null;
        if (needsTable && current === null) return false;
        const live = liveOwnedPids(current, ownedPids, isAlive);
        if (!signaled) {
          signaled = true;
          for (const pid of live) {
            try {
              kill(pid, "SIGKILL");
            } catch {}
          }
        }
        return live.length === 0;
      }, timeoutMs);
    }
  } finally {
    if (!rootExited()) {
      root.kill("SIGKILL");
      await waitForTestCondition(rootExited, timeoutMs);
    }
  }
}
