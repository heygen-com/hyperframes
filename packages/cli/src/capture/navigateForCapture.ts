import type { CDPSession, HTTPResponse, Page } from "puppeteer-core";
import { gsapCdnDist } from "@hyperframes/core/gsap-cdn";
import { bundledGsapFor } from "../server/gsapVendor.js";
import {
  isDegradableEvaluateTimeoutError,
  isNavigationTimeoutError,
  withRemainingBudget,
} from "./captureTimeout.js";

export { isNavigationTimeoutError };

export const NETWORK_IDLE_ATTEMPT_MS = 30_000;

const PROXY_FAILURES = {
  "net::ERR_TUNNEL_CONNECTION_FAILED": (host: string) =>
    `Your network's proxy refused the connection to ${host}. Ask whoever runs it to allow ${host}.`,
  "net::ERR_PROXY_CONNECTION_FAILED": () =>
    "Could not reach your network's proxy. Check the proxy address and that the proxy is running, or ask whoever runs it.",
  "net::ERR_ABORTED": (host: string) =>
    `${host} stopped loading as a page. This usually means the URL is a file download such as a font, not a web page. Capture a page that uses the file; its fonts are saved to assets/fonts.`,
} as const;
const PROXY_FAILURE = new RegExp(Object.keys(PROXY_FAILURES).join("|"));

export function explainProxyRefusal(err: unknown, url: string): unknown {
  const said = err instanceof Error ? err.message : String(err);
  const code = PROXY_FAILURE.exec(said)?.[0] as keyof typeof PROXY_FAILURES | undefined;
  if (!code) return err;
  const host = URL.canParse(url) ? new URL(url).host : "the site";
  return new Error(`${PROXY_FAILURES[code](host)} (${code})`, { cause: err });
}

export type CaptureGotoWaitUntil = "networkidle2" | "domcontentloaded";

export interface CaptureGotoOptions {
  waitUntil: CaptureGotoWaitUntil;
  timeout: number;
}

export interface CaptureGotoPage<TResponse = unknown> {
  goto(url: string, options: CaptureGotoOptions): Promise<TResponse>;
  setCacheEnabled(enabled: boolean): Promise<void>;
}

export interface NavigateForCaptureResult<TResponse = unknown> {
  response: TResponse;
  waitUntil: CaptureGotoWaitUntil;
  networkIdleTimeoutMs: number;
  fellBackFromNetworkIdle: boolean;
}

export function networkIdleAttemptTimeoutMs(
  totalTimeoutMs: number,
  attemptMs = NETWORK_IDLE_ATTEMPT_MS,
): number {
  return Math.min(attemptMs, Math.max(0, totalTimeoutMs));
}

export async function navigateForCapture<TResponse>(
  page: CaptureGotoPage<TResponse>,
  url: string,
  totalTimeoutMs: number,
  networkIdleAttemptMs = NETWORK_IDLE_ATTEMPT_MS,
): Promise<NavigateForCaptureResult<TResponse>> {
  const networkIdleTimeoutMs = networkIdleAttemptTimeoutMs(totalTimeoutMs, networkIdleAttemptMs);
  try {
    const response = await page.goto(url, {
      waitUntil: "networkidle2",
      timeout: networkIdleTimeoutMs,
    });
    return {
      response,
      waitUntil: "networkidle2",
      networkIdleTimeoutMs,
      fellBackFromNetworkIdle: false,
    };
  } catch (err) {
    if (!isNavigationTimeoutError(err) || networkIdleTimeoutMs >= totalTimeoutMs) {
      throw explainProxyRefusal(err, url);
    }
  }

  const fallbackTimeoutMs = totalTimeoutMs - networkIdleTimeoutMs;
  await page.setCacheEnabled(false);
  const response = await page
    .goto(url, { waitUntil: "domcontentloaded", timeout: fallbackTimeoutMs })
    .catch((err: unknown) => {
      throw explainProxyRefusal(err, url);
    });
  await page.setCacheEnabled(true);
  return {
    response,
    waitUntil: "domcontentloaded",
    networkIdleTimeoutMs,
    fellBackFromNetworkIdle: true,
  };
}

