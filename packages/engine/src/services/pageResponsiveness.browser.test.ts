import { spawnSync } from "node:child_process";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HF_PAGE_PROGRESS_BINDING } from "@hyperframes/core";
import { resolveHeadlessShellPath } from "./browserManager.js";
import { closeTestChrome, launchTestChrome } from "./__fixtures__/loopback.js";
import { watchPageResponsive } from "./pageResponsiveness.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

const ENTRY = `data:text/html,<script>window.__bindingAtFirstScript = typeof window.${HF_PAGE_PROGRESS_BINDING};</script>`;

/** The page's own sessions, with the watchdog's binding registration held until `open` is called. */
function withGatedBinding(page: Page) {
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  let held = () => {};
  const reached = new Promise<void>((resolve) => (held = resolve));
  const gated = {
    createCDPSession: async () => {
      const session = await page.createCDPSession();
      return {
        on: session.on.bind(session),
        detach: session.detach.bind(session),
        send: async (method: string, params?: object) => {
          if (method === "Runtime.addBinding") {
            held();
            await gate;
          }
          return session.send(method as "Runtime.enable", params as undefined);
        },
      };
    },
  } as unknown as Pick<Page, "createCDPSession">;
  return { gated, open, reached };
}

describe.skipIf(!hasBrowser)("watchPageResponsive in a real browser", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchTestChrome(chromePath);
  });

  afterAll(() => closeTestChrome(browser));

  it("holds the entry navigation until the progress binding is in place, so the page's first script has it", async () => {
    const page = await browser.newPage();
    const { gated, open, reached } = withGatedBinding(page);
    const watch = watchPageResponsive(gated, { timeoutMs: 30_000, onUnresponsive: () => {} });
    try {
      const navigation = watch.ready.then(() => page.goto(ENTRY));
      await reached;
      expect(page.url()).toBe("about:blank");
      open();
      await navigation;
      expect(await page.evaluate(() => Reflect.get(window, "__bindingAtFirstScript"))).toBe(
        "function",
      );
    } finally {
      watch.stop();
      await page.close();
    }
  });

  it("leaves a page loaded before registration without the binding", async () => {
    const page = await browser.newPage();
    const { gated, open } = withGatedBinding(page);
    const watch = watchPageResponsive(gated, { timeoutMs: 30_000, onUnresponsive: () => {} });
    try {
      await page.goto(ENTRY);
      open();
      expect(await page.evaluate(() => Reflect.get(window, "__bindingAtFirstScript"))).toBe(
        "undefined",
      );
    } finally {
      watch.stop();
      await page.close();
    }
  });
});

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
