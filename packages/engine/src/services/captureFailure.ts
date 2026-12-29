import { hasFrameLocation } from "@hyperframes/core";
import { isPageCrashedError, PageScriptBusyError } from "./pageResponsiveness.js";

export type CaptureFailureKind =
  | "cancelled"
  | "transient_browser"
  | "protocol_timeout"
  | "memory_exhaustion"
  | "verification"
  | "authoring"
  | "io"
  | "unknown";

export interface CaptureWorkerDiagnostic {
  workerId: number;
  framesCaptured: number;
  startFrame: number;
  endFrame: number;
  lines: readonly string[];
}

function frozenCopy<T>(values: readonly T[] = []): readonly T[] {
  return Object.freeze([...values]);
}

export class CaptureFailure extends Error {
  readonly kind: CaptureFailureKind;
  readonly cause: unknown;
  readonly workerDiagnostics: readonly CaptureWorkerDiagnostic[];
  readonly pageErrorLines: readonly string[];
  readonly sessionModes: readonly string[];
  readonly frameModes: readonly string[];
  readonly reusableWorkerIds: readonly number[];
  readonly launchModes: readonly string[];
  readonly pageBusy: boolean;

  constructor(input: {
    kind: CaptureFailureKind;
    message: string;
    cause?: unknown;
    workerDiagnostics?: readonly CaptureWorkerDiagnostic[];
    pageErrorLines?: readonly string[];
    sessionModes?: readonly string[];
    frameModes?: readonly string[];
    reusableWorkerIds?: readonly number[];
    launchModes?: readonly string[];
    pageBusy?: boolean;
  }) {
    super(input.message);
    this.name = "CaptureFailure";
    this.kind = input.kind;
    this.cause = input.cause;
    this.workerDiagnostics = Object.freeze(
      (input.workerDiagnostics ?? []).map((diagnostic) =>
        Object.freeze({ ...diagnostic, lines: Object.freeze([...diagnostic.lines]) }),
      ),
    );
    this.pageErrorLines = frozenCopy(input.pageErrorLines);
    this.sessionModes = frozenCopy(input.sessionModes);
    this.frameModes = frozenCopy(input.frameModes);
    this.reusableWorkerIds = frozenCopy(input.reusableWorkerIds);
    this.launchModes = frozenCopy(input.launchModes);
    this.pageBusy = input.pageBusy ?? pageBusyOf(input.kind, input.cause);
    if (input.cause instanceof Error && input.cause.stack) this.stack = input.cause.stack;
  }
}

// CDP can refuse a capture call outright with this exact wording; timed-out
// variants of the same call hit PROTOCOL_TIMEOUT_PATTERNS, checked first.
// Anchored to this literal reason (not just the CDP method) so an unrelated,
// genuinely deterministic Page.captureScreenshot error isn't swept in too.
const TRANSIENT_SCREENSHOT_REFUSAL_PATTERN =
  /Protocol error \(Page\.captureScreenshot\): Unable to capture screenshot/i;

const TRANSIENT_BROWSER_ERROR_PATTERNS = [
  /Navigating frame was detached/i,
  /Target closed/i,
  /Session closed/i,
  /browser has disconnected/i,
  /Page crashed/i,
  /Execution context was destroyed/i,
  /Cannot find context with specified id/i,
  /Failed to launch the browser process/i,
  /Navigation timeout of \d+ ms exceeded/i,
  /ECONNREFUSED/i,
  /net::ERR_NETWORK_CHANGED/i,
  /Composition has zero duration[\s\S]*Runtime ready: false/,
  /Composition setup did not finish/,
  /window\.__hf not ready after \d+ms/,
  /net::ERR_INSUFFICIENT_RESOURCES/,
  TRANSIENT_SCREENSHOT_REFUSAL_PATTERN,
];

const PROTOCOL_TIMEOUT_PATTERNS = [
  /Network\.enable timed out/i,
  /Runtime\.callFunctionOn timed out/i,
  /Runtime\.evaluate timed out/i,
  /Page\.captureScreenshot timed out/i,
  /HeadlessExperimental\.beginFrame timed out/i,
  /drawElement worker encode timed out \(frame \d+\)/i,
  /Protocol error[\s\S]*tim(?:ed|e) out/i,
  /Waiting failed:\s*\d+\s*ms exceeded/i,
  /Waiting failed[\s\S]*timeout/i,
  /timeout exceeded/i,
];

