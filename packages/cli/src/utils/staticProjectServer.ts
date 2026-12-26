import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { Duplex, Writable } from "node:stream";
import {
  type BigIntStats,
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { stripSdrPngColourTags } from "@hyperframes/core/compiler/png-colour-tags";
import { markForAnotherSite } from "@hyperframes/core/compiler/html-document";
import { isPrivateFileUnder, isStudioPrivatePath } from "@hyperframes/core/safe-path";
import { isAbsolute, relative, resolve } from "node:path";
import {
  PREVIEW_PROXY_BOX_PARAM,
  PREVIEW_PROXY_LIGHT_PARAM,
  parsePreviewProxyBox,
  type PreviewProxyBox,
} from "@hyperframes/core";
import { getMimeType } from "@hyperframes/core/studio-api";
import {
  decodeWellFormedEscapes,
  openRangeEnd,
  serviceWorkerScriptFetch,
} from "@hyperframes/studio-server";
import {
  documentFromAnotherSite,
  fileLoadFromAnotherSite,
  proxyWorkFromAnotherSite,
} from "@hyperframes/studio-server/request-identity";
import { findStageProxyBox } from "./compositionViewport.js";
import { resolveAutoProxy } from "./projectConfig.js";
import { savedThisRun } from "./savedThisRun.js";
import { refusedPageLoadFromAnotherOrigin, refusedSignInReturn } from "./strayRequestRefusal.js";
import { injectMediaCodecMap } from "./compositionServer.js";
import {
  resolveProxy,
  ProxyCapacityError,
  ProxyTranscodeError,
} from "@hyperframes/studio-server/proxy-transcoder";
import {
  decideMediaProxyEligibility,
  isProxyVariantRequest,
  probeAssetCodec,
  recordProxyRequest,
  resolveProxyVariantRequest,
  PROXY_VARIANT_CONFIG,
  type ProxyVariantRequest,
} from "@hyperframes/studio-server/media-codec-map";
import {
  isOwnLoopbackHost,
  listenOnBrowserSafePort,
  SAME_ORIGIN_FRAMING_HEADERS,
} from "@hyperframes/engine";

export interface StaticProjectServer {
  url: string;
  /** 0 when nothing listens: the server answers in this process only (see `answer`). */
  port: number;
  close: () => Promise<void>;
  html?: string;
  /** Set when a sandbox refused listen(): the browser's requests to `url` come here instead of a socket. */
  answer?: (request: InProcessRequest) => Promise<InProcessResponse>;
}

export interface InProcessRequest {
  method: string;
  /** Path and query, e.g. `/assets/a.mp4?hf-proxy=alpha`. */
  path: string;
  headers: Record<string, string>;
}

export interface InProcessResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

/** A sandbox refuses a loopback listen() with one of these; any other bind error stays fatal. */
const REFUSED_LISTEN = new Set(["EPERM", "EACCES"]);

/** Two connected in-memory sockets: what one side writes, the other reads. */
function socketPair(): [Duplex, Duplex] {
  const sides: Duplex[] = [];
  const side = (other: () => Duplex) =>
    new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        other().push(chunk);
        done();
      },
      final(done) {
        other().push(null);
        done();
      },
    });
  sides.push(
    side(() => sides[1]!),
    side(() => sides[0]!),
  );
  return [sides[0]!, sides[1]!];
}

/** Hands one request to `server` over an in-memory socket, so its handler (Range, proxies) answers unchanged. */
function answerInProcess(
  server: Server,
  host: string,
  request: InProcessRequest,
): Promise<InProcessResponse> {
  const [client, served] = socketPair();
  server.emit("connection", served);
  return new Promise((resolveAnswer, rejectAnswer) => {
    const req = httpRequest(
      {
        method: request.method,
        path: request.path,
        headers: { ...request.headers, host, connection: "close" },
        // No `agent`: Node uses createConnection only when no agent is given.
        createConnection: () => client as never,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", rejectAnswer);
        res.on("end", () => {
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(res.headers)) {
            if (value !== undefined && name !== "connection" && name !== "transfer-encoding")
              headers[name] = Array.isArray(value) ? value.join(", ") : value;
          }
          resolveAnswer({ status: res.statusCode ?? 500, headers, body: Buffer.concat(chunks) });
        });
      },
    );
    req.on("error", rejectAnswer);
    req.end();
  });
}

