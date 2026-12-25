import { type BigIntStats, lstatSync, mkdirSync, renameSync, rmdirSync } from "node:fs";
import { lstat, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { atomicTempPath } from "@hyperframes/core/atomic-file";
import { unchangedFile } from "@hyperframes/core/file-id";
import { renameWithRetryAsync, retryWindowsHold } from "@hyperframes/core/rename-retry";
import { realpath, realProjectRoot } from "@hyperframes/core/safe-path";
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

/** Renames the file aside in its own folder and removes it, unless `check` throws: then it goes back. */
export async function removeWithin(
  folder: string,
  path: string,
  /** `asRead`: the file as it was just before the rename, when what now stands aside is still that file. */
  check: (aside: string, asRead: BigIntStats | undefined) => Promise<void>,
  displaced: (aside: string) => Promise<void>,
  leaving?: (name: string) => void,
): Promise<void> {
  const at = join(folder, basename(path));
  const standing = lstatSync(at, { throwIfNoEntry: false });
  if (!standing) throw new ChangedMeanwhileError(path);
  if (standing.isDirectory()) throw inTheWay(path);
  const aside = atomicTempPath(at);
  assertStillWithin(folder, path);
  const last = lstatSync(at, { throwIfNoEntry: false, bigint: true });
  leaving?.(basename(aside));
  try {
    renameSync(at, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ChangedMeanwhileError(path);
    throw error;
  }
  try {
    assertLandedIn(folder, aside, path);
    const now = lstatSync(aside, { throwIfNoEntry: false, bigint: true });
    await check(aside, unchangedFile(last, now) ? last : undefined);
  } catch (error) {
    try {
      if (await lstat(at).catch(missingAsUndefined)) {
        await displaced(aside);
        await removeAside(aside);
      } else await renameWithRetryAsync(aside, at);
    } catch {
      // The error that brought it here says why.
    }
    throw error;
  }
  await removeAside(aside);
}
