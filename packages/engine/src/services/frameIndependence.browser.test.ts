import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodePng } from "../utils/alphaBlit.js";
import { buildChromeArgs, resolveHeadlessShellPath } from "./browserManager.js";
import { closeTestChrome } from "./__fixtures__/loopback.js";
import { beginFrameCapture, pageScreenshotCapture } from "./screenshotService.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

const WIDTH = 640;
const HEIGHT = 360;
const FRAMES = 60;
const FPS = 30;
const CAPTURE = { width: WIDTH, height: HEIGHT, fps: { num: FPS, den: 1 }, format: "png" } as const;

// Why capture browsers launch with --disable-partial-raster. Partial raster redraws only the
// invalidated part of a tile over its previous contents, and antialiased edges inside that region
// come out slightly different from a whole raster. A frame's pixels then depend on which frames the
// page drew first, so 1 and 3 workers disagree from the second worker's first frame onward, as do
// repeated and backward seeks. A whole tile redraw is a function of the content alone.
//
// HF#7111's scene: rotated boxes beside text whose opacity changes every frame.
const SCENE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;width:${WIDTH}px;height:${HEIGHT}px;overflow:hidden}
.card{position:absolute;background:#f7f5ef;overflow:hidden}
.card p{position:absolute;inset:0;margin:0;font:700 16px/22px Arial;color:#222;word-break:break-all;text-align:center}
.card span{opacity:0}
</style></head><body>
<div style="position:relative;width:${WIDTH}px;height:${HEIGHT}px;background:#303030;overflow:hidden">
<div class="card" style="left:110px;top:230px;width:200px;height:90px;transform:rotate(4deg)"><p>${"<span>j</span>".repeat(60)}</p></div>
<div class="card" style="left:360px;top:60px;width:200px;height:180px;transform:rotate(-3deg)"><div style="position:absolute;left:8px;top:8px;right:8px;bottom:30px;background:#6e6e6e"></div><p style="top:auto;height:22px;bottom:4px">AAAA</p></div>
</div></body></html>`;

type Capture = (page: Page) => Promise<Buffer>;

const byScreenshot: Capture = (page) => pageScreenshotCapture(page, CAPTURE);

function byBeginFrame(): Capture {
  const interval = 1000 / FPS;
  const ticks = new WeakMap<Page, number>();
  return async (page) => {
    // A new page returns no picture until its surface is ready, which can take several ticks.
    for (let tick = (ticks.get(page) ?? 0) + 1; ; tick++) {
      const { buffer } = await beginFrameCapture(page, CAPTURE, tick * interval, interval);
      ticks.set(page, tick);
      if (buffer.length > 0) return buffer;
    }
  };
}

async function captureAt(page: Page, frame: number, capture: Capture): Promise<Buffer> {
  await page.evaluate((time: number) => {
    document.querySelectorAll("span").forEach((span, i) => {
      const progress = (time - 0.2 - i * 0.02) / 0.05;
      span.style.opacity = String(Math.min(1, Math.max(0, progress)));
    });
  }, frame / FPS);
  const png = await capture(page);
  return Buffer.from(decodePng(png).data);
}

/** Capture each frame on a brand-new window page with no history. */
async function captureFreshFrames(
  browser: Browser,
  frames: readonly number[],
  capture: Capture,
  pagesAtOnce: number,
): Promise<Map<number, Buffer>> {
  const baseline = new Map<number, Buffer>();
  let next = 0;
  const worker = async () => {
    while (next < frames.length) {
      const frame = frames[next++]!;
      const page = await browser.newPage({ type: "window" });
      try {
        await page.setViewport({ width: WIDTH, height: HEIGHT });
        await page.setContent(SCENE);
        baseline.set(frame, await captureAt(page, frame, capture));
      } finally {
        await page.close();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(pagesAtOnce, frames.length) }, worker));
  return baseline;
}

/** Capture frames one after another on a single page. */
async function drawnInOrder(
  browser: Browser | undefined,
  order: readonly number[],
  capture: Capture,
): Promise<Map<number, Buffer>> {
  if (!browser) throw new Error("browser not launched");
  const page = await browser.newPage({ type: "window" });
  try {
    await page.setViewport({ width: WIDTH, height: HEIGHT });
    await page.setContent(SCENE);
    const shots = new Map<number, Buffer>();
    for (const frame of order) shots.set(frame, await captureAt(page, frame, capture));
    return shots;
  } finally {
    await page.close();
  }
}

/** The frames that differ from the same frame drawn on a page with no history. */
function framesDifferingFromFresh(
  freshBaseline: ReadonlyMap<number, Buffer>,
  shots: ReadonlyMap<number, Buffer>,
): number[] {
  const differing: number[] = [];
  for (const [frame, pixels] of shots) {
    const fresh = freshBaseline.get(frame);
    if (!fresh || !fresh.equals(pixels)) differing.push(frame);
  }
  return differing;
}

// The GPU modes a test machine can launch: Metal exists on every macOS runner, and SwiftShader
// exists everywhere.
const gpuModes =
  process.platform === "darwin" ? (["hardware", "software"] as const) : (["software"] as const);

describe.skipIf(!hasBrowser).each(gpuModes)(
  "frame independence on %s screenshot capture",
  (mode) => {
    let browser: Browser | undefined;
    let freshBaseline: Promise<Map<number, Buffer>> | undefined;

    beforeAll(async () => {
      browser = await puppeteer.launch({
        executablePath: chromePath,
        headless: true,
        args: buildChromeArgs(
          { width: WIDTH, height: HEIGHT, captureMode: "screenshot" },
          { browserGpuMode: mode },
        ),
      });
      freshBaseline = captureFreshFrames(
        browser,
        Array.from({ length: FRAMES }, (_, frame) => frame),
        byScreenshot,
        4,
      );
    });

    afterAll(async () => {
      await freshBaseline?.catch(() => undefined);
      await closeTestChrome(browser);
    });

    it.concurrent("draws each frame of a forward run the same as on a page with no history", async () => {
      const order = Array.from({ length: FRAMES }, (_, frame) => frame);
      const [baseline, shots] = await Promise.all([
        freshBaseline!,
        drawnInOrder(browser, order, byScreenshot),
      ]);
      expect(framesDifferingFromFresh(baseline, shots)).toEqual([]);
    }, 120_000);

    it.concurrent("draws a frame reached backward the same as on a page with no history", async () => {
      const order = Array.from({ length: FRAMES }, (_, i) => FRAMES - 1 - i);
      const [baseline, shots] = await Promise.all([
        freshBaseline!,
        drawnInOrder(browser, order, byScreenshot),
      ]);
      expect(framesDifferingFromFresh(baseline, shots)).toEqual([]);
    }, 120_000);
  },
);

const beginFrameShell =
  process.env.HF_BEGINFRAME_SHELL ||
  (chromePath && basename(chromePath).startsWith("chrome-headless-shell") ? chromePath : undefined);
const canBeginFrame =
  process.platform === "linux" &&
  beginFrameShell !== undefined &&
  spawnSync(beginFrameShell, ["--version"]).status === 0;

describe.skipIf(!canBeginFrame)("frame independence on BeginFrame capture", () => {
  let browser: Browser | undefined;

  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath: beginFrameShell,
      headless: true,
      args: buildChromeArgs({ width: WIDTH, height: HEIGHT, captureMode: "beginframe" }),
    });
  });

  afterAll(() => closeTestChrome(browser));

  it("draws forward and backward runs the same as pages with no history", async () => {
    const forward = Array.from({ length: FRAMES }, (_, frame) => frame);
    const capture = byBeginFrame();
    // Chrome draws one page at a time under BeginFrame control.
    const baseline = await captureFreshFrames(browser!, forward, capture, 1);
    for (const order of [forward, forward.toReversed()]) {
      const shots = await drawnInOrder(browser, order, capture);
      expect(framesDifferingFromFresh(baseline, shots)).toEqual([]);
    }
  }, 120_000);
});
