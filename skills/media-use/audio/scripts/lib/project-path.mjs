// Paths taken from project files (audio_request.json, audio_meta.json), resolved the way the
// filesystem will: through every link, so a name inside the project cannot lead outside it.
import * as nodeFs from "node:fs";
import { lstatSync, realpathSync } from "node:fs";
import * as nodePath from "node:path";
import { basename, dirname, isAbsolute, join, resolve, sep, win32 } from "node:path";

// Where `abs` lands: its nearest existing part resolved through links, plus the parts not made
// yet. Null when a link on the way leads nowhere.
function realLocation(abs) {
  const missing = [];
  let at = abs;
  while (!lstatSync(at, { throwIfNoEntry: false })) {
    missing.unshift(basename(at));
    at = dirname(at);
  }
  try {
    return join(realpathSync(at), ...missing);
  } catch {
    return null;
  }
}

const within = (dir, path) => path === dir || path.startsWith(dir + sep);

/** `rel` (relative to the project) where it really lands, or null when it is absolute or lands outside the project. */
export function projectPath(hyperframesDir, rel) {
  if (typeof rel !== "string" || isAbsolute(rel) || win32.isAbsolute(rel)) return null;
  const root = realpathSync(hyperframesDir);
  const real = realLocation(resolve(root, rel));
  return real && within(root, real) ? real : null;
}

/** True when `rel` reaches its own place in the project with no link on the way. */
export function isPlainProjectPath(hyperframesDir, rel) {
  return projectPath(hyperframesDir, rel) === join(realpathSync(hyperframesDir), rel);
}

const BGM_LOG_NAME = /^bgm-\d+\.log$/;

// Two leading separators: a UNC share (\\host\share) or a device path (\\?\, \\.\), on Windows a network sign-in.
const NETWORK_OR_DEVICE = /^[\\/]{2}/;

/**
 * Whether the text of `value` alone names <project>/assets/bgm/<name>, as the engine writes it: absolute from the
 * project folder (or its real path), or relative to it. Only the project folder itself may be looked up here, and
 * only once the value already ends in assets/bgm/<name>; nothing the value names is touched.
 */
function namesOwnLog(hyperframesDir, value, name, { fs, pathApi }) {
  if (NETWORK_OR_DEVICE.test(value)) return false;
  const tail = pathApi.join("assets", "bgm", name);
  const full = pathApi.resolve(hyperframesDir, value);
  if (full === pathApi.resolve(hyperframesDir, tail)) return true;
  if (!pathApi.isAbsolute(value) || !full.endsWith(`${pathApi.sep}${tail}`)) return false;
  return full === pathApi.join(fs.realpathSync(hyperframesDir), tail);
}

/**
 * The detached BGM renderer's log named by `value` (audio_meta.json `bgm_log`), or null. Only a
 * regular file directly in <project>/assets/bgm named bgm-<digits>.log counts: the engine writes
 * its logs there and nowhere else. The value comes from a project file, so its text is checked
 * before any lookup: on Windows even an lstat of \\host\share\x signs in to that host. Any other
 * value, or one a lookup fails on, is null rather than an error.
 */
export function engineBgmLog(hyperframesDir, value, { fs = nodeFs, pathApi = nodePath } = {}) {
  if (typeof value !== "string" || !value || value.includes("\0")) return null;
  const name = pathApi.basename(value);
  if (!BGM_LOG_NAME.test(name)) return null;
  try {
    if (!namesOwnLog(hyperframesDir, value, name, { fs, pathApi })) return null;
    const root = fs.realpathSync(hyperframesDir);
    const bgmDir = pathApi.join(root, "assets", "bgm");
    // The folders on the way are real folders, not links, and the log is a regular file in the last one.
    for (const dir of [pathApi.join(root, "assets"), bgmDir]) {
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
    }
    const expected = pathApi.join(bgmDir, name);
    if (!fs.lstatSync(expected, { throwIfNoEntry: false })?.isFile()) return null;
    return fs.realpathSync(expected) === expected ? expected : null;
  } catch {
    return null;
  }
}
