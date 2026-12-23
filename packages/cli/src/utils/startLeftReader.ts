import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hyperframesOwnerArgs } from "@hyperframes/core/browser-marker";
import { recordedHistoryDir } from "@hyperframes/studio-server/history";
import { alive } from "./projectLock.js";

const commandsAt = (home: string) => join(home, "commands");
const asked = new Set<string>();
const isRunning = (pid: string) => Number(pid) > 0 && alive(Number(pid));

/** Several commands can run at once, so each has a file of its own. */
export function commandStarts(home: string, pid = process.pid): () => void {
  const file = join(commandsAt(home), String(pid));
  mkdirSync(commandsAt(home), { recursive: true });
  // A killed command leaves its file, and its number goes to another process one day.
  for (const old of readdirSync(commandsAt(home)))
    if (!isRunning(old)) rmSync(join(commandsAt(home), old), { recursive: true, force: true });
  writeFileSync(file, "");
  return () => rmSync(file, { force: true });
}

/** Whether any command that left files in the history at `home` still runs. */
export function commandStillRuns(home: string): boolean {
  try {
    return readdirSync(commandsAt(home)).some(isRunning);
  } catch {
    return false;
  }
}

/** Not on Windows yet: how a process that outlives its command behaves there is not tested. */
export function mayLeaveReader(platform: NodeJS.Platform = process.platform): boolean {
  const { CI, HYPERFRAMES_NO_WARM_CHECK } = process.env;
  return platform !== "win32" && !CI && HYPERFRAMES_NO_WARM_CHECK !== "1";
}

/** Once this command is over, a process of its own reads the large files it left. */
export async function startLeftReader(projectDir: string, historyRoot: string): Promise<void> {
  const entry = join(dirname(fileURLToPath(import.meta.url)), "leftReader.js");
  if (!mayLeaveReader() || !existsSync(entry) || asked.has(projectDir)) return;
  asked.add(projectDir);
  const home = await recordedHistoryDir(projectDir, historyRoot);
  if (!home) return;
  const commandEnds = commandStarts(home);
  process.once("exit", (code) => {
    commandEnds();
    if (code >= 128) return;
    spawn(process.execPath, [entry, ...hyperframesOwnerArgs(process.env), projectDir], {
      cwd: homedir(),
      detached: true,
      stdio: "ignore",
    }).unref();
  });
}
