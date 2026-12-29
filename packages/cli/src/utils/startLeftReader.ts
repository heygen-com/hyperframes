import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hyperframesOwnerArgs } from "@hyperframes/core/browser-marker";
import { recordedHistoryDir } from "@hyperframes/studio-server/history";
import { processIdentity } from "./orphanCleanup.js";
import { alive } from "./projectLock.js";

const commandsAt = (home: string) => join(home, "commands");
const asked = new Set<string>();
const registered = new Set<string>();

// `ps` prints times by the caller's zone and language. On Windows the look at a process would start one.
const lookUp = (pid: string) =>
  process.platform === "win32"
    ? null
    : processIdentity(Number(pid), { ...process.env, LC_ALL: "C", TZ: "UTC" });

/** Whether the command that wrote the file runs, not another process under its number. Unknown counts as yes. */
function isRunning(
  home: string,
  pid: string,
  identityOf: (pid: string, written: string) => string | null = lookUp,
): boolean {
  if (!(Number(pid) > 0) || !alive(Number(pid))) return false;
  let written = "";
  try {
    written = readFileSync(join(commandsAt(home), pid), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
  }
  const now = written && identityOf(pid, written);
  return !now || now === written;
}

/** Several commands can run at once, so each has a file of its own. */
export function commandStarts(home: string, pid = process.pid): () => void {
  const file = join(commandsAt(home), String(pid));
  mkdirSync(commandsAt(home), { recursive: true });
  for (const old of readdirSync(commandsAt(home)))
    if (!isRunning(home, old))
      rmSync(join(commandsAt(home), old), { recursive: true, force: true });
  writeFileSync(file, lookUp(String(pid)) ?? "");
  return () => rmSync(file, { force: true });
}

/** Whether any but this one runs. Each is looked up once: outside Linux a look starts `ps`. */
export function commandsStillRun(home: string): () => boolean {
  const known = new Map<string, string | null>();
  const identityOf = (pid: string, written: string) => {
    const key = `${pid} ${written}`;
    if (!known.has(key)) known.set(key, lookUp(pid));
    return known.get(key)!;
  };
  return () => {
    try {
      return readdirSync(commandsAt(home)).some(
        (pid) => pid !== String(process.pid) && isRunning(home, pid, identityOf),
      );
    } catch {
      return false;
    }
  };
}

/** Not on Windows yet: how a process that outlives its command behaves there is not tested. */
export function mayLeaveReader(platform: NodeJS.Platform = process.platform): boolean {
  const { CI, HYPERFRAMES_NO_WARM_CHECK } = process.env;
  return platform !== "win32" && !CI && HYPERFRAMES_NO_WARM_CHECK !== "1";
}

export async function readersRestWhileThisRuns(
  projectDir: string,
  historyRoot: string,
): Promise<void> {
  if (process.platform === "win32") return;
  const home = await recordedHistoryDir(projectDir, historyRoot);
  if (!home || registered.has(home)) return;
  registered.add(home);
  process.once("exit", commandStarts(home));
}

/** Once this command is over, a process of its own reads the large files it left. */
export async function startLeftReader(projectDir: string, historyRoot: string): Promise<void> {
  const entry = join(dirname(fileURLToPath(import.meta.url)), "leftReader.js");
  if (!mayLeaveReader() || !existsSync(entry) || asked.has(projectDir)) return;
  asked.add(projectDir);
  await readersRestWhileThisRuns(projectDir, historyRoot);
  process.once("exit", (code) => {
    if (code >= 128) return;
    spawn(process.execPath, [entry, ...hyperframesOwnerArgs(process.env), projectDir], {
      cwd: homedir(),
      detached: true,
      stdio: "ignore",
    }).unref();
  });
}
