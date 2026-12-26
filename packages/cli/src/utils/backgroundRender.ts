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

type Exit = { code: number | null; signal: string | null; stoppedBy?: NodeJS.Signals };

/** How the child ended within the wait, or null while it still runs. */
function earlyExit(child: ChildProcess, waitMs: number): Promise<Exit | null> {
  let stoppedBy: NodeJS.Signals | undefined;
  return new Promise((resolve, reject) => {
    const release = () => {
      clearTimeout(timer);
      process.off("SIGINT", stop).off("SIGTERM", stop);
    };
    // Nobody knows the process id yet, so Ctrl+C here has to stop the render too.
    const stop = (signal: NodeJS.Signals) => {
      stoppedBy = signal;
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
    child.once("exit", (code, signal) => settle({ code, signal, stoppedBy }));
  });
}

/** Runs `node <argv>` as a render that outlives this process and logs to the project. */
export async function startBackgroundRender(
  argv: string[],
  projectDir: string,
  startedAt = new Date(),
  waitMs = 3_000,
): Promise<{ pid: number; logPath: string; finished: boolean }> {
  const folder = recordFolder(projectDir, "renders");
  if (!folder) {
    throw new Error(
      `Its log needs the folder ${join(projectDir, ".hyperframes", "renders")}, which is a link, a file or not writable`,
    );
  }
  const logTime = startedAt.toISOString().replace(/[:.]/g, "-");
  const logPath = join(folder, `${logTime}-${process.pid}.log`);
  const logFd = openSync(logPath, "ax", 0o600);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, backgroundRenderArgs(argv), {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...projectEnvForChild(),
        HYPERFRAMES_RENDER_DETACHED: "1",
        HYPERFRAMES_RENDER_STARTED_AT: String(startedAt.getTime()),
      },
    });
    // The launcher may be killed before it prints this.
    if (child.pid)
      writeSync(logFd, `Process ${child.pid}, stopped with: ${stopRenderCommand(child.pid)}\n`);
  } finally {
    closeSync(logFd);
  }
  const exit = await earlyExit(child, waitMs);
  if (exit?.stoppedBy && exit.code !== 0) {
    throw new CliRuntimeError(`The render was stopped; see ${logPath}`, {
      exitCode: exit.stoppedBy === "SIGINT" ? 130 : 143,
      code: "background_render_stopped",
    });
  }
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
