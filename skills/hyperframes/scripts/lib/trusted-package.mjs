// A skill installed inside a project sits below the project's node_modules, so a bare import from a skill script
// would run whatever package the project ships under that name. These load a package only from an absolute path the
// person sets, the node_modules folder in their home folder, the folder `npm install --global` uses, or Volta's folder
// for that package when VOLTA_HOME is set. Node's own lookup is not used: it also reads every node_modules above the
// starting folder (such as one at the drive root) and NODE_PATH, which other accounts may be able to fill.
import "./windows-exe-search.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

// npm runs in the home folder, so no project's .npmrc can name the folder.
function askNpm(home) {
  const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const windows = process.platform === "win32";
  if (windows && !existsSync(npmCli)) return null;
  const [command, args] = windows
    ? [process.execPath, [npmCli, "root", "--global"]]
    : ["npm", ["root", "--global"]];
  const run = spawnSync(command, args, {
    cwd: home,
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const folder = run.status === 0 ? run.stdout.trim() : "";
  return isAbsolute(folder) ? folder : null;
}

const npmAnswers = new Map();

/** The folder `npm install --global` uses, as npm reports it; npm's default for the running Node when npm cannot say. */
export function npmGlobalFolder({ home = homedir(), env = process.env } = {}) {
  if (!npmAnswers.has(home)) npmAnswers.set(home, askNpm(home));
  const asked = npmAnswers.get(home);
  if (asked) return asked;
  if (process.platform === "win32")
    return join(env.APPDATA || dirname(process.execPath), "npm", "node_modules");
  return join(dirname(dirname(process.execPath)), "lib", "node_modules");
}

/** Where Volta keeps a package installed with `npm install --global`; null without an absolute VOLTA_HOME. */
function voltaFolder(name, env) {
  const volta = env.VOLTA_HOME;
  return volta && isAbsolute(volta)
    ? join(volta, "tools", "image", "packages", name, "lib", "node_modules")
    : null;
}

/** The folders a lookup of `name` without an override reads, for the message when none holds it. */
export const searchedFolders = ({ name, home = homedir(), globalFolder, env = process.env } = {}) =>
  [
    join(home, "node_modules"),
    globalFolder ?? npmGlobalFolder({ home, env }),
    name ? voltaFolder(name, env) : null,
  ].filter(Boolean);

/** The entry file of the package folder at absolute path `dir`, from its own package.json; null if it has none. */
function entryOf(dir) {
  if (!existsSync(join(dir, "package.json"))) return null;
  try {
    // An absolute request ending in a separator reads only this folder: no node_modules walk, no NODE_PATH.
    return createRequire(join(dir, "package.json")).resolve(`${dir}${sep}`);
  } catch {
    return null;
  }
}

const within = (folder, path) => {
  const rel = relative(folder, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** Throws when `path` or a folder above it belongs to another account, or every account can write it. */
function assertOwnedChain(path, euid) {
  for (let at = path; ; at = dirname(at)) {
    const stat = statSync(at);
    // root owns the system folders. A folder open to every account is allowed only with the sticky bit (as /tmp has),
    // which stops other accounts from renaming or replacing what is in it.
    const ownerOk = stat.uid === euid || stat.uid === 0;
    const sticky = stat.isDirectory() && (stat.mode & 0o1000) !== 0;
    if (!ownerOk || ((stat.mode & 0o002) !== 0 && !sticky)) {
      throw new Error(
        `${at} belongs to another account or every account can write it, so ${path} was not loaded`,
      );
    }
    if (dirname(at) === at) return;
  }
}

/**
 * The real path of the entry file of package folder `dir`, null when `dir` holds no package. Throws when the entry
 * leaves `dir`, when `dir` leaves `folder` (the folder it was looked up in, if any), or when another account controls
 * it or a folder above it.
 */
function checkedEntry(dir, { folder, euid }) {
  const entry = entryOf(dir);
  if (!entry) return null;
  const realDir = realpathSync(dir);
  const real = realpathSync(entry);
  if ((folder && !within(realpathSync(folder), realDir)) || !within(realDir, real))
    throw new Error(
      `${dir} leads to ${real}, outside the folder it was found in, so it was not loaded`,
    );
  if (euid != null) assertOwnedChain(real, euid);
  return real;
}

/**
 * The entry file of package `name`: from `override`, the absolute path of a package folder the person set, or else
 * from the node_modules in their home folder, npm's global folder, then Volta's folder, each read as exactly that
 * folder. Null when none has it; throws for a bad override or for a package another account controls.
 */
export function trustedPackageEntry(
  name,
  {
    override,
    overrideName,
    home = homedir(),
    globalFolder,
    env = process.env,
    euid = process.geteuid?.(),
  } = {},
) {
  if (override) {
    if (!isAbsolute(override)) {
      throw new Error(`${overrideName} must be an absolute path to a ${name} folder you installed`);
    }
    const entry = checkedEntry(override, { euid });
    if (!entry)
      throw new Error(`${overrideName} names ${override}, which holds no ${name} package`);
    return entry;
  }
  // npm is asked for its folder only when the home folder does not have the package.
  const folders = [
    () => join(home, "node_modules"),
    () => globalFolder ?? npmGlobalFolder({ home, env }),
    () => voltaFolder(name, env),
  ];
  for (const folderOf of folders) {
    const folder = folderOf();
    const entry = folder && checkedEntry(join(folder, name), { folder, euid });
    if (entry) return entry;
  }
  return null;
}

/** The module at a resolved entry, with its default export unwrapped. */
export async function importEntry(entry) {
  const loaded = await import(pathToFileURL(entry).href);
  return loaded.default ?? loaded;
}
