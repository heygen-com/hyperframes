// fallow-ignore-file unused-class-member
import type { ManagedChildProcessOutcome } from "./managedChildProcess.js";

/** The machine stopped ffprobe or could not start it. It says nothing about the file, so another try may pass. */
export class FfprobeInterruptedError extends Error {
  readonly code = "ENCODER_INTERRUPTED" as const;
  readonly owner = "system" as const;
  readonly retryable = true as const;

  constructor(why: string, options?: ErrorOptions) {
    super(`[FFmpeg] ffprobe was interrupted by the machine: ${why}`, options);
    this.name = "FfprobeInterruptedError";
  }
}

export const killedFromOutside = ({ reason, signal }: ManagedChildProcessOutcome): boolean =>
  reason === "exit" && (signal === "SIGKILL" || signal === "SIGTERM");

const MACHINE_TOO_BUSY_TO_START = /^(?:EAGAIN|EMFILE|ENFILE|ENOMEM|EBUSY|ETXTBSY)$/;

/** Turns a failed start that may pass into an interruption, and leaves every other error as it is. */
export function asInterruption(error: unknown): unknown {
  if (!(error instanceof Error) || !("syscall" in error && "code" in error)) return error;
  return `${error.syscall}`.startsWith("spawn") && MACHINE_TOO_BUSY_TO_START.test(`${error.code}`)
    ? new FfprobeInterruptedError(error.message, { cause: error })
    : error;
}
