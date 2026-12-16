import { execFile } from "node:child_process";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

const run = promisify(execFile);
const READ_MS = 5_000;
const UNIX_EPOCH_AS_FILETIME_MS = 11_644_473_600_000;

/** Epoch ms; null where unreadable. */
export type ReadCreation = (pid: number) => Promise<number | null>;

/** This process's own is Node's startup clock: at or after its creation, and free to read. */
export const windowsCreatedAt: ReadCreation = async (pid) => {
  if (pid === process.pid) return Math.ceil(performance.timeOrigin);
  // CreationDate is local time, so one in the hour a clock repeats each autumn is left unread.
  const query =
    `$at = (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate; ` +
    "if (-not [TimeZoneInfo]::Local.IsAmbiguousTime($at)) { $at.ToFileTimeUtc() }";
  try {
    const { stdout } = await run(
      join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", query],
      { encoding: "utf-8", timeout: READ_MS, windowsHide: true },
    );
    const filetime = /^\d+$/.exec(stdout.trim());
    return filetime && Math.floor(Number(filetime[0]) / 10_000) - UNIX_EPOCH_AS_FILETIME_MS;
  } catch {
    return null;
  }
};

/** One read per pid. A later process with that pid was created later, so a kept answer can only favour the owner. */
export function keptCreations(): ReadCreation {
  const reads = new Map<number, Promise<number | null>>();
  return (pid) => {
    const read = reads.get(pid) ?? windowsCreatedAt(pid);
    reads.set(pid, read);
    return read;
  };
}
