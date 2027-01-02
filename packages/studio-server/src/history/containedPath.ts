import { type BigIntStats, lstatSync, mkdirSync, renameSync, rmdirSync } from "node:fs";
import { link, lstat, rename, rm } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import { atomicTempPath, cannotHardLink } from "@hyperframes/core/atomic-file";
import { compareFiles, fileId, unchangedFile } from "@hyperframes/core/file-id";
import { retryWindowsHold } from "@hyperframes/core/rename-retry";
import { realpath, realpathOff, realProjectRoot } from "@hyperframes/core/safe-path";
import { missingAsUndefined } from "../helpers/safePath.js";
import { ChangedMeanwhileError, inTheWay } from "./historyRefused.js";

const DRIVE = /^[a-z]:/i;

/** The name as Windows reads it, without its trailing dots and spaces (a scan, so a long run of them stays cheap). */
function withoutTrailingDotsAndSpaces(name: string): string {
  let end = name.length;
  while (end > 0 && (name[end - 1] === "." || name[end - 1] === " ")) end -= 1;
  return name.slice(0, end);
}

const isPlainName = (name: string) =>
  withoutTrailingDotsAndSpaces(name) !== "" &&
  !DRIVE.test(name) &&
  !(process.platform === "win32" && name.includes(":"));

/** Relative, `/`-separated, and no `\`, drive, empty, `.` or `..` segment, as Windows reads it too (`.. ` is `..`). */
export function isRelativeProjectPath(path: string): boolean {
  return !path.includes("\\") && path.split("/").every(isPlainName);
}

/** The real folder for `path` under `root`, walked folder by folder with no link; null when missing and not `make`. */
export function folderWithin(root: string, path: string, make: boolean): string | null {
  if (!isRelativeProjectPath(path)) throw new Error(`${path} is not a path inside the project.`);
  let folder = realProjectRoot(root);
  const names = path.split("/").slice(0, -1);
  for (const [depth, name] of names.entries()) {
    const next = join(folder, name);
    let made = false;
    if (!lstatSync(next, { throwIfNoEntry: false })) {
      if (!make) return null;
      made = makeFolder(next);
    }
    const real = lstatSync(next, { throwIfNoEntry: false })?.isDirectory()
      ? realpath(next)
      : undefined;
    if (real === undefined || dirname(real) !== folder) {
      if (made) rmdirSync(next);
      throw inTheWay(names.slice(0, depth + 1).join("/"));
    }
    folder = real;
  }
  return folder;
}

/** `folderWithin` for a look only, off the event loop: null where a folder is missing or a link stands in the way. */
export async function standingFolderWithin(root: string, path: string): Promise<string | null> {
  if (!isRelativeProjectPath(path)) return null;
  let folder = await realpathOff(root);
  for (const name of path.split("/").slice(0, -1)) {
    const next = join(folder, name);
    if (!(await lstat(next)).isDirectory()) return null;
    const real = await realpathOff(next);
    if (dirname(real) !== folder) return null;
    folder = real;
  }
  return folder;
}

function makeFolder(path: string): boolean {
  try {
    mkdirSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

export function assertStillWithin(folder: string, path: string): void {
  let real: string | undefined;
  try {
    real = realpath(folder);
  } catch {
    real = undefined;
  }
  if (real !== folder) throw new ChangedMeanwhileError(path);
}

export function assertLandedIn(folder: string, file: string, path: string): void {
  assertStillWithin(folder, path);
  if (dirname(file) !== folder || !lstatSync(file, { throwIfNoEntry: false })?.isFile())
    throw new ChangedMeanwhileError(path);
}

const removeAside = (aside: string) => retryWindowsHold(() => rm(aside, { force: true }));

export const asideName = (path: string, aside: string) =>
  "./" + posix.join(dirname(path), basename(aside));

async function publishAside(aside: string, at: string, before: BigIntStats, path: string) {
  try {
    await retryWindowsHold(() => link(aside, at));
    return "linked";
  } catch (error) {
    if (!cannotHardLink(error)) throw error;
  }

  // Without hard links, another process can still take the name between the check and rename.
  return retryWindowsHold<"restored" | "skip">(async () => {
    const now = await lstat(aside, { bigint: true });
    if (!now.isFile() || compareFiles(before, now) === "different")
      throw new ChangedMeanwhileError(path);
    if (await lstat(at).catch(missingAsUndefined)) return "skip";
    await rename(aside, at);
    return "restored";
  });
}

export async function restoreAside(
  aside: string,
  at: string,
  path: string,
  retry?: string,
): Promise<"restored" | "skip" | { retry: string }> {
  const before = await lstat(aside, { bigint: true });
  if (!before.isFile()) throw new ChangedMeanwhileError(path);
  const version = [
    path,
    fileId(before) ?? `${before.dev}:0`,
    before.size,
    before.mtimeNs,
    before.ctimeNs,
  ].join(":");
  const expected = retry ?? version;
  const inspect = () => lstat(at, { bigint: true }).catch(missingAsUndefined);
  try {
    // An interrupted link changes ctime. Finish its cleanup before checking the retry stamp.
    const standing = await inspect();
    if (compareFiles(before, standing) !== "same") {
      if (standing || expected !== version) return "skip";
      const result = await publishAside(aside, at, before, path);
      if (result !== "linked") return result;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "skip";
    if (await inspect().catch(() => undefined)) return "skip";
    return { retry: expected };
  }
  const now = await lstat(aside, { bigint: true }).catch(missingAsUndefined);
  if (unchangedFile(before, now)) await removeAside(aside);
  return "restored";
}

/** Renames the file aside in its own folder and removes it, unless `check` throws: then it goes back. */
export async function removeWithin(
  folder: string,
  path: string,
  check: (aside: string, unchangedByRename: BigIntStats | undefined) => Promise<void>,
  displaced: (aside: string) => Promise<void>,
  leaving?: (name: string, retry?: string) => void,
): Promise<void> {
  const at = join(folder, basename(path));
  const standing = lstatSync(at, { throwIfNoEntry: false, bigint: true });
  if (!standing) throw new ChangedMeanwhileError(path);
  if (!standing.isFile()) throw inTheWay(path);
  const aside = atomicTempPath(at);
  assertStillWithin(folder, path);
  const name = asideName(path, aside);
  leaving?.(name);
  try {
    renameSync(at, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ChangedMeanwhileError(path);
    throw error;
  }
  try {
    assertLandedIn(folder, aside, path);
    const now = await lstat(aside, { bigint: true }).catch(missingAsUndefined);
    await check(aside, unchangedFile(standing, now) ? standing : undefined);
  } catch (error) {
    try {
      const result = await restoreAside(aside, at, path);
      if (typeof result === "object") leaving?.(name, result.retry);
      if (result === "skip") {
        await displaced(aside);
        await removeAside(aside);
      }
    } catch {
      // The error that brought it here says why.
    }
    throw error;
  }
  await removeAside(aside);
}
