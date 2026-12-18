import {
  refusedPreviewStatus,
  STUDIO_PREVIEW_ERRORS,
  STUDIO_PREVIEW_RETRY_AFTER,
} from "@hyperframes/core/studio-preview-mark";
import { previewRefusalFrom } from "../lib/bridgePlayback";

const fromPage = (iframe: HTMLIFrameElement | null, key: string): unknown => {
  try {
    return (iframe?.contentWindow as Record<string, unknown> | null | undefined)?.[key];
  } catch {
    return undefined;
  }
};

export function refusedPageMessage(iframe: HTMLIFrameElement | null): string | null {
  const errors = fromPage(iframe, STUDIO_PREVIEW_ERRORS);
  const first: unknown = Array.isArray(errors) ? errors[0] : undefined;
  if (typeof first === "string" && refusedPreviewStatus(first) !== null) return first;
  return (iframe && previewRefusalFrom(iframe)?.message) ?? null;
}

export function pageRetryAfterMs(iframe: HTMLIFrameElement | null): number | undefined {
  const seconds = fromPage(iframe, STUDIO_PREVIEW_RETRY_AFTER);
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0)
    return seconds * 1000;
  const posted = iframe ? previewRefusalFrom(iframe)?.retryAfterS : undefined;
  return posted === undefined ? undefined : posted * 1000;
}
