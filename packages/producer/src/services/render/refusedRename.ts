import {
  closeSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { link, open, rm, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { toWin32LongPath } from "@hyperframes/core/atomic-file";

/** In a transaction directory while its film is copied out: the name it is copied to. */
export const COPYING_OUT = "copying-out.json";
const CHUNK_BYTES = 4 * 1024 * 1024;
const COMPARED_BYTES = 64 * 1024;

export interface RefusedRenameOps {
  link(from: string, to: string): Promise<void>;
  /** Appends the whole chunk. */
  append(target: FileHandle, chunk: Uint8Array): Promise<void>;
}

const defaultOps: RefusedRenameOps = {
  link,
  append: (target, chunk) => target.writeFile(chunk),
};

/**
 * Publishes a finished film Windows would not let us rename: a hard link, else a copy. Never replaces a file: one
 * already at `to`, or one that appears meanwhile, rejects with EEXIST and stays as it is.
 */
export async function publishRefusedRename(
  from: string,
  to: string,
  options: { signal?: AbortSignal; ops?: Partial<RefusedRenameOps> } = {},
): Promise<void> {
  const ops = { ...defaultOps, ...options.ops };
  options.signal?.throwIfAborted();
  try {
    await ops.link(toWin32LongPath(from), toWin32LongPath(to));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    await copyOut(from, to, ops, options.signal);
  }
}

async function copyOut(
  from: string,
  to: string,
  ops: RefusedRenameOps,
  signal: AbortSignal | undefined,
): Promise<void> {
  const note = toWin32LongPath(join(dirname(from), COPYING_OUT));
  // Before the file exists, so the next render always knows a killed one's half film (dropHalfCopy).
  writeFileSync(note, JSON.stringify({ name: basename(to) }));
  const target = await open(toWin32LongPath(to), "wx");
  try {
    try {
      await appendAll(from, target, ops, signal);
      await target.sync();
    } finally {
      await target.close();
    }
    const drawn = await stat(toWin32LongPath(from));
    const copied = await stat(toWin32LongPath(to));
    if (drawn.size !== copied.size)
      throw new Error(`The copied film has ${copied.size} of ${drawn.size} bytes.`);
  } catch (error) {
    await rm(toWin32LongPath(to), { force: true, maxRetries: 3, retryDelay: 100 });
    throw error;
  }
  rmSync(note, { force: true });
}

async function appendAll(
  from: string,
  target: FileHandle,
  ops: RefusedRenameOps,
  signal: AbortSignal | undefined,
): Promise<void> {
  const source = await open(toWin32LongPath(from), "r");
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await source.read(buffer, 0, buffer.length);
      if (bytesRead === 0) return;
      await ops.append(target, buffer.subarray(0, bytesRead));
    }
  } finally {
    await source.close();
  }
}

/** Removes the half film a killed render left under its final name: only a file that is the start of the drawn one. */
export function dropHalfCopy(transactionDirectory: string): void {
  try {
    const { name } = JSON.parse(
      readFileSync(toWin32LongPath(join(transactionDirectory, COPYING_OUT)), "utf-8"),
    ) as { name?: unknown };
    if (typeof name !== "string" || name !== basename(name)) return;
    const half = join(dirname(transactionDirectory), name);
    if (isStartOf(half, join(transactionDirectory, name)))
      rmSync(toWin32LongPath(half), { force: true });
  } catch {
    // No copy was under way, or a file is gone: nothing to take back.
  }
}

function isStartOf(half: string, whole: string): boolean {
  const size = statSync(toWin32LongPath(half)).size;
  if (size >= statSync(toWin32LongPath(whole)).size) return false;
  return [0, Math.max(0, size - COMPARED_BYTES)].every((at) => {
    const length = Math.min(COMPARED_BYTES, size - at);
    return bytesAt(half, at, length).equals(bytesAt(whole, at, length));
  });
}

function bytesAt(path: string, position: number, length: number): Buffer {
  const fd = openSync(toWin32LongPath(path), "r");
  try {
    const bytes = Buffer.alloc(length);
    readSync(fd, bytes, 0, length, position);
    return bytes;
  } finally {
    closeSync(fd);
  }
}
