import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono, Next } from "hono";
import { getMimeType } from "./mime.js";
import { fetchAgain } from "./fetchAgain.js";
import { insertBeforeCloseTag } from "@hyperframes/core/compiler";
import { createSealedPreviewSeekReapplyScript } from "./manualEditsRenderScript.js";
import {
  isProxyWait,
  PREVIEW_EXPOSED_HEADERS,
  PROXY_WAIT_ALLOWED_HEADERS,
} from "./captureLoads.js";
import { namesPage } from "./requestIdentity.js";
import { PREVIEW_STREAM_HEADER, PREVIEW_STREAM_PREAMBLE } from "./streamPreviewShell.js";

const ANY_FILE_THE_PREVIEW_SERVES = /./;
const GRANTED_TYPES = new Map([
  ["font", /^font\//],
  ["script", /^text\/javascript\b/],
  ["image", /^image\//],
  ["video", /^video\//],
  ["audio", /^audio\//],
  ["empty", ANY_FILE_THE_PREVIEW_SERVES],
]);
const TOKEN_SEGMENT = /^~([\w-]{43})$/;

interface OpaqueFrameLoad {
  origin: string | undefined;
  dest: string | undefined;
  pathname: string;
  status: number;
  contentType: string | null;
}

function opaqueFrameLoadGranted(load: OpaqueFrameLoad): boolean {
  const type = load.origin === "null" ? GRANTED_TYPES.get(load.dest ?? "") : undefined;
  if (!type?.test(getMimeType(load.pathname))) return false;
  const keepsStoredContentType = load.status === 304;
  return keepsStoredContentType || type.test(load.contentType ?? "");
}

export function createFrameTokens() {
  const secret = randomBytes(32);
  const tokenFor = (projectId: string) =>
    createHmac("sha256", secret).update(projectId).digest("base64url");
  const matches = (projectId: string, token: string) =>
    timingSafeEqual(Buffer.from(token), Buffer.from(tokenFor(projectId)));
  return { tokenFor, matches };
}

type FrameTokens = ReturnType<typeof createFrameTokens>;

const previewBase = (projectId: string) =>
  `/api/projects/${encodeURIComponent(projectId)}/preview/`;

function tokenPathHeaders(c: Context, res: Response, pathname: string): Headers {
  const headers = new Headers(res.headers);
  headers.set("Referrer-Policy", "no-referrer");
  const granted = opaqueFrameLoadGranted({
    origin: c.req.header("origin"),
    dest: c.req.header("sec-fetch-dest"),
    pathname,
    status: res.status,
    contentType: headers.get("content-type"),
  });
  if (granted) {
    headers.set("Access-Control-Allow-Origin", "null");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Access-Control-Expose-Headers", PREVIEW_EXPOSED_HEADERS);
    headers.append("Vary", "Origin");
  }
  return headers;
}

const answersProxyPreflight = (c: Context, url: URL) =>
  c.req.method === "OPTIONS" &&
  c.req.header("origin") === "null" &&
  c.req.header("access-control-request-method") === "GET" &&
  isProxyWait(url);

const PROXY_PREFLIGHT_ANSWER = {
  "Access-Control-Allow-Origin": "null",
  "Access-Control-Allow-Methods": "GET",
  "Access-Control-Allow-Headers": PROXY_WAIT_ALLOWED_HEADERS,
  Vary: "Origin",
};

function withSeekReapplyArmedForAnyEdit(html: string): string {
  const tag = `<script>${createSealedPreviewSeekReapplyScript()}\n//# sourceURL=hyperframes://position-seek-reapply</script>`;
  return insertBeforeCloseTag(html, "body", tag) ?? `${html}${tag}`;
}

function streamUnderToken(
  body: ReadableStream<Uint8Array>,
  base: string,
  token: string,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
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
      const rebased = restChunks.join("").replaceAll(base, `${base}~${token}/`);
      controller.enqueue(encoder.encode(withSeekReapplyArmedForAnyEdit(rebased)));
      controller.close();
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

async function underToken(res: Response, headers: Headers, projectId: string, token: string) {
  if (res.status !== 200 || !namesPage(headers.get("content-type")))
    return new Response(res.body, { status: res.status, headers });
  const base = previewBase(projectId);
  headers.delete("content-length");
  if (headers.get(PREVIEW_STREAM_HEADER) === "1" && res.body) {
    return new Response(streamUnderToken(res.body, base, token), { status: res.status, headers });
  }
  const rebased = (await res.text()).replaceAll(base, `${base}~${token}/`);
  const html = withSeekReapplyArmedForAnyEdit(rebased);
  return new Response(html, { status: res.status, headers });
}

export function relativeTokenPath(url: URL, token: string): string {
  const rest = url.pathname.split("/").slice(4);
  if (rest.length === 0) return `preview/~${token}${url.search}`;
  return `${"../".repeat(rest.length - 1)}~${token}/${rest.join("/")}${url.search}`;
}

function relativePlainPath(segments: readonly string[], search: string): string {
  const rest = segments.slice(5);
  if (rest.length === 0) return `../preview${search}`;
  return `${"../".repeat(rest.length)}${rest.join("/")}${search}`;
}

const tabOutlivedItsToken = (c: Context) =>
  c.req.method === "GET" && c.req.header("sec-fetch-site") === "none";

const frameTokenLoads = new WeakSet<Request>();

export const loadedThroughFrameToken = (request: Request) => frameTokenLoads.has(request);

export function asSameFrameTokenLoad(from: Request, copy: Request): Request {
  if (frameTokenLoads.has(from)) frameTokenLoads.add(copy);
  return copy;
}

// Every opaque frame sends `Origin: null`, so the grant goes only to `preview/~<token>/` paths, which only the
// Studio's own pages can learn. The token path serves the plain path's response, its document re-based under the token.
export function serveTokenPreviewPaths(
  api: Hono,
  tokens: FrameTokens,
  resolveProjectId: (id: string) => Promise<string | undefined>,
) {
  return async (c: Context, next: Next) => {
    const url = new URL(c.req.url);
    const segments = url.pathname.split("/");
    const token = TOKEN_SEGMENT.exec(segments[4] ?? "")?.[1];
    if (!token) return next();
    const projectId = await resolveProjectId(c.req.param("id") ?? "");
    if (!projectId || !tokens.matches(projectId, token)) {
      if (!tabOutlivedItsToken(c)) return c.text("not found", 404);
      c.header("Vary", "Sec-Fetch-Site");
      c.header("Cache-Control", "no-store");
      return c.redirect(relativePlainPath(segments, url.search), 302);
    }
    segments.splice(4, 1);
    url.pathname = segments.join("/");
    if (answersProxyPreflight(c, url))
      return new Response(null, { status: 204, headers: PROXY_PREFLIGHT_ANSWER });
    const req = new Request(url, { method: c.req.method, headers: c.req.raw.headers });
    frameTokenLoads.add(req);
    const res = await fetchAgain(api, req);
    return underToken(res, tokenPathHeaders(c, res, url.pathname), projectId, token);
  };
}
