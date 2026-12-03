import { chmodSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  ensurePrivateCacheDir,
  foreignWritablePath,
  hyperframesCacheDir,
  namedCacheDir,
} from "@hyperframes/core/cache-dir";

export interface PrivateCacheFolder {
  dir: string;
  root: string;
}

function privateFolder(dir: string, root: string, create: boolean): PrivateCacheFolder | undefined {
  try {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === false) return undefined;
    if (!create)
      return foreignWritablePath(dir, root) || openToOthers(dir) ? undefined : { dir, root };
    const made = ensurePrivateCacheDir(dir, root);
    closeToOthers(made);
    return openToOthers(made) ? undefined : { dir: made, root };
  } catch {
    return undefined;
  }
}

/** Whether another account may open `dir`; exact on Linux, where access lists are capped by the group bits. */
export const openToOthers = (dir: string): boolean => {
  const kind = process.getuid ? lstatSync(dir, { throwIfNoEntry: false }) : undefined;
  return !!kind && (kind.uid !== process.getuid?.() || (kind.mode & 0o077) !== 0);
};

export const makePrivate = (folder: PrivateCacheFolder): PrivateCacheFolder | undefined => {
  const made = privateFolder(folder.dir, folder.root, true);
  return made?.dir === resolve(folder.dir) ? made : undefined;
};

const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;

const closeToOthers = (dir: string): void => {
  const kind = lstatSync(dir);
  if (kind.uid === process.getuid?.() && (kind.mode & 0o077) !== 0)
    chmodSync(dir, kind.mode & 0o700);
};

/** The named cache folder when no other account can open or change it, else the private per-user one. */
export function privateCacheFolder(
  name: string,
  { fallback = name, create = false }: { fallback?: string; create?: boolean } = {},
): PrivateCacheFolder | undefined {
  try {
    const named = namedCacheDir(name);
    const folder = named ? privateFolder(named, hyperframesCacheDir(), create) : undefined;
    if (folder) return folder;
    const root = join(homedir(), ".hyperframes");
    return privateFolder(join(root, fallback), root, create);
  } catch {
    return undefined;
  }
}

/** Why `name` has no private folder, naming the folder another account can change; undefined when it has one. */
export function privateCacheProblem(name: string): string | undefined {
  if (privateCacheFolder(name)) return undefined;
  const root = join(homedir(), ".hyperframes");
  const dir = join(root, name);
  const elsewhere = "or set HYPERFRAMES_CACHE_DIR to a private folder of yours";
  let foreign: string | undefined;
  try {
    foreign = foreignWritablePath(dir, root);
  } catch {
    return `${dir} is not a usable folder; remove what is in its place, ${elsewhere}.`;
  }
  if (foreign && foreign !== dir)
    return `${foreign} can be changed by another user account. Remove its group and other write permissions (chmod go-w ${quoted(foreign)}), ${elsewhere}.`;
  return `${dir} can be opened or changed by another user account, or is not yours. Make it yours alone (chmod 700 ${quoted(dir)}), ${elsewhere}.`;
}

export function privateCacheFile(folder: PrivateCacheFolder, file: string): string | undefined {
  const path = join(folder.dir, file);
  return foreignWritablePath(path, folder.root) ? undefined : path;
}
