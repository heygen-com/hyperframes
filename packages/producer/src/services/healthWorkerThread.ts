/**
 * Worker-thread entry for the off-main-thread /health endpoint.
 *
 * Runs a minimal `node:http` server bound to `workerData.port` on `workerData.hostname` that answers
 * `GET /health` with `{ status, uptime, timestamp, thread: "worker" }`.
 *
 * Lifecycle:
 *
 * - On startup, binds the port and posts `{ type: "listening" }` to the
 *   parent. If `listen()` errors (port in use, permission denied), posts
 *   `{ type: "listen-error", error }` and exits non-zero.
 * - On `{ type: "shutdown" }` from the parent, closes the server and exits 0.
 * - All other requests (path or method other than `GET /health`) get 404.
 *
 * The HTTP layer is intentionally raw — no framework, zero deps beyond the
 * Node stdlib — so the worker's surface is small and its event loop has
 * nothing to block on except its own socket accept loop.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { parentPort, workerData } from "node:worker_threads";

const startTime = Date.now();
const port = Number(workerData?.port ?? 9848);
const hostname =
  typeof workerData?.hostname === "string" && workerData.hostname
    ? workerData.hostname
    : "127.0.0.1";
const closeAfterMs = Number(workerData?.closeAfterMs) > 0 ? Number(workerData.closeAfterMs) : 5_000;
const MAX_CONNECTIONS = 64;

if (!parentPort) {
  // Defensive — this module is only meaningful inside a worker_thread.
  throw new Error("[healthWorkerThread] must run inside a worker_thread");
}

// Node checks the header and request limits on this interval, so it has to be shorter than they are.
const options = { connectionsCheckingInterval: Math.min(1_000, closeAfterMs) };
const server = createServer(options, (req: IncomingMessage, res: ServerResponse) => {
  if (req.method === "GET" && (req.url === "/health" || req.url?.startsWith("/health?"))) {
    const body = JSON.stringify({
      status: "ok",
      uptime: Math.floor((Date.now() - startTime) / 1000),
      timestamp: new Date().toISOString(),
      thread: "worker",
    });
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
    });
    res.end(body);
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

// `/health` answers at once, so a connection that has not sent a whole request within the limit, or sits idle after
// one, is closed. Each open connection uses a descriptor of the process that renders.
server.headersTimeout = closeAfterMs;
server.requestTimeout = closeAfterMs;
server.keepAliveTimeout = closeAfterMs;
server.setTimeout(closeAfterMs * 2);
server.maxConnections = MAX_CONNECTIONS;

server.on("error", (err: NodeJS.ErrnoException) => {
  parentPort?.postMessage({
    type: "listen-error",
    error: `${err.code ?? "unknown"}: ${err.message}`,
  });
  // Give the parent a beat to receive the error, then close our message
  // channel so the worker thread exits naturally. process.exit() inside a
  // worker has had inconsistent semantics across Node versions; closing
  // parentPort + letting the event loop drain is the documented clean path
  // and lets the parent's `exit` listener fire with the natural code.
  setTimeout(() => parentPort?.close(), 50);
});

server.listen(port, hostname, () => {
  parentPort?.postMessage({ type: "listening", port });
});

parentPort.on("message", (msg: { type?: string }) => {
  if (msg?.type === "shutdown") {
    // Close the server and the parent-port message channel. The parent
    // owns the authoritative shutdown timeout (see healthWorker.ts —
    // Promise.race against a 2s clock then worker.terminate()), so we do
    // NOT need a redundant force-exit timer here: if server.close() hangs
    // on a lingering keep-alive socket, the parent's terminate() lands
    // first and kills the worker. Single source of truth for the deadline.
    server.close(() => parentPort?.close());
  }
});
