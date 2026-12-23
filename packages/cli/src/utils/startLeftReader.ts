import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hyperframesOwnerArgs } from "@hyperframes/core/browser-marker";
import { recordedHistoryDir } from "@hyperframes/studio-server/history";
import { alive } from "./projectLock.js";

const COMMAND_FILE = "command.pid";
const asked = new Set<string>();

/** Whether the last command that left files in the history at `home` still runs. */
export function commandStillRuns(home: string): boolean {
  try {
    const pid = Number(readFileSync(join(home, COMMAND_FILE), "utf8"));
    return Number.isInteger(pid) && pid > 0 && alive(pid);
  } catch {
    return false;
  }
}

/** Once this command is over, a process of its own reads the large files it left. */
export async function startLeftReader(projectDir: string, historyRoot: string): Promise<void> {
  const entry = join(dirname(fileURLToPath(import.meta.url)), "leftReader.js");
  const { CI, HYPERFRAMES_NO_WARM_CHECK } = process.env;
  const mayLeaveProcess = !CI && HYPERFRAMES_NO_WARM_CHECK !== "1";
  if (!mayLeaveProcess || !existsSync(entry) || asked.has(projectDir)) return;
  asked.add(projectDir);
  const home = await recordedHistoryDir(projectDir, historyRoot);
  if (home) writeFileSync(join(home, COMMAND_FILE), String(process.pid));
  process.once("exit", (code) => {
    if (code >= 128) return;
    spawn(process.execPath, [entry, ...hyperframesOwnerArgs(process.env), projectDir], {
      cwd: homedir(),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
  });
}
