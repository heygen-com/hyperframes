import { execFile } from "node:child_process";
import fs, { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { terminalText } from "@hyperframes/core/terminal-text";
import { withFileLock } from "./media-use/lib/config-lock.mjs";

// The detached installer: waits until no CLI in `runningDir` is alive, then installs with execFile (no shell) and
// records completedUpdate under the settings lock. Started by utils/autoUpdate.ts.
export interface InstallerOptions {
  cwd: string;
  configFile: string;
  version: string;
  bin: string;
  args: readonly string[];
  runningDir: string;
  pollMs: number;
  maxWaitMs: number;
  /** A pid or install-lock file not touched for this long belongs to a dead process. */
  staleMs: number;
}

const options = JSON.parse(process.argv[2] ?? "") as InstallerOptions;
const CFG = options.configFile;
const TMP = `${CFG}.tmp`;
const INSTALL_LOCK = `${CFG}.install-lock`;
const withLock = (task: () => void) => {
  try {
    withFileLock(`${CFG}.lock`, fs, task);
  } catch {}
};
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return codeOf(e) === "EPERM";
  }
};
// Stale = no heartbeat for staleMs on this process's own clock, which stops while the machine sleeps.
const seen = new Map<string, { mtime: number; at: number }>();
const mono = () => Number(process.hrtime.bigint() / 1000000n);
const observe = (file: string) => {
  let mtime: number;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return "stale";
  }
  const prev = seen.get(file);
  if (prev && prev.mtime === mtime) return mono() - prev.at >= options.staleMs ? "stale" : "quiet";
  seen.set(file, { mtime, at: mono() });
  return prev ? "beating" : "quiet";
};
const touch = (file: string) => {
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
  } catch {}
};
const running = () => {
  let names: string[] = [];
  try {
    names = fs.readdirSync(options.runningDir);
  } catch {}
  return names.filter((name) => {
    const pid = Number(name);
    const file = join(options.runningDir, name);
    if (Number.isInteger(pid) && pid > 0 && alive(pid) && observe(file) !== "stale") return true;
    try {
      fs.unlinkSync(file);
    } catch {}
    return false;
  });
};
let lockBeat: ReturnType<typeof setInterval> | undefined;
const ownsLock = () => {
  try {
    return Number(readFileSync(INSTALL_LOCK, "utf-8")) === process.pid;
  } catch {
    return false;
  }
};
// Under the settings lock, so two installers launched together cannot both take it over.
const tryLock = () => {
  let result = "stuck" as "stuck" | "taken" | "quiet" | "beating" | "stale";
  withLock(() => {
    let owner = NaN;
    try {
      owner = Number(readFileSync(INSTALL_LOCK, "utf-8"));
    } catch {}
    const state =
      Number.isInteger(owner) && owner > 0 && alive(owner) ? observe(INSTALL_LOCK) : "stale";
    if (state !== "stale") {
      result = state;
      return;
    }
    writeFileSync(INSTALL_LOCK, String(process.pid));
    result = "taken";
  });
  return result;
};
const releaseInstallLock = () => {
  clearInterval(lockBeat);
  if (ownsLock()) {
    try {
      fs.unlinkSync(INSTALL_LOCK);
    } catch {}
  }
};
const install = () =>
  execFile(
    options.bin,
    [...options.args],
    { cwd: options.cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    (err, _stdout, stderr) => {
      withLock(() => {
        let cfg: Record<string, unknown> = {};
        try {
          cfg = JSON.parse(readFileSync(CFG, "utf-8"));
        } catch (e) {
          if (codeOf(e) !== "ENOENT") return;
        }
        cfg.completedUpdate = {
          version: options.version,
          ok: !err,
          finishedAt: new Date().toISOString(),
          ...(err ? { error: String(stderr || err.message || "install failed").slice(-400) } : {}),
        };
        delete cfg.pendingUpdate;
        try {
          writeFileSync(TMP, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
          renameSync(TMP, CFG);
        } catch {}
      });
      releaseInstallLock();
    },
  );
const started = Date.now();
let lastPoll = Date.now();
const waitThenInstall = (): unknown => {
  if (!ownsLock()) return releaseInstallLock();
  // A long gap between polls means the machine slept: watch every file afresh.
  if (Date.now() - lastPoll > options.pollMs * 5) seen.clear();
  lastPoll = Date.now();
  if (running().length === 0) return install();
  if (Date.now() - started > options.maxWaitMs) {
    console.log(
      `[wait] gave up on ${terminalText(options.version)}: a hyperframes process is still running`,
    );
    return releaseInstallLock();
  }
  setTimeout(waitThenInstall, options.pollMs);
};
const acquire = (): unknown => {
  const result = tryLock();
  if (result === "taken") {
    lockBeat = setInterval(() => ownsLock() && touch(INSTALL_LOCK), options.pollMs);
    return waitThenInstall();
  }
  if (result === "quiet") return setTimeout(acquire, options.pollMs);
  console.log(
    result === "beating"
      ? `[wait] another installer is already waiting; leaving ${terminalText(options.version)} to it`
      : `[wait] settings lock busy; ${terminalText(options.version)} left for the next run`,
  );
};
acquire();
