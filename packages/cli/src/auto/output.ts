// Every file Auto writes, reads back or adds to goes through here. A folder from someone else may hold links (or files
// sharing their data with another name) at the names Auto uses: a write replaces what is at its name, never writes
// through it, and a folder on the way that is a link is refused.
import { randomBytes } from "node:crypto";
import { constants, existsSync, lstatSync, mkdirSync, realpathSync, statfsSync } from "node:fs";
import { appendFile, copyFile, cp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createStagingDir } from "@hyperframes/core/atomic-file";
import { foreignWritablePath } from "@hyperframes/core/cache-dir";
import { isWithinProjectRoot } from "@hyperframes/parsers/asset-resolution";
import { replaceFile } from "../media-use/lib/link-safe-write.mjs";
import { makePrivate, openToOthers, privateCacheFolder } from "../utils/privateCacheFolder.js";
import { Refused } from "./refused.js";

/** The one rule for every folder Auto reads or writes: a link is allowed only at or above `base` (the project root, or
 * a private folder of the person's), never between `base` and `dir`. */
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

/** The work folder before a step reads or writes it, as the one path to use: inside the project, below its root;
 * outside it, only below a folder no other account can open or change (the person's temp folder, by its real path, or
 * Auto's private cache folder, made only when `make` picks it). */
export function workFolder(project: string, dir: string, { make = false } = {}): string {
  if (isWithinProjectRoot(project, dir))
    return make ? folderIn(project, dir) : linkFree(project, dir);
  const base = outsideBase(project, dir, make);
  if ("refusal" in base) throw new Refused(base.refusal);
  return base.path;
}

// Only on Linux does the mode bound every grant (an access list's named entries are capped by the group bits); macOS
// and Windows access lists are not, so there Auto keeps its work in the project.
export const verifiesOutsideFolders = (): boolean => process.platform === "linux";

/** `dir` below a base verified by owner and mode alone, or the whole refusal; never throws. */
function outsideBase(
  project: string,
  dir: string,
  make: boolean,
): { path: string } | { refusal: string } {
  const inProject = join(project, ".hyperframes", "auto");
  if (!verifiesOutsideFolders())
    return {
      refusal: `${dir} is outside the project; on this system Auto keeps its work folder in the project. Leave out --out, or use ${inProject}.`,
    };
  try {
    const temp = ownTemp();
    const path = (temp && onRealBase(tmpdir(), temp, dir)) || inCache(dir, make);
    if (path) return { path };
  } catch (error) {
    if (error instanceof Refused) return { refusal: error.message };
  }
  const cache = localCache()?.dir;
  return {
    refusal: `${dir} is outside the project and outside a private folder of yours. Pass --project <folder>, or keep the work folder in ${inProject}${cache ? ` or in ${cache}` : ""}.`,
  };
}

/** `dir` on the checked real path `real` of base `named`, given by either name, with no link below the base. */
function onRealBase(named: string, real: string, dir: string): string | undefined {
  if (isWithinProjectRoot(real, dir)) return oneDisk(real, linkFree(real, resolve(dir)));
  if (!isWithinProjectRoot(named, dir)) return undefined;
  return oneDisk(real, linkFree(real, join(real, relative(resolve(named), resolve(dir)))));
}

/** `dir` when every folder of it that exists below `base` is on `base`'s filesystem; a mount below it is refused. */
function oneDisk(base: string, dir: string): string {
  const disk = lstatSync(base).dev;
  for (let at = resolve(dir); at !== resolve(base) && dirname(at) !== at; at = dirname(at))
    if ((lstatSync(at, { throwIfNoEntry: false })?.dev ?? disk) !== disk)
      throw new Refused(
        `${at} is a mount on another filesystem below ${base}; Auto keeps its work folder on the private folder's own filesystem. Pick a folder that is not below a mount, or keep the work folder in the project.`,
      );
  return dir;
}

/** `dir` in Auto's cache folder, which a new work folder makes private where it was found. */
function inCache(dir: string, make: boolean): string | undefined {
  const cache = localCache();
  if (!cache || !holds(cache.dir, dir) || (make && !makePrivate(cache))) return undefined;
  return existsSync(cache.dir) ? onRealBase(cache.dir, realpathSync(cache.dir), dir) : resolve(dir);
}

const holds = (base: string, dir: string): boolean =>
  isWithinProjectRoot(base, dir) ||
  (existsSync(base) && isWithinProjectRoot(realpathSync(base), dir));

const linkFree = (base: string, dir: string): string => (refuseLinksBelow(base, dir), dir);

function ownTemp(): string | undefined {
  if (!existsSync(tmpdir())) return undefined;
  const temp = realpathSync(tmpdir());
  const own = lstatSync(temp).isDirectory() && !openToOthers(temp) && onLocalDisk(temp);
  return own && !foreignWritablePath(temp, temp) ? temp : undefined;
}

const localCache = () => {
  const cache = privateCacheFolder("auto");
  return cache && onLocalDisk(cache.dir) ? cache : undefined;
};

// statfs magic numbers of local filesystems whose mode is the whole story (ext2/3/4, xfs, btrfs, tmpfs); on a network
// mount (NFS, SMB), or an overlay that may sit on one, the mode bits need not be what is enforced.
const LOCAL_POSIX = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994]);

/** Whether `dir` (or, while it is missing, the folder it would be made in) and every folder above it are local. */
export function onLocalDisk(dir: string): boolean {
  try {
    let at = resolve(dir);
    while (!existsSync(at)) at = dirname(at);
    for (at = realpathSync(at); ; at = dirname(at)) {
      if (!LOCAL_POSIX.has(statfsSync(at).type)) return false;
      if (dirname(at) === at) return true;
    }
  } catch {
    return false;
  }
}
