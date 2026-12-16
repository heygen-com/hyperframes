import { spawnSync } from "node:child_process";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveHeadlessShellPath } from "./browserManager.js";
import { closeTestChrome, launchTestChrome } from "./__fixtures__/loopback.js";
import { watchPageResponsive } from "./pageResponsiveness.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

describe.skipIf(!hasBrowser)("the busy stack in Chrome", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchTestChrome(chromePath);
  });
  afterAll(() => closeTestChrome(browser));

  it("pauses a page stuck in its own script and names where, without the page's names", async () => {
    const page = await browser.newPage();
    try {
      const busyStack = new Promise<string>((resolve) => {
        watchPageResponsive(page, { timeoutMs: 2_000, pingEveryMs: 500, onUnresponsive: resolve });
      });
      // Let the watcher attach and turn the debugger on while the page still answers.
      await new Promise((r) => setTimeout(r, 300));
      await page.setContent(
        `<script>function engineSpin() { for (;;) {} }\n//# sourceURL=hyperframes://injected/0\n</script>` +
          `<script>debugger;</script>` +
          `<script>setTimeout(function brandSecretLoop() { engineSpin(); }, 100);</script>`,
      );
      const stack = await busyStack;
      expect(stack).toMatch(/^busy in: hf:injected\/0:1:\d+ < page:\d+:\d+ \(2 of 2 frames\)$/);
      expect(stack).not.toMatch(/engineSpin|brandSecretLoop|sourceURL/);
    } finally {
      await page.close().catch(() => {});
    }
  }, 30_000);
});
