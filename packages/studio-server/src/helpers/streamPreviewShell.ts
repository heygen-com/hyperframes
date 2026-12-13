import { gsapCdnDist } from "@hyperframes/core/gsap-cdn";
import { previewErrorPage } from "./previewErrorPage.js";

export const PREVIEW_STREAM_HEADER = "x-hyperframes-preview-stream";
export const PREVIEW_STREAM_PREAMBLE = "<!DOCTYPE html>\n";

const LEADING_DOCTYPE = /^\uFEFF?\s*<!doctype\s+html\b[^>]*>/i;
const SAFE_LINK_URL = /^[^\r\n<>;,\s]+$/;
const encoder = new TextEncoder();

export function stripLeadingDoctype(html: string): string {
  return html.replace(LEADING_DOCTYPE, "");
}

/** Build an HTTP Link header that preloads runtime and GSAP while preview HTML compiles. */
export function previewPreloadLinkHeader(runtimeUrl: string, gsapBaseUrl: string): string {
  const urls: string[] = [];
  if (runtimeUrl && SAFE_LINK_URL.test(runtimeUrl)) urls.push(runtimeUrl);
  if (gsapBaseUrl) {
    const gsapUrl = `${gsapCdnDist(undefined, gsapBaseUrl)}gsap.min.js`;
    if (SAFE_LINK_URL.test(gsapUrl)) urls.push(gsapUrl);
  }
  return urls.map((url) => `<${url}>; rel=preload; as=script`).join(", ");
}

/** Forward the early DOCTYPE preamble immediately, then apply `transform` to the streamed document tail. */
export function transformStreamedPreviewTail(
  body: ReadableStream<Uint8Array>,
  transform: (tail: string) => string,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const restChunks: string[] = [];
  let sentPreamble = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentPreamble) {
        const first = await reader.read();
        sentPreamble = true;
        if (first.done) {
          controller.close();
          return;
        }
        const firstText = decoder.decode(first.value, { stream: true });
        if (firstText === PREVIEW_STREAM_PREAMBLE) {
          controller.enqueue(first.value);
          return;
        }
        restChunks.push(firstText);
      }
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        restChunks.push(decoder.decode(next.value, { stream: true }));
      }
      restChunks.push(decoder.decode());
      controller.enqueue(encoder.encode(transform(restChunks.join(""))));
      controller.close();
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

/** Flush HTTP 200 preload headers and DOCTYPE immediately, then stream the built HTML body. */
export function streamPreviewResponse(opts: {
  runtimeUrl: string;
  gsapBaseUrl: string;
  pending: Promise<string | null>;
}): Response {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    [PREVIEW_STREAM_HEADER]: "1",
  });
  const link = previewPreloadLinkHeader(opts.runtimeUrl, opts.gsapBaseUrl);
  if (link) headers.set("Link", link);

  let closed = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(PREVIEW_STREAM_PREAMBLE));
      opts.pending.then(
        (html) => {
          if (closed) return;
          closed = true;
          const tail =
            html === null
              ? stripLeadingDoctype(previewErrorPage(404, opts.runtimeUrl))
              : stripLeadingDoctype(html);
          controller.enqueue(encoder.encode(tail));
          controller.close();
        },
        () => {
          if (closed) return;
          closed = true;
          controller.enqueue(
            encoder.encode(stripLeadingDoctype(previewErrorPage(500, opts.runtimeUrl))),
          );
          controller.close();
        },
      );
    },
    cancel() {
      closed = true;
    },
  });

  return new Response(body, { status: 200, headers });
}
