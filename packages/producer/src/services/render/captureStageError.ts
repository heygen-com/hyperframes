import { normalizeErrorMessage } from "../../utils/errorMessage.js";
import {
  CaptureFailure,
  classifyCaptureFailure,
  sessionFailure,
  isPageBusyOnly,
  type CaptureSession,
  type StreamingEncoder,
} from "@hyperframes/engine";
import {
  EncoderInterruptedError,
  EncoderFailure,
  encoderFailureError,
} from "./encoderInterruption.js";
import { withWorkerPageErrors } from "./perfSummary.js";

export class CaptureStageError extends CaptureFailure {
  readonly browserConsole: string[];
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
    this.browserConsole = withWorkerPageErrors(input.browserConsole, [
      ...classified.pageErrorLines,
    ]);
    if (input.cause instanceof Error && input.cause.stack) {
      this.stack = input.cause.stack;
    }
  }
}

export function captureFailureBeforeClose(
  error: unknown,
  encoder: StreamingEncoder | null,
  session?: CaptureSession,
): unknown {
  if (error instanceof EncoderInterruptedError || error instanceof EncoderFailure) return error;
  const cause = session ? sessionFailure(session, error) : error;
  if (!isPageBusyOnly(cause) || encoder?.getExitStatus() !== "error") return cause;
  return encoderFailureError("Streaming encoder exited", {
    error: encoder.getExitError() ?? "unknown encoder failure",
    failureReason: encoder.getExitFailureReason?.(),
  });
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
