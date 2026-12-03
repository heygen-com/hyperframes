import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { chmodSync, lstatSync } from "node:fs";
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
    if (!create)
      return foreignWritablePath(dir, root) || openToOthers(dir) ? undefined : { dir, root };
    const made = ensurePrivateCacheDir(dir, root);
    closeToOthers(made);
    return openToOthers(made) ? undefined : { dir: made, root };
  } catch {
    return undefined;
  }
}

export const openToOthers = (dir: string): boolean => {
  const kind = process.getuid ? lstatSync(dir, { throwIfNoEntry: false }) : undefined;
  return (
    (!!kind && (kind.uid !== process.getuid?.() || (kind.mode & 0o077) !== 0)) ||
    aclLetsOthersIn(dir)
  );
};

/** Whether an access list on `dir` or above it lets another account in, whatever the mode says (or cannot be read). */
export function aclLetsOthersIn(dir: string): boolean {
  if (process.platform !== "darwin" && process.platform !== "linux") return false;
  const paths: string[] = [];
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (lstatSync(at, { throwIfNoEntry: false })) paths.push(at);
    if (dirname(at) === at) break;
  }
  const user = userInfo().username;
  if (process.platform === "darwin") {
    const listed = spawnSync("/bin/ls", ["-lde", ...paths], LIST);
    return listed.status !== 0 || aclAllowsOthers(listed.stdout, user, MAC_ENTRY);
  }
  const facl = spawnSync("getfacl", ["-p", ...paths], LIST);
  if (facl.status === 0) return aclAllowsOthers(facl.stdout, user, LINUX_ENTRY);
  const listed = spawnSync("/bin/ls", ["-ld", ...paths], LIST);
  return listed.status !== 0 || /^\S{10}\+/m.test(listed.stdout);
}

const LIST: SpawnSyncOptionsWithStringEncoding = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
  timeout: 5000,
};
// `ls -le` on macOS: ` 0: group:staff allow list`; `getfacl` on Linux: `user:alice:r-x` (named entries only).
const MAC_ENTRY = /^\s*\d+: (user|group):(\S+) (?:inherited )?(allow)/;
const LINUX_ENTRY = /^(user|group):([^:]+):(?!---)([rwx-]{3})/;

export const aclAllowsOthers = (listing: string, user: string, entry: RegExp): boolean =>
  listing.split("\n").some((line) => {
    const found = entry.exec(line);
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
  const foreign = foreignWritablePath(dir, root);
  const elsewhere = "or set HYPERFRAMES_CACHE_DIR to a private folder of yours";
  if (foreign && foreign !== dir)
    return `${foreign} can be changed by another user account. Remove its group and other write permissions (chmod go-w ${quoted(foreign)}), ${elsewhere}.`;
  return `${dir} can be opened or changed by another user account, or is not yours. Make it yours alone (chmod 700 ${quoted(dir)}), ${elsewhere}.`;
}

export function privateCacheFile(folder: PrivateCacheFolder, file: string): string | undefined {
  const path = join(folder.dir, file);
  return foreignWritablePath(path, folder.root) ? undefined : path;
}
