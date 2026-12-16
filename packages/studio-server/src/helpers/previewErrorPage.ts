import { previewRuntimeTag } from "@hyperframes/core/compiler/html-document";
import {
  refusedPreviewMessage,
  STUDIO_PREVIEW_ERRORS,
  STUDIO_PREVIEW_RETRY_AFTER,
} from "@hyperframes/core/studio-preview-mark";

const htmlText = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function previewRefusalPage(
  message: string,
  runtimeUrl: string,
  retryAfterS?: number,
): string {
  const script = JSON.stringify(message).replace(/</g, "\\u003c");
  const retry =
    retryAfterS === undefined ? "" : `window.${STUDIO_PREVIEW_RETRY_AFTER}=${retryAfterS};`;
  return `<!doctype html><meta charset="utf-8"><script>window.${STUDIO_PREVIEW_ERRORS}=[${script}];${retry}</script>${previewRuntimeTag(runtimeUrl)}<p>${htmlText(message)}</p>`;
}

export function retryAfterSeconds(header: string | null): number | undefined {
  return header !== null && /^\d{1,4}$/.test(header.trim()) ? Number(header.trim()) : undefined;
}

export function previewErrorPage(status: number, runtimeUrl: string, retryAfterS?: number): string {
  return previewRefusalPage(refusedPreviewMessage(status), runtimeUrl, retryAfterS);
}

/** A frame's refused load as a page that says so and reloads after the answer's Retry-After; any other answer as it
 * is. A host that answers outside the Studio API (a busy worker) passes its answer here so a film frame retries too. */
export function refusedFramePage(request: Request, answer: Response, runtimeUrl: string): Response {
  if (request.headers.get("sec-fetch-dest") !== "iframe" || answer.status < 400) return answer;
  const headers = new Headers(answer.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.delete("content-length");
  const retryAfterS = retryAfterSeconds(answer.headers.get("retry-after"));
  return new Response(previewErrorPage(answer.status, runtimeUrl, retryAfterS), {
    status: answer.status,
    headers,
  });
}
