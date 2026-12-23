import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { ensureBrowser } from "../src/browser/manager.ts";
import { launchManagedBrowser, closeManagedBrowser } from "../src/browser/launch.ts";

const START_TIMEOUT = "The browser did not finish starting within";

/** A fresh runner's first Chrome start can outlast the launch limit; the warm-up exists to absorb it. */
export async function launchForWarmUp(launch) {
  try {
    return await launch();
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith(START_TIMEOUT)) throw error;
    console.warn(`${error.message.split("\n")[0]} Trying once more.`);
    return await launch();
  }
}

async function main() {
  const envFile = process.env.GITHUB_ENV;
  if (!envFile) throw new Error("Missing workflow environment file");

  const { executablePath } = await ensureBrowser({ preferManagedChrome: true });
  const browser = await launchForWarmUp(() =>
    launchManagedBrowser(puppeteer, { executablePath, headless: true, args: ["--no-sandbox"] }),
  );
  try {
    const page = await browser.newPage();
    await page.evaluate(() => 1);
  } finally {
    await closeManagedBrowser(browser);
  }
  appendFileSync(envFile, `HYPERFRAMES_BROWSER_PATH=${executablePath}\n`);
  console.log("Pinned process-test browser installed, connected, and stopped.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
