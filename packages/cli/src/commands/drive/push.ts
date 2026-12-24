import { resolve } from "node:path";
import { terminalText } from "@hyperframes/core";
import { pushProject, type PushSummary } from "../../drive/pushProject.js";
import { setCommandExitCode } from "../../utils/commandResult.js";
import { defineCommand } from "../../utils/defineCommand.js";
import { withMeta } from "../../utils/updateCheck.js";
import { withDriveContext, sharedArgs } from "./shared.js";

function interruptible(): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const stop = (): void => controller.abort(new Error("interrupted"));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return {
    signal: controller.signal,
    done: () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    },
  };
}

// fallow-ignore-next-line complexity
function report(summary: PushSummary, args: { force: boolean; json: boolean }, stopped: boolean) {
  const uploaded = summary.uploaded ?? [];
  const deleted = summary.deleted ?? [];
  const skipped = args.force ? [] : summary.plan.deletes;
  const failed = summary.failed ?? null;
  if (args.json) {
    console.log(
      JSON.stringify(
        withMeta({
          ok: !failed && !summary.lostLock && !stopped,
          project_id: summary.projectId,
          dry_run: summary.dryRun,
          upload: summary.dryRun ? summary.plan.upload : uploaded,
          deleted,
          skipped_deletes: skipped,
          remote_changed: summary.plan.remoteChanged,
          lost_lock: summary.lostLock ?? false,
          interrupted: stopped,
          error: failed?.message ?? null,
        }),
        null,
        2,
      ),
    );
    return;
  }
  const show = (label: string, paths: string[]): void => {
    if (paths.length === 0) return;
    console.log(terminalText(`${label} ${paths.length} files`));
    for (const path of paths) console.log(`  ${terminalText(path)}`);
  };
  if (summary.dryRun) {
    show("Would upload", summary.plan.upload);
    show("Would delete remotely (needs --force)", summary.plan.deletes);
    show("Changed remotely", summary.plan.remoteChanged);
    return;
  }
  show("Uploaded", uploaded);
  show("Deleted remotely", deleted);
  show("Skipped remote deletes (needs --force)", skipped);
  if (uploaded.length + deleted.length === 0 && !failed) console.log("Nothing to push.");
  if (summary.lostLock || stopped) {
    const done = uploaded.length + deleted.length;
    const lead = stopped ? "Interrupted" : "Lost the edit lock while uploading";
    console.error(
      `${lead}; stopped after ${done} of ${summary.total ?? done} files. Run push again.`,
    );
  }
  if (failed) {
    const why = failed.conflict ? "changed remotely while uploading" : failed.message;
    console.error(terminalText(`Stopped at ${failed.path}: ${why}`));
  }
}

export default defineCommand({
  meta: { name: "push", description: "Upload local changes to the project's remote folder" },
  args: {
    dir: { type: "positional", required: false, description: "Folder (default .)" },
    ...sharedArgs,
    "dry-run": { type: "boolean", description: "Show what would change and stop", default: false },
  },
  async run({ args }) {
    const guard = interruptible();
    try {
      const summary = await withDriveContext((ctx) =>
        pushProject(ctx, {
          dir: resolve(args.dir ? String(args.dir) : "."),
          spaceId: args.space ? String(args.space) : undefined,
          force: args.force,
          dryRun: args["dry-run"],
          signal: guard.signal,
        }),
      );
      const stopped = guard.signal.aborted;
      report(summary, args, stopped);
      if (summary.failed || summary.lostLock || stopped) setCommandExitCode(1);
    } finally {
      guard.done();
    }
  },
});
