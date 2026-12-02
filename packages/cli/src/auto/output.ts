// Every file Auto writes, reads back or adds to goes through here. A folder from someone else may hold links (or files
// sharing their data with another name) at the names Auto uses: a write replaces what is at its name, never writes
// through it, and a folder on the way that is a link is refused.
import { randomBytes } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { appendFile, copyFile, cp, rename, rm } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { isWithinProjectRoot } from "@hyperframes/parsers/asset-resolution";
import { ownFolder, replaceFile } from "../media-use/lib/link-safe-write.mjs";
import { Refused } from "./refused.js";

/** Folder `dir` under `root`, made if missing; refused when a folder on the way is a link. */
export function folderIn(root: string, dir: string): string {
  if (!isWithinProjectRoot(root, dir)) throw new Error(`${dir} is not inside ${root}`);
  try {
    return ownFolder(root, relative(root, dir));
  } catch (error) {
    throw new Refused(
      `${error instanceof Error ? error.message : String(error)}. Remove the link and run again.`,
    );
  }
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

export const writeOver = async (file: string, text: string): Promise<void> =>
  replaceFile(file, text);

export const copyOver = (from: string, file: string): Promise<void> =>
  makeFile(file, (fresh) => copyFile(from, fresh, constants.COPYFILE_EXCL));

export async function appendTo(file: string, text: string): Promise<void> {
  await appendFile(ownOrMissing(file), text);
}

/** A folder copied in whole, without what `skip` names; a link in it is refused, so the copy holds only real files. */
export async function copyRealTree(
  from: string,
  to: string,
  skip: (src: string) => boolean = () => false,
): Promise<void> {
  await cp(from, to, {
    recursive: true,
    filter: (src) => {
      if (lstatSync(src).isSymbolicLink())
        throw new Refused(`${src} is a link; Auto copies a folder only as real files.`);
      return !skip(src);
    },
  });
}

/** A file Auto writes into the project: its folder made inside the project, the file renamed over its name. */
export async function writeProjectFile(project: string, file: string, text: string): Promise<void> {
  folderIn(project, dirname(file));
  await writeOver(file, text);
}

/** The work folder before a step uses it: under the project, no folder on the way from it is a link; anywhere else,
 * the folder itself is not a link. */
export function workFolder(project: string, dir: string): string {
  if (isWithinProjectRoot(project, dir)) return folderIn(project, dir);
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Refused(
      `${dir} is a link; Auto works only in a real folder. Remove the link and run again.`,
    );
  return dir;
}
