import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, realpathSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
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

interface AclOptions {
  aclsRequired?: boolean;
}

function privateFolder(
  dir: string,
  root: string,
  create: boolean,
  acls: AclOptions = {},
): PrivateCacheFolder | undefined {
  try {
    const kind = lstatSync(dir, { throwIfNoEntry: false });
    if ((kind && !kind.isDirectory()) || aclLetsOthersIn(dir, acls)) return undefined;
    if (!create) return foreignWritablePath(dir, root) || modeOpen(dir) ? undefined : { dir, root };
    return madePrivate(dir, root, acls);
  } catch {
    return undefined;
  }
}

function madePrivate(dir: string, root: string, acls: AclOptions): PrivateCacheFolder | undefined {
  const made: string[] = [];
  const ready = settled(() => {
    for (const at of missingLevels(dir)) if (madeHere(at)) made.push(at);
    const at = ensurePrivateCacheDir(dir, root);
    closeToOthers(at);
    return modeOpen(at) || aclLetsOthersIn(at, acls) ? undefined : at;
  });
  if (ready) return { dir: ready, root };
  for (const at of made.reverse()) settled(() => rmdirSync(at));
  return undefined;
}

const settled = <T>(run: () => T): T | undefined => {
  try {
    return run();
  } catch {
    return undefined;
  }
};

const missingLevels = (dir: string): string[] => {
  const levels: string[] = [];
  for (let at = resolve(dir); !lstatSync(at, { throwIfNoEntry: false }); at = dirname(at))
    levels.unshift(at);
  return levels;
};

const madeHere = (at: string): boolean => {
  try {
    mkdirSync(at, { mode: 0o700 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
};

export const openToOthers = (dir: string): boolean => modeOpen(dir) || aclLetsOthersIn(dir);

const modeOpen = (dir: string): boolean => {
  const kind = process.getuid ? lstatSync(dir, { throwIfNoEntry: false }) : undefined;
  return !!kind && (kind.uid !== process.getuid?.() || (kind.mode & 0o077) !== 0);
};

/** On Linux, the folder on `dir`'s path whose access list lets another account in: null when none does, undefined
 * when that is unknown. Without getfacl only `aclsRequired` makes it unknown; elsewhere the mode alone decides. */
export function aclGrant(
  dir: string,
  { aclsRequired = false }: AclOptions = {},
): string | null | undefined {
  if (process.platform !== "linux") return aclsRequired ? undefined : null;
  try {
    const paths = ancestry(dir);
    const facl = spawnSync("getfacl", ["-p", "-n", ...paths], LIST);
    const absent = (facl.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    if (absent && !aclsRequired) return null;
    if (facl.status !== 0 || facl.error || facl.stderr.trim() !== "") return undefined;
    return linuxAclGrant(facl.stdout, String(process.getuid?.()), paths);
  } catch {
    return undefined;
  }
}

export const aclLetsOthersIn = (dir: string, acls: AclOptions = {}): boolean =>
  aclGrant(dir, acls) !== null;

/** Whether access lists can be read here, so a folder outside the project can be shown to be the person's alone. */
export const aclsReadable = (): boolean =>
  process.platform === "linux" && spawnSync("getfacl", ["--version"], LIST).status === 0;

function ancestry(dir: string): string[] {
  const up = (from: string): string[] =>
    dirname(from) === from ? [from] : [from, ...up(dirname(from))];
  const named = up(resolve(dir)).filter((at) => lstatSync(at, { throwIfNoEntry: false }));
  return [...new Set([...up(realpathSync(named[0] ?? "/")), ...named])];
}

const LIST: SpawnSyncOptionsWithStringEncoding = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
  timeout: 5000,
};

/** `getfacl -p -n`: the file whose named entry gives an account other than `uid` effective access (after the mask);
 * null when none does, undefined when a file in `paths` has no complete list. */
export const linuxAclGrant = (
  listing: string,
  uid: string,
  paths: string[],
): string | null | undefined => {
  const lists = new Map<string, string[]>();
  let lines: string[] = [];
  for (const line of listing.split("\n")) {
    const file = /^# file: (.*)$/.exec(line)?.[1];
    if (file === undefined) lines.push(line);
    else lists.set(unescaped(file), (lines = []));
  }
  const complete = (at: string) =>
    ["user::", "group::", "other::"].every((base) =>
      lists.get(at)?.some((line) => line.startsWith(base)),
    );
  if (!paths.every(complete)) return undefined;
  for (const [file, entries] of lists) if (entries.some((line) => grants(line, uid))) return file;
  return null;
};

const grants = (line: string, uid: string): boolean => {
  const entry = /^(user|group):([^:]+):([rwx-]{3})(?:\s+#effective:([rwx-]{3}))?/.exec(line);
  return !!entry && (entry[4] ?? entry[3]) !== "---" && !(entry[1] === "user" && entry[2] === uid);
};

const unescaped = (name: string): string =>
  name.replace(/(?:\\[0-7]{3})+|\\\\/g, (run) =>
    run === "\\\\"
      ? "\\"
      : Buffer.from(
          run
            .slice(1)
            .split("\\")
            .map((code) => Number.parseInt(code, 8)),
        ).toString(),
  );

export const makePrivate = (folder: PrivateCacheFolder): PrivateCacheFolder | undefined => {
  const made = privateFolder(folder.dir, folder.root, true, { aclsRequired: true });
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
  {
    fallback = name,
    create = false,
    ...acls
  }: { fallback?: string; create?: boolean } & AclOptions = {},
): PrivateCacheFolder | undefined {
  const named = namedCacheDir(name);
  const folder = named ? privateFolder(named, hyperframesCacheDir(), create, acls) : undefined;
  if (folder) return folder;
  const root = join(homedir(), ".hyperframes");
  return privateFolder(join(root, fallback), root, create, acls);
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
