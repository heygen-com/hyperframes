import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { chmodSync, lstatSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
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
    const kind = lstatSync(dir, { throwIfNoEntry: false });
    if ((kind && !kind.isDirectory()) || aclLetsOthersIn(dir)) return undefined;
    if (!create) return foreignWritablePath(dir, root) || modeOpen(dir) ? undefined : { dir, root };
    const made = ensurePrivateCacheDir(dir, root);
    closeToOthers(made);
    return openToOthers(made) ? undefined : { dir: made, root };
  } catch {
    return undefined;
  }
}

export const openToOthers = (dir: string): boolean => modeOpen(dir) || aclLetsOthersIn(dir);

const modeOpen = (dir: string): boolean => {
  const kind = process.getuid ? lstatSync(dir, { throwIfNoEntry: false }) : undefined;
  return !!kind && (kind.uid !== process.getuid?.() || (kind.mode & 0o077) !== 0);
};

/** On Linux, whether an access list on `dir` or above lets another account in (or cannot be read). */
export function aclLetsOthersIn(dir: string): boolean {
  if (process.platform !== "linux") return false;
  const paths = ancestry(dir);
  if (!paths) return true;
  const facl = spawnSync("getfacl", ["-p", ...paths], LIST);
  if (facl.status === 0) return linuxAclsLetOthersIn(facl.stdout, userInfo().username);
  // Without getfacl, ls shows only that a folder has an access list, so any list is refused.
  const listed = spawnSync("/bin/ls", ["-ld", ...paths], LIST);
  return listed.status !== 0 || !lsShowsOnlyPlainModes(listed.stdout, paths.length);
}

/** `ls -ld`: one line per folder, each mode followed by nothing but a space or an SELinux `.`. */
export const lsShowsOnlyPlainModes = (listing: string, folders: number): boolean => {
  const modes = listing.split("\n").filter((line) => /^[-bcdlps][-rwxsStT]{9}/.test(line));
  return modes.length === folders && modes.every((line) => /^\S{10}[ .]/.test(line));
};

function ancestry(dir: string): string[] | undefined {
  const up = (from: string): string[] =>
    dirname(from) === from ? [from] : [from, ...up(dirname(from))];
  const named = up(resolve(dir)).filter((at) => lstatSync(at, { throwIfNoEntry: false }));
  try {
    return [...new Set([...named, ...up(realpathSync(named[0] ?? "/"))])];
  } catch {
    return undefined;
  }
}

const LIST: SpawnSyncOptionsWithStringEncoding = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
  timeout: 5000,
};

export const linuxAclsLetOthersIn = (listing: string, user: string): boolean =>
  listing.split("\n").some((line) => {
    const found = /^(user|group):([^:]+):(?!---)[rwx-]{3}/.exec(line);
    return !!found && !(found[1] === "user" && found[2] === user);
  });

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
  const named = namedCacheDir(name);
  const folder = named ? privateFolder(named, hyperframesCacheDir(), create) : undefined;
  if (folder) return folder;
  const root = join(homedir(), ".hyperframes");
  return privateFolder(join(root, fallback), root, create);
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
  const listed = aclFolder(dir);
  if (listed)
    return `${listed} has an access list that lets another account in, which chmod does not change. Remove that entry (setfacl -x), ${elsewhere}.`;
  if (foreign && foreign !== dir)
    return `${foreign} can be changed by another user account. Remove its group and other write permissions (chmod go-w ${quoted(foreign)}), ${elsewhere}.`;
  return `${dir} can be opened or changed by another user account, or is not yours. Make it yours alone (chmod 700 ${quoted(dir)}), ${elsewhere}.`;
}

const aclFolder = (dir: string): string | undefined => {
  const down = (at: string): string[] => (dirname(at) === at ? [at] : [...down(dirname(at)), at]);
  return down(resolve(dir)).find(
    (at) => lstatSync(at, { throwIfNoEntry: false }) && aclLetsOthersIn(at),
  );
};

export function privateCacheFile(folder: PrivateCacheFolder, file: string): string | undefined {
  const path = join(folder.dir, file);
  return foreignWritablePath(path, folder.root) ? undefined : path;
}