export interface PageReadyPage {
  waitForNetworkIdle?(options: {
    idleTime: number;
    timeout: number;
    concurrency?: number;
  }): Promise<unknown>;
  evaluate(fn: () => unknown): Promise<unknown>;
}

export interface WaitForPageReadyOptions {
  timeoutMs?: number;
  networkIdle?: "always" | "after-load";
}

export async function waitForPageReady(
  page: PageReadyPage,
  options: WaitForPageReadyOptions = {},
): Promise<void> {
  const { timeoutMs = 15_000, networkIdle = "always" } = options;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(0, deadline - Date.now());
  const idle = async () => {
    try {
      await page.waitForNetworkIdle?.({
        idleTime: 500,
        timeout: remaining(),
        concurrency: 2,
      });
    } catch {}
  };

  if (networkIdle === "always" && remaining() > 0) await idle();

  let waitedOutLoad = false;
  while (remaining() > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loading = await Promise.race([
      page
        .evaluate(() => document.readyState === "loading")
        .catch((err: unknown) => {
          if (isDegradableEvaluateTimeoutError(err)) throw err;
          return true;
        }),
      new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), Math.max(1, remaining()));
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    if (loading !== true) break;
    waitedOutLoad = true;
    if (remaining() > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(500, remaining())));
    }
  }

  if (waitedOutLoad && remaining() > 0) await idle();
}

function isNavigationRaceError(error: unknown): boolean {
  return error instanceof Error && /Execution context was destroyed/i.test(error.message);
}

export function settleAcrossNavigation(page: Page): Page {
  const read = page.evaluate.bind(page);
  page.evaluate = (async (...args: Parameters<Page["evaluate"]>) => {
    try {
      return await read(...args);
    } catch (error) {
      if (!isNavigationRaceError(error)) throw error;
      await waitForPageReady({
        evaluate: (fn) => read(fn),
        waitForNetworkIdle: (o) => page.waitForNetworkIdle(o),
      });
      return read(...args);
    }
  }) as Page["evaluate"];
  return page;
}

const PUPPETEER_LAUNCH_DEFAULT_TIMEOUT_MS = 30_000;
const PAGE_LOAD_BLOCKING_TYPES = new Set(["Document", "Script", "Stylesheet"]);
const NAMED_BLOCKING_REQUESTS = 3;
const SENT_OR_ANSWERED_WITHOUT_NETWORK = [
  "Network.requestWillBeSentExtraInfo",
  "Network.responseReceived",
] as const;

async function serveBundledGsap(cdp: CDPSession): Promise<void> {
  cdp.on("Fetch.requestPaused", ({ requestId, request }) => {
    const bundled = bundledGsapFor(request.url);
    void (
      bundled
        ? cdp.send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: "Content-Type", value: bundled.contentType },
              { name: "Access-Control-Allow-Origin", value: "*" },
            ],
            body: bundled.body.toString("base64"),
          })
        : cdp.send("Fetch.continueRequest", { requestId })
    ).catch(() => undefined);
  });
  await cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: `${gsapCdnDist()}*`, requestStage: "Request" }],
  });
}

const WINDOWS_SOMETIMES_REFUSES_AN_IDLE_SOCKET = "net::ERR_NO_BUFFER_SPACE";

export async function gotoWhenSent(
  page: Page,
  url: string,
  timeoutMs: number,
  coldChromeFirstRequestTimeoutMs = PUPPETEER_LAUNCH_DEFAULT_TIMEOUT_MS,
): Promise<HTTPResponse | null> {
  try {
    return await gotoOnceWhenSent(page, url, timeoutMs, coldChromeFirstRequestTimeoutMs);
  } catch (err) {
    if (!(err instanceof Error && err.message.includes(WINDOWS_SOMETIMES_REFUSES_AN_IDLE_SOCKET)))
      throw err;
    return await gotoOnceWhenSent(page, url, timeoutMs, coldChromeFirstRequestTimeoutMs);
  }
}

