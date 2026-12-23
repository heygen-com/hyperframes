import { connect, createServer } from "node:net";
import { performance } from "node:perf_hooks";

const ANSWER_MS = 1_000;
const HAS_PIPES = process.platform === "win32";
const pipeOf = (pid: number, start: string) => `\\\\.\\pipe\\hyperframes-${pid}-${start}`;

/** Just after this process (or worker thread) was created. */
export const ownStart = String(Math.ceil(performance.timeOrigin));

let answering: Promise<boolean> | undefined;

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

/** Whether the process that opened its pipe as `pid` at `start` still runs. Only a missing pipe says no. */
export function stillAnswers(pid: number, start: string): Promise<boolean> {
  return new Promise((resolve) => {
    const asking = connect(pipeOf(pid, start));
    const settle = (alive: boolean) => {
      asking.destroy();
      resolve(alive);
    };
    asking.setTimeout(ANSWER_MS, () => settle(true));
    asking.once("connect", () => settle(true));
    asking.on("error", (error: NodeJS.ErrnoException) => settle(error.code !== "ENOENT"));
  });
}
