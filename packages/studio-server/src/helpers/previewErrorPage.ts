import type { Context, Next } from "hono";
import { markForAnotherSite, previewRuntimeTag } from "@hyperframes/core/compiler/html-document";
import {
  refusedPreviewMessage,
  STUDIO_PREVIEW_ERROR_MESSAGE,
  STUDIO_PREVIEW_ERRORS,
  STUDIO_PREVIEW_RETRY_AFTER,
} from "@hyperframes/core/studio-preview-mark";
import {
  documentFromAnotherSite,
  dropUnsent,
  firstForwarded,
  requestHost,
  urlHost,
  urlScheme,
} from "./requestIdentity.js";

const htmlText = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function previewRefusalPage(
  message: string,
  runtimeUrl: string,
  retryAfterS?: number,
  studioOrigin?: string,
): string {
  const script = JSON.stringify(message).replace(/</g, "\\u003c");
  const retry =
    retryAfterS === undefined ? "" : `window.${STUDIO_PREVIEW_RETRY_AFTER}=${retryAfterS};`;
  const told = `{source:"hf-preview",type:"${STUDIO_PREVIEW_ERROR_MESSAGE}",message:${script}${
    retryAfterS === undefined ? "" : `,retryAfter:${retryAfterS}`
  }}`;
  const tell =
    studioOrigin === undefined
      ? ""
      : `try{parent.postMessage(${told},${JSON.stringify(studioOrigin).replace(/</g, "\\u003c")})}catch(_){}`;
  return `<!doctype html><meta charset="utf-8"><script>window.${STUDIO_PREVIEW_ERRORS}=[${script}];${retry}${tell}</script>${previewRuntimeTag(runtimeUrl)}<p>${htmlText(message)}</p>`;
}

const MAX_RETRY_AFTER_S = 9999;
const IMF_FIXDATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

export function retryAfterSeconds(header: string | null, now = Date.now()): number | undefined {
  const value = header?.trim() ?? "";
  if (/^\d{1,4}$/.test(value)) return Number(value);
  const at = IMF_FIXDATE.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(at)) return undefined;
  return Math.min(MAX_RETRY_AFTER_S, Math.max(0, Math.ceil((at - now) / 1000)));
}

const OLD_BODY_HEADERS = [
  "content-encoding",
  "content-length",
  "content-disposition",
  "content-range",
  "content-language",
  "content-location",
  "content-md5",
  "content-digest",
  "repr-digest",
  "digest",
  "etag",
  "last-modified",
];

export function previewErrorPage(
  status: number,
  runtimeUrl: string,
  retryAfterS?: number,
  studioOrigin?: string,
): string {
  return previewRefusalPage(refusedPreviewMessage(status), runtimeUrl, retryAfterS, studioOrigin);
}

function browserHost(request: Request): string | undefined {
  const header = (name: string) => request.headers.get(name) ?? undefined;
  return (
    requestHost({ host: header("host"), forwardedHost: header("x-forwarded-host") }) ??
    urlHost(request.url)
  );
}

function browserOrigin(request: Request): string | undefined {
  const header = (name: string) => request.headers.get(name) ?? undefined;
  const proto = firstForwarded(header("x-forwarded-proto")) ?? urlScheme(request.url);
  const host = browserHost(request);
  if ((proto !== "http" && proto !== "https") || !host) return undefined;
  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return undefined;
  }
}

export function refusedFramePage(request: Request, answer: Response, runtimeUrl: string): Response {
  if (request.headers.get("sec-fetch-dest") !== "iframe" || answer.status < 400) return answer;
  const headers = new Headers(answer.headers);
  for (const name of OLD_BODY_HEADERS) headers.delete(name);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  dropUnsent(answer);
  const retryAfterS = retryAfterSeconds(answer.headers.get("retry-after"));
  const forAnotherSite = documentFromAnotherSite({
    fetchSite: request.headers.get("sec-fetch-site") ?? undefined,
    host: browserHost(request),
    referer: request.headers.get("referer") ?? undefined,
  });
  const studioOrigin = forAnotherSite ? undefined : browserOrigin(request);
  const page = previewErrorPage(answer.status, runtimeUrl, retryAfterS, studioOrigin);
  return new Response(forAnotherSite ? markForAnotherSite(page) : page, {
    status: answer.status,
    headers,
  });
}

export const answerRefusedFrameWithPage =
  (runtimeUrl: string) =>
  async (c: Context, next: Next): Promise<void> => {
    await next();
    const page = refusedFramePage(c.req.raw, c.res, runtimeUrl);
    if (page === c.res) return;
    c.res = undefined;
    c.res = page;
  };
