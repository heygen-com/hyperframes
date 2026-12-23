const SAFE_RENDER_ERROR_CODES = new Set<string>([
  "ASSET_MEDIA_TYPE_MISMATCH",
  "HEIF_IMAGE_CONVERSION_FAILED",
  "HEIF_TOOL_UNAVAILABLE",
  "NOT_MEDIA_PAYLOAD",
  "INVALID_VIDEO_METADATA",
  "VIDEO_SOURCE_UNRENDERABLE",
  "VIDEO_EXTRACTION_FAILED",
  "ENCODER_INTERRUPTED",
  "RENDER_TOO_SLOW",
  "RENDER_STAGE_STALLED",
  "PAGE_NEVER_READY",
  "VARIABLES_INVALID",
  "OUTPUT_DIMENSIONS_MISMATCH",
  "COMPOSITION_TOO_LARGE",
  "COMPILE_TIMEOUT",
  "COMPOSITION_SCRIPT_FAILED",
  "COMPOSITION_SETUP_REJECTED",
  "PAGE_ASSET_NOT_READY",
  "RENDER_BLOCKED",
  "SOURCE_FILE_CHANGED",
  "SOURCE_FILE_MISSING",
  "SOURCE_URL_REFUSED",
  "INVALID_SOURCE_ETAG",
  "LINKED_FILE_NEEDED_WHOLE",
]);

const SETUP_REJECTED = "COMPOSITION_SETUP_REJECTED";

type WhoAndRetry = { owner?: "user" | "system"; retryable?: boolean; trueUnderAnyWrapper?: true };
const WHO_AND_RETRY_BY_CODE = new Map<string, WhoAndRetry>([
  [SETUP_REJECTED, { owner: "user", retryable: false }],
  ["COMPOSITION_SCRIPT_FAILED", { trueUnderAnyWrapper: true }],
  ["SOURCE_FILE_CHANGED", { owner: "user", retryable: false, trueUnderAnyWrapper: true }],
  ["SOURCE_FILE_MISSING", { owner: "user", retryable: false, trueUnderAnyWrapper: true }],
  ["SOURCE_URL_REFUSED", { owner: "system", retryable: false, trueUnderAnyWrapper: true }],
  ["LINKED_FILE_NEEDED_WHOLE", { owner: "user", retryable: false, trueUnderAnyWrapper: true }],
  ["PAGE_ASSET_NOT_READY", { retryable: true, trueUnderAnyWrapper: true }],
]);

export function whoAndRetryForCode(code: string): WhoAndRetry | undefined {
  return WHO_AND_RETRY_BY_CODE.get(code);
}

export function settleSetupRejectedCode<E>(error: E, setupPassedEarlier: boolean): E {
  let found = false;
  let seen: unknown = error;
  for (let depth = 0; depth < 5 && seen instanceof Error; depth++, seen = seen.cause) {
    if (!("code" in seen) || seen.code !== SETUP_REJECTED) continue;
    found = true;
    if (setupPassedEarlier) seen.code = undefined;
  }
  if (found && !setupPassedEarlier && error instanceof Error && !("code" in error && error.code)) {
    Object.assign(error, { code: SETUP_REJECTED });
  }
  return liftWrappedRenderErrorCode(error);
}

export function liftWrappedRenderErrorCode<E>(error: E): E {
  if (!(error instanceof Error) || ("code" in error && error.code)) return error;
  let seen: unknown = error.cause;
  for (let depth = 0; depth < 5 && seen instanceof Error; depth++, seen = seen.cause) {
    const code = "code" in seen ? seen.code : undefined;
    if (typeof code !== "string" || !WHO_AND_RETRY_BY_CODE.get(code)?.trueUnderAnyWrapper) continue;
    return Object.assign(error, { code });
  }
  return error;
}

/**
 * Preserve only bounded producer error codes across JSON/SSE. Never derive a
 * code from the message: it may contain local paths or signed source URLs.
 */
export function extractSafeRenderErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = error.code;
  return typeof code === "string" && SAFE_RENDER_ERROR_CODES.has(code) ? code : undefined;
}
