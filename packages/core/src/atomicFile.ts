import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { realpath } from "./safePath.js";
import { renameWithRetry, renameWithRetryAsync } from "./renameWithRetry.js";
import { terminalText } from "./terminalText.js";

type SiblingFileSystem = Pick<typeof fs, "writeFileSync" | "chmodSync" | "unlinkSync"> &
  Partial<Pick<typeof fs, "openSync" | "fsyncSync" | "closeSync">>;
type DirectFileSystem = SiblingFileSystem & Pick<typeof fs, "openSync" | "closeSync">;

interface AsyncFileHandleLike {
  writeFile(data: string | Uint8Array, encoding?: BufferEncoding): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

interface AsyncAtomicFileSystem {
  open(path: fs.PathLike, flags: string | number, mode?: fs.Mode): Promise<AsyncFileHandleLike>;
  chmod: typeof fsp.chmod;
  rename: typeof fsp.rename;
  unlink: typeof fsp.unlink;
}

const IGNORED_FILE_SYNC_CODES = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EROFS"]);

const IGNORED_DIR_SYNC_CODES = new Set([
  "EINVAL",
  "EBADF",
  "EISDIR",
  "EROFS",
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EACCES",
]);

// Codes a volume without hard links (FAT, exFAT, some network shares, Android app data) answers link() with.
// EISDIR: libuv maps Windows ERROR_INVALID_FUNCTION (FAT/exFAT refusing a link) to it; nodejs/node#65817.
const NO_HARD_LINKS = new Set([
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EXDEV",
  "EISDIR",
  "EACCES",
]);
const MAX_LINK_HOPS = 40;
const TEMP_NAME_TRIES = 3;
const TEMP_SUFFIX = /\.hf[0-9a-f]{6}\.tmp$/;

export function cannotHardLink(error: unknown): boolean {
  return NO_HARD_LINKS.has(errorCode(error));
}

/** A fresh temp sibling for a write that publishes `filePath`. 13 bytes, so a 242-byte name still fits. */
export function atomicTempPath(filePath: string): string {
  return `${filePath}.hf${randomBytes(3).toString("hex")}.tmp`;
}

export function isAtomicTempPath(path: string): boolean {
  return TEMP_SUFFIX.test(path);
}

/** With HF_WRITE_TRACE naming a file, one JSON line per replaced .html: its hash, size and caller. */
function traceWrite(filePath: string, content: string | Uint8Array): void {
  const out = process.env.HF_WRITE_TRACE;
  if (!out || !filePath.endsWith(".html")) return;
  const text = typeof content === "string" ? content : Buffer.from(content).toString("utf8");
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 8);
  const stack = (new Error().stack ?? "")
    .split("\n")
    .slice(2, 7)
    .map((line) => line.trim());
  const file = basename(filePath);
  fs.appendFileSync(
    out,
    `${JSON.stringify({ t: Date.now(), kind: "write", file, hash, size: text.length, stack })}\n`,
  );
}

/** Replace a file after writing its temp sibling; pass `{ durable: true }` to fsync synchronously. */
export function replaceFileAtomically(
  filePath: string,
  content: string | Uint8Array,
  mode?: number,
  operations: SiblingFileSystem & Pick<typeof fs, "renameSync"> = fs,
  options?: { durable?: boolean; beforeRename?: () => undefined },
): void {
  traceWrite(filePath, content);
  refuseReadOnly(filePath);
  // Node fs.rename uses libuv uv_fs_rename; win32 calls MoveFileExW with MOVEFILE_REPLACE_EXISTING.
  publishSibling(
    filePath,
    content,
    mode,
    operations,
    (tempPath) =>
      renameWithRetry(tempPath, filePath, {
        rename(from, to) {
          options?.beforeRename?.();
          operations.renameSync(from, to);
        },
      }),
    options?.durable === true,
  );
}

/** Async twin of {@link replaceFileAtomically}: a disk that never answers holds a pool thread, never the caller's. */
export async function replaceFileAtomicallyAsync(
  filePath: string,
  content: string | Uint8Array,
  mode?: number,
  operations: AsyncAtomicFileSystem = fsp,
  options?: { durable?: boolean; beforeRename?: () => Promise<void> },
): Promise<void> {
  const durable = options?.durable !== false;
  traceWrite(filePath, content);
  await refuseReadOnlyAsync(filePath);
  const tempPath = await writeTempSiblingAsync(filePath, content, mode, operations, durable);
  try {
    if (mode !== undefined) await operations.chmod(tempPath, mode);
    await renameWithRetryAsync(tempPath, filePath, {
      async rename(from, to) {
        if (options?.beforeRename) await options.beforeRename();
        await operations.rename(from, to);
      },
    });
  } catch (error) {
    await operations.unlink(tempPath).catch(() => undefined);
    throw error;
  }
  if (durable) await syncParentDirAsync(dirname(filePath), operations);
}

