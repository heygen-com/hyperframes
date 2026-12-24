import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { logTail } from "../commands/previewLifecycle.js";
import { projectEnvForChild } from "./dotEnv.js";
import { windowsProcessTreeKillArgs } from "./processTree.js";
import { recordFolder } from "./projectRecords.js";

const EARLY_EXIT_MS = 3_000;

export function backgroundRenderArgs(argv: string[]): string[] {
  return argv.filter((arg) => !/^--(background|json)(=|$)/.test(arg));
}

export const stopRenderCommand = (pid: number): string =>
  process.platform === "win32"
    ? `taskkill ${windowsProcessTreeKillArgs(pid).join(" ")}`
    : `kill ${pid}`;

/** How the child ended within the wait ("" for success), or null while it still runs. */
function earlyExit(child: ChildProcess): Promise<string | null> {
  return new Promise((resolve, reject) => {
    // Nobody knows the process id yet, so Ctrl+C here has to stop the render too.
    const stop = () => {
      clearTimeout(timer);
      child.kill("SIGTERM");
    };
    const settle = (exit: string | null) => {
      clearTimeout(timer);
      process.off("SIGINT", stop).off("SIGTERM", stop);
      resolve(exit);
    };
    const timer = setTimeout(() => settle(null), EARLY_EXIT_MS);
    process.once("SIGINT", stop).once("SIGTERM", stop);
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      settle(code === 0 ? "" : signal ? `signal ${signal}` : `exit code ${code}`),
    );
  });
}

/** Runs `node <argv>` as a render that outlives this process and logs to the project. */
export async function startBackgroundRender(
  argv: string[],
  projectDir: string,
): Promise<{ pid: number; logPath: string; finished: boolean }> {
  const folder = recordFolder(projectDir, "renders");
  if (!folder) {
    throw new Error(
      `Its log needs the folder ${join(projectDir, ".hyperframes", "renders")}, which is a link, a file or not writable`,
    );
  }
  const logPath = join(folder, `${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
  const logFd = openSync(logPath, "wx", 0o600);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, backgroundRenderArgs(argv), {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...projectEnvForChild(), HYPERFRAMES_RENDER_DETACHED: "1" },
    });
  } finally {
    closeSync(logFd);
  }
  const exit = await earlyExit(child);
  if (exit || !child.pid) {
    throw new Error(`It ended with ${exit}; see ${logPath}${logTail(logPath)}`);
  }
  child.unref();
  return { pid: child.pid, logPath, finished: exit !== null };
}
