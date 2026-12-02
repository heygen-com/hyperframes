import { homedir } from "node:os";
import { join } from "node:path";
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
  if (!create) return foreignWritablePath(dir, root) ? undefined : { dir, root };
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

export function privateCacheFile(folder: PrivateCacheFolder, file: string): string | undefined {
  const path = join(folder.dir, file);
  return foreignWritablePath(path, folder.root) ? undefined : path;
}
