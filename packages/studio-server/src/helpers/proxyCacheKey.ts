import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { formatPreviewProxyBox, type PreviewProxyBox } from "@hyperframes/core";
import { replaceFileAtomicallyAsync } from "@hyperframes/core/atomic-file";
import {
  isProjectCacheFileAsync,
  missingAsUndefined,
  readProjectCacheFileAsync,
} from "./safePath.js";

const HASH_STALL_TIMEOUT_MS = 30_000;
const COPY_NAME = /^[0-9a-f]{64}\.(?:mp4|webm|m4a)$/;

function digest(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

function boxPart(box: PreviewProxyBox | undefined): string {
  return box ? formatPreviewProxyBox(box) : "";
}

export function sourceVersion(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** Without the change time, which a sync program or a scanner moves on Windows when it marks a file it only read. */
const contentVersion = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":");

/** Where a source sits and the version the caller checked: a hit reads no bytes. */
export function fastCopyKey(
  sourcePath: string,
  checked: string,
  version: string,
  variant: string,
  box: PreviewProxyBox | undefined,
): string {
  return digest(sourcePath, checked, version, variant, boxPart(box));
}

export function contentCopyKey(
  bytesHash: string,
  version: string,
  variant: string,
  box: PreviewProxyBox | undefined,
): string {
  return digest(bytesHash, version, variant, boxPart(box));
}

async function openVerifiedBoundFd(
  target: string,
  childPath: string,
  matches: (stats: BigIntStats) => boolean,
): Promise<BoundInput | null> {
  const bound = await open(target, "r").catch(missingAsUndefined);
  if (!bound) return null;
  let ok = false;
  try {
    ok = matches(await bound.stat({ bigint: true }));
  } finally {
    if (!ok) await bound.close().catch(() => {});
  }
  return ok ? { path: childPath, fd: bound.fd, close: () => bound.close() } : null;
}

async function readOpenHead(handle: FileHandle): Promise<Buffer> {
  const buf = Buffer.alloc(64);
  let at = 0;
  while (at < buf.length) {
    const { bytesRead } = await handle.read(buf, at, buf.length - at, at);
    if (bytesRead === 0) break;
    at += bytesRead;
  }
  return buf.subarray(0, at);
}

/** One child process's verified input: on POSIX a fresh descriptor passed on stdio[3], on Windows the path. */
export interface BoundInput {
  path: string;
  fd?: number;
  close: () => Promise<void>;
}

/** The copy of a checked file: `isStill` is false once its name or bytes moved on. */
export interface StagedCopy {
  bytesHash: string;
  head: Buffer;
  isStill: () => Promise<boolean>;
  openBoundInput: () => Promise<BoundInput | null>;
  close: () => Promise<void>;
}

function makeBoundOpener(
  copyPath: string,
  made: FileHandle,
  dev: bigint,
  ino: bigint,
  version: string,
): () => Promise<BoundInput | null> {
  return async () => {
    if (process.platform === "linux") {
      return openVerifiedBoundFd(
        `/proc/self/fd/${made.fd}`,
        "/proc/self/fd/3",
        (s) => sourceVersion(s) === version,
      );
    }
    if (process.platform === "darwin") {
      return openVerifiedBoundFd(
        copyPath,
        "/dev/fd/3",
        (s) => s.dev === dev && s.ino === ino && sourceVersion(s) === version,
      );
    }
    return null;
  };
}

/** Null unless `copyPath` is a new file holding the bytes of the `checked` one; the caller closes what it gets. */
export async function copyCheckedSource(
  sourcePath: string,
  checked: string,
  copyPath: string,
  signal: AbortSignal,
): Promise<StagedCopy | null> {
  const file = await open(sourcePath, "r");
  let copy: FileHandle | undefined;
  const stage = async (): Promise<StagedCopy | null> => {
    const isChecked = async () => (await openVersion(file)) === checked;
    if (!(await isChecked())) return null;
    const written = (copy = await open(copyPath, "wx+", 0o600));
    const bytesHash = await hashOf(file, signal, async (chunk) => {
      for (let at = 0; at < chunk.length; ) at += (await written.write(chunk, at)).bytesWritten;
    });
    if (process.platform === "win32") {
      const writtenStats = await written.stat({ bigint: true });
      await written.close();
      copy = undefined;
      return signal.aborted
        ? null
        : windowsCopy(copyPath, bytesHash, writtenStats, isChecked, signal);
    }
    const version = await openVersion(written);
    const { dev, ino } = await written.stat({ bigint: true });
    const isStill = async () => {
      const named = await lstat(copyPath, { bigint: true }).catch(missingAsUndefined);
      return named?.dev === dev && named.ino === ino && (await openVersion(written)) === version;
    };
    if ((await hashOf(written, signal)) !== bytesHash || !(await isStill())) return null;
    if (!(await isChecked())) return null;
    const head = await readOpenHead(written);
    const openBoundInput = makeBoundOpener(copyPath, written, dev, ino, version);
    return { bytesHash, head, isStill, openBoundInput, close: () => written.close() };
  };
  const outcome = await stage().then(
    (staged) => ({ staged }),
    (error: unknown) => ({ staged: null, error }),
  );
  const closed = await file.close().then(
    () => ({}),
    (error: unknown) => ({ error }),
  );
  // A staged copy is handed off only when the source closed cleanly; otherwise the caller never gets it.
  if (!outcome.staged || "error" in closed) {
    await copy?.close().catch(() => {});
  }
  if ("error" in outcome) throw outcome.error;
  if ("error" in closed) throw closed.error;
  return outcome.staged;
}

// Read by name and checked again before each use: a swap back between two checks goes unseen.
async function windowsCopy(
  copyPath: string,
  bytesHash: string,
  written: BigIntStats,
  isChecked: () => Promise<boolean>,
  signal: AbortSignal,
): Promise<StagedCopy | null> {
  const isStill = async () => {
    const named = await lstat(copyPath, { bigint: true }).catch(missingAsUndefined);
    return named !== undefined && contentVersion(named) === contentVersion(written);
  };
  const reread = await open(copyPath, "r").catch((error: unknown) => {
    throw new Error(`could not read the media's copy (${errorCode(error)})`);
  });
  try {
    const { hash, head } = await hashWithinStall(reread, signal);
    if (hash !== bytesHash || !(await isStill())) return null;
    if (!(await isChecked())) return null;
    const openBoundInput = async () =>
      (await isStill()) ? { path: copyPath, close: async () => {} } : null;
    return { bytesHash, head, isStill, openBoundInput, close: async () => {} };
  } finally {
    void reread.close().catch(() => {});
  }
}

async function hashWithinStall(
  file: FileHandle,
  signal: AbortSignal,
): Promise<{ hash: string; head: Buffer }> {
  const stalled = new AbortController();
  const stop = AbortSignal.any([signal, stalled.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const kick = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(), HASH_STALL_TIMEOUT_MS);
    timer.unref?.();
  };
  let head = Buffer.alloc(0);
  const hashing = hashOf(file, stop, async (chunk) => {
    kick();
    if (head.length < 64) head = Buffer.concat([head, chunk.subarray(0, 64 - head.length)]);
  });
  // An aborted file stream settles only when its outstanding read returns: answer without waiting for it.
  const gaveUp = new Promise<never>((_, reject) =>
    stop.addEventListener(
      "abort",
      () =>
        reject(signal.aborted ? signal.reason : new Error("reading the media's copy back stalled")),
      { once: true },
    ),
  );
  hashing.catch(() => {});
  gaveUp.catch(() => {});
  kick();
  try {
    return { hash: await Promise.race([hashing, gaveUp]), head };
  } finally {
    clearTimeout(timer);
  }
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? String(error);

async function openVersion(file: FileHandle): Promise<string> {
  return sourceVersion(await file.stat({ bigint: true }));
}

async function hashOf(
  file: FileHandle,
  signal: AbortSignal,
  each?: (chunk: Buffer) => Promise<void>,
): Promise<string> {
  signal.throwIfAborted();
  const hash = createHash("sha256");
  const stream = file.createReadStream({ autoClose: false, start: 0, signal });
  stream.on("error", () => {}); // expected: the loop below reports it
  for await (const chunk of stream) {
    hash.update(chunk);
    await each?.(chunk);
  }
  return hash.digest("hex");
}

export async function sourceSizeBytes(sourcePath: string): Promise<number | undefined> {
  try {
    const file = await open(sourcePath, "r");
    try {
      return (await file.stat()).size;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

export function fastIndexPath(cachePath: string): string {
  return join(dirname(cachePath), `.fast-${basename(cachePath, extname(cachePath))}`);
}

export function contentIndexPath(cacheDir: string, contentKey: string): string {
  return join(cacheDir, `.content-${contentKey}`);
}

/** The copy an index file names, when it is a plain file in the same folder; a link at either is a miss. */
export async function readCopyIndex(projectDir: string, indexPath: string): Promise<string | null> {
  const bytes = await readProjectCacheFileAsync(projectDir, indexPath, 256);
  const name = bytes?.toString("utf8").trim() ?? "";
  const target = join(dirname(indexPath), name);
  return COPY_NAME.test(name) && (await isProjectCacheFileAsync(projectDir, target))
    ? target
    : null;
}

export async function writeCopyIndex(indexPath: string, copyPath: string): Promise<void> {
  await replaceFileAtomicallyAsync(indexPath, basename(copyPath), 0o644);
}
