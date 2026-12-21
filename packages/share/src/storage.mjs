// @ts-check
import {
  lstat,
  mkdir,
  open,
  realpath,
  writeFile,
  rename as renameFile,
  rm as remove,
} from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";

/** @param {unknown} error */
export const errorCode = (error) =>
  error instanceof Error && "code" in error ? error.code : undefined;

/** @template T @param {() => Promise<T>} run */
async function retryBusy(run) {
  const waits = [10, 25, 50, 100, 200];
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const delay = waits[attempt];
      if (
        process.platform !== "win32" ||
        !["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"].includes(String(errorCode(error))) ||
        delay === undefined
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
/** @param {string} from @param {string} to */
export const rename = (from, to) => retryBusy(() => renameFile(from, to));
/** @param {string} path @param {import("node:fs").RmOptions} [options] */
export const rm = (path, options) => retryBusy(() => remove(path, options));

/** Create metadata folders inside an existing root. @param {string} root @param {string} rel @param {number} [mode] */
export async function mkdirInside(root, rel, mode) {
  let dir = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    if (part === ".." || part === ".") throw new Error("Invalid metadata directory.");
    dir = join(dir, part);
    await mkdir(dir, { mode }).catch((error) => {
      if (errorCode(error) !== "EEXIST") throw error;
    });
    if (!(await lstat(dir)).isDirectory())
      throw new Error("The destination must be a real folder, not a link.");
  }
  return dir;
}
/** @type {Map<string, Promise<void>>} */
const queued = new Map();
/** @param {string} path @param {unknown} data */
export function writeJsonAtomic(path, data) {
  const text = JSON.stringify(data, null, 2);
  const save = (queued.get(path) ?? Promise.resolve()).then(async () => {
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, text, { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  });
  const settled = save.catch(() => {});
  queued.set(path, settled);
  void settled.then(() => queued.get(path) === settled && queued.delete(path));
  return save;
}
export class SharingStateError extends Error {
  /** @param {string} path @param {unknown} [cause] */
  constructor(path, cause) {
    super(
      `Sharing state in .hyperframes/${basename(path)} could not be read. Restore this file from a backup, or contact support to reconnect the existing share. Keep the file; deleting it can lose recovery state or create a duplicate share.`,
      { cause },
    );
    this.name = "SharingStateError";
  }
}

/** @param {string} path */
async function entryAt(path) {
  return lstat(path, { bigint: true }).catch((error) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
}

/** @param {import("node:fs").BigIntStats} a @param {import("node:fs").BigIntStats} b */
const sameEntry = (a, b) => a.dev === b.dev && a.ino === b.ino;

/** @param {import("node:fs").BigIntStats} info */
// A just-replaced regular file may already have lost its directory entry.
const isStateFile = (info) => info.isFile() && info.nlink <= 1n;

const STATE_READ_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** @param {string} path */
async function readStateText(path) {
  const folder = dirname(resolve(path));
  // A project can be opened through an alias. Anchor its metadata to the resolved project.
  const root = await realpath(dirname(folder)).catch((error) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (root === null) return null;
  const dir = join(root, basename(folder));
  const directory = await entryAt(dir);
  if (!directory) return null;
  if (!directory.isDirectory()) throw new Error("Expected a metadata directory.");

  const file = join(dir, basename(path));
  const checkDirectory = async () => {
    const current = await lstat(dir, { bigint: true });
    if (
      !current.isDirectory() ||
      !sameEntry(directory, current) ||
      relative(root, dirname(await realpath(dir))) !== ""
    )
      throw new Error("The metadata directory changed.");
  };
  try {
    return await readCurrentStateFile(file, checkDirectory);
  } catch (error) {
    if (errorCode(error) === "ENOENT" && !(await entryAt(dir))) return null;
    throw error;
  }
}

/** @param {string} file @param {() => Promise<void>} checkDirectory */
async function readCurrentStateFile(file, checkDirectory) {
  for (const delay of [0, 0, 5, 25, 100]) {
    if (delay) await new Promise((done) => setTimeout(done, delay));
    const named = await entryAt(file);
    await checkDirectory();
    if (!named) return null;
    if (!isStateFile(named)) throw new Error("Expected a regular metadata file.");
    const handle = await open(file, STATE_READ_FLAGS).catch((error) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (!handle) continue;
    try {
      const text = await readStateFile(handle, file, named, checkDirectory);
      if (text !== undefined) return text;
    } finally {
      await handle.close();
    }
  }
  if (!(await entryAt(file))) {
    await checkDirectory();
    return null;
  }
  throw new Error("The metadata file kept changing.");
}

/** @param {import("node:fs/promises").FileHandle} handle @param {string} file
 * @param {import("node:fs").BigIntStats} named @param {() => Promise<void>} checkDirectory */
async function readStateFile(handle, file, named, checkDirectory) {
  const opened = await handle.stat({ bigint: true });
  const current = await entryAt(file);
  await checkDirectory();
  if (!isStateFile(opened)) throw new Error("Expected a regular metadata file.");
  if (!current) return null;
  if (!isStateFile(current)) throw new Error("Expected a regular metadata file.");
  // An atomic save can replace the name on either side of open. Either matching lookup
  // identifies the complete record held by this descriptor.
  if (sameEntry(current, opened) || sameEntry(named, opened)) return handle.readFile("utf8");
  return undefined;
}

/** @template T @param {string} path @param {T} fallback @returns {Promise<Record<string, unknown> | Exclude<T, object>>} */
export async function readJsonOr(path, fallback) {
  try {
    const text = await readStateText(path);
    return text === null ? /** @type {Exclude<T, object>} */ (fallback) : JSON.parse(text);
  } catch (error) {
    throw new SharingStateError(path, error);
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export const isJsonObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** @param {unknown} value @returns {value is string} */
export const isSavedId = (value) => typeof value === "string" && value.trim() !== "";

/** @param {unknown} value @returns {value is string | null} */
export const isNullableSavedId = (value) => value === null || isSavedId(value);

/** @param {unknown} value @returns {value is string | null | undefined} */
export const isOptionalSavedId = (value) => value === undefined || isNullableSavedId(value);

/** @param {unknown} value @returns {value is boolean | undefined} */
export const isOptionalBoolean = (value) => value === undefined || typeof value === "boolean";

/** An absent file is the only source of an empty record. @param {string} path */
export async function readJsonRecord(path) {
  const value = await readJsonOr(path, undefined);
  if (value === undefined) return null;
  if (!isJsonObject(value)) throw new SharingStateError(path);
  return value;
}
