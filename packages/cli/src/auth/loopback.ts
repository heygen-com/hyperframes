/**
 * Loopback HTTP server for the OAuth authorization-code callback.
 *
 * The CLI binds a server to `127.0.0.1:0` (ephemeral port), sends the
 * user's browser to `/v1/oauth/authorize?redirect_uri=…` pointing at
 * this server, and waits for the redirect carrying `?code=…&state=…`.
 *
 * The backend wildcards localhost ports for public clients
 * (`movio/model/oauth2.py:check_redirect_uri`), so the registered
 * redirect URI's port is just a placeholder — the actual port the
 * server lands on is what matters at runtime.
 *
 * Times out after 60 minutes. Only a request with our `state`, from the
 * browser that opened our start page, ends the flow; others get a 400 and
 * the server keeps waiting. Renders a small
 * "you can close this window" page back to the browser before shutting down.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { terminalText } from "@hyperframes/core";
import { connectedPage, failurePage } from "./callbackPage.js";

// Shown for a callback from another sign-in, such as an older tab; the terminal keeps waiting.
const STALE_SIGN_IN =
  "This page is from a different sign-in. Your terminal is still waiting: finish signing in from the newest sign-in tab.";

// Shown when the callback comes from a browser that did not open the start page.
const OTHER_BROWSER =
  "This page did not come from the browser window this sign-in was started in. Your terminal is still waiting: finish signing in from that window. If your browser blocks cookies for 127.0.0.1, allow them and run the login again.";
const SECOND_BROWSER =
  "This sign-in was opened in a second browser, so it was stopped. Run the login again from your terminal and finish it in one browser.";

export interface LoopbackOptions {
  /** Expected `state` value — a callback without it is answered 400 and ignored. */
  state: string;
  /** Timeout in ms (default 60 minutes). */
  timeoutMs?: number;
  /** Override port for tests (default 0 = ephemeral). */
  port?: number;
}

export interface LoopbackResult {
  /** Authorization code from the IdP. */
  code: string;
  /** The full redirect_uri (with port) we listened on. */
  redirectUri: string;
}

export interface LoopbackHandle {
  /** Promise that resolves with the captured code, or rejects on timeout/error. */
  result: Promise<LoopbackResult>;
  /** Redirect URI to pass to /v1/oauth/authorize. */
  redirectUri: string;
  /**
   * The page to open in the browser. It marks that browser as the one signing in and sends it on to
   * `signInPage`; only a callback from the same browser ends the wait.
   */
  startUrl: (signInPage: string) => string;
  timeoutLabel: string;
  /** Stop the server early (e.g. user cancels). */
  close: () => Promise<void>;
}

const CALLBACK_PATH = "/oauth/callback";
const START_PATH = "/oauth/start";
const START_KEY = "key";

/** One sign-in: what the listener expects, and which browser it has marked. */
interface SignIn {
  state: string;
  redirectUri: string;
  signInPage: string;
  startKey: string;
  cookie: string;
  started: boolean;
}
const SIGN_IN_WITH_CHECKOUT_TIMEOUT_MS = 60 * 60 * 1000;

export async function startLoopback(opts: LoopbackOptions): Promise<LoopbackHandle> {
  const timeoutMs = opts.timeoutMs ?? SIGN_IN_WITH_CHECKOUT_TIMEOUT_MS;
  const timeoutLabel = `${timeoutMs / 60_000} minutes`;

  let resolveResult!: (value: LoopbackResult) => void;
  let rejectResult!: (err: Error) => void;
  const result = new Promise<LoopbackResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  // redirectUri is the value the IdP sees on /authorize. RFC 6749 §4.1.3
  // requires the token exchange's redirect_uri to be byte-identical to
  // it, so we capture this string once and reuse it on both hops — never
  // reconstructing from req.socket.localAddress later (which can drift
  // on dual-stack hosts).
  const signIn: SignIn = {
    state: opts.state,
    redirectUri: "",
    signInPage: "",
    startKey: randomBytes(32).toString("hex"),
    cookie: "",
    started: false,
  };

  const server = createServer((req, res) =>
    handleRequest(req, res, signIn, resolveResult, rejectResult),
  );

  await listen(server, opts.port ?? 0);
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  const redirectUri = `${origin}${CALLBACK_PATH}`;
  signIn.redirectUri = redirectUri;
  // Cookies ignore the port, so the name carries it: two sign-ins at once keep separate marks.
  signIn.cookie = `hf_sign_in_${address.port}=${randomBytes(32).toString("hex")}`;
  const startUrl = (signInPage: string): string => {
    signIn.signInPage = signInPage;
    return `${origin}${START_PATH}?${START_KEY}=${signIn.startKey}`;
  };

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    // `server.close()` only refuses NEW connections — it does NOT
    // terminate existing keep-alive sockets, which browsers default to
    // and idle for minutes (Chrome ~5min). Without `closeAllConnections`
    // the CLI process hangs after "Signed in" until the browser closes
    // its idle socket. `respond()` also emits `Connection: close` so the
    // browser doesn't try to keep-alive in the first place.
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  const timer = setTimeout(() => {
    rejectResult(new Error(`OAuth callback timed out after ${timeoutLabel}`));
    void close();
  }, timeoutMs);

  // When result settles, drain the timer + shutdown.
  result.finally(close).catch(() => {});

  return { result, redirectUri, startUrl, timeoutLabel, close };
}

