import {
  RenderQualityError,
  extractSafeRenderErrorCode,
  type RenderJob,
} from "@hyperframes/producer";
import {
  CaptureFailure,
  audioFailureDiagnostics,
  isCompositionScriptStartupError,
  isPageBusyOnly,
} from "@hyperframes/engine";
import { DockerRenderExitError } from "../utils/dockerStderrTail.js";

const FILE_ERRORS = [
  "ENOENT",
  "EPERM",
  "EACCES",
  "EBUSY",
  "ENOSPC",
  "EMFILE",
  "EISDIR",
  "ENOTDIR",
  "EEXIST",
  "EXDEV",
];
const FILE_ERROR = new RegExp(`\\b(${FILE_ERRORS.join("|")})\\b`);

function fileErrorOf(error: unknown, message: string): string | undefined {
  let seen: unknown = error;
  for (let depth = 0; depth < 5 && seen instanceof Error; depth++) {
    const code = (seen as NodeJS.ErrnoException).code;
    if (code && FILE_ERRORS.includes(code)) return code;
    seen = seen.cause;
  }
  return FILE_ERROR.exec(message)?.[1];
}

function producerCodeOf(error: unknown): string | undefined {
  let seen: unknown = error;
  for (let depth = 0; depth < 5 && seen instanceof Error; depth++) {
    const code = extractSafeRenderErrorCode(seen);
    if (code) return code;
    seen = seen.cause;
  }
  return undefined;
}

function captureCodeOf(error: unknown, message: string): string | undefined {
  if (/Composition has zero duration/.test(message)) return "COMPOSITION_ZERO_DURATION";
  if (/Composition setup did not finish/.test(message)) return "COMPOSITION_SETUP_TIMEOUT";
  if (/so the render stopped rather than make a video missing it/.test(message))
    return "IMAGE_MISSING_FROM_FRAME";
  if (isCompositionScriptStartupError(message)) return "COMPOSITION_SCRIPT_FAILED";
  if (!(error instanceof CaptureFailure)) return undefined;
  return error.pageErrorLines.length > 0 ? "PAGE_ERROR" : `CAPTURE_${error.kind.toUpperCase()}`;
}

const ENCODER_ERRORS: Record<string, string> = {
  SegmentEncoderSpawnError: "SEGMENT_ENCODER_SPAWN",
  H264EncoderUnavailableError: "H264_ENCODER_UNAVAILABLE",
};
const ENCODER_MESSAGES: Array<[RegExp, string]> = [
  [/^Faststart failed\b/, "FASTSTART_FAILED"],
  [/^Audio muxing failed\b/, "AUDIO_MUX_FAILED"],
  [
    /^(?:Encoding|Streaming encode|HDR encode|Segment \d+ encode) failed\b|^Streaming encoder exited before frame\b/,
    "ENCODER_EXITED",
  ],
];

function causesOf(error: unknown): Error[] {
  const causes: Error[] = [];
  for (let seen = error; causes.length < 5 && seen instanceof Error; seen = seen.cause)
    causes.push(seen);
  return causes;
}

const encoderClassOf = (error: unknown) =>
  causesOf(error)
    .map((seen) => ENCODER_ERRORS[seen.name])
    .find(Boolean);

const encoderMessageOf = (error: unknown) =>
  causesOf(error)
    .map((seen) => ENCODER_MESSAGES.find(([words]) => words.test(seen.message))?.[1])
    .find(Boolean);

function verdictCodeOf(error: unknown): string | undefined {
  if (error instanceof RenderQualityError && error.warnings[0])
    return error.warnings[0].code.toUpperCase();
  return isPageBusyOnly(error) ? "CAPTURE_PAGE_BUSY" : undefined;
}

/** A failed render's code: never its words, which can name the person's files and folders. */
function renderFailureCode(error: unknown, fallback = "RENDER_FAILED"): string {
  const message = error instanceof Error ? error.message : String(error);
  return (
    verdictCodeOf(error) ??
    producerCodeOf(error) ??
    encoderClassOf(error) ??
    fileErrorOf(error, message) ??
    encoderMessageOf(error) ??
    captureCodeOf(error, message) ??
    fallback
  );
}

let codeWritten = false;

/** Versioned, content-free failure line for Desktop's piped CLI, separate from human error output. */
export function renderMachineDiagnostic(values: readonly unknown[], code?: string): void {
  if (process.stdout.isTTY || process.env.HYPERFRAMES_STDOUT_IS_TTY === "1") return;
  const failures = audioFailureDiagnostics(values);
  if (failures.length === 0 && !code) return;
  const line = {
    version: 1,
    operation: "render",
    ...(code ? { code } : {}),
    ...(failures.length > 0 ? { audioFailures: failures } : {}),
  };
  process.stdout.write(`@hf-diagnostic ${JSON.stringify(line)}\n`);
  if (code) codeWritten = true;
}

export const isDiagnosticCodeLine = (line: string) => /^@hf-diagnostic \{.*"code":"/.test(line);

export function renderExitDiagnostic(error: unknown, fallback: string): void {
  if (!codeWritten) renderMachineDiagnostic([], renderFailureCode(error, fallback));
}

export function renderFailureDiagnostic(
  job: RenderJob | undefined,
  error: unknown,
  quiet: boolean,
): void {
  if (quiet) return;
  if (error instanceof DockerRenderExitError && error.containerDiagnosed) {
    // The pipe already forwarded the code. The CLI's exit handler must not add a fallback.
    codeWritten = true;
    return;
  }
  const interruptedFailures =
    error !== null &&
    typeof error === "object" &&
    "audioFailures" in error &&
    Array.isArray(error.audioFailures)
      ? error.audioFailures
      : [];
  renderMachineDiagnostic(
    [
      ...interruptedFailures,
      ...(job?.warnings.flatMap((warning) => warning.details?.audioFailures ?? []) ?? []),
    ],
    renderFailureCode(error),
  );
}
