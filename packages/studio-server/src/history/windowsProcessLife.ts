import { open } from "node:fs/promises";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";

const HAS_PIPES = process.platform === "win32";
const pipeOf = (pid: number, start: string) => `\\\\.\\pipe\\hyperframes-${pid}-${start}`;

export const ownStart = String(Math.ceil(performance.timeOrigin));

let answering: Promise<boolean> | undefined;

const pipeIsGone = (error: NodeJS.ErrnoException) => error.code === "ENOENT";

/** Opens a pipe Windows closes when this process ends, however it ends. False where none can be opened. */
export function answerWhileAlive(): Promise<boolean> {
  if (!HAS_PIPES) return Promise.resolve(false);
  return (answering ??= new Promise((resolve) => {
    const server = createServer((asked) => asked.destroy());
    server.on("error", () => resolve(false));
    server.listen(pipeOf(process.pid, ownStart), () => {
      server.unref();
      resolve(true);
    });
  }));
}

export async function stillAnswers(pid: number, start: string): Promise<boolean> {
  try {
    await (await open(pipeOf(pid, start))).close();
    return true;
  } catch (error) {
    return !pipeIsGone(error as NodeJS.ErrnoException);
  }
}
