import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { ownerRecordState, processOwnerRecord, type OwnerRecord } from "@hyperframes/engine";
import { RENDER_TEMP_DIR } from "@hyperframes/core/project-folders";
import { createStagingDir, toWin32LongPath } from "@hyperframes/core/atomic-file";

const OWNER_FILE = "owner.json";
/** Where a staging dir parks the previous output while swapping in the new one. */
export const TRANSACTION_BACKUP = "backup";
/** A `--debug` render's work dir, named by its job id. */
export const RENDER_JOB_DIR = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** A render's private temp dir, stamped with the process that owns it so a later sweep can tell it was abandoned. */
export function createOwnedRenderDir(prefix: string): string {
  const dir = createStagingDir(dirname(prefix), basename(prefix));
  writeFileSync(toWin32LongPath(join(dir, OWNER_FILE)), JSON.stringify(processOwnerRecord()));
  return dir;
}

/** "gone" only for an owner in this pid scope that has exited; "none" when there is no owner file, else "unknown". */
function ownerState(dir: string): "gone" | "live" | "unknown" | "none" {
  let owner: OwnerRecord;
  try {
    owner = JSON.parse(readFileSync(join(dir, OWNER_FILE), "utf-8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unknown";
  }
  return ownerRecordState(owner);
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
    if (!lstatSync(dir).isDirectory() || existsSync(join(dir, TRANSACTION_BACKUP))) return false;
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

/** Creates a render's work dir after reclaiming dirs of renders that were killed outright (no cleanup ran). */
export function createRenderWorkDir(prefix: string, outputDir: string): string {
  const workParent = dirname(prefix);
  mkdirSync(toWin32LongPath(workParent), { recursive: true });
  for (const parent of new Set([outputDir, workParent])) {
    for (const dir of listAbandonedRenderDirs(parent)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // Reclaiming a dead render's dir is best-effort; it must never fail the render that found it.
      }
    }
  }
  return createOwnedRenderDir(prefix);
}
