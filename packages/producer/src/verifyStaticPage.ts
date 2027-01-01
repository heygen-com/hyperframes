// Loads a page in real Chrome and reports every failed request or thrown
// error, catching a script-fetched asset a static markup scan can't see.

import puppeteer, { type Browser, type Page } from "puppeteer";
import { withHyperframesBrowserMarker } from "@hyperframes/core/browser-marker";
import {
  chromeSandboxArgs,
  chromeSandboxEnabled,
  launchWithChromeSandboxFallback,
} from "@hyperframes/core/chrome-sandbox";
import { injectScriptsAtHeadStart } from "@hyperframes/core/compiler";
import { getVerifiedHyperframeRuntimeSource } from "./services/hyperframeRuntimeLoader.js";

export interface PageCheckResult {
  failures: string[];
}

export async function launchVerifyBrowser(sandbox = chromeSandboxEnabled()): Promise<Browser> {
  return launchWithChromeSandboxFallback(chromeSandboxArgs(sandbox), (args) =>
    puppeteer.launch({
      headless: true,
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      args: withHyperframesBrowserMarker(args),
    }),
  );
}

export async function checkPageLoads(
  browser: Browser,
  originUrl: string,
  html: string,
  settleMs = 2000,
): Promise<PageCheckResult> {
  const page = await browser.newPage();
  const failures: string[] = [];
  page.on("response", (res) => {
    if (res.status() >= 400)
      failures.push(`${res.status()} ${res.request().method()} ${res.url()}`);
  });
  page.on("requestfailed", (req) => {
    failures.push(`request failed: ${req.url()} (${req.failure()?.errorText ?? "unknown"})`);
  });
  page.on("pageerror", (err) => {
    failures.push(`pageerror: ${err instanceof Error ? err.message : String(err)}`);
  });
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const failedResourceUrl = msg.text().startsWith("Failed to load resource")
      ? msg.location().url
      : "";
    failures.push(
      `console.error: ${msg.text()}${failedResourceUrl ? ` (${failedResourceUrl})` : ""}`,
    );
  });
  try {
    await answerGoogleFontsLocally(page);
    await page.goto(originUrl, { waitUntil: "domcontentloaded" });
    // Every real host (fileServer.ts's preHeadScripts) injects the runtime
    // into <head> before any composition script runs, so window.__timelines
    // exists by the time it does. Without this, every payload's own script
    // throws on first paint and the check reports it as broken.
    const htmlWithRuntime = injectScriptsAtHeadStart(html, [getVerifiedHyperframeRuntimeSource()]);
    await page.setContent(htmlWithRuntime, { waitUntil: "load" });
    await new Promise((r) => setTimeout(r, settleMs));
    failures.push(...(await unmountedCompositions(page)));
  } finally {
    await page.close();
  }
  return { failures };
}

async function unmountedCompositions(page: Page): Promise<string[]> {
  return page.$$eval("[data-composition-src]", (hosts) =>
    hosts
      .filter((host) => host.childElementCount === 0)
      .map((host) => `composition did not mount: ${host.getAttribute("data-composition-id")}`),
  );
}

// A font only changes how text looks, so a dropped Google Fonts connection must not fail the check.
async function answerGoogleFontsLocally(page: Page): Promise<void> {
  const session = await page.createCDPSession();
  session.on("Fetch.requestPaused", ({ requestId, resourceType }) => {
    session
      .send("Fetch.fulfillRequest", {
        requestId,
        responseCode: 200,
        responseHeaders: [
          { name: "Content-Type", value: resourceType === "Font" ? "font/woff2" : "text/css" },
          { name: "Access-Control-Allow-Origin", value: "*" },
        ],
        body: "",
      })
      // An answer that fails is reported as this request failing; a closed page has nothing left to answer.
      .catch(() =>
        session.send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => {}),
      );
  });
  await session.send("Fetch.enable", {
    patterns: [
      { urlPattern: "https://fonts.googleapis.com/*", resourceType: "Stylesheet" },
      { urlPattern: "https://fonts.gstatic.com/*", resourceType: "Font" },
    ],
  });
}
