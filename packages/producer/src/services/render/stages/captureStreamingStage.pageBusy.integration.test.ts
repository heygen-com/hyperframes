// A stall on a page whose own script never returns is the composition's, and is not retried.
// Needs Chrome: integration lane.

import { spawnSync } from "node:child_process";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveHeadlessShellPath } from "@hyperframes/engine";
import { isPageScriptBusyError, isSequentialCaptureStallError } from "../../renderOrchestrator.js";
import { raceAgainstStall } from "./captureStreamingStage.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;
// Past the 2 s the page is given to answer, so a busy page can be told from a stalled session.
const STALL_MS = 2_500;

describe.skipIf(!hasBrowser)("a capture stall on a real page", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      args: ["--no-sandbox"],
    });
  });
  afterAll(async () => {
    await browser?.close();
  });

  async function stalled(page: Page, call: Promise<unknown>): Promise<unknown> {
    const input = {
      session: { captureMode: "screenshot" as const, page },
      frameIndex: 60,
      totalFrames: 180,
      stallTimeoutMs: STALL_MS,
    };
    return raceAgainstStall(call, STALL_MS, input).catch((error: unknown) => error);
  }

  it("fails as the page's script when the page is spinning, and nothing retries it", async () => {
    const page = await browser.newPage();
    // As a timeline callback that never returns does: the seek that fires it never comes back.
    const spinning = page.evaluate(() => {
      for (;;) {
        /* spin */
      }
    });
    spinning.catch(() => {});
    const started = Date.now();
    const error = await stalled(page, spinning);

    expect(isPageScriptBusyError(error)).toBe(true);
    expect(isSequentialCaptureStallError(error)).toBe(false);
    expect(Date.now() - started).toBeLessThan(STALL_MS + 5_000);
  });

  it("fails as a stalled session, which is retried, when the page still answers", async () => {
    const page = await browser.newPage();
    const error = await stalled(page, new Promise<never>(() => {}));

    expect(isSequentialCaptureStallError(error)).toBe(true);
    expect(isPageScriptBusyError(error)).toBe(false);
    await page.close();
  });
});
