import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeTestChrome } from "./__fixtures__/loopback.js";
import {
  captureFrame,
  hasBrowser,
  launch,
  openFixture,
} from "./__fixtures__/motionBlur/blurPage.js";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const GSAP = readFileSync(
  createRequire(resolve(repoRoot, "packages/core/package.json")).resolve("gsap/dist/gsap.min.js"),
  "utf8",
);

const SIZE = { width: 640, height: 360 };
const FRAMES = [10, 11, 12, 13, 14, 15, 16, 17];

// Two fast movers over a WebGL canvas that redraws on every "hf-seek", as a GPU adapter page does.
function gpuSeekPage(blur: "on" | "off"): string {
  return `<!doctype html><html><head><style>
html,body{margin:0;background:#000}
#bg{position:absolute;inset:0;width:${SIZE.width}px;height:${SIZE.height}px}
.mover{position:absolute;top:120px;width:120px;height:80px;background:#e33;border-radius:12px}
#b{top:220px;background:#3e3}
</style><script>${GSAP}</script></head><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="${SIZE.width}" data-height="${SIZE.height}" data-motion-blur="${blur}" style="position:relative;width:${SIZE.width}px;height:${SIZE.height}px;overflow:hidden">
  <canvas id="bg" width="${SIZE.width}" height="${SIZE.height}"></canvas>
  <div id="a" class="mover"></div>
  <div id="b" class="mover"></div>
</div>
<script>
window.__gpuSeeks = 0;
const gl = document.getElementById("bg").getContext("webgl");
window.addEventListener("hf-seek", (event) => {
  window.__gpuSeeks += 1;
  const t = event.detail.time;
  gl.clearColor(0.2 + 0.1 * Math.sin(t), 0.2, 0.4, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
});
window.__timelines = window.__timelines || {};
const tl = gsap.timeline({ paused: true });
tl.fromTo("#a", { x: 0 }, { x: 480, duration: 2, ease: "none" }, 0);
tl.fromTo("#b", { x: 480 }, { x: 0, duration: 2, ease: "none" }, 0);
window.__timelines["main"] = tl;
</script></body></html>`;
}

async function gpuSeeksPerFrame(browser: Browser, blur: "on" | "off"): Promise<number[]> {
  const page: Page = await openFixture(browser, gpuSeekPage(blur), 1, SIZE);
  try {
    const counts: number[] = [];
    for (const frame of FRAMES) {
      await page.evaluate(() => {
        (window as Window & { __gpuSeeks?: number }).__gpuSeeks = 0;
      });
      await captureFrame(page, frame / 30);
      counts.push(
        await page.evaluate(() => (window as Window & { __gpuSeeks?: number }).__gpuSeeks ?? 0),
      );
    }
    return counts;
  } finally {
    await page.close();
  }
}

describe.skipIf(!hasBrowser)("capture motion blur and GPU seek listeners", () => {
  let browser: Browser | undefined;
  let supported = false;

  beforeAll(async () => {
    ({ browser, supported } = await launch());
  }, 30_000);
  afterAll(() => closeTestChrome(browser));

  it("redraws an hf-seek listener once per captured frame, as blur off does", async (ctx) => {
    if (!supported || !browser) ctx.skip();
    const off = await gpuSeeksPerFrame(browser as Browser, "off");
    const on = await gpuSeeksPerFrame(browser as Browser, "on");
    expect(on).toEqual(off);
  }, 60_000);
});
