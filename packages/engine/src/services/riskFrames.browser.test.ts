import { spawnSync } from "node:child_process";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveHeadlessShellPath } from "./browserManager.js";
import { closeTestChrome, launchTestChrome } from "./__fixtures__/loopback.js";
import { watchPageResponsive } from "./pageResponsiveness.js";
import { scanCssEffectLiveFrames } from "./riskFrames.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

describe.skipIf(!hasBrowser)("the effect scan in Chrome", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchTestChrome(chromePath);
  });
  afterAll(() => closeTestChrome(browser));

  it("lets the page answer between seeks, so a long scan is not taken for a blocked page", async () => {
    const page = await browser.newPage();
    try {
      // 100 seeks of 100 ms each that settle at once: 10 s of seeking, no single task near the limit.
      await page.evaluate(() => {
        (window as Window & { __hf?: unknown }).__hf = {
          seek: () => {
            const until = performance.now() + 100;
            while (performance.now() < until) {
              /* a slow seek */
            }
          },
        };
      });
      let unresponsive = false;
      const { stop } = watchPageResponsive(page, {
        timeoutMs: 3_000,
        pingEveryMs: 500,
        onUnresponsive: () => void (unresponsive = true),
      });
      await new Promise((r) => setTimeout(r, 1_000));
      const live = await scanCssEffectLiveFrames(page, 10, 100, 100);
      stop();
      expect(live).toEqual(new Set());
      expect(unresponsive).toBe(false);
    } finally {
      await page.close();
    }
  }, 60_000);
});
