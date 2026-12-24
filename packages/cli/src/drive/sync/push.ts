import { join } from "node:path";
import { RemoteError } from "./errors.js";
import type { Remote } from "./remote.js";
import type { DriveIndex, LocalFile, Plan, RemoteFile } from "./types.js";

export interface PushOptions {
  root: string;
  remote: Pick<Remote, "upload" | "remove">;
  plan: Plan;
  local: ReadonlyMap<string, LocalFile>;
  remoteFiles: ReadonlyMap<string, RemoteFile>;
  index: DriveIndex;
  force: boolean;
  signal: AbortSignal;
  save?: (index: DriveIndex) => Promise<void>;
}

export interface PushResult {
  uploaded: string[];
  deleted: string[];
  skippedDeletes: string[];
  total: number;
  lostLock: boolean;
  failed: { path: string; message: string; conflict: boolean } | null;
}

const SAVE_EVERY = 20;

// fallow-ignore-next-line complexity
export async function runPush(options: PushOptions): Promise<PushResult> {
  const { plan, index, local, remoteFiles, signal } = options;
  const deletes = plan.deletes.filter((path) => !plan.remoteChanged.includes(path));
  const uploads = options.force ? [...plan.upload, ...plan.conflicts] : plan.upload;
  const result: PushResult = {
    uploaded: [],
    deleted: [],
    skippedDeletes: options.force ? [] : deletes,
    total: uploads.length + (options.force ? deletes.length : 0),
    lostLock: false,
    failed: null,
  };
  for (const path of plan.adopt) {
    const there = remoteFiles.get(path);
    const here = local.get(path);
    if (there && here) index.files[path] = { ...here, rev: there.rev, hash: there.hash };
  }
  for (const path of plan.forget) delete index.files[path];
  let current = "";
  try {
    for (const path of uploads) {
      if (signal.aborted) break;
      current = path;
      const here = local.get(path) as LocalFile;
      const sent = await options.remote.upload(
        path,
        join(options.root, path),
        here.size,
        here.hash,
        remoteFiles.get(path)?.rev ?? null,
      );
      index.files[path] = { ...here, rev: sent.rev, hash: sent.hash || here.hash };
      result.uploaded.push(path);
      if (result.uploaded.length % SAVE_EVERY === 0) await options.save?.(index);
    }
    if (options.force && !signal.aborted) {
      for (const path of deletes) {
        if (signal.aborted) break;
        current = path;
        await options.remote.remove(path, (remoteFiles.get(path) as RemoteFile).rev);
        delete index.files[path];
        result.deleted.push(path);
      }
    }
  } catch (error) {
    if (!signal.aborted)
      result.failed = {
        path: current,
        message: error instanceof Error ? error.message : String(error),
        conflict: error instanceof RemoteError && error.isConflict,
      };
  } finally {
    await options.save?.(index);
  }
  result.lostLock = signal.aborted && result.uploaded.length + result.deleted.length < result.total;
  return result;
}
