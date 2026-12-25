import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { link, open, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { toWin32LongPath } from "@hyperframes/core/atomic-file";
import { fileId } from "@hyperframes/core/file-id";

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
  let file: string | null = null;
  try {
    file = fileId(await target.stat({ bigint: true }));
    const note: CopyNote = { name: basename(to), file };
    writeFileSync(toWin32LongPath(join(dirname(from), COPYING_OUT)), JSON.stringify(note));
    await appendAll(from, target, ops, signal);
    const [drawn, copied] = [await stat(toWin32LongPath(from)), await target.stat()];
    if (copied.size !== drawn.size)
      throw new Error(`The copied film has ${copied.size} of ${drawn.size} bytes.`);
  } catch (error) {
    // Through our own handle, so a film that took the name meanwhile is never the one emptied.
    await target.truncate(0).catch(() => {});
    await target.close().catch(() => {});
    try {
      removeHalfFilm(to, file, from);
    } catch {
      // Refused for now: the note stays, and removeTransactionDirectory asks again.
    }
    throw error;
  }
  // The film is out whole: nothing from here on may call it failed.
  await target.close().catch(() => {});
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

/** What a copy leaves in its transaction directory: the name it goes to and, where the disk has one, its file id. */
interface CopyNote {
  name: string;
  file: string | null;
}

function readNote(directory: string): CopyNote | undefined {
  try {
    return JSON.parse(readFileSync(toWin32LongPath(join(directory, COPYING_OUT)), "utf-8"));
  } catch {
    return undefined; // no copy was begun, or it was killed before a byte was out
  }
}

/**
 * Removes the film at `path` only if it is empty or the beginning of the drawn one, and not known to be another file.
 * A whole film, an edited one and another render's all stay. Throws when the removal is refused.
 */
function removeHalfFilm(path: string, file: string | null, drawn: string): void {
  const there = lstatSync(toWin32LongPath(path), { bigint: true, throwIfNoEntry: false });
  if (!there?.isFile()) return;
  const now = fileId(there);
  if (file !== null && now !== null && now !== file) return;
  if (there.size > 0n && !isBeginningOf(path, drawn)) return;
  // Asked once: a retry could meet another film under the name.
  unlinkSync(toWin32LongPath(path));
}

function isBeginningOf(half: string, whole: string): boolean {
  const [size, wholeSize] = [half, whole].map(
    (path) => lstatSync(toWin32LongPath(path), { throwIfNoEntry: false })?.size ?? 0,
  );
  if (size! >= wholeSize!) return false; // told without reading: a whole film can be many GB
  const files: number[] = [];
  try {
    for (const path of [half, whole]) files.push(openSync(toWin32LongPath(path), "r", 0o600));
    const [a, b] = [Buffer.alloc(CHUNK_BYTES), Buffer.alloc(CHUNK_BYTES)];
    for (let at = 0; ; ) {
      const [inHalf, inWhole] = [readFull(files[0]!, a, at), readFull(files[1]!, b, at)];
      if (!a.subarray(0, inHalf).equals(b.subarray(0, Math.min(inHalf, inWhole)))) return false;
      if (inHalf < CHUNK_BYTES) return true;
      at += inHalf;
    }
  } finally {
    for (const fd of files) closeSync(fd);
  }
}

function readFull(fd: number, into: Buffer, position: number): number {
  let read = 0;
  while (read < into.length) {
    const more = readSync(fd, into, read, into.length - read, position + read);
    if (more === 0) break;
    read += more;
  }
  return read;
}

/** Removes a render's private directory, its half film first: the proof that it is one lies in there. */
export function removeTransactionDirectory(
  directory: string,
  remove: (path: string) => void = (path) =>
    rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
): void {
  const note = readNote(directory);
  if (note) {
    const name = basename(note.name);
    removeHalfFilm(join(dirname(directory), name), note.file, join(directory, name));
  }
  remove(directory);
}
