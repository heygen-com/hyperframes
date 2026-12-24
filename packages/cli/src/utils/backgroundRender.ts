import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { logTail } from "../commands/previewLifecycle.js";
import { CliRuntimeError } from "./commandResult.js";
import { projectEnvForChild } from "./dotEnv.js";
import { terminateProcessTree, windowsProcessTreeKillArgs } from "./processTree.js";
import { recordFolder } from "./projectRecords.js";

const LOG_TAIL_LINES = 15;

export function backgroundRenderArgs(argv: string[]): string[] {
  return argv.filter((arg) => !/^--(background|json)(=|$)/.test(arg));
}

export const stopRenderCommand = (pid: number): string =>
  process.platform === "win32"
    ? `taskkill ${windowsProcessTreeKillArgs(pid).join(" ")}`
    : `kill ${pid}`;

type Exit = { code: number | null; signal: string | null };

/** How the child ended within the wait, or null while it still runs. */
function earlyExit(child: ChildProcess, waitMs: number): Promise<Exit | null> {
  return new Promise((resolve, reject) => {
    const release = () => {
      clearTimeout(timer);
      process.off("SIGINT", stop).off("SIGTERM", stop);
    };
    // Nobody knows the process id yet, so Ctrl+C here has to stop the render too.
    const stop = () => {
      clearTimeout(timer);
      if (process.platform === "win32" && child.pid) {
        void terminateProcessTree(child.pid, { child }).catch(() => undefined);
      } else child.kill("SIGTERM");
    };
    const settle = (exit: Exit | null) => {
      release();
      resolve(exit);
    };
    const timer = setTimeout(() => settle(null), waitMs);
    process.once("SIGINT", stop).once("SIGTERM", stop);
    child.once("error", (error) => {
      release();
      reject(error);
    });
    child.once("exit", (code, signal) => settle({ code, signal }));
  });
}

/** Runs `node <argv>` as a render that outlives this process and logs to the project. */
export async function startBackgroundRender(
  argv: string[],
  projectDir: string,
  waitMs = 3_000,
): Promise<{ pid: number; logPath: string; finished: boolean }> {
  const folder = recordFolder(projectDir, "renders");
  if (!folder) {
    throw new Error(
      `Its log needs the folder ${join(projectDir, ".hyperframes", "renders")}, which is a link, a file or not writable`,
    );
  }
  const logPath = join(folder, `${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
  const logFd = openSync(logPath, "ax", 0o600);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, backgroundRenderArgs(argv), {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...projectEnvForChild(), HYPERFRAMES_RENDER_DETACHED: "1" },
    });
    // The launcher may be killed before it prints this.
    if (child.pid)
      writeSync(logFd, `Process ${child.pid}, stopped with: ${stopRenderCommand(child.pid)}\n`);
  } finally {
    closeSync(logFd);
  }
  const exit = await earlyExit(child, waitMs);
  if (!child.pid || (exit && exit.code !== 0)) {
    const how = exit?.signal ? `signal ${exit.signal}` : `exit code ${exit?.code}`;
    throw new CliRuntimeError(
      `It ended with ${how}; see ${logPath}${logTail(logPath, LOG_TAIL_LINES)}`,
      { exitCode: exit?.code ?? 1 },
    );
  }
  child.unref();
  return { pid: child.pid, logPath, finished: exit !== null };
}
