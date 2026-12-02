import { homedir } from "node:os";
import { join } from "node:path";
import {
  ensurePrivateCacheDir,
  foreignWritablePath,
  hyperframesCacheDir,
  namedCacheDir,
} from "@hyperframes/core/cache-dir";

export interface PrivateCacheFolder {
  /** The folder itself. */
  dir: string;
  /** The cache root the folder sits in; every folder from here down is private. */
  root: string;
}

function privateFolder(dir: string, root: string, create: boolean): PrivateCacheFolder | undefined {
  if (!create) return foreignWritablePath(dir, root) ? undefined : { dir, root };
  try {
    return { dir: ensurePrivateCacheDir(dir, root), root };
  } catch {
    return undefined;
  }
}

/**
 * A cache folder whose contents are trusted, so it must be one no other account can change.
 *
 * `<HYPERFRAMES_CACHE_DIR>/<name>` is used when that root and every folder down to it are
 * private. Otherwise the per-user `~/.hyperframes/<fallback>` is used, created through the
 * same rule. Returns undefined when neither is private: the caller then neither reads nor
 * writes a cache and asks the network instead.
 *
 * With `create`, missing folders are made and this user's own group-writable folders are
 * closed, as the private-cache rule does for pinned downloads. Without it, nothing on disk
 * changes, so a read never leaves folders behind.
 */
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

/** `file` inside `folder`, or undefined when another account owns or can change it. */
export function privateCacheFile(folder: PrivateCacheFolder, file: string): string | undefined {
  const path = join(folder.dir, file);
  return foreignWritablePath(path, folder.root) ? undefined : path;
}