const MEMORY_EXHAUSTION_ERROR_PATTERNS = [
  /Set maximum size exceeded/i,
  /Map maximum size exceeded/i,
  /Invalid (?:array|string) length/i,
  /Array buffer allocation failed/i,
  /Cannot create a string longer than/i,
  /Reached heap limit/i,
  /JavaScript heap out of memory/i,
  /Protocol error \(HeadlessExperimental\.beginFrame\): Out of memory\b/i,
  /capture memory limit reached/i,
];

// Bun/JSC reports oversized allocations as the bare string "Out of memory".
// Match only the complete message, or the complete worker segment produced by
// parallel capture, so unrelated WebGL diagnostics are not misclassified.
const BUN_MEMORY_EXHAUSTION_EXACT_MESSAGE = /^out of memory\.?$/i;
const BUN_MEMORY_EXHAUSTION_WRAPPED_WORKER_MESSAGE = /\bworker \d+: out of memory\.?(?:;|$)/i;

const WINDOWS_MEMORY_EXHAUSTION = /paging file is too small/i;

const VERIFICATION_ERROR_PATTERNS = [
  /DrawElementVerificationError/i,
  /drawElement self-verify/i,
  /verification (?:failed|mismatch)/i,
  /blank drawElement frame/i,
];

const RUNTIME_STARTUP_PREFIX = "HyperFrames runtime failed:";
const THROWN_AT_PREFIX = "[thrown at:";
const COMPOSITION_FRAME_TOKEN = /\bhyperframes-composition:\/\//;
const RUNTIME_FRAME_TOKEN = /\bhyperframes:\/\/|\bhyperframe\.runtime(?:\.|$)/i;

export function isCompositionScriptStartupError(message: string): boolean {
  const startupAt = message.indexOf(RUNTIME_STARTUP_PREFIX);
  if (startupAt < 0) return false;
  const lineEnd = message.indexOf("\n", startupAt);
  const startupLine = lineEnd >= 0 ? message.slice(startupAt, lineEnd) : message.slice(startupAt);
  const thrownAt = startupLine.lastIndexOf(THROWN_AT_PREFIX);
  if (thrownAt < RUNTIME_STARTUP_PREFIX.length) return false;
  const closeAt = startupLine.lastIndexOf("]");
  if (closeAt <= thrownAt + THROWN_AT_PREFIX.length) return false;
  const frames = startupLine
    .slice(thrownAt + THROWN_AT_PREFIX.length, closeAt)
    .split(" <- ")
    .map((frame) => frame.trim());
  const firstLocatedFrame = frames.find(hasFrameLocation) ?? "";
  if (!firstLocatedFrame || RUNTIME_FRAME_TOKEN.test(firstLocatedFrame)) return false;
  return frames.some((frame) => COMPOSITION_FRAME_TOKEN.test(frame));
}

const AUTHORING_ERROR_PATTERNS = [
  /Composition has zero duration[\s\S]*Runtime ready: true/i,
  /data-duration/i,
  /No root \[data-composition-id\]/i,
  /failed to parse/i,
  /unparseable/i,
  /script kept the page busy/i,
];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function matchesAny(message: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(message));
}

const IO_OPERATION_TOKENS = ["read", "write", "rename", "copy", "open", "file", "directory"];

function hasIoOperationFailure(message: string): boolean {
  const normalized = message.toLowerCase();
  return normalized.split(/[\r\n]/).some((line) =>
    IO_OPERATION_TOKENS.some((operation) => {
      const operationIndex = line.indexOf(operation);
      if (operationIndex < 0) return false;
      const failureStart = operationIndex + operation.length;
      return line.indexOf("failed", failureStart) >= 0 || line.indexOf("error", failureStart) >= 0;
    }),
  );
}

/**
 * A write to a pipe whose reader has gone: EPIPE on darwin/linux, EOF on
 * win32 (libuv reports a closed named pipe as UV_EOF), ECONNRESET on a
 * socket. All three mean the streaming encoder died under us, which is an io
 * fact about the host, not an authoring defect in the composition.
 */
const BROKEN_PIPE_MESSAGE = /\bwrite (?:EPIPE|EOF|ECONNRESET)\b/;

