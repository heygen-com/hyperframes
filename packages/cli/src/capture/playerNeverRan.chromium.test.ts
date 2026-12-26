import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RUNTIME_BOOTSTRAP_ATTR } from "@hyperframes/core/compiler/html-document";
import {
  openSettledCompositionPage,
  reportPlayerThatNeverRan,
  waitForRuntimeReady,
} from "./captureCompositionFrame.js";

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

  it("blames the player script that did not load, not a scene script that then threw", async () => {
    const missing = `<script ${RUNTIME_BOOTSTRAP_ATTR}="1" src="http://127.0.0.1:1/player.js"></script>`;
    await expect(
      wait(`${missing}<script>throw new Error("scene")</script>`, 30_000),
    ).rejects.toThrow("its script did not load");
  });

  it("throws nothing of its own at a page that sends a bare error event", async () => {
    const page = await browser.newPage();
    const thrown: string[] = [];
    page.on("pageerror", (error) => thrown.push(String(error)));
    try {
      await page.evaluateOnNewDocument(reportPlayerThatNeverRan, RUNTIME_BOOTSTRAP_ATTR);
      const bare = `<script>for (const to of [window, document]) to.dispatchEvent(new Event("error"))</script>`;
      await page.goto(`data:text/html,${encodeURIComponent(bare)}`);
      expect(thrown).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("keeps a page's long error to one short line", async () => {
    const broken = `<script ${RUNTIME_BOOTSTRAP_ATTR}="1">throw new Error("a\\n".repeat(9000))</script>`;
    const error = await wait(broken, 30_000).catch((caught: Error) => caught);
    expect(String(error)).not.toContain("\n");
    expect(String(error).length).toBeLessThan(450);
  });

  it("is listening on every page that snapshot and check open", async () => {
    const html = `<!doctype html><html><body><div data-composition-id="main" data-width="640" data-height="360"></div><script ${RUNTIME_BOOTSTRAP_ATTR}="1">*</script></body></html>`;
    const server = createServer((_, res) => res.setHeader("content-type", "text/html").end(html));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      await expect(
        openSettledCompositionPage(html, `http://127.0.0.1:${port}/`, {
          renderReadyTimeoutMs: 30_000,
          renderReadyWarningSuffix: "test",
        }),
      ).rejects.toThrow(/player never started: .*Unexpected token/);
    } finally {
      server.close();
    }
  });
});