async function writeTempSiblingAsync(
  filePath: string,
  content: string | Uint8Array,
  mode: number | undefined,
  operations: AsyncAtomicFileSystem,
  durable: boolean,
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const tempPath = atomicTempPath(filePath);
    let handle: AsyncFileHandleLike;
    try {
      handle = await operations.open(tempPath, "wx", mode);
    } catch (error) {
      if (errorCode(error) === "EEXIST" && attempt < TEMP_NAME_TRIES) continue;
      throw error;
    }
    let open = true;
    try {
      await handle.writeFile(content, "utf-8");
      if (durable) await syncHandleAsync(handle);
      open = false;
      await handle.close();
      return tempPath;
    } catch (error) {
      if (open) await handle.close().catch(() => undefined);
      await operations.unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }
}

function throwUnlessIgnoredFileSync(error: unknown): void {
  if (!IGNORED_FILE_SYNC_CODES.has(errorCode(error))) throw error;
}

async function syncHandleAsync(handle: AsyncFileHandleLike): Promise<void> {
  try {
    await handle.sync();
  } catch (error) {
    throwUnlessIgnoredFileSync(error);
  }
}

function throwUnlessIgnoredDirSync(error: unknown): void {
  if (!IGNORED_DIR_SYNC_CODES.has(errorCode(error))) throw error;
}