async function gotoOnceWhenSent(
  page: Page,
  url: string,
  timeoutMs: number,
  coldChromeFirstRequestTimeoutMs: number,
): Promise<HTTPResponse | null> {
  const { TimeoutError } = await import("puppeteer-core");
  const cdp = await page.createCDPSession();
  try {
    await cdp.send("Network.enable");
    await serveBundledGsap(cdp);
    const sent = documentRequestSent(cdp);
    const unfinished = unfinishedPageLoadRequests(cdp);
    const navigation = page.goto(url, { waitUntil: "domcontentloaded", timeout: 0 });
    const navigationAwaitedBelow = navigation.catch(() => undefined);
    await withRemainingBudget(
      Promise.race([sent, navigationAwaitedBelow]),
      coldChromeFirstRequestTimeoutMs,
      "sending the page request",
      () =>
        new TimeoutError(
          `Navigation timeout: Chrome did not send the page request within ${coldChromeFirstRequestTimeoutMs} ms`,
        ),
    );
    return await withRemainingBudget(
      navigation,
      timeoutMs,
      "loading the page",
      () => new TimeoutError(pageLoadTimeoutMessage(timeoutMs, url, unfinished())),
    );
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

export function documentRequestSent(cdp: CDPSession): Promise<void> {
  const documents = new Set<string>();
  const sent = new Set<string>();
  return new Promise((resolve) => {
    const settle = (requestId: string) => {
      if (documents.has(requestId) && sent.has(requestId)) resolve();
    };
    cdp.on("Network.requestWillBeSent", ({ requestId, type }) => {
      if (type === "Document") documents.add(requestId);
      settle(requestId);
    });
    for (const event of SENT_OR_ANSWERED_WITHOUT_NETWORK) {
      cdp.on(event, ({ requestId }) => {
        sent.add(requestId);
        settle(requestId);
      });
    }
  });
}

export function unfinishedPageLoadRequests(cdp: CDPSession): () => string[] {
  const unfinished = new Map<string, string>();
  cdp.on("Network.requestWillBeSent", ({ requestId, request, type }) => {
    if (type && PAGE_LOAD_BLOCKING_TYPES.has(type)) unfinished.set(requestId, request.url);
  });
  for (const event of ["Network.loadingFinished", "Network.loadingFailed"] as const) {
    cdp.on(event, ({ requestId }) => unfinished.delete(requestId));
  }
  return () => [...unfinished.values()];
}

function urlWithoutSecrets(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return `${url.protocol}…`;
    return `${url.origin}${url.pathname}${url.search ? "?…" : ""}`;
  } catch {
    return "(unreadable URL)";
  }
}

function originOf(raw: string): string | null {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function pageLoadTimeoutMessage(timeoutMs: number, pageUrl: string, waitingOn: string[]): string {
  const exceeded = `Navigation timeout of ${timeoutMs} ms exceeded`;
  if (waitingOn.length === 0) return exceeded;
  const named = waitingOn.slice(0, NAMED_BLOCKING_REQUESTS).map(urlWithoutSecrets).join(", ");
  const unnamed = waitingOn.length - NAMED_BLOCKING_REQUESTS;
  const more = unnamed > 0 ? ` and ${unnamed} more` : "";
  const pageOrigin = new URL(pageUrl).origin;
  const fromAnotherServer = waitingOn.some((request) => originOf(request) !== pageOrigin);
  const advice = fromAnotherServer
    ? " A <script> or stylesheet from another server holds the page until it arrives; serve it from the project instead."
    : "";
  return `${exceeded} while the page was still loading ${named}${more}.${advice}`;
}
