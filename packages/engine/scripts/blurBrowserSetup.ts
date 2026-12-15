import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Browser } from "puppeteer-core";
import { closeTestChrome, listenOnLoopback } from "../src/services/__fixtures__/loopback.js";
import {
  BLUR_CHROME_SUPPORTED_ENV,
  BLUR_CHROME_WS_ENV,
  BLUR_RUNTIME_URL_ENV,
  hasBrowser,
  launchDedicatedBlurChrome,
  RUNTIME,
} from "../src/services/__fixtures__/motionBlur/blurPage.js";

function clearBlurEnv(): void {
  delete process.env[BLUR_CHROME_WS_ENV];
  delete process.env[BLUR_CHROME_SUPPORTED_ENV];
  delete process.env[BLUR_RUNTIME_URL_ENV];
}

export async function startBlurRuntimeServer(): Promise<{ server: Server; url: string }> {
  const body = readFileSync(RUNTIME);
  const server = createServer((req, res) => {
    if (req.url === "/hyperframe.runtime.iife.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=3600, immutable",
        "Content-Length": body.byteLength,
      });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const origin = await listenOnLoopback(server);
  return { server, url: `${origin}/hyperframe.runtime.iife.js` };
}

export default async function setupBlurBrowser(): Promise<() => Promise<void>> {
  clearBlurEnv();
  if (!hasBrowser || !existsSync(RUNTIME)) return async () => undefined;

  let browser: Browser | undefined;
  let server: Server | undefined;
  try {
    const runtime = await startBlurRuntimeServer();
    server = runtime.server;
    const launched = await launchDedicatedBlurChrome();
    browser = launched.browser;
    process.env[BLUR_CHROME_WS_ENV] = browser.wsEndpoint();
    process.env[BLUR_CHROME_SUPPORTED_ENV] = launched.supported ? "1" : "0";
    process.env[BLUR_RUNTIME_URL_ENV] = runtime.url;
  } catch {
    clearBlurEnv();
    await closeTestChrome(browser);
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    return async () => undefined;
  }

  return async () => {
    clearBlurEnv();
    await closeTestChrome(browser);
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
