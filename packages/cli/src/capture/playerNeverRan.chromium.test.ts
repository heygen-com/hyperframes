import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RUNTIME_BOOTSTRAP_ATTR } from "@hyperframes/core/compiler/html-document";
import { reportPlayerThatNeverRan, waitForRuntimeReady } from "./captureCompositionFrame.js";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
const PLAYER = "window.__hyperframes = {}; setTimeout(() => { window.__renderReady = true }, 300);";

describe.runIf(executablePath)("a page whose player script never ran", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
  });

  afterAll(async () => {
    await browser?.close();
  });

  async function wait(html: string, timeoutMs: number): Promise<boolean> {
    const page = await browser.newPage();
    try {
      await page.evaluateOnNewDocument(reportPlayerThatNeverRan, RUNTIME_BOOTSTRAP_ATTR);
      await page.goto(`data:text/html,${encodeURIComponent(html)}`);
      return await waitForRuntimeReady(page, timeoutMs);
    } finally {
      await page.close();
    }
  }

  it("fails with the page's own error, long before the timeout", async () => {
    const started = Date.now();
    await expect(
      wait(
        `<script ${RUNTIME_BOOTSTRAP_ATTR}="1">html,body,*{}${PLAYER}</script><p>Hello</p>`,
        30_000,
      ),
    ).rejects.toThrow(/player never started: .*Unexpected token '\*'/);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("says so when the player script did not load", async () => {
    await expect(
      wait(
        `<script ${RUNTIME_BOOTSTRAP_ATTR}="1" src="http://127.0.0.1:1/player.js"></script>`,
        30_000,
      ),
    ).rejects.toThrow("its script did not load");
  });

  it("leaves a page that brings its own setup to the usual wait", async () => {
    const own = "<script>setTimeout(() => { window.__renderReady = true }, 300)</script>";
    await expect(wait(own, 30_000)).resolves.toBe(true);
  });

  it("still waits for a late player beside a scene script that threw", async () => {
    await expect(
      wait(
        `<script ${RUNTIME_BOOTSTRAP_ATTR}="1">${PLAYER}</script><script>throw new Error("scene")</script>`,
        30_000,
      ),
    ).resolves.toBe(true);
  });
});
