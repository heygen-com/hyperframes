import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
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

/** The first path from `root` down to `dir` that is there but not a folder, so nothing can be made under it. */
function fileInTheWay(dir: string, root: string): string | undefined {
  let at = root;
  for (const name of ["", ...relative(root, dir).split(sep).filter(Boolean)]) {
    at = join(at, name);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isDirectory() && !stat.isSymbolicLink()) return at;
  }
  return undefined;
}

function privateFolder(dir: string, root: string, create: boolean): PrivateCacheFolder | undefined {
  if (!create)
    return foreignWritablePath(dir, root) || fileInTheWay(dir, root) ? undefined : { dir, root };
  try {
    return { dir: ensurePrivateCacheDir(dir, root), root };
  } catch {
    return undefined;
  }
}

/** The named cache folder when no other account can change it, else the private per-user one. */
export function privateCacheFolder(
  name: string,
  { fallback = name, create = false }: { fallback?: string; create?: boolean } = {},
): PrivateCacheFolder | undefined {
  const named = namedCacheDir(name);
  const folder = named ? privateFolder(named, hyperframesCacheDir(), create) : undefined;
  if (folder) return folder;
  const root = join(homedir(), ".hyperframes");
  return privateFolder(join(root, fallback), root, create);
}

/** Why `name` has no private folder: a file in its way, or the folder another account can change. Else undefined. */
export function privateCacheProblem(name: string): string | undefined {
  if (privateCacheFolder(name)) return undefined;
  const root = join(homedir(), ".hyperframes");
  const file = fileInTheWay(join(root, name), root);
  if (file) return `${file} is a file, not a folder. Move it aside to turn this on.`;
  const foreign = foreignWritablePath(join(root, name), root) ?? join(root, name);
  return `${foreign} can be changed by another user account. Remove its group and other write permissions (chmod go-w) to turn this on.`;
}

export function privateCacheFile(folder: PrivateCacheFolder, file: string): string | undefined {
  const path = join(folder.dir, file);
  return foreignWritablePath(path, folder.root) ? undefined : path;
}