let inProcessServers = 0;
const inProcessAnswers = new Map<
  string,
  (request: InProcessRequest) => Promise<InProcessResponse>
>();

/** The in-process answer for a URL served by `serveStaticProjectHtml` when listen() was refused, else undefined. */
export function inProcessAnswer(url: string) {
  return inProcessAnswers.get(new URL(url).origin);
}

// Non-blocking, so a pipe in the project cannot hold the process; undefined on Windows.
const OPEN_FILE = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/** Opens `filePath` once for `serve`, which answers from that handle and says whether it kept it. */
function withOpenFile(
  filePath: string,
  res: ServerResponse,
  serve: (file: number) => boolean,
): void {
  let file: number | undefined;
  let kept = false;
  try {
    file = openSync(filePath, OPEN_FILE);
    if (savedThisRun(filePath, file) || !fstatSync(file).isFile()) return void notServed(res);
    kept = serve(file);
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  } finally {
    if (file !== undefined && !kept) closeSync(file);
  }
}

function notServed(res: ServerResponse): void {
  res.writeHead(404);
  res.end();
}

function serveProjectFile(
  filePath: string,
  rangeHeader: string | undefined,
  anotherSite: boolean,
  res: ServerResponse,
): void {
  withOpenFile(filePath, res, (file) => {
    const contentType = getMimeType(filePath);
    if (anotherSite && contentType.startsWith("text/html")) {
      serveMarkedDocument(file, res, contentType);
      return false;
    }
    if (contentType === "image/png" && serveUntaggedPng(file, res)) return false;
    return serveFileWithRange(file, rangeHeader, res, contentType);
  });
}

function serveUntaggedPng(file: number, res: ServerResponse): boolean {
  const untagged = stripSdrPngColourTags(readFileSync(file));
  if (!untagged) return false;
  res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(untagged.length) });
  res.end(untagged);
  return true;
}

/**
 * Serve a file with HTTP Range support. Chromium needs byte-range seekability
 * to determine the duration of formats that carry it in a trailing/implicit
 * position (notably WAV, which otherwise reports `.duration` as `Infinity`
 * however long it buffers). A plain 200 with no `Accept-Ranges` makes the
 * media element non-seekable, so `hyperframes validate` would spuriously warn
 * that a perfectly valid local WAV's duration "could not be read".
 */
