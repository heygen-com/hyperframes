import { failCommand } from "../../utils/commandResult.js";
import { errorBox } from "../../ui/format.js";
import { createDriveContext, type DriveContext } from "../../drive/context.js";
import { requireDriveAuth } from "../../drive/auth.js";
import { describeDriveError } from "../../drive/messages.js";

export async function withDriveContext<T>(run: (ctx: DriveContext) => Promise<T>): Promise<T> {
  try {
    return await run(createDriveContext(await requireDriveAuth()));
  } catch (error) {
    const { title, hint } = describeDriveError(error);
    errorBox(title, hint);
    return failCommand(1, error);
  }
}

export const sharedArgs = {
  space: { type: "string", description: "Workspace (space) id, when you belong to several" },
  force: { type: "boolean", description: "Skip the remote-changed check", default: false },
  json: { type: "boolean", description: "Emit machine-readable JSON", default: false },
} as const;
