import { spawnSync } from "node:child_process";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HF_PAGE_PROGRESS_BINDING } from "@hyperframes/core";
import { buildChromeArgs, resolveHeadlessShellPath } from "./browserManager.js";
import { closeTestChrome } from "./__fixtures__/loopback.js";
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
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      args: buildChromeArgs({ width: 64, height: 64 }),
    });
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
