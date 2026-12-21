import type { CaptureWarning } from "../types.js";
import { redactUrlQueriesDeep } from "../utils/urlInput.js";

/** Clone every mutable field before a warning crosses an async or ownership boundary. */
export function cloneCaptureWarning<T extends CaptureWarning>(warning: T): T {
  return {
    ...warning,
    details: warning.details
      ? {
          ...warning.details,
          audioFailures: warning.details.audioFailures?.map((failure) => ({
            ...failure,
            ...(failure.subprocess ? { subprocess: { ...failure.subprocess } } : {}),
          })),
          sources: warning.details.sources ? [...warning.details.sources] : undefined,
          failureReasons: warning.details.failureReasons
            ? [...warning.details.failureReasons]
            : undefined,
          failureStages: warning.details.failureStages
            ? [...warning.details.failureStages]
            : undefined,
        }
      : undefined,
  } as T;
}

export function cloneCaptureWarnings<T extends CaptureWarning>(warnings: readonly T[]): T[] {
  return warnings.map(cloneCaptureWarning);
}

/** A copy for callers outside the process, with no URL query in any string; the late-image wait needs the originals. */
export function redactCaptureWarnings<T extends CaptureWarning>(warnings: readonly T[]): T[] {
  return warnings.map((warning) => redactUrlQueriesDeep(warning) as T);
}
