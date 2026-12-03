import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { chmodSync, lstatSync, realpathSync, rmSync } from "node:fs";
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
  } catch {
    return undefined;
  }
  return madePrivate(dir, root);
}

function madePrivate(dir: string, root: string): PrivateCacheFolder | undefined {
  const firstNew = missingFrom(dir);
  try {
    const made = ensurePrivateCacheDir(dir, root);
    closeToOthers(made);
    return openToOthers(made) ? removed(firstNew) : { dir: made, root };
  } catch {
    return removed(firstNew);
  }
}

const removed = (path: string | undefined): undefined => {
  if (path) rmSync(path, { recursive: true, force: true });
  return undefined;
};

const missingFrom = (dir: string): string | undefined => {
  let first: string | undefined;
  for (let at = resolve(dir); !lstatSync(at, { throwIfNoEntry: false }); at = dirname(at))
    first = at;
  return first;
};

export const openToOthers = (dir: string): boolean => modeOpen(dir) || aclLetsOthersIn(dir);

const modeOpen = (dir: string): boolean => {
  const kind = process.getuid ? lstatSync(dir, { throwIfNoEntry: false }) : undefined;
  return !!kind && (kind.uid !== process.getuid?.() || (kind.mode & 0o077) !== 0);
};

/** On Linux, the folder on `dir`'s path whose access list lets another account in: null when none does, undefined
 * when getfacl fails. Elsewhere, and without getfacl (as on macOS), the mode alone decides. */
export function aclGrant(dir: string): string | null | undefined {
  if (process.platform !== "linux") return null;
  const paths = ancestry(dir);
  if (!paths) return undefined;
  const facl = spawnSync("getfacl", ["-p", ...paths], LIST);
  if ((facl.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
  if (facl.status !== 0 || facl.error || facl.stderr.trim() !== "") return undefined;
  return linuxAclGrant(facl.stdout, userInfo().username) ?? null;
}

export const aclLetsOthersIn = (dir: string): boolean => aclGrant(dir) !== null;

/** Whether access lists can be read here, so a folder outside the project can be shown to be the person's alone. */
export const aclsReadable = (): boolean =>
  process.platform === "linux" && spawnSync("getfacl", ["--version"], LIST).status === 0;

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

/** `getfacl -p`: the file whose named entry gives anyone but `user` effective access (after the mask). */
export const linuxAclGrant = (listing: string, user: string): string | undefined => {
  let file = "";
  for (const line of listing.split("\n")) {
    file = /^# file: (.*)$/.exec(line)?.[1] ?? file;
    const entry = /^(user|group):([^:]+):([rwx-]{3})(?:\s+#effective:([rwx-]{3}))?/.exec(line);
    if (entry && (entry[4] ?? entry[3]) !== "---" && !(entry[1] === "user" && entry[2] === user))
      return file;
  }
  return undefined;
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
  const grant = aclGrant(dir);
  if (grant === undefined)
    return `The access lists on the way to ${dir} could not be read (getfacl failed), so they cannot be verified. Set HYPERFRAMES_CACHE_DIR to a private folder of yours.`;
  if (grant)
    return `${grant} has an access list that lets another account in, which chmod does not change. Remove that entry (setfacl -x), ${elsewhere}.`;
  if (foreign && foreign !== dir)
    return `${foreign} can be changed by another user account. Remove its group and other write permissions (chmod go-w ${quoted(foreign)}), ${elsewhere}.`;
  return `${dir} can be opened or changed by another user account, or is not yours. Make it yours alone (chmod 700 ${quoted(dir)}), ${elsewhere}.`;
}

export function privateCacheFile(folder: PrivateCacheFolder, file: string): string | undefined {
  const path = join(folder.dir, file);
  return foreignWritablePath(path, folder.root) ? undefined : path;
}
