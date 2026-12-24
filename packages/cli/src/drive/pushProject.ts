import type { DriveContext } from "./context.js";
import { newRunId } from "./api.js";
import { assertProject, inspectFolder } from "./folder.js";
import { FolderError, RemoteChangedError } from "./sync/errors.js";
import { withLease } from "./sync/lease.js";
import { planSync } from "./sync/plan.js";
import { runPush, type PushResult } from "./sync/push.js";
import { createRemote, tokenProvider, type Remote } from "./sync/remote.js";
import { scanLocal } from "./sync/scan.js";
import type { DriveIndex, Plan, RemoteFile } from "./sync/types.js";

export interface PushRequest {
  dir: string;
  spaceId?: string;
  force: boolean;
  dryRun: boolean;
  signal?: AbortSignal;
}

export interface PushSummary extends Partial<PushResult> {
  projectId: string;
  dir: string;
  dryRun: boolean;
  plan: Plan;
}

interface Loaded {
  remote: Remote;
  remoteFiles: Map<string, RemoteFile>;
}

export async function pushProject(ctx: DriveContext, request: PushRequest): Promise<PushSummary> {
  const state = await inspectFolder(request.dir, ctx.store);
  const { realDir, mark, binding } = state;
  if (!mark) throw notLinked();
  assertProject(state, mark.project_id);
  if (!binding || binding.nonce !== mark.nonce) throw notLinked();
  const projectId = mark.project_id;
  const spaceId = request.spaceId ?? binding.space_id;
  const api = ctx.apiFor(projectId, spaceId || undefined);
  const index = await ctx.store.readIndex(realDir);
  const local = await scanLocal(realDir, { index: index.files, signal: request.signal });
  if (Object.keys(index.files).length > 0 && local.size === 0) {
    throw new FolderError(
      "This folder looks empty or replaced, so nothing was pushed. Pull to restore it.",
      "folder_replaced",
    );
  }
  const base = { projectId, dir: realDir, dryRun: request.dryRun };
  const load = async (
    access: "read" | "edit",
    signal?: AbortSignal,
    cliRunId?: string,
  ): Promise<Loaded> => {
    const first = await api.mint(access, cliRunId);
    const remote = createRemote({
      fetchImpl: ctx.fetchImpl,
      signal,
      tokens: tokenProvider(() => api.mint(access, cliRunId), first),
      root: first.project_root,
      wait: ctx.wait,
    });
    return { remote, remoteFiles: await remote.list() };
  };
  const preview = await load("read", request.signal);
  const previewPlan = planSync(local, index.files, preview.remoteFiles);
  if (request.dryRun) return { ...base, plan: previewPlan };
  if (previewPlan.remoteChanged.length > 0 && !request.force) {
    throw new RemoteChangedError(previewPlan.remoteChanged);
  }
  if (!hasPushWork(previewPlan, request.force)) return { ...base, plan: previewPlan };
  const cliRunId = newRunId();
  return withLease(api.lease(cliRunId), ctx.clock, request.signal, async (signal) => {
    const loaded = await load("edit", signal, cliRunId);
    const plan = planSync(local, index.files, loaded.remoteFiles);
    if (plan.remoteChanged.length > 0 && !request.force) {
      throw new RemoteChangedError(plan.remoteChanged);
    }
    const result = await runPush({
      root: realDir,
      remote: loaded.remote,
      plan,
      local,
      remoteFiles: loaded.remoteFiles,
      index,
      force: request.force,
      signal,
      save: (next: DriveIndex) => ctx.store.writeIndex(realDir, next),
    });
    return { ...base, plan, ...result };
  });
}

const hasPushWork = (plan: Plan, force: boolean): boolean =>
  plan.upload.length > 0 ||
  plan.remoteChanged.length > 0 ||
  (force && (plan.conflicts.length > 0 || plan.deletes.length > 0));

const notLinked = (): FolderError =>
  new FolderError(
    "This folder isn't linked to a project on this computer. Run `hyperframes drive pull <project-id>` first.",
    "folder_not_linked",
  );
