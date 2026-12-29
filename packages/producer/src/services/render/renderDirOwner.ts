import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ownerRecordState, processOwnerRecord, type OwnerRecord } from "@hyperframes/engine";
import { renderWorkRoot } from "@hyperframes/core/cache-dir";
import { RENDER_TEMP_DIR } from "@hyperframes/core/project-folders";
import { createStagingDir, toWin32LongPath } from "@hyperframes/core/atomic-file";
import { removeHalfFilmOf } from "./refusedRename.js";

const OWNER_FILE = "owner.json";
const OWNER_RECORD_MAX_BYTES = 64 * 1024;
/** Where a staging dir parks the previous output while swapping in the new one. */
export const TRANSACTION_BACKUP = "backup";
/** A `--debug` render's work dir, named by its job id. */
export const RENDER_JOB_DIR = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function ensureFolder(dir: string): void {
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  mkdirSync(toWin32LongPath(dir), { recursive: true });
}

/** A render's private temp dir, stamped with the process that owns it so a later sweep can tell it was abandoned. */
export function createOwnedRenderDir(prefix: string): string {
  const dir = createStagingDir(dirname(prefix), basename(prefix));
  writeFileSync(toWin32LongPath(join(dir, OWNER_FILE)), JSON.stringify(processOwnerRecord()));
  return dir;
}

/** "gone" only for an owner in this pid scope that has exited; "none" when there is no owner file, else "unknown". A
 * pipe, device or link at the owner file's name is never read: it reads as "unknown" without waiting on it. */
function ownerState(dir: string): "gone" | "live" | "unknown" | "none" {
  let fd: number;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(join(dir, OWNER_FILE), flags);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unknown";
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > OWNER_RECORD_MAX_BYTES) return "unknown";
    return ownerRecordState(JSON.parse(readFileSync(fd, "utf-8")) as OwnerRecord);
  } catch {
    return "unknown";
  } finally {
    closeSync(fd);
  }
}

/** A folder this account made and no other can write; another account's folder in a shared temp folder is left alone. */
function isOwnFolder(stat: Stats): boolean {
  if (!stat.isDirectory()) return false;
  const uid = process.getuid?.();
  return uid === undefined || (stat.uid === uid && (stat.mode & 0o022) === 0);
}

function newestWriteMs(path: string): number {
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return readdirSync(path).reduce(
    (newest, name) => Math.max(newest, newestWriteMs(join(path, name))),
    stat.mtimeMs,
  );
}

function isAbandoned(dir: string, ownerlessIdleMs: number | undefined, now: number): boolean {
  try {
    if (
      !isOwnFolder(lstatSync(dir)) ||
      lstatSync(join(dir, TRANSACTION_BACKUP), { throwIfNoEntry: false })
    )
      return false;
    const owner = ownerState(dir);
    if (owner === "gone") return true;
    return (
      owner === "none" &&
      ownerlessIdleMs !== undefined &&
      now - newestWriteMs(dir) >= ownerlessIdleMs
    );
  } catch {
    // Vanished or unreadable mid-scan: not provably abandoned.
    return false;
  }
}

export interface AbandonedRenderDirOptions {
  /** Also count dirs with no owner record once nothing in them has been written for this long. */
  ownerlessIdleMs?: number;
  /** Names to consider instead of render temp dir names. */
  names?: RegExp;
}

/** Render temp dirs under `parent` no running render owns; never a staging dir holding {@link TRANSACTION_BACKUP}. */
export function listAbandonedRenderDirs(
  parent: string,
  options: AbandonedRenderDirOptions = {},
): string[] {
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return [];
  }
  const now = Date.now();
  return names
    .filter((name) => (options.names ?? RENDER_TEMP_DIR).test(name))
    .map((name) => join(parent, name))
    .filter((dir) => isAbandoned(dir, options.ownerlessIdleMs, now));
}

/** Half film outside first: the drawn one in here proves it. Owner record last: no reclaim without it. */
export function removeTransactionDirectory(
  directory: string,
  remove: (path: string) => void = (path) =>
    rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
): void {
  removeHalfFilmOf(directory);
  if (!existsSync(toWin32LongPath(directory))) return;
  for (const entry of readdirSync(toWin32LongPath(directory)))
    if (entry !== OWNER_FILE) remove(join(directory, entry));
  remove(directory);
}

/** Removes the dirs under `parent` left by renders that were killed outright (no cleanup ran). */
export function reclaimAbandonedRenderDirs(
  parent: string,
  options?: AbandonedRenderDirOptions,
): void {
  for (const dir of listAbandonedRenderDirs(parent, options)) {
    try {
      removeTransactionDirectory(dir);
    } catch {
      // Reclaiming a dead render's dir is best-effort; it must never fail the render that found it.
    }
  }
}

export function createRenderWorkDir(prefix: string, outputDir: string): string {
  const workParent = dirname(prefix);
  ensureFolder(workParent);
  const whereVersionsUpTo01074LeftTheirs = workParent === renderWorkRoot() ? [tmpdir()] : [];
  for (const parent of new Set([outputDir, workParent, ...whereVersionsUpTo01074LeftTheirs]))
    reclaimAbandonedRenderDirs(parent);
  return createOwnedRenderDir(prefix);
}
