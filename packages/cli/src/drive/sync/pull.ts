import { randomBytes } from "node:crypto";
import { lstat, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { conflictName } from "./plan.js";
import { prepareTarget } from "./safeFs.js";
import type { DriveIndex, LocalFile, Plan, RemoteFile } from "./types.js";
import type { Remote } from "./remote.js";

export interface PullOptions {
  root: string;
  remote: Pick<Remote, "download">;
  plan: Plan;
  local: ReadonlyMap<string, LocalFile>;
  remoteFiles: ReadonlyMap<string, RemoteFile>;
  index: DriveIndex;
  force: boolean;
  now?: () => Date;
  save?: (index: DriveIndex) => Promise<void>;
}

export interface PullResult {
  downloaded: string[];
  conflicts: { path: string; copy: string }[];
  keptLocal: string[];
  removed: string[];
  failed: { path: string; message: string } | null;
}

interface Job {
  path: string;
  dest: string;
  copy: boolean;
}

export async function runPull(options: PullOptions): Promise<PullResult> {
  const { plan, index, force } = options;
  const now = options.now ?? (() => new Date());
  const result: PullResult = {
    downloaded: [],
    conflicts: [],
    keptLocal: force ? [] : [...plan.remoteRemoved],
    removed: [],
    failed: null,
  };
  const jobs: Job[] = [
    ...plan.download.map((path) => ({ path, dest: path, copy: false })),
    ...plan.conflicts.map((path) =>
      force
        ? { path, dest: path, copy: false }
        : { path, dest: conflictName(path, now()), copy: true },
    ),
  ];
  for (const path of plan.adopt) adopt(options, path);
  for (const path of plan.forget) delete index.files[path];
  let current = "";
  try {
    for (const job of jobs) {
      current = job.path;
      await fetchInto(options, job);
      if (job.copy) {
        keepLocalOnRemote(options, job.path);
        result.conflicts.push({ path: job.path, copy: job.dest });
      } else {
        await record(options, job.path);
        result.downloaded.push(job.path);
      }
    }
    if (force) await dropRemoved(options, result);
  } catch (error) {
    result.failed = {
      path: current,
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await options.save?.(index);
  }
  return result;
}

async function fetchInto(options: PullOptions, job: Job): Promise<void> {
  const target = await prepareTarget(options.root, job.dest);
  const temp = join(dirname(target), `.${basename(target)}.${randomBytes(4).toString("hex")}.part`);
  try {
    await options.remote.download(job.path, temp);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function record(options: PullOptions, path: string): Promise<void> {
  const there = options.remoteFiles.get(path) as RemoteFile;
  const stat = await lstat(join(options.root, path));
  options.index.files[path] = {
    rev: there.rev,
    hash: there.hash,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    hashedAt: Date.now(),
  };
}

function keepLocalOnRemote(options: PullOptions, path: string): void {
  const there = options.remoteFiles.get(path) as RemoteFile;
  const previous = options.index.files[path];
  options.index.files[path] = {
    size: 0,
    mtimeMs: 0,
    hashedAt: 0,
    ...previous,
    rev: there.rev,
    hash: previous?.hash ?? "",
  };
}

function adopt(options: PullOptions, path: string): void {
  const there = options.remoteFiles.get(path);
  const here = options.local.get(path);
  if (!there || !here) return;
  options.index.files[path] = {
    rev: there.rev,
    hash: there.hash,
    size: here.size,
    mtimeMs: here.mtimeMs,
    hashedAt: here.hashedAt,
  };
}

async function dropRemoved(options: PullOptions, result: PullResult): Promise<void> {
  for (const path of options.plan.remoteRemoved) {
    await rm(await prepareTarget(options.root, path), { force: true });
    delete options.index.files[path];
    result.removed.push(path);
  }
}
