import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Browser } from "puppeteer-core";
import { findSystemChrome } from "../vite.browser";
import { closeTestChrome, launchTestChrome, SHARED_CHROME_WS_ENV } from "./chromeTestUtils";
import { BUNDLE_CACHE_DIR_ENV } from "./sealedPreviewHarness";

const execFileAsync = promisify(execFile);

export default async function buildCoreRuntime() {
  const cacheDir = mkdtempSync(join(tmpdir(), "hf-studio-bundles-"));
  process.env[BUNDLE_CACHE_DIR_ENV] = cacheDir;

  const runtimeBuild = execFileAsync("bun", ["run", "build:hyperframes-runtime"], {
    cwd: fileURLToPath(new URL("../../core", import.meta.url)),
  });
  let sharedBrowser: Browser | undefined;
  const chromeLaunch = findSystemChrome()
    ? launchTestChrome()
        .then((browser) => {
          sharedBrowser = browser;
          process.env[SHARED_CHROME_WS_ENV] = browser.wsEndpoint();
        })
        .catch(() => undefined)
    : Promise.resolve();

  try {
    await Promise.all([runtimeBuild, chromeLaunch]);
  } catch (error) {
    delete process.env[SHARED_CHROME_WS_ENV];
    delete process.env[BUNDLE_CACHE_DIR_ENV];
    await closeTestChrome(sharedBrowser).catch(() => undefined);
    rmSync(cacheDir, { recursive: true, force: true });
    throw error;
  }

  return async () => {
    delete process.env[SHARED_CHROME_WS_ENV];
    delete process.env[BUNDLE_CACHE_DIR_ENV];
    await closeTestChrome(sharedBrowser).catch(() => undefined);
    rmSync(cacheDir, { recursive: true, force: true });
  };
}
