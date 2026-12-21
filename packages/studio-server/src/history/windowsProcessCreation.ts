import { execFile } from "node:child_process";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

const run = promisify(execFile);
const READ_MS = 5_000;
const KEPT_MS = 60_000;
const UNIX_EPOCH_AS_FILETIME_MS = 11_644_473_600_000;

const justAfterOwnCreation = () => Math.ceil(performance.timeOrigin);

export async function windowsCreatedAt(pid: number): Promise<number | null> {
  if (pid === process.pid) return justAfterOwnCreation();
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
    return filetime && Number(BigInt(filetime[0]) / 10_000n) - UNIX_EPOCH_AS_FILETIME_MS;
  } catch {
    return null;
  }
}

type Kept = { lock: string; read: Promise<number | null>; until: number };
const kept = new Map<string, Kept>();

/** A later process with that pid was created later, so a kept answer can only favour the owner. */
export function keptCreatedAt(
  file: string,
  pid: number,
  written: number | null,
): Promise<number | null> {
  const lock = `${pid} ${written}`;
  const known = kept.get(file);
  if (known?.lock === lock && performance.now() < known.until) return known.read;
  const read = windowsCreatedAt(pid);
  kept.set(file, { lock, read, until: performance.now() + KEPT_MS });
  return read;
}
