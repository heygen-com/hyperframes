import { resolve } from "node:path";
import { terminalText } from "@hyperframes/core";
import { pullProject } from "../../drive/pullProject.js";
import { setCommandExitCode } from "../../utils/commandResult.js";
import { defineCommand } from "../../utils/defineCommand.js";
import { withMeta } from "../../utils/updateCheck.js";
import { interruptible, withDriveContext, sharedArgs } from "./shared.js";

export default defineCommand({
  meta: { name: "pull", description: "Download a project's files into a folder" },
  args: {
    projectId: { type: "positional", required: true, description: "Project id" },
    dir: { type: "positional", required: false, description: "Folder (default ./<project-id>)" },
    ...sharedArgs,
    force: {
      type: "boolean",
      description: "Take the remote copy where both sides changed",
      default: false,
    },
  },
  // fallow-ignore-next-line complexity
  async run({ args }) {
    const projectId = String(args.projectId);
    const guard = interruptible();
    const summary = await withDriveContext((ctx) =>
      pullProject(ctx, {
        projectId,
        dir: resolve(args.dir ? String(args.dir) : `./${projectId}`),
        spaceId: args.space ? String(args.space) : undefined,
        force: args.force,
        signal: guard.signal,
      }),
    ).finally(guard.done);
    const failed = summary.failed !== null;
    if (args.json) {
      console.log(
        JSON.stringify(
          withMeta({
            ok: !failed && summary.conflicts.length === 0,
            project_id: summary.projectId,
            dir: summary.dir,
            downloaded: summary.downloaded.length,
            files: summary.downloaded,
            conflicts: summary.conflicts,
            kept_local: summary.keptLocal,
            removed: summary.removed,
            error: summary.failed?.message ?? null,
          }),
          null,
          2,
        ),
      );
    } else {
      console.log(`Pulled ${summary.downloaded.length} files into ${terminalText(summary.dir)}`);
      for (const one of summary.conflicts) {
        console.log(
          `  Both changed: ${terminalText(one.path)}. The remote copy is saved as ${terminalText(one.copy)}.`,
        );
      }
      if (summary.keptLocal.length > 0) {
        console.log(
          `${summary.keptLocal.length} files were removed remotely and kept here. Use --force to remove them.`,
        );
      }
      if (summary.failed) {
        console.error(
          `Stopped at ${terminalText(summary.failed.path)}: ${terminalText(summary.failed.message)}`,
        );
      }
    }
    if (failed || summary.conflicts.length > 0) setCommandExitCode(1);
  },
});
