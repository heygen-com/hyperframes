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
]);

const SETUP_REJECTED = "COMPOSITION_SETUP_REJECTED";

type WhoAndRetry = { owner?: "user" | "system"; retryable: boolean };
const WHO_AND_RETRY_BY_CODE = new Map<string, WhoAndRetry>([
  [SETUP_REJECTED, { owner: "user", retryable: false }],
  ["PAGE_ASSET_NOT_READY", { retryable: true }],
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
