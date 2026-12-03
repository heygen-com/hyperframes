// Every file Auto writes, reads back or adds to goes through here. A folder from someone else may hold links (or files
// sharing their data with another name) at the names Auto uses: a write replaces what is at its name, never writes
// through it, and a folder on the way that is a link is refused.
import { randomBytes } from "node:crypto";
import { constants, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { appendFile, copyFile, cp, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import { createStagingDir } from "@hyperframes/core/atomic-file";
import { isWithinProjectRoot } from "@hyperframes/parsers/asset-resolution";
import { replaceFile } from "../media-use/lib/link-safe-write.mjs";
import { Refused } from "./refused.js";

/** The one rule for every folder Auto reads or writes: a link is allowed only at or above `base` (the project root, or
 * for a folder outside it the person's temp or home folder, else the filesystem root), never between `base` and
 * `dir`. */
function refuseLinksBelow(base: string, dir: string): void {
  for (let at = resolve(dir); at !== resolve(base) && dirname(at) !== at; at = dirname(at))
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Refused(
        `${at} is a link; Auto works only in real folders. Remove the link and run again.`,
      );
}

/** Folder `dir` under `root`, made if missing; refused when a folder between them is a link. */
export function folderIn(root: string, dir: string): string {
  if (!isWithinProjectRoot(root, dir)) throw new Error(`${dir} is not inside ${root}`);
  refuseLinksBelow(root, dir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Whether `file` is a real file with no other name: a link, or a file sharing its data with another name, may lead
 * anywhere, so Auto neither reads it back nor adds to it. */
export function isOwnFile(file: string): boolean {
  const kind = lstatSync(file, { throwIfNoEntry: false });
  return !!kind && kind.isFile() && kind.nlink === 1;
}

/** `file` when it is missing or Auto's own; refused when it is a link or shares its data. */
export function ownOrMissing(file: string): string {
  if (lstatSync(file, { throwIfNoEntry: false }) && !isOwnFile(file))
    throw new Refused(
      `${file} is a link or shares its data with another file; Auto reads and adds only to its own files. Remove it and run again.`,
    );
  return file;
}

/** `file` made by `make` under a fresh name beside it (same extension, which ffmpeg reads the format from) and renamed
 * over it, so whatever was at the name is replaced, never written through. A throw leaves `file` as it was. */
export async function makeFile(
  file: string,
  make: (fresh: string) => Promise<unknown>,
): Promise<void> {
  const fresh = join(dirname(file), `.hf${randomBytes(6).toString("hex")}.${basename(file)}`);
  try {
    await make(fresh);
    await rename(fresh, file);
  } catch (error) {
    await rm(fresh, { force: true });
    throw error;
  }
}

/** A new folder in `dir` under a name nothing else has, for one step's own output; only that step removes it. */
export const freshFolder = (dir: string): string => createStagingDir(dir, ".hf");

export const writeOver = async (file: string, text: string): Promise<void> =>
  replaceFile(file, text);

export const copyOver = (from: string, file: string): Promise<void> =>
  makeFile(file, (fresh) => copyFile(from, fresh, constants.COPYFILE_EXCL));

export async function appendTo(file: string, text: string): Promise<void> {
  await appendFile(ownOrMissing(file), text);
}

/** Whether everything under `dir` is a real folder or file. A link may lead out of it, and a pipe or a device is read
 * as whatever feeds it, so a folder holding one is not copied or read. An unreadable folder is not real either. */
export function onlyRealEntries(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true, recursive: true }).every(
      (entry) => entry.isDirectory() || entry.isFile(),
    );
  } catch {
    return false;
  }
}

/** A folder copied in whole, without what `skip` names; a link or anything but a file or folder in it is refused, so
 * the copy holds only real files. */
export async function copyRealTree(
  from: string,
  to: string,
  skip: (src: string) => boolean = () => false,
): Promise<void> {
  await cp(from, to, {
    recursive: true,
    filter: (src) => {
      const kind = lstatSync(src);
      if (!kind.isDirectory() && !kind.isFile())
        throw new Refused(
          `${src} is ${kind.isSymbolicLink() ? "a link" : "not a file or folder"}; Auto copies a folder only as real files.`,
        );
      return !skip(src);
    },
  });
}

/** A file Auto writes into the project: its folder made inside the project, the file renamed over its name. */
export async function writeProjectFile(project: string, file: string, text: string): Promise<void> {
  folderIn(project, dirname(file));
  await writeOver(file, text);
}

/** The work folder before a step reads or writes it, by the one rule: inside the project the base is the project root;
 * outside it, the nearest of the temp and home folders that holds it, else the filesystem root (no link at all). */
export function workFolder(project: string, dir: string): string {
  if (isWithinProjectRoot(project, dir)) return folderIn(project, dir);
  const bases = [tmpdir(), homedir()].filter(
    (base) => isWithinProjectRoot(base, dir) && resolve(base) !== resolve(dir),
  );
  const base =
    bases.sort((a, b) => resolve(b).length - resolve(a).length)[0] ?? parse(resolve(dir)).root;
  refuseLinksBelow(base, dir);
  return dir;
}
