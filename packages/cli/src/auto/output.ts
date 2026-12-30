// Every file Auto writes, reads back or adds to goes through here. A folder from someone else may hold links (or files
// sharing their data with another name) at the names Auto uses: a write replaces what is at its name, never writes
// through it, and a folder on the way that is a link is refused.
import { randomBytes } from "node:crypto";
import {
  accessSync,
  type BigIntStats,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync,
} from "node:fs";
import { appendFile, copyFile, cp, rm } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createStagingDir } from "@hyperframes/core/atomic-file";
import { renameRidingWindowsHolds, replaceFile } from "../media-use/lib/link-safe-write.mjs";
import { Refused } from "./refused.js";
import { pathArg } from "../utils/shellArg.js";

/** The one rule for every folder Auto reads or writes: a link is allowed only at or above `base` (the project root),
 * never between `base` and `dir`. */
export function refuseLinksBelow(base: string, dir: string): void {
  for (let at = resolve(dir); at !== resolve(base) && dirname(at) !== at; at = dirname(at))
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Refused(
        `${at} is a link; Auto works only in real folders. Remove the link and run again.`,
        "link",
      );
}

/** Folder `dir` under `root`, made if missing; refused when a folder between them is a link. */
export function folderIn(root: string, dir: string): string {
  const base = rootOnPath(root, dir);
  if (!base) throw new Error(`${dir} is not inside ${root}`);
  refuseLinksBelow(base, dir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The folder on `dir`'s path that is `root` itself, as `dir` spells it: the same path, or the same folder by file
 * identity and not a link. Never a case-blind compare: on Windows a case-sensitive folder may differ only in case. */
function rootOnPath(root: string, dir: string): string | undefined {
  const top = resolve(root);
  const project = statSync(top, { bigint: true, throwIfNoEntry: false });
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (at === top || isFolder(at, project)) return at;
    if (dirname(at) === at) return undefined;
  }
}

const isFolder = (at: string, folder: BigIntStats | undefined): boolean => {
  const kind = folder?.ino ? lstatSync(at, { bigint: true, throwIfNoEntry: false }) : undefined;
  return !!kind && !kind.isSymbolicLink() && kind.dev === folder?.dev && kind.ino === folder?.ino;
};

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
      "link",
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
    renameRidingWindowsHolds(fresh, file);
  } catch (error) {
    await rm(fresh, { force: true });
    throw error;
  }
}

/** A new folder in `dir` under a name nothing else has, for one step's own output; only that step removes it. */
export const freshFolder = (dir: string): string => createStagingDir(dir, ".hf");

export const writeOver = async (file: string, text: string | Uint8Array): Promise<void> =>
  replaceFile(file, text);

export const copyOver = (from: string, file: string): Promise<void> =>
  makeFile(file, (fresh) => copyFile(from, fresh, constants.COPYFILE_EXCL));

export const copyOwn = async (
  from: string,
  file: string,
  refusal = `${from} is a link or shares its data with another file; Auto copies only its own files.`,
): Promise<void> => {
  if (lstatSync(from, { throwIfNoEntry: false }) && !isOwnFile(from))
    throw new Refused(refusal, "link");
  return copyOver(from, file);
};

export async function appendTo(file: string, text: string): Promise<void> {
  await appendFile(ownOrMissing(file), text);
}

export function onlyRealEntries(dir: string): boolean {
  try {
    const template = join(dir, "template");
    for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
      if (entry.isDirectory()) continue;
      if (!entry.isFile()) return false;
      // Layout copies every template asset, including files the picker never opens.
      if (entry.parentPath === template || entry.parentPath.startsWith(template + sep))
        accessSync(join(entry.parentPath, entry.name), constants.R_OK);
    }
    return true;
  } catch {
    return false;
  }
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
      const kind = lstatSync(src);
      if (!kind.isDirectory() && !kind.isFile())
        throw new Refused(
          `${src} is ${kind.isSymbolicLink() ? "a link" : "not a file or folder"}; Auto copies a folder only as real files.`,
          kind.isSymbolicLink() ? "link" : "special_file",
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

/** The work folder before a step reads or writes it, as the one path to use: below the project root, with no link
 * between them, made only when `make` asks. A folder outside the project is refused on every system; the refusal
 * names the flag to change: `--out` for a new run, `--project` when the project was only the current folder. */
export function workFolder(
  project: string,
  dir: string,
  { make = false, byCurrentFolder = false } = {},
): string {
  const base = rootOnPath(project, dir);
  if (!base) throw new Refused(outsideRefusal(project, dir, make, byCurrentFolder), "outside");
  refuseLinksBelow(base, dir);
  if (make) mkdirSync(dir, { recursive: true });
  return dir;
}

/** `dir` as a work folder strictly inside `project`: never the project itself, nor beyond a link. */
export function workFolderIn(project: string, dir: string): string {
  workFolder(project, dir);
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() === false)
    throw new Refused(
      `${dir} is a file; Auto keeps its work in a folder of its own inside the project.`,
      "work_folder",
    );
  if (rootOnPath(project, dir) === resolve(dir))
    throw new Refused(
      `${dir} is the project itself; Auto keeps its work in a folder of its own inside it.`,
      "work_folder",
    );
  return dir;
}

function outsideRefusal(
  project: string,
  dir: string,
  make: boolean,
  byCurrentFolder: boolean,
): string {
  const inProject = join(project, ".hyperframes", "auto");
  if (make)
    return `${dir} is outside the project; Auto keeps its work folder in the project. Leave out --out, or use --out ${pathArg(inProject) ?? "<that folder>"}.`;
  if (byCurrentFolder)
    return `${dir} is outside the project, which is the current folder when no --project is given. Pass --project with the project folder that holds it.`;
  return `${dir} is outside the project ${project}; Auto keeps its work folder in the project. Use --work ${pathArg(inProject) ?? "<that folder>"}.`;
}
