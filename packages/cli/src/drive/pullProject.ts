import { mkdir, realpath } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import type { DriveContext } from "./context.js";
import { assertEmptyOrLinked, assertProject, inspectFolder } from "./folder.js";
import { newBinding } from "./sync/binding.js";
import { writeOwnMark } from "./sync/mark.js";
import { planSync } from "./sync/plan.js";
import { runPull, type PullResult } from "./sync/pull.js";
import { createRemote, tokenProvider } from "./sync/remote.js";
import { scanLocal } from "./sync/scan.js";

export interface PullRequest {
  projectId: string;
  dir: string;
  spaceId?: string;
  force: boolean;
  signal?: AbortSignal;
}

export interface PullSummary extends PullResult {
  projectId: string;
  dir: string;
}

export async function pullProject(ctx: DriveContext, request: PullRequest): Promise<PullSummary> {
  await mkdir(request.dir, { recursive: true });
  const state = await inspectFolder(request.dir, ctx.store);
  assertProject(state, request.projectId);
  await assertEmptyOrLinked(state);
  const spaceId = request.spaceId ?? state.binding?.space_id ?? state.mark?.space_id;
  const api = ctx.apiFor(request.projectId, spaceId);
  const first = await api.mint("read");
  const remote = createRemote({
    fetchImpl: ctx.fetchImpl,
    signal: request.signal,
    tokens: tokenProvider(() => api.mint("read"), first),
    root: first.project_root,
    wait: ctx.wait,
  });
  const remoteFiles = await remote.list();
  const realDir = await realpath(request.dir);
  let binding = state.binding;
  if (!binding) {
    binding = newBinding(
      {
        space_id: first.space_id ?? spaceId ?? "",
        project_id: request.projectId,
        folder_id: await remote.folderId(),
        backend: ctx.backend,
        account: ctx.account,
      },
      state.mark?.nonce ?? randomBytes(16).toString("hex"),
      ctx.now,
    );
    await ctx.store.put(realDir, binding);
  }
  if (!state.mark) {
    await writeOwnMark(realDir, {
      project_id: request.projectId,
      space_id: binding.space_id,
      nonce: binding.nonce,
    });
  }
  const index = await ctx.store.readIndex(realDir);
  const local = await scanLocal(realDir, { index: index.files, signal: request.signal });
  const plan = planSync(local, index.files, remoteFiles);
  const result = await runPull({
    root: realDir,
    remote,
    plan,
    local,
    remoteFiles,
    index,
    force: request.force,
    now: ctx.now,
    save: (next) => ctx.store.writeIndex(realDir, next),
  });
  return { ...result, projectId: request.projectId, dir: realDir };
}
