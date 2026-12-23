import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { inspect } from "node:util";
import puppeteer, { TimeoutError, type Browser, type Page } from "puppeteer-core";
import type { Plugin } from "esbuild";
import { browserVersion, findSystemChrome } from "../vite.browser";
import { LAUNCH_ATTEMPTS, LAUNCH_TIMEOUT_MS } from "./chromeLaunchBudget";

const require = createRequire(import.meta.url);
export const SHARED_CHROME_WS_ENV = "HF_STUDIO_SHARED_CHROME_WS";
let cachedGsapSource: string | undefined;
let cachedRuntimeSource: string | undefined;

function windowPageOpener(browser: Browser): Browser["newPage"] {
  const open = browser.newPage.bind(browser);
  return (options) => open(options?.type ? options : { ...options, type: "window" });
}

function wrapSharedBrowser(connected: Browser): Browser {
  const openPage = windowPageOpener(connected);
  const opened = new Set<Page>();
  const newPage: Browser["newPage"] = async (options) => {
    const page = await openPage(options);
    opened.add(page);
    page.once("close", () => opened.delete(page));
    return page;
  };
  const close = async () => {
    await Promise.all(
      [...opened].map((page) =>
        page.isClosed() ? undefined : page.close().catch(() => undefined),
      ),
    );
    opened.clear();
    await connected.disconnect().catch(() => undefined);
  };
  return new Proxy(connected, {
    get(target, prop, receiver) {
      if (prop === "newPage") return newPage;
      if (prop === "pages") return async () => [...opened].filter((page) => !page.isClosed());
      if (prop === "close") return close;
      if (prop === "process") return () => null;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function connectSharedChrome(wsEndpoint: string): Promise<Browser | null> {
  let connected: Browser | undefined;
  try {
    connected = await puppeteer.connect({ browserWSEndpoint: wsEndpoint });
    return wrapSharedBrowser(connected);
  } catch {
    await connected?.disconnect().catch(() => undefined);
    return null;
  }
}

async function launchDedicatedChrome(runLaunch: typeof puppeteer.launch): Promise<Browser> {
  const executablePath = findSystemChrome();
  if (!executablePath) throw new Error("no Chrome found: set HYPERFRAMES_BROWSER_PATH");
  const options = {
    executablePath,
    headless: true,
    dumpio: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    timeout: LAUNCH_TIMEOUT_MS,
  };
  const version = browserVersion(executablePath) ?? "version unavailable";
  for (let attempt = 1; attempt <= LAUNCH_ATTEMPTS; attempt += 1) {
    const startedAt = Date.now();
    console.info(
      `[studio-test-chrome] launch ${attempt}/${LAUNCH_ATTEMPTS}: ${executablePath} (${version})`,
    );
    const killStuckLaunch = new AbortController();
    const deadline = setTimeout(() => killStuckLaunch.abort(), LAUNCH_TIMEOUT_MS);
    try {
      const browser = await runLaunch({ ...options, signal: killStuckLaunch.signal });
      console.info(
        `[studio-test-chrome] launch ${attempt}/${LAUNCH_ATTEMPTS} ready after ${Date.now() - startedAt} ms`,
      );
      browser.newPage = windowPageOpener(browser);
      return browser;
    } catch (error) {
      const elapsed = Date.now() - startedAt;
      const reason =
        error instanceof Error ? error.message : inspect(error, { breakLength: Infinity });
      console.error(
        `[studio-test-chrome] launch ${attempt}/${LAUNCH_ATTEMPTS} failed after ${elapsed} ms: ${reason}`,
      );
      const stuck = error instanceof TimeoutError || elapsed >= LAUNCH_TIMEOUT_MS;
      if (!stuck || attempt === LAUNCH_ATTEMPTS) throw error;
    } finally {
      clearTimeout(deadline);
    }
  }
  throw new Error("Chrome launch attempts exhausted");
}

/** Headless Chrome with the e2e launcher's flags. A launch stuck past 20 s (seen on Windows runners)
 * is killed and tried once more. On Windows Puppeteer reports it as "already running", not a timeout. */
export async function launchTestChrome(launch?: typeof puppeteer.launch): Promise<Browser> {
  if (!launch && process.env[SHARED_CHROME_WS_ENV]) {
    const shared = await connectSharedChrome(process.env[SHARED_CHROME_WS_ENV]);
    if (shared) return shared;
  }
  return launchDedicatedChrome(launch ?? ((options) => puppeteer.launch(options)));
}

/** Closes a test Chrome, killing it when close hangs (seen on Windows runners) so the test never times out. */
export async function closeTestChrome(
  browser: Browser | undefined,
  timeoutMs = 5_000,
): Promise<void> {
  if (!browser) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closed = await Promise.race([
    browser.close().then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((resolve) => (timer = setTimeout(resolve, timeoutMs, false))),
  ]);
  clearTimeout(timer);
  if (closed) return;
  browser.process()?.kill("SIGKILL");
  await browser.disconnect().catch(() => undefined);
}

/** Opens a top-level window so concurrent test pages stay visible and keep firing requestAnimationFrame. */
export const openTestPage = (browser: Browser): Promise<Page> =>
  browser.newPage({ type: "window" });

/** Launches test Chrome alongside `work` and closes Chrome if `work` rejects so a setup failure leaks no process. */
export async function launchTestChromeWith<T>(
  work: () => Promise<T>,
  launch?: typeof puppeteer.launch,
): Promise<[Browser, T]> {
  const [browserRes, workRes] = await Promise.allSettled([launchTestChrome(launch), work()]);
  if (browserRes.status === "fulfilled" && workRes.status === "rejected") {
    await closeTestChrome(browserRes.value);
    throw workRes.reason;
  }
  if (browserRes.status === "rejected") throw browserRes.reason;
  if (workRes.status === "rejected") throw workRes.reason;
  return [browserRes.value, workRes.value];
}

const GSAP_CDN_TAG = /<script src="[^"]*\/gsap\.min\.js"><\/script>/;

/** Shows `html` with the HyperFrames runtime. Its GSAP CDN script tag is replaced by the script itself, so the
 * page makes no request at all and `load` waits on nothing outside the page. */
export async function showWithRuntime(page: Page, html: string): Promise<void> {
  cachedGsapSource ??= readFileSync(require.resolve("gsap/dist/gsap.min.js"), "utf8");
  cachedRuntimeSource ??= readFileSync(require.resolve("@hyperframes/core/runtime"), "utf8");
  await page.setContent(
    html.replace(GSAP_CDN_TAG, () => `<script>${cachedGsapSource}</script>`),
    { waitUntil: "load" },
  );
  await page.evaluate(cachedRuntimeSource);
  await page.waitForFunction(() => "__player" in window);
}

// recast imports these, and its code that uses them is dropped from the bundle. A new
// built-in fails the build instead of turning into an empty module the way Vite makes it.
export const emptyNodeBuiltins: Plugin = {
  name: "empty-node-builtins",
  setup(build) {
    build.onResolve({ filter: /^(node:)?(fs|os)$/ }, ({ path }) => ({ path, namespace: "empty" }));
    build.onLoad({ filter: /.*/, namespace: "empty" }, () => ({ contents: "module.exports = {}" }));
  },
};
