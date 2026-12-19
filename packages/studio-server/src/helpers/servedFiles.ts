import type { ChildProcess } from "node:child_process";
import type { ReadStream } from "node:fs";
import { resolve, sep } from "node:path";

const serving = new Map<string, Set<ReadStream>>();
/** One key for a file or folder however its path is spelled; a link keeps its own. */
export const pathKey = (path: string) =>
  process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

export function serveWhileOpen(path: string, stream: ReadStream): ReadStream {
  const key = pathKey(path);
  const reads = serving.get(key) ?? new Set();
  serving.set(key, reads.add(stream));
  stream.once("close", () => {
    reads.delete(stream);
    if (reads.size === 0 && serving.get(key) === reads) serving.delete(key);
  });
  return stream;
}

export const isServing = (path: string): boolean => serving.has(pathKey(path));

// Windows refuses to replace a file while a read of it is open, and a loaded <video> keeps its read open.
export const stopServingAndClose = (path: string): Promise<void> =>
  closeReads([...(serving.get(pathKey(path)) ?? [])]);

export async function stopServingFolder(dir: string): Promise<void> {
  const inside = (key: string) => key.startsWith(pathKey(dir) + sep);
  const ending = [...processReads].filter(({ key }) => inside(key));
  for (const { stop } of ending) stop.abort();
  await Promise.allSettled([
    ...ending.map(({ closed }) => closed),
    closeReads([...serving].flatMap(([key, reads]) => (inside(key) ? [...reads] : []))),
  ]);
}

const processReads = new Set<{ key: string; stop: AbortController; closed: Promise<unknown> }>();

/** Runs `read`, whose ffmpeg reads the file at `path`. It must settle only once that ffmpeg has closed: letting go of
 * the folder aborts its signal and waits for it. */
export async function readWhileOpen<T>(
  path: string,
  read: (signal: AbortSignal) => Promise<T>,
  asked?: AbortSignal,
): Promise<T> {
  const stop = new AbortController();
  const closed = read(asked ? AbortSignal.any([asked, stop.signal]) : stop.signal);
  const entry = { key: pathKey(path), stop, closed };
  processReads.add(entry);
  try {
    return await closed;
  } finally {
    processReads.delete(entry);
  }
}

/** For a `readWhileOpen` child: spawn's own `signal` option reports the abort before the child has closed its files. */
export function endOnAbort(child: ChildProcess, signal: AbortSignal | undefined): void {
  const end = () => child.kill("SIGKILL");
  if (signal?.aborted) end();
  else signal?.addEventListener("abort", end, { once: true });
}

async function closeReads(reads: ReadStream[]): Promise<void> {
  await Promise.all(
    reads.map(
      (stream) =>
        new Promise<void>((done) => {
          if (stream.closed) return done();
          stream.once("close", () => done());
          stream.destroy();
        }),
    ),
  );
}
