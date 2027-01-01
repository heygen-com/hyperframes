import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { hyperframesConfigDir } from "./configDir.js";

/** One file per live CLI process, named by pid; the background installer waits until none is alive. */
export const runningDir = () => hyperframesConfigDir("running");
const RUNNING_HEARTBEAT_MS = 30_000;
export const RUNNING_STALE_MS = 10 * 60_000;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid exists but belongs to another user.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function pruneExitedClis(dir: string, own: string): void {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === own) continue;
    const file = join(dir, name);
    try {
      const pid = Number(name);
      const beating = Date.now() - statSync(file).mtimeMs <= RUNNING_STALE_MS;
      // A live pid whose file stopped beating is a reused pid, not a CLI.
      if (Number.isInteger(pid) && pid > 0 && isAlive(pid) && beating) continue;
      unlinkSync(file);
    } catch {
      /* another CLI removed it first */
    }
  }
}

const STARTED = `started ${performance.timeOrigin}`;

/** When the CLI process `pid` started, as it says itself; null for any other process. */
export function runningCliStart(pid: number, dir: string = runningDir()): string | null {
  let file: number | undefined;
  try {
    file = openSync(join(dir, String(pid)), "r");
    const beating = Date.now() - fstatSync(file).mtimeMs <= 3 * RUNNING_HEARTBEAT_MS;
    const start = readFileSync(file, "utf8");
    return beating && isAlive(pid) && start.startsWith("started ") ? start : null;
  } catch {
    return null;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

/** Writes the same words over themselves, never an empty file first: another process may read it at any time. */
function beat(dir: string, file: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const own = openSync(file, constants.O_WRONLY | constants.O_CREAT, 0o600);
  try {
    writeFileSync(own, STARTED);
  } finally {
    closeSync(own);
  }
}

let registered = false;

/** Whether this process is on record as running, so an installer would wait for it to exit. */
export const registeredAsRunning = (): boolean => registered;

/** Mark this process as running until it exits. Never throws: false when the record cannot be written. */
export function registerRunningCli(
  dir: string = runningDir(),
  heartbeatMs: number = RUNNING_HEARTBEAT_MS,
): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, String(process.pid));
    writeFileSync(file, STARTED, { mode: 0o600 });
    pruneExitedClis(dir, String(process.pid));
    const heartbeat = setInterval(() => {
      try {
        beat(dir, file);
      } catch {
        /* best-effort */
      }
    }, heartbeatMs);
    heartbeat.unref();
    process.on("exit", () => {
      clearInterval(heartbeat);
      try {
        unlinkSync(file);
      } catch {
        /* already gone */
      }
    });
    registered = true;
  } catch {
    registered = false;
  }
  return registered;
}
