import { failCommand, requestCliExit } from "../../utils/commandResult.js";
import { InterruptedError } from "../../drive/sync/errors.js";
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

const SECOND_INTERRUPT_EXIT = 130;

export function interruptible(exit: (code: number) => void = requestCliExit): {
  signal: AbortSignal;
  done: () => void;
} {
  const controller = new AbortController();
  const stop = (): void => {
    if (controller.signal.aborted) exit(SECOND_INTERRUPT_EXIT);
    else controller.abort(new InterruptedError());
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return {
    signal: controller.signal,
    done: () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    },
  };
}