async function syncParentDirAsync(dir: string, operations: AsyncAtomicFileSystem): Promise<void> {
  if (process.platform === "win32") return;
  let handle: AsyncFileHandleLike;
  try {
    handle = await operations.open(dir, "r");
  } catch (error) {
    throwUnlessIgnoredDirSync(error);
    return;
  }
  try {
    await handle.sync();
  } catch (error) {
    throwUnlessIgnoredDirSync(error);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function refuseReadOnly(filePath: string): void {
  try {
    fs.accessSync(filePath, fs.constants.W_OK);
  } catch (error) {
    readOnlyOrMissing(error);
  }
}

async function refuseReadOnlyAsync(filePath: string): Promise<void> {
  try {
    await fsp.access(filePath, fs.constants.W_OK);
  } catch (error) {
    readOnlyOrMissing(error);
  }
}

function readOnlyOrMissing(error: unknown): void {
  if (errorCode(error) !== "ENOENT") throw error;
}

/** Create a file that must not exist yet (EEXIST otherwise); readers never see it empty or partial. */
export function createFileAtomically(
  filePath: string,
  content: string | Uint8Array,
  operations: DirectFileSystem & Pick<typeof fs, "linkSync"> = fs,
): void {
  publishSibling(filePath, content, undefined, operations, (tempPath) => {
    try {
      operations.linkSync(tempPath, filePath);
    } catch (error) {
      if (!cannotHardLink(error)) throw error;
      createDirectly(filePath, content, operations);
    }
    try {
      operations.unlinkSync(tempPath);
    } catch (error) {
      warnLeftBehind(filePath, tempPath, error);
    }
  });
}

/** Like {@link createFileAtomically}, from another file of any size: the system copies it, not this process. */
export async function createCopyAtomically(
  source: string,
  filePath: string,
  link: typeof fsp.link = fsp.link,
): Promise<void> {
  const { COPYFILE_EXCL, COPYFILE_FICLONE } = fs.constants;
  const tempPath = atomicTempPath(filePath);
  try {
    await fsp.copyFile(source, tempPath, COPYFILE_EXCL | COPYFILE_FICLONE);
    const { mode } = await fsp.stat(tempPath);
    if (!(mode & 0o200)) await fsp.chmod(tempPath, mode | 0o200);
    try {
      await link(tempPath, filePath);
    } catch (error) {
      if (!cannotHardLink(error)) throw error;
      await fsp.copyFile(tempPath, filePath, COPYFILE_EXCL);
    }
  } finally {
    await fsp
      .rm(tempPath, { force: true })
      .catch((error) => warnLeftBehind(filePath, tempPath, error));
  }
}

function warnLeftBehind(filePath: string, tempPath: string, error: unknown): void {
  console.warn(
    terminalText(
      `[hyperframes] could not remove ${tempPath}, the temporary copy of ${filePath}: ${error}`,
    ),
  );
}

/** Without hard links: an exclusive write; a partial file it made (a full disk) is removed, a taken name never. */
function createDirectly(
  filePath: string,
  content: string | Uint8Array,
  operations: DirectFileSystem,
): void {
  const fd = operations.openSync(filePath, "wx");
  let open = true;
  try {
    operations.writeFileSync(fd, content);
    open = false;
    operations.closeSync(fd);
  } catch (error) {
    try {
      if (open) operations.closeSync(fd);
    } catch {
      // Preserve the write error; cleanup is best effort.
    }
    try {
      operations.unlinkSync(filePath);
    } catch {
      // Preserve the write error; cleanup is best effort.
    }
    throw error;
  }
}

/** The file a write to `filePath` lands on: folder links and file links followed as the system does. */
export function resolveWritePath(filePath: string): string {
  let path = resolve(filePath);
  for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
    try {
      return realpath(path);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    // Missing: a new file, or a dangling link to the file a write through it creates.
    const parent = realpath(dirname(path));
    const leaf = join(parent, basename(path));
    if (!fs.lstatSync(leaf, { throwIfNoEntry: false })?.isSymbolicLink()) return leaf;
    // Not normalized: `x/..` must climb out of where link `x` points, as the system reads it.
    const target = fs.readlinkSync(leaf);
    path = isAbsolute(target) ? target : `${parent}${sep}${target}`;
  }
  throw Object.assign(new Error(`ELOOP: too many symbolic links, '${filePath}'`), {
    code: "ELOOP",
  });
}

function publishSibling(
  filePath: string,
  content: string | Uint8Array,
  mode: number | undefined,
  operations: SiblingFileSystem,
  publish: (tempPath: string) => void,
  durable = false,
): void {
  const tempPath = writeTempSibling(filePath, content, mode, operations, durable);
  try {
    if (mode !== undefined) operations.chmodSync(tempPath, mode);
    publish(tempPath);
  } catch (error) {
    try {
      operations.unlinkSync(tempPath);
    } catch {
      // Preserve the write error; cleanup is best effort.
    }
    throw error;
  }
  if (durable) syncParentDir(dirname(filePath), operations);
}

/** A new temp file beside `filePath`; a name another writer already holds is never touched. */
function writeTempSibling(
  filePath: string,
  content: string | Uint8Array,
  mode: number | undefined,
  operations: SiblingFileSystem,
  durable: boolean,
): string {
  for (let attempt = 1; ; attempt++) {
    const tempPath = atomicTempPath(filePath);
    try {
      writeTempSiblingOnce(tempPath, content, mode, operations, durable);
      return tempPath;
    } catch (error) {
      if (errorCode(error) === "EEXIST") {
        if (attempt < TEMP_NAME_TRIES) continue;
        throw error;
      }
      try {
        operations.unlinkSync(tempPath);
      } catch {
        // Preserve the write error; cleanup is best effort.
      }
      throw error;
    }
  }
}

function closeQuietly(fd: number, closeSync: typeof fs.closeSync): void {
  try {
    closeSync(fd);
  } catch {
    // Cleanup is best effort.
  }
}

function writeTempSiblingOnce(
  tempPath: string,
  content: string | Uint8Array,
  mode: number | undefined,
  operations: SiblingFileSystem,
  durable: boolean,
): void {
  const { openSync, fsyncSync, closeSync } = operations;
  if (!durable || !openSync || !fsyncSync || !closeSync) {
    operations.writeFileSync(tempPath, content, { encoding: "utf-8", mode, flag: "wx" });
    return;
  }
  const fd = openSync(tempPath, "wx", mode);
  let open = true;
  try {
    operations.writeFileSync(fd, content, { encoding: "utf-8" });
    try {
      fsyncSync(fd);
    } catch (error) {
      throwUnlessIgnoredFileSync(error);
    }
    open = false;
    closeSync(fd);
  } catch (error) {
    if (open) closeQuietly(fd, closeSync);
    throw error;
  }
}

function syncParentDir(dir: string, operations: SiblingFileSystem): void {
  if (process.platform === "win32") return;
  const { openSync, fsyncSync, closeSync } = operations;
  if (!openSync || !fsyncSync || !closeSync) return;
  let fd: number;
  try {
    fd = openSync(dir, "r");
  } catch (error) {
    throwUnlessIgnoredDirSync(error);
    return;
  }
  try {
    fsyncSync(fd);
  } catch (error) {
    throwUnlessIgnoredDirSync(error);
  } finally {
    closeQuietly(fd, closeSync);
  }
}

function errorCode(error: unknown): string {
  return String((error as NodeJS.ErrnoException)?.code);
}

const WIN32_LONG_PREFIX = "\\\\?\\";
const WIN32_ABSOLUTE = /^([A-Za-z]:\\|\\\\)/;
const WIN32_DOS_DEVICE = /^\\\\[.?]\\/;

export function toWin32LongPath(path: string): string {
  const full = resolve(path);
  if (!WIN32_ABSOLUTE.test(full) || WIN32_DOS_DEVICE.test(full)) return path;
  return full.startsWith("\\\\")
    ? `${WIN32_LONG_PREFIX}UNC\\${full.slice(2)}`
    : `${WIN32_LONG_PREFIX}${full}`;
}

/** `prefix` + 6 random characters in `parent`, made private; Windows past 260 characters needs the long path. */
export function createStagingDir(parent: string, prefix: string): string {
  const requested = join(parent, prefix);
  const long = toWin32LongPath(requested);
  const created = fs.mkdtempSync(long);
  return long === requested ? created : withoutAddedLongPrefix(created);
}

export async function createStagingDirAsync(parent: string, prefix: string): Promise<string> {
  const requested = join(parent, prefix + randomBytes(12).toString("hex"));
  await fsp.mkdir(toWin32LongPath(requested));
  return requested;
}

function withoutAddedLongPrefix(path: string): string {
  const unc = `${WIN32_LONG_PREFIX}UNC\\`;
  return path.startsWith(unc)
    ? `\\\\${path.slice(unc.length)}`
    : path.slice(WIN32_LONG_PREFIX.length);
}
