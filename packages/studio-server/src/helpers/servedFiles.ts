import type { ReadStream } from "node:fs";
import { resolve, sep } from "node:path";

const serving = new Map<string, Set<ReadStream>>();
const keyOf = (path: string) =>
  process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

export function serveWhileOpen(path: string, stream: ReadStream): ReadStream {
  const key = keyOf(path);
  const reads = serving.get(key) ?? new Set();
  serving.set(key, reads.add(stream));
  stream.once("close", () => {
    reads.delete(stream);
    if (reads.size === 0 && serving.get(key) === reads) serving.delete(key);
  });
  return stream;
}

export const isServing = (path: string): boolean => serving.has(keyOf(path));

// Windows refuses to replace a file while a read of it is open, and a loaded <video> keeps its read open.
export const stopServingAndClose = (path: string): Promise<void> =>
  closeReads([...(serving.get(keyOf(path)) ?? [])]);

export const stopServingFolder = (dir: string): Promise<void> =>
  closeReads(
    [...serving].flatMap(([key, reads]) => (key.startsWith(keyOf(dir) + sep) ? [...reads] : [])),
  );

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
