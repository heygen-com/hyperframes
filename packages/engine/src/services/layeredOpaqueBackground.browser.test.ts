import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildChromeArgs, resolveHeadlessShellPath } from "./browserManager.js";
import {
  beginFrameCapture,
  captureAlphaPng,
  initLayeredOpaqueBackground,
  initTransparentBackground,
} from "./screenshotService.js";
import { blitRgba8OverRgb48le, decodePng } from "../utils/alphaBlit.js";
import { closeTestChrome } from "./__fixtures__/loopback.js";

const resolved = resolveHeadlessShellPath();
const chromePath =
  process.env.HF_BEGINFRAME_SHELL ??
  (resolved && basename(resolved).startsWith("chrome-headless-shell") ? resolved : undefined);
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;
const W = 160;
const H = 90;
const INTERVAL = 1000 / 30;
const HALF_8_BIT_STEP = 128;

// A page that paints its own backgrounds (which the layered compositor clears) and partly
// transparent content, where an 8-bit and a 16-bit blend over black round differently.
const PAGE = `<html style="background:#2a6"><body style="margin:0;background:#36c">
<div data-composition-id="main" style="width:${W}px;height:${H}px;background:#842;position:relative">
  <div style="position:absolute;left:8px;top:8px;width:60px;height:40px;background:rgba(255,40,90,0.5)"></div>
  <div style="position:absolute;left:50px;top:30px;width:80px;height:40px;background:#1c8;opacity:0.37"></div>
  <p style="position:absolute;left:10px;top:52px;margin:0;font:bold 22px sans-serif;color:rgba(255,255,255,0.7)">Hf 42</p>
</div></body></html>`;

function canvasOf(png: Buffer): Buffer {
  const canvas = Buffer.alloc(W * H * 6);
  blitRgba8OverRgb48le(decodePng(png).data, canvas, W, H, "srgb");
  return canvas;
}

function largestDifference(a: Buffer, b: Buffer): number {
  let largest = 0;
  for (let i = 0; i < a.length; i += 2) {
    largest = Math.max(largest, Math.abs(a.readUInt16LE(i) - b.readUInt16LE(i)));
  }
  return largest;
}

async function openPage(browser: Browser): Promise<Page> {
  const page = await browser.newPage();
  await page.setViewport({ width: W, height: H });
  await page.setContent(PAGE);
  return page;
}

async function beginFramePng(page: Page): Promise<Buffer> {
  const options = { width: W, height: H, fps: { num: 30, den: 1 }, format: "png" as const };
  let tick = 1;
  let shot = await beginFrameCapture(page, options, tick * INTERVAL, INTERVAL);
  // Grab until the page reports no new paint, so the capture shows the settled page.
  while (shot.hasDamage && tick < 10)
    shot = await beginFrameCapture(page, options, ++tick * INTERVAL, INTERVAL);
  return shot.buffer;
}

describe.skipIf(!hasBrowser)(
  "an opaque capture of the page as the layered compositor sees it",
  () => {
    let beginFrame: Browser;
    let screenshot: Browser;
    beforeAll(async () => {
      // The renderer's own launch flags for each capture mode (they fix text antialiasing, among others).
      const launch = (captureMode: "beginframe" | "screenshot") =>
        puppeteer.launch({
          executablePath: chromePath,
          headless: true,
          args: buildChromeArgs({ width: W, height: H, captureMode, platform: "linux" }),
        });
      beginFrame = await launch("beginframe");
      screenshot = await launch("screenshot");
    }, 30_000);
    afterAll(async () => {
      await closeTestChrome(beginFrame);
      await closeTestChrome(screenshot);
    });

    it("equals the layered composite of the frame within half an 8-bit step", async () => {
      const layeredPage = await openPage(screenshot);
      await initTransparentBackground(layeredPage, { clearCompositionRoot: true });
      const layered = canvasOf(await captureAlphaPng(layeredPage, W, H));

      const opaquePage = await openPage(beginFrame);
      await initLayeredOpaqueBackground(opaquePage);
      const opaque = canvasOf(await beginFramePng(opaquePage));

      const plainPage = await openPage(beginFrame);
      const plain = canvasOf(await beginFramePng(plainPage));

      expect(largestDifference(opaque, layered)).toBeLessThanOrEqual(HALF_8_BIT_STEP);
      expect(
        largestDifference(plain, layered),
        "the page's own backgrounds must separate a plain capture, or the bound above proves nothing",
      ).toBeGreaterThan(HALF_8_BIT_STEP);
    }, 30_000);
  },
);
