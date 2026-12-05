import { normalizeErrorMessage } from "../../utils/errorMessage.js";
import { CaptureFailure, classifyCaptureFailure } from "@hyperframes/engine";
import { EncoderInterruptedError } from "./encoderInterruption.js";
import { withWorkerPageErrors } from "./perfSummary.js";

const SETUP_REJECTED = "COMPOSITION_SETUP_REJECTED";

function setupRejectedIn(error: unknown): boolean {
  let seen = error;
  for (let depth = 0; depth < 5 && seen instanceof Error; depth++) {
    if ("code" in seen && seen.code === SETUP_REJECTED) return true;
    seen = seen.cause;
  }
  return false;
}

export class CaptureStageError extends CaptureFailure {
  readonly browserConsole: string[];
  readonly code?: typeof SETUP_REJECTED;
  memoryRetryUsed = false;

  constructor(input: { cause: unknown; browserConsole: string[] }) {
    const classified = classifyCaptureFailure(input.cause);
    super({
      kind: classified.kind,
      message: normalizeErrorMessage(input.cause),
      cause: input.cause,
      workerDiagnostics: classified.workerDiagnostics,
      pageErrorLines: classified.pageErrorLines,
    });
    this.name = "CaptureStageError";
    if (setupRejectedIn(input.cause)) this.code = SETUP_REJECTED;
    this.browserConsole = withWorkerPageErrors(input.browserConsole, [
      ...classified.pageErrorLines,
    ]);
    if (input.cause instanceof Error && input.cause.stack) {
      this.stack = input.cause.stack;
    }
  }
}

export function wrapCaptureStageError(
  error: unknown,
  browserConsole: string[],
): CaptureStageError | EncoderInterruptedError {
  if (error instanceof CaptureStageError || error instanceof EncoderInterruptedError) return error;
  return new CaptureStageError({ cause: error, browserConsole });
}

export function getCaptureStageBrowserConsole(error: unknown): string[] {
  if (error instanceof CaptureStageError) return error.browserConsole;
  if (error instanceof CaptureFailure) return [...error.pageErrorLines];
  return [];
}