async function listen(server: Server, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

// fallow-ignore-next-line complexity
function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  signIn: SignIn,
  resolveResult: (value: LoopbackResult) => void,
  rejectResult: (err: Error) => void,
): void {
  // Only GET is part of the OAuth redirect contract. Anything else is
  // probe-traffic on the ephemeral port; reject without leaking that a
  // CLI is listening there.
  if (req.method !== "GET") {
    res.writeHead(405, { "content-type": "text/plain" }).end("Method Not Allowed");
    return;
  }

  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const startKey = url.pathname === START_PATH ? url.searchParams.get(START_KEY) : null;
  const opensStartPage = !!startKey && stateMatches(startKey, signIn.startKey);
  if (opensStartPage && signIn.signInPage) {
    startSignIn(req, res, signIn, rejectResult);
    return;
  }
  if (url.pathname !== CALLBACK_PATH) {
    res.writeHead(404, { "content-type": "text/plain" }).end("Not Found");
    return;
  }

  const params = url.searchParams;
  const state = params.get("state");
  if (!state || !stateMatches(state, signIn.state)) {
    respond(res, 400, failurePage("invalid_state", STALE_SIGN_IN));
    return;
  }
  if (!fromSignInBrowser(req, signIn)) {
    respond(res, 400, failurePage("other_browser", OTHER_BROWSER));
    return;
  }

  const error = params.get("error");
  if (error) {
    const desc = params.get("error_description") ?? "";
    respond(res, 400, failurePage(error, desc));
    const shown = `${terminalText(error)}${desc ? ` — ${terminalText(desc)}` : ""}`;
    rejectResult(new Error(`OAuth authorize returned error: ${shown}`));
    return;
  }

  const code = params.get("code");
  if (!code) {
    respond(
      res,
      400,
      failurePage("missing_code", "Authorization code is missing from the redirect."),
    );
    rejectResult(new Error("OAuth redirect did not include `code`."));
    return;
  }

  respond(res, 200, connectedPage());
  resolveResult({ code, redirectUri: signIn.redirectUri });
}

/**
 * Marks the first browser to open the start page and sends it on; a second one ends the sign-in.
 */
function startSignIn(
  req: IncomingMessage,
  res: ServerResponse,
  signIn: SignIn,
  rejectResult: (err: Error) => void,
): void {
  if (signIn.started && !fromSignInBrowser(req, signIn)) {
    respond(res, 400, failurePage("second_browser", SECOND_BROWSER));
    rejectResult(new Error(SECOND_BROWSER));
    return;
  }
  signIn.started = true;
  res
    .writeHead(302, {
      location: signIn.signInPage,
      "set-cookie": `${signIn.cookie}; Path=/oauth; HttpOnly; SameSite=Lax`,
      "cache-control": "no-store",
      connection: "close",
    })
    .end();
}

function fromSignInBrowser(req: IncomingMessage, signIn: SignIn): boolean {
  const sent = (req.headers.cookie ?? "").split(";").map((pair) => pair.trim());
  return sent.some((pair) => stateMatches(pair, signIn.cookie));
}

/**
 * Constant-time comparison for the OAuth `state` parameter. Real
 * exploitability is very low (loopback, 256-bit entropy, narrow flow
 * window), but the rest of the auth path uses crypto-grade primitives
 * and a `!==` here would be a gratuitous deviation in security review.
 */
function stateMatches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function respond(res: ServerResponse, status: number, body: string): void {
  res
    .writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Tell the browser not to keep the TCP socket alive — otherwise
      // `server.close()` blocks on the idle keep-alive timeout
      // (Chrome ~5min). Combined with `server.closeAllConnections()`
      // in `close()` this guarantees the CLI exits promptly after the
      // user sees the success page.
      connection: "close",
    })
    .end(body);
}
