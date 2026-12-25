import { lstatSync, readFileSync, rmSync, writeFileSync, type BigIntStats } from "node:fs";
import { link, open, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { toWin32LongPath } from "@hyperframes/core/atomic-file";

/** In a transaction directory while its film is copied out: which file it is copied to. */
const COPYING_OUT = "copying-out.json";
const CHUNK_BYTES = 4 * 1024 * 1024;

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
  const target = await open(toWin32LongPath(to), "wx");
  try {
    const { size: bytes } = await stat(toWin32LongPath(from));
    noteCopy(from, to, bytes, await target.stat({ bigint: true }));
    await appendAll(from, target, ops, signal);
    await target.sync();
    const copied = await target.stat();
    if (copied.size !== bytes)
      throw new Error(`The copied film has ${copied.size} of ${bytes} bytes.`);
  } catch (error) {
    // Through our own handle, so a film that took the name meanwhile is never the one emptied.
    await target.truncate(0).catch(() => {});
    await target.close().catch(() => {});
    try {
      dropHalfCopy(dirname(from));
    } catch {
      // Refused for now: the note stays, and removeTransactionDirectory asks again.
    }
    throw error;
  }
  await target.close();
  try {
    rmSync(toWin32LongPath(join(dirname(from), COPYING_OUT)), { force: true });
  } catch {
    // The film is out whole; its note goes with the transaction directory.
  }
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

/** Which file is ours: by its identity on the disk, since another film can take the name. */
function noteCopy(from: string, to: string, bytes: number, file: BigIntStats): void {
  const note = { name: basename(to), bytes, file: identityOf(file) };
  writeFileSync(toWin32LongPath(join(dirname(from), COPYING_OUT)), JSON.stringify(note));
}

const identityOf = ({ dev, ino }: BigIntStats): string => `${dev}:${ino}`;

function readNote(directory: string): { name: string; bytes: number; file: string } | undefined {
  try {
    return JSON.parse(readFileSync(toWin32LongPath(join(directory, COPYING_OUT)), "utf-8"));
  } catch {
    return undefined; // no copy was begun, or it was killed before a byte was out
  }
}

/** Removes the half film a stopped copy left under its final name. Throws when that is refused. */
function dropHalfCopy(directory: string): void {
  const note = readNote(directory);
  if (!note) return;
  const path = toWin32LongPath(join(dirname(directory), basename(note.name)));
  const there = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!there || identityOf(there) !== note.file || Number(there.size) >= note.bytes) return;
  rmSync(path, { force: true, maxRetries: 3, retryDelay: 100 });
}

/** Removes a render's private directory, its half film first: without the note there nothing could tell it is one. */
export function removeTransactionDirectory(
  directory: string,
  remove: (path: string) => void = (path) =>
    rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
): void {
  dropHalfCopy(directory);
  remove(directory);
}