function serveFileWithRange(
  file: number,
  rangeHeader: string | undefined,
  res: ServerResponse,
  contentType: string,
): boolean {
  const size = fstatSync(file).size;
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
  };

  // Resolve the requested byte window. Absent/malformed Range serves the
  // whole file (200); a valid `bytes=start-end` (including the open-ended
  // `start-` and suffix `-N` forms) serves a 206 slice.
  const last = size - 1;
  let start = 0;
  let end = last;
  let status = 200;
  const match = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim()) : null;
  if (match) {
    const hasStart = match[1] !== "";
    start = hasStart ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    end = !hasStart
      ? last
      : match[2] !== ""
        ? Math.min(Number(match[2]), last)
        : openRangeEnd(start, last, contentType);

    if (start > end || start > last) {
      res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` });
      res.end();
      return false;
    }
    status = 206;
    headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  }
  headers["Content-Length"] = String(end - start + 1);

  if (size === 0) {
    res.writeHead(status, headers);
    res.end();
    return false;
  }

  // Stream only the requested window instead of buffering the whole file: a
  // 1KB Range of a 50MB asset must not allocate 50MB. createReadStream reads
  // just `[start, end]` and closes the handle on end/error.
  const stream = createReadStream("", { fd: file, start, end });
  res.once("close", () => stream.destroy());
  stream.on("error", () => {
    res.end();
    stream.destroy();
  });
  res.writeHead(status, headers);
  stream.pipe(res);
  return true;
}

/**
 * Serves an alpha-aware `?hf-proxy=` variant for a media request: 404s (no transcode attempted)
 * when auto-proxying is off or the asset isn't a video, resolves+serves the
 * cached proxy with Range support on success, and answers 502 on a
 * transcode failure (never a silent black frame). Shared by every one of
 * `serveStaticProjectHtml`'s seven callers (check/snapshot/validate/compare/
 * grade-compare/motionShot/layout) — see the KTD in
 * docs/plans/2026-07-14-002-feat-transparent-media-proxies-plan.md.
 */
/** Map a transcode failure to a response; never a silent black frame. */
function writeProxyError(err: unknown, res: ServerResponse): void {
  if (err instanceof ProxyCapacityError) {
    res.writeHead(503, { "Content-Type": "text/plain", "Retry-After": "1" });
    res.end(`Proxy transcode deferred: ${err.message}`);
    return;
  }
  if (err instanceof ProxyTranscodeError) {
    res.writeHead(502, { "Content-Type": "text/plain" });
    res.end(`Proxy transcode failed: ${err.message}`);
    return;
  }
  res.writeHead(500);
  res.end();
}

/** Making the copy can span a whole transcode: the client may be gone, and this run may have saved over its source. */
function serveCopy(
  source: string,
  copyPath: string,
  contentType: string,
  rangeHeader: string | undefined,
  res: ServerResponse,
): void {
  if (res.writableEnded || res.destroyed) return;
  if (savedThisRun(source)) return notServed(res);
  withOpenFile(copyPath, res, (copy) => serveFileWithRange(copy, rangeHeader, res, contentType));
}

export interface CopyWindow {
  limitSeconds: number;
  fromSeconds?: number;
}

async function serveProxyRequest(
  projectDir: string,
  filePath: string,
  checkedSource: BigIntStats,
  request: ProxyVariantRequest,
  box: PreviewProxyBox | undefined,
  light: boolean,
  autoProxy: boolean,
  rangeHeader: string | undefined,
  res: ServerResponse,
  signal: AbortSignal,
  window?: CopyWindow,
): Promise<void> {
  const contentType = getMimeType(filePath);
  if (!autoProxy || !contentType.startsWith("video/")) {
    res.writeHead(404);
    res.end();
    return;
  }
  try {
    const facts = await probeAssetCodec(filePath, undefined, undefined, checkedSource);
    const eligibility = decideMediaProxyEligibility(facts, light ? box : undefined, request);
    if (!eligibility.eligible) {
      res.writeHead(422, { "Content-Type": "text/plain" });
      res.end(`media proxy unavailable: ${eligibility.reason}`);
      return;
    }
    if (!facts) {
      res.writeHead(422, { "Content-Type": "text/plain" });
      res.end("media proxy unavailable: unknown_codec");
      return;
    }
    const variant = resolveProxyVariantRequest(request, facts);
    if (!variant) {
      res.writeHead(422, { "Content-Type": "text/plain" });
      res.end("media proxy variant does not match asset");
      return;
    }
    recordProxyRequest();
    const proxyPath = await resolveProxy(projectDir, filePath, variant, box, {
      signal,
      ...window,
      checkedSource,
    });
    serveCopy(filePath, proxyPath, PROXY_VARIANT_CONFIG[variant].contentType, rangeHeader, res);
  } catch (err) {
    writeProxyError(err, res);
  }
}

/** A load by another site is sandboxed, and the documents it gets are marked so their runtime offers it no editing port. */
/** A `?hf-proxy=` copy runs ffmpeg on this machine, so another site may not ask for one. */
function proxyRequestedByAnotherSite(req: IncomingMessage): boolean {
  return proxyWorkFromAnotherSite({
    fetchSite: req.headers["sec-fetch-site"] as string | undefined,
    host: req.headers.host,
    referer: req.headers.referer,
  });
}

function fileLoadedByAnotherSite(req: IncomingMessage): boolean {
  return fileLoadFromAnotherSite({
    fetchSite: req.headers["sec-fetch-site"] as string | undefined,
    fetchDest: req.headers["sec-fetch-dest"] as string | undefined,
    host: req.headers.host,
    referer: req.headers.referer,
  });
}

const TOP_LEVEL_LOADS = ["document"];

function loadedByAnotherSite(req: IncomingMessage, res: ServerResponse): boolean {
  const anotherSite = documentFromAnotherSite({
    fetchSite: req.headers["sec-fetch-site"] as string | undefined,
    host: req.headers.host,
    referer: req.headers.referer,
  });
  res.setHeader("Vary", "Sec-Fetch-Site, Sec-Fetch-Dest, Referer");
  if (anotherSite) {
    const policies = [res.getHeader("Content-Security-Policy"), "sandbox allow-scripts"];
    res.setHeader("Content-Security-Policy", policies.filter((p) => p !== undefined).map(String));
  }
  return anotherSite;
}

function serveMarkedDocument(file: number, res: ServerResponse, contentType: string): void {
  const body = markForAnotherSite(readFileSync(file, "utf-8"));
  res.writeHead(200, { "Content-Type": contentType });
  res.end(body);
}

export async function serveStaticProjectHtml(
  projectDir: string,
  html: string,
  bindErrorMessage = "Failed to bind local HTTP server",
  // Extra dirs to resolve non-index requests against, after projectDir (e.g. a
  // temp dir of localized remote assets).
  assetRoots: readonly string[] = [],
  // Explicit CLI --proxy/--no-proxy value. Undefined preserves the project's
  // committed hyperframes.json setting.
  autoProxyOverride?: boolean,
  proxyWindows: ReadonlyMap<string, CopyWindow> = new Map(),
  startsCopiesItself = true,
): Promise<StaticProjectServer> {
  const roots = [projectDir, ...assetRoots];
  // Codec-map injection lives here (not per-caller) so all seven callers of
  // this function inherit it in one place; computed once since `html` is
  // static for the lifetime of this server, not re-scanned per request.
  const autoProxy = resolveAutoProxy(projectDir, autoProxyOverride);
  const copies = new AbortController();
  const servedHtml =
    autoProxy && startsCopiesItself
      ? await injectMediaCodecMap(
          html,
          projectDir,
          [{ html }],
          undefined,
          true,
          copies.signal,
          findStageProxyBox(html),
        )
      : html;
  const markedHtml = markForAnotherSite(servedHtml);

  let listeningPort = -1;
  let inProcessHost: string | undefined;
  const answersHost = (host: string | undefined) =>
    isOwnLoopbackHost(host, listeningPort) ||
    (inProcessHost !== undefined && host === inProcessHost);

  // fallow-ignore-next-line complexity
  const server = createServer(async (req, res) => {
    if (refusedSignInReturn(req.url, res)) return;
    res.setHeader("X-Content-Type-Options", "nosniff");
    const workerScript = serviceWorkerScriptFetch({
      serviceWorker: req.headers["service-worker"] as string | undefined,
      fetchDest: req.headers["sec-fetch-dest"] as string | undefined,
    });
    if (!answersHost(req.headers.host) || workerScript) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }
    for (const [name, value] of Object.entries(SAME_ORIGIN_FRAMING_HEADERS)) {
      res.setHeader(name, value);
    }
    const anotherSite = loadedByAnotherSite(req, res);
    if (fileLoadedByAnotherSite(req)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: project file requested by another site");
      return;
    }
    const url = req.url ?? "/";
    if (url === "/" || url === "/index.html") {
      if (refusedPageLoadFromAnotherOrigin(req, res, "text/html", TOP_LEVEL_LOADS)) return;
      res.writeHead(200, { "Content-Type": getMimeType("index.html") });
      res.end(anotherSite ? markedHtml : servedHtml);
      return;
    }

    const queryIndex = url.indexOf("?");
    const pathOnly = queryIndex === -1 ? url : url.slice(0, queryIndex);
    const query = new URLSearchParams(queryIndex === -1 ? "" : url.slice(queryIndex + 1));
    const proxyParam = query.get("hf-proxy");
    const proxyRequest =
      proxyParam !== null && isProxyVariantRequest(proxyParam) ? proxyParam : null;
    const boxParam = query.get(PREVIEW_PROXY_BOX_PARAM);
    const proxyBox = boxParam === null ? undefined : parsePreviewProxyBox(boxParam);
    const lightRequested = query.has(PREVIEW_PROXY_LIGHT_PARAM);
    if (proxyBox === null || (proxyBox && !proxyRequest) || (lightRequested && !proxyBox)) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (proxyParam !== null && proxyRequestedByAnotherSite(req)) {
      res.writeHead(403);
      res.end("Forbidden: media proxy requested by another site");
      return;
    }

    const requestPath = decodeWellFormedEscapes(pathOnly).replace(/^\//, "");
    for (const root of roots) {
      const filePath = resolve(root, requestPath);
      const rel = relative(root, filePath);
      if (rel.startsWith("..") || isAbsolute(rel)) continue; // traversal guard; try next root
      if (isPrivateFileUnder(root, filePath, isStudioPrivatePath) || savedThisRun(filePath))
        continue;
      if (existsSync(filePath)) {
        if (proxyRequest) {
          withOpenFile(filePath, res, (file) => {
            void serveProxyRequest(
              projectDir,
              filePath,
              fstatSync(file, { bigint: true }),
              proxyRequest,
              proxyBox,
              lightRequested,
              autoProxy,
              req.headers.range,
              res,
              copies.signal,
              proxyWindows.get(filePath),
            );
            return false;
          });
        } else {
          const type = getMimeType(filePath);
          if (refusedPageLoadFromAnotherOrigin(req, res, type, TOP_LEVEL_LOADS)) return;
          serveProjectFile(filePath, req.headers.range, anotherSite, res);
        }
        return;
      }
    }
    if (proxyParam === null) {
      const { referencedFontResponse } = await import("@hyperframes/share/referencedFont.mjs");
      const font = await referencedFontResponse(projectDir, requestPath, req.method ?? "GET");
      if (font) {
        res.writeHead(font.status, Object.fromEntries(font.headers));
        if (!font.body) res.end();
        else await font.body.pipeTo(Writable.toWeb(res)).catch(() => res.destroy());
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  const neverAsked = new Set<Duplex>();
  server.on("connection", (socket) => {
    neverAsked.add(socket);
    socket.once("close", () => neverAsked.delete(socket));
  });
  const answering = new Set<ServerResponse>();
  server.on("request", (req, res) => {
    neverAsked.delete(req.socket);
    answering.add(res);
    res.once("close", () => answering.delete(res));
  });

  // Bind loopback only (SECURITY F-001): a bare listen(0) binds 0.0.0.0/::,
  // which an IDE's port auto-forward surfaces as a transient "preview". The
  // snapshot browser is co-located (url below is already 127.0.0.1).
  const port = await listenOnBrowserSafePort(server, "127.0.0.1")
    .then((bound) => bound || Promise.reject(new Error(bindErrorMessage)))
    .catch((error: unknown) => {
      if (REFUSED_LISTEN.has((error as NodeJS.ErrnoException).code ?? "")) return 0;
      throw error;
    });

  if (port === 0) {
    server.removeAllListeners("error");
    // A sandbox (e.g. an agent's) may refuse listen(); the browser asks this origin and the process answers.
    const url = `http://hyperframes-${++inProcessServers}.localhost/`;
    const host = new URL(url).host;
    inProcessHost = host;
    const answer = (request: InProcessRequest) => answerInProcess(server, host, request);
    inProcessAnswers.set(new URL(url).origin, answer);
    return {
      url,
      port: 0,
      html: markedHtml,
      close: async () => {
        copies.abort();
        inProcessAnswers.delete(new URL(url).origin);
      },
      answer,
    };
  }

  listeningPort = port;
  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    html: markedHtml,
    close: () =>
      new Promise<void>((resolveClose) => {
        copies.abort();
        server.close(() => resolveClose());
        for (const socket of neverAsked) socket.destroy();
        // A video response the browser stopped reading never ends on its own; one not yet started still answers.
        for (const res of answering) if (res.headersSent) res.destroy();
      }),
  };
}