const EXTRACTOR_DISK_FULL_WORDS = /The disk filled up/i;

function ioError(error: unknown, message: string): boolean {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return (
    Boolean(
      code &&
      /^(?:EACCES|ECONNRESET|EEXIST|EIO|EMFILE|ENFILE|ENOENT|ENOSPC|EOF|EPERM|EPIPE|EROFS)$/.test(
        code,
      ),
    ) ||
    BROKEN_PIPE_MESSAGE.test(message) ||
    EXTRACTOR_DISK_FULL_WORDS.test(message) ||
    hasIoOperationFailure(message)
  );
}

const ORDERED_KIND_RULES: readonly (readonly [CaptureFailureKind, (message: string) => boolean])[] =
  [
    [
      "memory_exhaustion",
      (message) =>
        BUN_MEMORY_EXHAUSTION_EXACT_MESSAGE.test(message.trim()) ||
        BUN_MEMORY_EXHAUSTION_WRAPPED_WORKER_MESSAGE.test(message) ||
        matchesAny(message, MEMORY_EXHAUSTION_ERROR_PATTERNS),
    ],
    ["verification", (message) => matchesAny(message, VERIFICATION_ERROR_PATTERNS)],
    ["protocol_timeout", (message) => matchesAny(message, PROTOCOL_TIMEOUT_PATTERNS)],
    ["transient_browser", (message) => matchesAny(message, TRANSIENT_BROWSER_ERROR_PATTERNS)],
    [
      "authoring",
      (message) =>
        matchesAny(message, AUTHORING_ERROR_PATTERNS) || isCompositionScriptStartupError(message),
    ],
    ["memory_exhaustion", (message) => WINDOWS_MEMORY_EXHAUSTION.test(message)],
  ];

export function causedByStop(error: unknown, signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false;
  for (let at = error, depth = 0; at !== undefined && depth < 8; depth++) {
    if (at === signal.reason) return true;
    at = at instanceof Error ? at.cause : undefined;
  }
  return false;
}

function classifyKind(
  error: unknown,
  message: string,
  signal: AbortSignal | undefined,
): CaptureFailureKind {
  if (causedByStop(error, signal) || /(?:render|capture)?_?cancelled|AbortError/i.test(message)) {
    return "cancelled";
  }
  if (isPageCrashedError(error)) return "transient_browser";
  const rule = ORDERED_KIND_RULES.find(([, matches]) => matches(message));
  if (rule) return rule[0];
  return ioError(error, message) ? "io" : "unknown";
}

export function classifyCaptureFailure(
  error: unknown,
  options: {
    signal?: AbortSignal;
    workerDiagnostics?: readonly CaptureWorkerDiagnostic[];
    pageErrorLines?: readonly string[];
  } = {},
): CaptureFailure {
  const prior = error instanceof CaptureFailure ? error : undefined;
  if (prior && !(options.workerDiagnostics || options.pageErrorLines || options.signal?.aborted)) {
    return prior;
  }
  const message = messageOf(error);
  const kind = classifyKind(error, message, options.signal);
  return new CaptureFailure({
    kind,
    message,
    cause: error,
    workerDiagnostics: options.workerDiagnostics ?? prior?.workerDiagnostics,
    pageErrorLines: options.pageErrorLines ?? prior?.pageErrorLines,
  });
}

const pageBusyOf = (kind: CaptureFailureKind, cause: unknown) =>
  kind !== "cancelled" && isPageBusyOnly(cause);

export function isPageBusyOnly(error: unknown): boolean {
  for (let at = error, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth++) {
    if (at instanceof PageScriptBusyError) return true;
    if (at instanceof CaptureFailure) return at.pageBusy;
  }
  return false;
}

export function isTransientBrowserError(error: unknown): boolean {
  return classifyCaptureFailure(error).kind === "transient_browser";
}

export function isTransientScreenshotRefusal(error: unknown): boolean {
  return TRANSIENT_SCREENSHOT_REFUSAL_PATTERN.test(messageOf(error));
}

export function isMemoryExhaustionError(error: unknown): boolean {
  return classifyCaptureFailure(error).kind === "memory_exhaustion";
}

export function isFatalCaptureFailure(failure: CaptureFailure): boolean {
  return !["cancelled", "transient_browser", "protocol_timeout"].includes(failure.kind);
}
