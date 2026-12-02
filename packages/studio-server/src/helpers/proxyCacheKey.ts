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
import { acquireWindowsReadLock, type WindowsReadLock } from "./windowsReadLock.js";

const COPY_NAME = /^[0-9a-f]{64}\.(?:mp4|webm)$/;

function digest(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

function boxPart(box: PreviewProxyBox | undefined): string {
  return box ? formatPreviewProxyBox(box) : "";
}

export function sourceVersion(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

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

/** One child process's verified input: on POSIX a fresh descriptor passed on stdio[3], on Windows the locked path. */
export interface BoundInput {
  path: string;
  fd?: number;
  close: () => Promise<void>;
}

/** The copy of a checked file, held open from its first byte: `isStill` is false once its name or bytes moved on. */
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
  isStill: () => Promise<boolean>,
  winLock: WindowsReadLock | null,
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
    if (process.platform === "win32") {
      return winLock?.isHeld() && (await isStill())
        ? { path: copyPath, close: async () => {} }
        : null;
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
  let winLock: WindowsReadLock | null = null;
  let staged: StagedCopy | null = null;
  try {
    const isChecked = async () => (await openVersion(file)) === checked;
    if (!(await isChecked())) return null;
    const written = (copy = await open(copyPath, "wx+", 0o600));
    const bytesHash = await hashOf(file, signal, async (chunk) => {
      for (let at = 0; at < chunk.length; ) at += (await written.write(chunk, at)).bytesWritten;
    });
    let made = written;
    if (process.platform === "win32") {
      await written.close();
      copy = undefined;
      winLock = await acquireWindowsReadLock(copyPath, signal);
      if (!winLock) return null;
      made = copy = await open(copyPath, "r");
    }
    const version = await openVersion(made);
    const { dev, ino } = await made.stat({ bigint: true });
    const isStill = async () => {
      if (winLock && !winLock.isHeld()) return false;
      const named = await lstat(copyPath, { bigint: true }).catch(missingAsUndefined);
      return named?.dev === dev && named.ino === ino && (await openVersion(made)) === version;
    };
    if ((await hashOf(made, signal)) !== bytesHash || !(await isStill())) return null;
    if (!(await isChecked())) return null;
    const head = await readOpenHead(made);
    const openBoundInput = makeBoundOpener(copyPath, made, dev, ino, version, isStill, winLock);
    const close = async () => {
      try {
        await made.close();
      } finally {
        await winLock?.release();
      }
    };
    return (staged = { bytesHash, head, isStill, openBoundInput, close });
  } finally {
    await file.close();
    if (!staged) {
      await copy?.close().catch(() => {});
      await winLock?.release();
    }
  }
}

async function openVersion(file: FileHandle): Promise<string> {
  return sourceVersion(await file.stat({ bigint: true }));
}

async function hashOf(
  file: FileHandle,
  signal: AbortSignal,
  each?: (chunk: Buffer) => Promise<void>,
): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of file.createReadStream({ autoClose: false, start: 0, signal })) {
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
